import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { conditionHolds, describeCondition, firstUnmet } from './conditions.js'
import { createBusinessWorkflow } from './conductor.js'
import { checkTransition } from './decide.js'
import {
  applyOverlays, diffOverlays, overlayHash, parseOverlay, validateOverlays, type ProcessOverlay, type StepPolicy,
} from './overlay.js'
import type { Hooks, Process, Record_, Session, Transition } from './types.js'

// A petition: received → classified → accepted / transferred → closed; an overdue flag that a system
// step sets. Small, but it has every shape the configuration layer touches.
const petition: Process = {
  process: 'petition',
  entity: 'Petition',
  stateProperty: 'status',
  sourceFile: 'app/workflow/petition.yaml',
  roles: { clerk: 'CLERK', handler: 'HANDLER', chief: 'CHIEF' },
  states: [{ name: 'RECEIVED' }, { name: 'CLASSIFIED' }, { name: 'ACCEPTED' }, { name: 'TRANSFERRED' }, { name: 'CLOSED' }],
  transitions: [
    { action: 'receivePetition', label: 'Tiếp nhận', role: 'clerk', from: [], to: 'RECEIVED' },
    { action: 'classifyPetition', label: 'Phân loại', role: 'clerk', from: ['RECEIVED'], to: 'CLASSIFIED', params: { target: 'petitionId', required: ['petitionId', 'classification'] } },
    { action: 'acceptPetition', label: 'Thụ lý', role: 'chief', from: ['CLASSIFIED'], to: 'ACCEPTED', params: { target: 'petitionId', required: ['petitionId'] } },
    { action: 'transferPetition', label: 'Chuyển nơi khác', role: 'chief', from: ['CLASSIFIED'], to: 'TRANSFERRED', params: { target: 'petitionId', required: ['petitionId'] } },
    { action: 'closePetition', label: 'Kết thúc', role: 'handler', from: ['ACCEPTED', 'TRANSFERRED'], to: 'CLOSED', params: { target: 'petitionId', required: ['petitionId'] } },
    { action: 'flagOverdue', label: 'Đánh dấu quá hạn', role: 'handler', from: ['ACCEPTED'], to: 'ACCEPTED', params: { target: 'petitionId', required: ['petitionId'] } },
  ],
}

const ov = (steps: ProcessOverlay['steps'], process = 'petition'): ProcessOverlay => ({ process, steps, sourceFile: `${process}.yaml` })
const step = (p: Process, a: string) => p.transitions!.find((t) => t.action === a)!

describe('conditions', () => {
  const r = (data: Record<string, unknown>) => ({ id: 'x', data })
  it('has / empty: 0 holds a value, "" and [] do not', () => {
    expect(conditionHolds({ field: 'n', op: 'has' }, r({ n: 0 }))).toBe(true)
    expect(conditionHolds({ field: 'n', op: 'has' }, r({ n: '' }))).toBe(false)
    expect(conditionHolds({ field: 'n', op: 'has' }, r({ n: [] }))).toBe(false)
    expect(conditionHolds({ field: 'n', op: 'empty' }, r({}))).toBe(true)
  })
  it('in compares as text, and matches any element of a list value', () => {
    expect(conditionHolds({ field: 'k', op: 'in', values: [3, 'b'] }, r({ k: '3' }))).toBe(true)
    expect(conditionHolds({ field: 'k', op: 'in', values: ['a'] }, r({ k: ['x', 'a'] }))).toBe(true)
    expect(conditionHolds({ field: 'k', op: 'in', values: ['a'] }, r({ k: null }))).toBe(false)
  })
  it('between: numbers as numbers, dates as text, either bound may be absent, both inclusive', () => {
    expect(conditionHolds({ field: 'n', op: 'between', min: 2, max: 10 }, r({ n: '9' }))).toBe(true)
    expect(conditionHolds({ field: 'n', op: 'between', min: 2, max: 10 }, r({ n: 11 }))).toBe(false)
    expect(conditionHolds({ field: 'd', op: 'between', min: '2026-01-01' }, r({ d: '2026-01-01' }))).toBe(true)
    expect(conditionHolds({ field: 'd', op: 'between', max: '2025-12-31' }, r({ d: '2026-01-01' }))).toBe(false)
    expect(conditionHolds({ field: 'd', op: 'between', min: '2026-01-01' }, r({}))).toBe(false)
  })
  it('a preset is the domain\'s; one it did not supply never holds', () => {
    expect(conditionHolds({ preset: 'overdue' }, r({}), { overdue: () => true })).toBe(true)
    expect(conditionHolds({ preset: 'overdue' }, r({}))).toBe(false)
    expect(conditionHolds({ preset: 'constructor' }, r({}), {})).toBe(false)
    // A preset is told which step it guards — "the fields the steps before THIS one asked for" depends on it.
    const seen: Array<string | undefined> = []
    const spy = { required: ({ step }: { step?: string }) => { seen.push(step); return true } }
    expect(conditionHolds({ preset: 'required' }, r({}), spy, {}, 'approveSheet')).toBe(true)
    expect(firstUnmet([{ preset: 'required' }], r({}), spy, {}, 'signSheet')).toBeNull()
    expect(conditionHolds({ preset: 'required' }, r({}), spy)).toBe(true)
    expect(seen).toEqual(['approveSheet', 'signSheet', undefined])
  })
  it('a field named after an Object member reads nothing', () => {
    expect(conditionHolds({ field: 'constructor', op: 'has' }, r({}))).toBe(false)
  })
  it('first unmet, in declared order; Vietnamese description', () => {
    const when = [{ field: 'a', op: 'has' as const }, { field: 'b', op: 'in' as const, values: ['x'] }]
    expect(firstUnmet(when, r({ a: 1, b: 'y' }))).toEqual(when[1])
    expect(firstUnmet(when, r({ a: 1, b: 'x' }))).toBeNull()
    expect(describeCondition(when[1]!)).toBe('«b» phải là một trong: x')
    expect(describeCondition({ field: 'd', op: 'between', min: 1 })).toBe('«d» phải nằm trong khoảng từ 1')
  })
})

describe('applyOverlays', () => {
  it('no overlay = the declarations, unchanged', () => {
    expect(applyOverlays([petition], [])).toEqual([petition])
    expect(applyOverlays([petition], [ov([], 'other')])).toEqual([petition])
  })
  it('merges by action, marks what changed, leaves the input untouched', () => {
    const [p] = applyOverlays([petition], [ov([
      { action: 'transferPetition', enabled: false },
      { action: 'acceptPetition', role: 'handler', when: [{ field: 'classification', op: 'in', values: ['accept'] }], message: 'Chưa phân loại tiếp nhận' },
      { action: 'closePetition', to: 'ACCEPTED' },
    ])])
    expect(step(p!, 'transferPetition').enabled).toBe(false)
    expect(step(p!, 'acceptPetition').role).toBe('handler')
    expect(step(p!, 'acceptPetition').whenMessage).toBe('Chưa phân loại tiếp nhận')
    expect(step(p!, 'acceptPetition').overlaid).toEqual({ file: 'petition.yaml', keys: ['role', 'when', 'message'] })
    expect(step(p!, 'closePetition').overlaid?.baseTo).toBe('CLOSED')
    expect(step(p!, 'receivePetition')).toBe(step(petition, 'receivePetition'))
    expect(step(petition, 'acceptPetition').role).toBe('chief')
  })
})

describe('validateOverlays', () => {
  const errs = (o: ProcessOverlay[], opts = {}) => validateOverlays([petition], o, opts).filter((d) => d.level === 'error').map((d) => d.message)
  it('role: a role code the domain allows where the process runs is accepted, and joins `roles` when merged', () => {
    const o = [ov([{ action: 'acceptPetition', role: 'DEPUTY' }])]
    expect(errs(o)[0]).toMatch(/Vai "DEPUTY" không có trong quy trình/)
    expect(errs(o, { roleCodes: () => ['DEPUTY'] })).toEqual([])
    expect(errs(o, { roleCodes: () => ['DEPUTY'], policy: () => ({ roles: ['handler'] }) })[0]).toMatch(/giao cho vai DEPUTY/)
    expect(errs([ov([{ action: 'acceptPetition', role: 'OTHER' }])], { roleCodes: () => ['DEPUTY'] })[0]).toMatch(/cũng không phải vai của hệ.*Có: clerk, handler, chief, DEPUTY/)
    const [p] = applyOverlays([petition], o)
    expect(step(p!, 'acceptPetition').role).toBe('DEPUTY')
    expect(p!.roles).toEqual({ clerk: 'CLERK', handler: 'HANDLER', chief: 'CHIEF', DEPUTY: 'DEPUTY' })
    expect(applyOverlays([petition], [ov([{ action: 'acceptPetition', role: 'handler' }])])[0]!.roles).toBe(petition.roles)
  })

  it('a valid file has no error', () => {
    expect(errs([ov([{ action: 'transferPetition', enabled: false }, { action: 'acceptPetition', role: 'handler' }])])).toEqual([])
  })
  it('refuses what is not already programmed: process, step, state, role, key', () => {
    expect(errs([ov([], 'nope')])[0]).toMatch(/Quy trình "nope" không có/)
    expect(errs([ov([{ action: 'inventStep' }])])[0]).toMatch(/bước chưa được lập trình/)
    expect(errs([ov([{ action: 'acceptPetition', to: 'LIMBO' }])])[0]).toMatch(/Chặng "LIMBO" không có/)
    expect(errs([ov([{ action: 'acceptPetition', role: 'king' }])])[0]).toMatch(/Vai "king" không có/)
    expect(errs([ov([{ action: 'acceptPetition', effect: 'x' } as never])])[0]).toMatch(/Khoá "effect" không cấu hình được/)
  })
  it('one file per process; one entry per step', () => {
    expect(errs([ov([]), { ...ov([]), sourceFile: 'b.yaml' }])[0]).toMatch(/đã được cấu hình ở tệp petition.yaml/)
    expect(errs([ov([{ action: 'acceptPetition' }, { action: 'acceptPetition' }])])[0]).toMatch(/khai hai lần/)
  })
  it('conditions: known ops, fields of the entity, bounds, types', () => {
    const fields = () => ({ classification: { type: 'string' }, receivedAt: { type: 'date' } })
    const w = (when: unknown) => errs([ov([{ action: 'acceptPetition', when } as never])], { fields })
    expect(w([{ field: 'classification', op: 'like' }])[0]).toMatch(/phép "like" không có/)
    expect(w([{ field: 'nope', op: 'has' }])[0]).toMatch(/trường "nope" không có trên Petition/)
    expect(w([{ field: 'classification', op: 'in' }])[0]).toMatch(/cần `values`/)
    expect(w([{ field: 'receivedAt', op: 'between' }])[0]).toMatch(/ít nhất một cận/)
    expect(w([{ field: 'classification', op: 'between', min: 1 }])[0]).toMatch(/chỉ dùng cho trường số hoặc ngày/)
    expect(w([{ preset: 'overdue' }])).toEqual([])
    expect(w([{ preset: 'overdue', field: 'receivedAt' }])).toEqual([])
    expect(w([{ preset: 'overdue', field: 'recievedAt' }])[0]).toMatch(/trường "recievedAt" \(điều kiện dựng sẵn "overdue"\) không có trên Petition/)
    expect(w([{ preset: 'requiredFieldsComplete', fields: ['classification', 'nope'] }])[0]).toMatch(/trường "nope"/)
    expect(errs([ov([{ action: 'acceptPetition', when: [{ preset: 'nope' }] }])], { presets: ['overdue'] })[0]).toMatch(/dựng sẵn "nope" không có/)
  })
  it('auto: only with a condition, only on a step nobody types into', () => {
    expect(errs([ov([{ action: 'flagOverdue', auto: true }])])[0]).toMatch(/phải có `when`/)
    expect(errs([ov([{ action: 'classifyPetition', auto: true, when: [{ preset: 'x' }] }])])[0]).toMatch(/cần người nhập classification/)
    expect(errs([ov([{ action: 'flagOverdue', auto: true, when: [{ preset: 'overdue' }] }])])).toEqual([])
    // `message` on a self-running step: nothing is gated, so nothing to explain.
    expect(errs([ov([{ action: 'flagOverdue', auto: true, when: [{ preset: 'overdue' }], message: 'x' }])])[0]).toMatch(/không dùng `message`/)
  })
  it('the catalogue: a step with no entry is not configurable; every change must be listed', () => {
    const policy = (_p: Process, t: Transition): StepPolicy | undefined =>
      t.action === 'transferPetition' ? { enable: true } : t.action === 'acceptPetition' ? { roles: ['chief'], fields: ['classification'] } : undefined
    const e = (steps: ProcessOverlay['steps']) => errs([ov(steps)], { policy })
    expect(e([{ action: 'transferPetition', enabled: false }])).toEqual([])
    expect(e([{ action: 'closePetition', enabled: false }])[0]).toMatch(/không nằm trong danh mục/)
    expect(e([{ action: 'acceptPetition', enabled: false }])[0]).toMatch(/không cho bật\/tắt/)
    expect(e([{ action: 'acceptPetition', role: 'handler' }])[0]).toMatch(/không cho giao cho vai handler/)
    expect(e([{ action: 'acceptPetition', when: [{ field: 'receivedAt', op: 'has' }] }])[0]).toMatch(/không thuộc danh sách trường/)
    expect(e([{ action: 'acceptPetition', from: ['RECEIVED'] }])[0]).toMatch(/không cho đặt chặng đi RECEIVED/)
  })
  it('a state left with no way out is an error; records waiting are named', () => {
    const d = validateOverlays([petition], [ov([{ action: 'closePetition', enabled: false }])], { waiting: (_e, s) => (s === 'ACCEPTED' ? 4 : 0) })
    expect(d.filter((x) => x.level === 'error').map((x) => x.message)).toEqual([
      'Chặng "ACCEPTED" thành ngõ cụt — không còn bước nào đưa hồ sơ ra khỏi chặng này (đang có 4 hồ sơ đứng ở đó)',
      'Chặng "TRANSFERRED" thành ngõ cụt — không còn bước nào đưa hồ sơ ra khỏi chặng này',
    ])
  })
  it('switching off a step with records waiting warns; an unreachable state warns', () => {
    const d = validateOverlays([petition], [ov([{ action: 'transferPetition', enabled: false }])], { waiting: (_e, s) => (s === 'CLASSIFIED' ? 2 : 0) })
    expect(d.map((x) => `${x.level}: ${x.message}`)).toEqual([
      'warning: Tắt bước "transferPetition" trong khi có 2 hồ sơ đang đứng ở chặng bước này nhận (CLASSIFIED)',
      'warning: Chặng "TRANSFERRED" không còn tới được từ lúc tạo hồ sơ',
    ])
  })
})

describe('diff and hash', () => {
  it('diff lists each key that changed, both ways', () => {
    const a = [ov([{ action: 'transferPetition', enabled: false }, { action: 'acceptPetition', role: 'handler' }])]
    const b = [ov([{ action: 'acceptPetition', role: 'chief', label: 'Thụ lý đơn' }])]
    expect(diffOverlays(a, b)).toEqual([
      { process: 'petition', action: 'acceptPetition', key: 'label', before: undefined, after: 'Thụ lý đơn' },
      { process: 'petition', action: 'acceptPetition', key: 'role', before: 'handler', after: 'chief' },
      { process: 'petition', action: 'transferPetition', key: 'enabled', before: false, after: undefined },
    ])
    expect(diffOverlays(a, a)).toEqual([])
  })
  it('hash does not depend on file order, and changes with any byte', () => {
    const f = [{ file: 'a.yaml', text: 'x' }, { file: 'b.yaml', text: 'y' }]
    expect(overlayHash(f)).toBe(overlayHash([...f].reverse()))
    expect(overlayHash(f)).not.toBe(overlayHash([{ file: 'a.yaml', text: 'x ' }, f[1]!]))
  })
  it('parse keeps the file name and tolerates an empty file', () => {
    expect(parseOverlay('', 'x.yaml')).toEqual({ process: '', steps: [], sourceFile: 'x.yaml' })
  })
})

describe('checkTransition with a configured condition', () => {
  const [p] = applyOverlays([petition], [ov([{ action: 'acceptPetition', when: [{ field: 'classification', op: 'in', values: ['accept'] }] }])])
  const t = step(p!, 'acceptPetition')
  it('holds the step back, "not yet", naming the field', () => {
    expect(checkTransition(t, { id: 'x', data: { classification: 'reject' } })).toEqual({
      ready: false, notReady: 'Chưa đủ điều kiện: «classification» phải là một trong: accept', notReadyKind: 'waiting', code: 'CONDITION_UNMET', property: 'classification',
    })
    expect(checkTransition(t, { id: 'x', data: { classification: 'accept' } }).ready).toBe(true)
  })
  it('a permanent refusal from the domain still outranks it', () => {
    const na = () => ({ ready: false, notReady: 'không áp dụng', notReadyKind: 'n/a' as const, code: 'NA' })
    expect(checkTransition(t, { id: 'x', data: {} }, {}, [na]).code).toBe('NA')
  })
})

// ── the runner, reading real files off disk ─────────────────────────────────

function harness(overlayYaml: Record<string, string>, over: Partial<Hooks> = {}, record: Record_ | null = null) {
  const decl = mkdtempSync(join(tmpdir(), 'bw-ov-decl-'))
  writeFileSync(join(decl, 'petition.yaml'), JSON.stringify(petition), 'utf8')
  const conf = mkdtempSync(join(tmpdir(), 'bw-ov-conf-'))
  for (const [name, text] of Object.entries(overlayYaml)) writeFileSync(join(conf, name), text, 'utf8')
  let current = record
  const applyAction = vi.fn(async (action: string, ..._rest: unknown[]) => {
    const to = petition.transitions!.find((t) => t.action === action)?.to
    if (current && to) current = { ...current, data: { ...current.data, status: to } }
    return [{ aggregate: current?.id ?? 'p1' }]
  })
  const hooks: Hooks = {
    declarationDirs: () => [decl],
    overlayDirs: () => [conf],
    provenance: () => ({}),
    civilDate: () => '2026-12-01',
    defaultTargetParam: 'petitionId',
    ...over,
  }
  const wf = createBusinessWorkflow(hooks)
  const session = {
    actor: 'a', roles: ['CLERK', 'HANDLER', 'CHIEF'], ctx: {},
    ontology: { get: async () => current, neighbors: async () => [], applyAction },
  } as unknown as Session
  return { wf, session, applyAction, now: () => current }
}

describe('the runner with a configuration directory', () => {
  const classified = (): Record_ => ({ id: 'p1', entityType: 'Petition', data: { status: 'CLASSIFIED', classification: 'accept' } })

  it('no files = exactly the declarations, and no version', () => {
    const { wf } = harness({})
    expect(wf.loadProcesses()[0]).toEqual(petition)
    expect(wf.configVersion()).toBeNull()
  })

  it('a switched-off step is not offered and is refused if called', async () => {
    const { wf, session } = harness({ 'petition.yaml': 'process: petition\nsteps:\n  - { action: transferPetition, enabled: false }\n' }, {}, classified())
    expect(wf.availableActions(session, classified(), 'Petition').map((o) => o.action)).toEqual(['acceptPetition'])
    await expect(wf.applyTransition(session, 'transferPetition', { petitionId: 'p1' })).rejects.toMatchObject({ code: 'STEP_DISABLED' })
    expect(wf.configVersion()?.files).toEqual(['petition.yaml'])
    expect(wf.baseProcesses()[0]).toEqual(petition)
  })

  it('a configured condition holds both the button and the write', async () => {
    const yaml = 'process: petition\nsteps:\n  - action: acceptPetition\n    when: [{ field: classification, op: in, values: [accept] }]\n    message: Chỉ thụ lý đơn đã phân loại tiếp nhận\n'
    const rec: Record_ = { id: 'p1', entityType: 'Petition', data: { status: 'CLASSIFIED', classification: 'other' } }
    const { wf, session } = harness({ 'petition.yaml': yaml }, {}, rec)
    const offer = wf.availableActions(session, rec, 'Petition').find((o) => o.action === 'acceptPetition')!
    expect([offer.ready, offer.notReady]).toEqual([false, 'Chỉ thụ lý đơn đã phân loại tiếp nhận'])
    await expect(wf.applyTransition(session, 'acceptPetition', { petitionId: 'p1' })).rejects.toMatchObject({ code: 'CONDITION_UNMET' })
  })

  it('a role handed over by configuration is the one checked', async () => {
    const { wf, session } = harness({ 'petition.yaml': 'process: petition\nsteps:\n  - { action: acceptPetition, role: handler }\n' }, {}, classified())
    await expect(wf.applyTransition({ ...session, roles: ['CHIEF'] }, 'acceptPetition', { petitionId: 'p1' })).rejects.toMatchObject({ code: 'ROLE_DENIED', needs: 'HANDLER' })
  })

  it('a moved `to` is written after the effect, in one unit of work', async () => {
    const writeState = vi.fn(async () => {})
    const withUnitOfWork = vi.fn(async (_s: Session, fn: (u: unknown) => Promise<unknown>) => fn('UOW'))
    const { wf, session, applyAction } = harness(
      { 'petition.yaml': 'process: petition\nsteps:\n  - { action: acceptPetition, to: TRANSFERRED }\n' },
      { writeState, withUnitOfWork: withUnitOfWork as Hooks['withUnitOfWork'] }, classified())
    const r = await wf.applyTransition(session, 'acceptPetition', { petitionId: 'p1' })
    expect(r.to).toBe('TRANSFERRED')
    expect(applyAction.mock.calls[0]?.[4]).toBe('UOW')
    expect(writeState).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1', state: 'TRANSFERRED', uow: 'UOW' }))
  })

  it('every written step is stamped with the configuration in force, in the step\'s unit of work', async () => {
    const stampStep = vi.fn(async () => {})
    const withUnitOfWork = vi.fn(async (_s: Session, fn: (u: unknown) => Promise<unknown>) => fn('UOW'))
    const { wf, session, applyAction } = harness(
      { 'petition.yaml': 'process: petition\nsteps:\n  - { action: transferPetition, enabled: false }\n' },
      { stampStep, withUnitOfWork: withUnitOfWork as Hooks['withUnitOfWork'] }, classified())
    await wf.applyTransition(session, 'acceptPetition', { petitionId: 'p1' })
    expect(applyAction.mock.calls[0]?.[4]).toBe('UOW')
    expect(stampStep).toHaveBeenCalledWith(expect.objectContaining({
      id: 'p1', uow: 'UOW', config: expect.objectContaining({ files: ['petition.yaml'] }),
    }))
  })

  it('with no configuration the stamp says so (`config: null`); a refused step is not stamped', async () => {
    const stampStep = vi.fn(async () => {})
    const { wf, session } = harness({}, { stampStep }, classified())
    await wf.applyTransition(session, 'acceptPetition', { petitionId: 'p1' })
    expect(stampStep).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1', config: null }))
    stampStep.mockClear()
    await expect(wf.applyTransition({ ...session, roles: [] }, 'acceptPetition', { petitionId: 'p1' })).rejects.toBeTruthy()
    expect(stampStep).not.toHaveBeenCalled()
  })

  it('a moved `to` without writeState refuses to load', () => {
    const { wf } = harness({ 'petition.yaml': 'process: petition\nsteps:\n  - { action: acceptPetition, to: TRANSFERRED }\n' })
    expect(() => wf.loadProcesses()).toThrow(/chưa nối `writeState`/)
  })

  it('an invalid file refuses to load, naming file, step and key', () => {
    const { wf } = harness({ 'petition.yaml': 'process: petition\nsteps:\n  - { action: acceptPetition, role: king }\n' })
    expect(() => wf.loadProcesses()).toThrow(/petition.yaml › petition › acceptPetition › role: Vai "king" không có/)
  })

  it('a self-running step runs once its condition holds — after a step, and on the clock', async () => {
    const yaml = 'process: petition\nsteps:\n  - action: flagOverdue\n    auto: true\n    when: [{ preset: overdue }]\n'
    let overdue = false
    const rec: Record_ = { id: 'p1', entityType: 'Petition', data: { status: 'CLASSIFIED' } }
    const { wf, session, applyAction } = harness({ 'petition.yaml': yaml }, { conditionPresets: { overdue: () => overdue } }, rec)
    const r1 = await wf.applyTransition(session, 'acceptPetition', { petitionId: 'p1' })
    expect(r1.followUps).toBeUndefined()
    overdue = true
    const swept = await wf.sweepReadySteps(session, 'Petition', [{ id: 'p1', data: {} }])
    expect(swept).toEqual([{ id: 'p1', steps: [{ action: 'flagOverdue', label: 'Đánh dấu quá hạn', because: 'đủ điều kiện cấu hình', ok: true, id: 'p1' }] }])
    expect(applyAction.mock.calls.map((c) => c[0])).toEqual(['acceptPetition', 'flagOverdue'])
  })

  it('a self-running step stays open to people when its condition is false — `when` is when to run by itself, not a gate', async () => {
    const yaml = 'process: petition\nsteps:\n  - action: flagOverdue\n    auto: true\n    when: [{ preset: overdue }]\n'
    const rec: Record_ = { id: 'p1', entityType: 'Petition', data: { status: 'ACCEPTED' } }
    const { wf, session, applyAction } = harness({ 'petition.yaml': yaml }, { conditionPresets: { overdue: () => false } }, rec)
    expect(await wf.sweepReadySteps(session, 'Petition', [{ id: 'p1', data: {} }])).toEqual([])
    await wf.applyTransition(session, 'flagOverdue', { petitionId: 'p1' })
    expect(applyAction.mock.calls.map((c) => c[0])).toEqual(['flagOverdue'])
  })
})
