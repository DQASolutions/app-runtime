// The configuration layer — what an administrator changes in a process WITHOUT changing code.
//
// A process declaration (`workflow/*.yaml`) is written by the developers and ships with the app. The
// configuration layer is a second, much smaller file per process, kept outside the app (its own
// directory, its own version control), that changes a few things about steps that ALREADY EXIST:
//
//   process: petition
//   steps:
//     - action: transferPetition
//       enabled: false                       # take an existing step out of the flow
//     - action: acceptPetition
//       role: handler                        # who does it — a role key the process already declares
//       when:                                # extra condition, AND of simple conditions
//         - { field: classification, op: in, values: [accept] }
//     - action: flagPetitionOverdue
//       auto: true                           # run by itself once the condition holds
//       when: [{ preset: overdue }]
//
// ⭐ WHAT IT CANNOT DO, BY DESIGN. It cannot declare a step, a state, a role or a check that is not
//    already in the declaration. A step is behaviour — a write effect someone programmed and tested —
//    and a configuration file that could conjure one would be shipping untested behaviour under the
//    name of "configuration". The validator refuses any action or state it does not find.
//
// ⭐ NO FILE = TODAY'S BEHAVIOUR. Every function here is the identity when there is no overlay. That is
//    the invariant that keeps this layer safe to ship to apps that never use it.
//
// The overlay is applied ONCE, at load, by `makeLoader` — so the runner, the offers on a screen, the
// view resolver (handed `loadProcesses()`) and the app's own readers all see the same steps. A second
// reader that merged on its own would be a second truth.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { CONDITION_OPS, isPreset, type Condition } from './conditions.js'
import type { Process, Transition } from './types.js'

/** One step's changes. Every key but `action` is optional — say only what changes. */
export interface StepOverlay {
  action: string
  enabled?: boolean
  from?: string[]
  to?: string
  /** A role KEY of the process (`roles:` map), as in the declaration's own `role:`. */
  role?: string
  /** Without `auto`: a gate — the step can't be done until it holds. With `auto: true`: when to run by itself (people may still do it by hand). */
  when?: Condition[]
  /** Run by itself, once `when` holds. Only for steps nobody has to type anything into. */
  auto?: boolean
  /** Message shown when `when` does not hold. Defaults to a sentence built from the first unmet condition. */
  message?: string
  label?: string
  deadline?: { workingDays: number }
}

export interface ProcessOverlay {
  process: string
  steps: StepOverlay[]
  /** Where it was read from — for diagnostics. */
  sourceFile?: string
}

/** The keys a configuration file may set on a step. The contract with the people who edit it. */
export const OVERLAY_STEP_KEYS: readonly string[] = [
  'action', 'enabled', 'from', 'to', 'role', 'when', 'auto', 'message', 'label', 'deadline',
]

/** What the overlay did to a transition, kept on it so readers and the audit trail can tell. */
export interface Overlaid {
  file: string
  keys: string[]
  /** The declaration's own `to`, when the overlay changed it — the runner writes the new state itself. */
  baseTo?: string | null
  baseFrom?: string[]
}

/**
 * What a domain allows to be configured on one step — its catalogue entry. A step with no entry is
 * not configurable. Every list is an allow-list: absent means "not allowed".
 */
export interface StepPolicy {
  /** May be switched off (and back on). */
  enable?: boolean
  /** States the step may be moved to start from. */
  from?: string[]
  /** States the step may be moved to end in. */
  to?: string[]
  /** Role keys it may be handed to. */
  roles?: string[]
  /** Fields a `when` may look at. */
  fields?: string[]
  /** Presets a `when` may use. */
  presets?: string[]
  /** May run by itself. */
  auto?: boolean
  /** May have its label / deadline changed. */
  label?: boolean
  deadline?: boolean
}

export interface OverlayDiagnostic {
  level: 'error' | 'warning'
  file: string
  process?: string
  action?: string
  key?: string
  message: string
}

// ── reading ────────────────────────────────────────────────────────────────

/**
 * Every `*.yaml` in the configuration directories, sorted. A missing directory is not an error — no
 * configuration is the default — but a file that does not parse is: it must never be half-applied.
 */
export function readOverlayFiles(dirs: readonly string[]): { overlays: ProcessOverlay[]; files: Array<{ file: string; text: string }> } {
  const overlays: ProcessOverlay[] = []
  const files: Array<{ file: string; text: string }> = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.yaml') && !name.endsWith('.yml')) continue
      const text = readFileSync(join(dir, name), 'utf8')
      files.push({ file: name, text })
      overlays.push(parseOverlay(text, name))
    }
  }
  return { overlays, files }
}

/** Parse one file. Shape errors are left for {@link validateOverlays}, which can say where. */
export function parseOverlay(text: string, file: string): ProcessOverlay {
  const doc = (yaml.load(text) ?? {}) as Partial<ProcessOverlay>
  return {
    ...doc,
    process: String(doc.process ?? ''),
    steps: Array.isArray(doc.steps) ? doc.steps : [],
    sourceFile: file,
  }
}

/** A stable fingerprint of a configuration — what a version row stores and an audit line names. */
export function overlayHash(files: ReadonlyArray<{ file: string; text: string }>): string {
  const h = createHash('sha256')
  for (const f of [...files].sort((a, b) => a.file.localeCompare(b.file))) h.update(`${f.file}\0${f.text}\0`)
  return h.digest('hex')
}

// ── applying ───────────────────────────────────────────────────────────────

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

/**
 * The declarations with the overlay merged in, by `action`. Returns new objects; the input is untouched.
 *
 * ⚠️ Apply only what {@link validateOverlays} accepted. This function does not re-check, on purpose:
 *    one place decides what is allowed, and a loader that quietly skipped the bad half of a file would
 *    run a configuration nobody validated.
 */
export function applyOverlays(processes: readonly Process[], overlays: readonly ProcessOverlay[]): Process[] {
  if (!overlays.length) return [...processes]
  const byProcess = new Map<string, ProcessOverlay>()
  for (const o of overlays) byProcess.set(o.process, o)
  return processes.map((p) => {
    const o = byProcess.get(p.process)
    if (!o) return p
    const steps = new Map(o.steps.map((s) => [s.action, s]))
    // A step handed to a role code the declaration never named (`ValidateOptions.roleCodes`): the code joins the
    // process's `roles` under its own name, so `roles[transition.role]` still resolves it.
    const added = o.steps.filter((s) => own(s, 'role') && typeof s.role === 'string' && s.role && !own(p.roles ?? {}, s.role)).map((s) => s.role as string)
    return {
      ...p,
      ...(added.length ? { roles: { ...p.roles, ...Object.fromEntries(added.map((r) => [r, r])) } } : {}),
      transitions: (p.transitions ?? []).map((t) => {
        const s = steps.get(t.action)
        if (!s) return t
        const keys = Object.keys(s).filter((k) => k !== 'action')
        const merged: Transition = { ...t }
        const mark: Overlaid = { file: o.sourceFile ?? '', keys }
        if (own(s, 'enabled')) merged.enabled = s.enabled !== false
        if (own(s, 'from') && s.from) { mark.baseFrom = t.from ?? []; merged.from = [...s.from] }
        if (own(s, 'to') && s.to !== undefined) { mark.baseTo = t.to ?? null; merged.to = s.to }
        if (own(s, 'role') && s.role) merged.role = s.role
        // Self-running step: `when` is when to run by itself, not a gate on the people who may still do it by hand.
        if (own(s, 'when') && s.when) {
          if (s.auto === true) merged.autoCondition = s.when
          else merged.when = s.when
        }
        if (own(s, 'auto')) merged.autoWhen = s.auto === true
        if (own(s, 'message') && s.message) merged.whenMessage = s.message
        if (own(s, 'label') && s.label) merged.label = s.label
        if (own(s, 'deadline') && s.deadline) merged.deadline = { ...(t.deadline as object | undefined), ...s.deadline }
        merged.overlaid = mark
        return merged
      }),
    }
  })
}

/** Is this step switched on? Absent means on — the declaration's own default. */
export const isEnabled = (t: Transition): boolean => t.enabled !== false

// ── validating ─────────────────────────────────────────────────────────────

export interface ValidateOptions {
  /**
   * The catalogue: what may be configured on a step. Absent = everything this layer can express is
   * allowed (for an app that has not drawn up a catalogue yet). Present and returning `undefined` for a
   * step = that step is not configurable.
   */
  policy?: (process: Process, transition: Transition) => StepPolicy | undefined
  /** The fields of an entity a condition may name, with their kind — for `between`. */
  fields?: (entity: string) => Record<string, { type?: string }> | null | undefined
  /** Presets the domain supplies. */
  presets?: readonly string[]
  /**
   * Records currently standing in each state, per entity — counted by the app from its store. Used to
   * warn that a step being switched off, or a state being left without a way out, has records waiting.
   */
  waiting?: (entity: string, state: string) => number
  /**
   * Role CODES a step of this process may be handed to besides its own `roles` keys — the domain's roles that
   * exist where the process runs. A law that moves a step to someone the declaration never named (not another of
   * its own roles) is still a configuration change, as long as that someone is a role the system already has.
   * Still subject to the catalogue (`policy.roles`). Absent = only the process's own role keys.
   */
  roleCodes?: (process: Process) => readonly string[]
}

const NUMERIC = new Set(['number', 'integer', 'money', 'decimal'])
const DATED = new Set(['date', 'datetime', 'civilDate', 'timestamp'])

/**
 * Check a configuration against the declarations it changes. Errors stop it being applied; warnings
 * are for the person applying it to read. Messages are Vietnamese and say where.
 */
export function validateOverlays(
  processes: readonly Process[],
  overlays: readonly ProcessOverlay[],
  opts: ValidateOptions = {},
): OverlayDiagnostic[] {
  const out: OverlayDiagnostic[] = []
  const seen = new Map<string, string>()
  const byName = new Map(processes.map((p) => [p.process, p]))

  for (const o of overlays) {
    const file = o.sourceFile ?? ''
    const err = (message: string, at: Partial<OverlayDiagnostic> = {}) => out.push({ level: 'error', file, process: o.process, ...at, message })
    const warn = (message: string, at: Partial<OverlayDiagnostic> = {}) => out.push({ level: 'warning', file, process: o.process, ...at, message })

    const p = byName.get(o.process)
    if (!o.process) { err('Thiếu khoá `process` — tệp phải nói nó cấu hình quy trình nào'); continue }
    if (!p) { err(`Quy trình "${o.process}" không có trong hệ — tệp cấu hình chỉ chỉnh quy trình đã lập trình sẵn`); continue }
    if (seen.has(o.process)) err(`Quy trình "${o.process}" đã được cấu hình ở tệp ${seen.get(o.process)} — mỗi quy trình một tệp`)
    seen.set(o.process, file)

    const states = new Set((p.states ?? []).map((s) => s.name))
    const knownState = (s: string) => states.size === 0 || states.has(s)
    const actions = new Set<string>()

    for (const [i, s] of o.steps.entries()) {
      const where = { action: s?.action }
      if (!s || typeof s !== 'object' || typeof s.action !== 'string' || !s.action) {
        err(`Bước thứ ${i + 1}: thiếu \`action\``); continue
      }
      if (actions.has(s.action)) err(`Bước "${s.action}" khai hai lần trong cùng tệp`, where)
      actions.add(s.action)
      const t = (p.transitions ?? []).find((x) => x.action === s.action)
      if (!t) {
        err(`Bước "${s.action}" không có trong quy trình "${o.process}" — bước chưa được lập trình, ngoài phạm vi cấu hình`, where)
        continue
      }
      for (const k of Object.keys(s)) {
        if (!OVERLAY_STEP_KEYS.includes(k)) err(`Khoá "${k}" không cấu hình được. Chỉ được: ${OVERLAY_STEP_KEYS.filter((x) => x !== 'action').join(', ')}`, { ...where, key: k })
      }

      const policy = opts.policy ? opts.policy(p, t) : undefined
      const refuse = (key: string, what: string) =>
        err(`Bước "${s.action}" không cho ${what} — ngoài danh mục thành phần cấu hình được`, { ...where, key })
      if (opts.policy && !policy) { err(`Bước "${s.action}" không nằm trong danh mục bước cấu hình được`, where); continue }

      if (own(s, 'enabled')) {
        if (typeof s.enabled !== 'boolean') err('`enabled` phải là true hoặc false', { ...where, key: 'enabled' })
        else if (policy && !policy.enable) refuse('enabled', 'bật/tắt')
        else if (s.enabled === false && opts.waiting) {
          const n = (t.from ?? []).reduce((a, st) => a + opts.waiting!(p.entity, st), 0)
          if (n > 0) warn(`Tắt bước "${s.action}" trong khi có ${n} hồ sơ đang đứng ở chặng bước này nhận (${(t.from ?? []).join(', ')})`, { ...where, key: 'enabled' })
        }
      }
      if (own(s, 'from')) {
        if (!Array.isArray(s.from) || !s.from.length || s.from.some((x) => typeof x !== 'string')) err('`from` phải là danh sách chặng, không rỗng', { ...where, key: 'from' })
        else {
          if (!(t.from ?? []).length) err(`Bước "${s.action}" tạo hồ sơ mới — không đổi được chặng đi`, { ...where, key: 'from' })
          for (const st of s.from) if (!knownState(st)) err(`Chặng "${st}" không có trong quy trình`, { ...where, key: 'from' })
          if (policy && s.from.some((st) => !(policy.from ?? []).includes(st))) refuse('from', `đặt chặng đi ${s.from.filter((st) => !(policy.from ?? []).includes(st)).join(', ')}`)
        }
      }
      if (own(s, 'to')) {
        if (typeof s.to !== 'string' || !s.to) err('`to` phải là tên một chặng', { ...where, key: 'to' })
        else {
          if (!knownState(s.to)) err(`Chặng "${s.to}" không có trong quy trình`, { ...where, key: 'to' })
          if (policy && !(policy.to ?? []).includes(s.to)) refuse('to', `đặt chặng đến ${s.to}`)
        }
      }
      if (own(s, 'role')) {
        const codes = opts.roleCodes?.(p) ?? []
        if (typeof s.role !== 'string' || !(own(p.roles ?? {}, s.role) || codes.includes(s.role))) {
          err(`Vai "${String(s.role)}" không có trong quy trình${codes.length ? ', cũng không phải vai của hệ ở cấp quy trình này chạy' : ''}. Có: ${[...Object.keys(p.roles ?? {}), ...codes].join(', ')}`, { ...where, key: 'role' })
        }
        else if (policy && !(policy.roles ?? []).includes(s.role)) refuse('role', `giao cho vai ${s.role}`)
      }
      if (own(s, 'when')) validateWhen(s, p, t, policy, opts, err)
      if (own(s, 'auto')) {
        if (typeof s.auto !== 'boolean') err('`auto` phải là true hoặc false', { ...where, key: 'auto' })
        else if (s.auto) {
          if (policy && !policy.auto) refuse('auto', 'tự chuyển')
          if (!(t.from ?? []).length) err(`Bước "${s.action}" tạo hồ sơ mới — không tự chuyển được`, { ...where, key: 'auto' })
          const target = t.params?.target
          const asked = (t.params?.required ?? []).filter((k) => k !== target)
          if (asked.length) err(`Bước "${s.action}" cần người nhập ${asked.join(', ')} — không tự chuyển được`, { ...where, key: 'auto' })
          if (!s.when?.length) err('Tự chuyển phải có `when` — hệ chỉ tự chạy khi điều kiện đúng', { ...where, key: 'auto' })
          if (own(s, 'message')) err('Bước tự chuyển không dùng `message` — `when` ở đây là điều kiện để hệ tự chạy, không chặn người bấm tay', { ...where, key: 'message' })
        }
      }
      if (own(s, 'message') && typeof s.message !== 'string') err('`message` phải là một câu', { ...where, key: 'message' })
      if (own(s, 'label')) {
        if (typeof s.label !== 'string' || !s.label.trim()) err('`label` phải là chữ, không rỗng', { ...where, key: 'label' })
        else if (policy && !policy.label) refuse('label', 'đổi nhãn')
      }
      if (own(s, 'deadline')) {
        const d = s.deadline as { workingDays?: unknown } | undefined
        if (!d || typeof d !== 'object' || !Number.isInteger(d.workingDays) || Number(d.workingDays) < 1) err('`deadline.workingDays` phải là số nguyên ≥ 1', { ...where, key: 'deadline' })
        else if (policy && !policy.deadline) refuse('deadline', 'đổi hạn xử lý')
      }
    }
  }

  // Whole-graph checks run on the merged result — only when nothing above is an error, since a broken
  // file merges into nonsense and the graph would blame the wrong thing.
  if (!out.some((d) => d.level === 'error')) out.push(...graphDiagnostics(processes, overlays, opts))
  return out
}

function validateWhen(
  s: StepOverlay, p: Process, t: Transition, policy: StepPolicy | undefined, opts: ValidateOptions,
  err: (m: string, at?: Partial<OverlayDiagnostic>) => void,
) {
  const at = { action: s.action, key: 'when' }
  if (!Array.isArray(s.when)) { err('`when` phải là danh sách điều kiện (kết bằng VÀ)', at); return }
  const fields = opts.fields?.(p.entity) ?? null
  for (const [i, c] of s.when.entries()) {
    const n = `Điều kiện ${i + 1}`
    if (!c || typeof c !== 'object') { err(`${n}: không đọc được`, at); continue }
    if (isPreset(c)) {
      if (opts.presets && !opts.presets.includes(c.preset)) err(`${n}: điều kiện dựng sẵn "${c.preset}" không có. Có: ${opts.presets.join(', ')}`, at)
      else if (policy && !(policy.presets ?? []).includes(c.preset)) err(`${n}: bước "${s.action}" không dùng được điều kiện dựng sẵn "${c.preset}" — ngoài danh mục`, at)
      // A preset that reads named fields (`field: dueDate`, `fields: [a, b]`): a misspelt name would make the condition
      // silently never hold — the same check a plain condition gets.
      const named = c as { field?: unknown; fields?: unknown }
      const refs = [
        ...(named.field !== undefined ? [named.field] : []),
        ...(Array.isArray(named.fields) ? named.fields : named.fields !== undefined ? [named.fields] : []),
      ]
      for (const r of refs) {
        if (typeof r !== 'string' || !r) err(`${n}: tên trường của điều kiện dựng sẵn "${c.preset}" phải là chữ`, at)
        else if (fields && !own(fields, r)) err(`${n}: trường "${r}" (điều kiện dựng sẵn "${c.preset}") không có trên ${p.entity}`, at)
        else if (policy && !(policy.fields ?? []).includes(r)) err(`${n}: trường "${r}" không thuộc danh sách trường dùng làm điều kiện của bước "${s.action}"`, at)
      }
      continue
    }
    const f = c as { field?: unknown; op?: unknown; values?: unknown; min?: unknown; max?: unknown }
    if (typeof f.field !== 'string' || !f.field) { err(`${n}: thiếu \`field\` (hoặc \`preset\`)`, at); continue }
    if (!CONDITION_OPS.includes(f.op as never)) { err(`${n}: phép "${String(f.op)}" không có. Chỉ: ${CONDITION_OPS.join(', ')}`, at); continue }
    if (fields && !own(fields, f.field)) { err(`${n}: trường "${f.field}" không có trên ${p.entity}`, at); continue }
    if (policy && !(policy.fields ?? []).includes(f.field)) { err(`${n}: trường "${f.field}" không thuộc danh sách trường dùng làm điều kiện của bước "${s.action}"`, at); continue }
    if (f.op === 'in' && (!Array.isArray(f.values) || !f.values.length)) err(`${n}: phép \`in\` cần \`values\` là danh sách không rỗng`, at)
    if (f.op === 'between') {
      const has = (v: unknown) => v !== undefined && v !== null && v !== ''
      if (!has(f.min) && !has(f.max)) err(`${n}: phép \`between\` cần ít nhất một cận (\`min\` hoặc \`max\`)`, at)
      const type = fields?.[f.field]?.type
      if (type && !NUMERIC.has(type) && !DATED.has(type)) err(`${n}: \`between\` chỉ dùng cho trường số hoặc ngày; "${f.field}" là ${type}`, at)
    }
    if ((f.op === 'has' || f.op === 'empty') && (f.values !== undefined || f.min !== undefined || f.max !== undefined)) err(`${n}: phép \`${String(f.op)}\` không nhận \`values\`/\`min\`/\`max\``, at)
  }
  void t
}

/**
 * The merged graph still works: every state a record can stand in has a way out it had before (unless
 * the declaration itself ended there), and every state reachable before is still reachable.
 */
function graphDiagnostics(
  processes: readonly Process[], overlays: readonly ProcessOverlay[], opts: ValidateOptions,
): OverlayDiagnostic[] {
  const out: OverlayDiagnostic[] = []
  const merged = applyOverlays(processes, overlays)
  const files = new Map(overlays.map((o) => [o.process, o.sourceFile ?? '']))
  for (const [i, after] of merged.entries()) {
    const before = processes[i]!
    if (!files.has(after.process)) continue
    const file = files.get(after.process) ?? ''
    const exits = (p: Process, on: (t: Transition) => boolean) => {
      const m = new Map<string, number>()
      for (const t of p.transitions ?? []) if (on(t)) for (const s of t.from ?? []) m.set(s, (m.get(s) ?? 0) + 1)
      return m
    }
    const leaves = (t: Transition) => isEnabled(t) && Boolean(t.to) && !(t.from ?? []).every((s) => s === t.to)
    const was = exits(before, leaves)
    const now = exits(after, leaves)
    for (const [state, n] of was) {
      if (n > 0 && !now.get(state)) {
        const waiting = opts.waiting?.(after.entity, state) ?? 0
        out.push({
          level: 'error', file, process: after.process,
          message: `Chặng "${state}" thành ngõ cụt — không còn bước nào đưa hồ sơ ra khỏi chặng này${waiting ? ` (đang có ${waiting} hồ sơ đứng ở đó)` : ''}`,
        })
      }
    }
    const reach = (p: Process) => {
      const seen = new Set<string>()
      const edges = (p.transitions ?? []).filter(isEnabled)
      const queue = edges.filter((t) => !(t.from ?? []).length && t.to).map((t) => String(t.to))
      while (queue.length) {
        const s = queue.shift()!
        if (seen.has(s)) continue
        seen.add(s)
        for (const t of edges) if ((t.from ?? []).includes(s) && t.to) queue.push(String(t.to))
      }
      return seen
    }
    const r0 = reach(before)
    const r1 = reach(after)
    for (const s of r0) {
      if (!r1.has(s)) out.push({ level: 'warning', file, process: after.process, message: `Chặng "${s}" không còn tới được từ lúc tạo hồ sơ` })
    }
  }
  return out
}

// ── comparing ──────────────────────────────────────────────────────────────

export interface OverlayChange {
  process: string
  action: string
  key: string
  before: unknown
  after: unknown
}

/** What changes going from configuration `a` to configuration `b`, key by key. */
export function diffOverlays(a: readonly ProcessOverlay[], b: readonly ProcessOverlay[]): OverlayChange[] {
  const flat = (os: readonly ProcessOverlay[]) => {
    const m = new Map<string, unknown>()
    for (const o of os) for (const s of o.steps) for (const [k, v] of Object.entries(s)) {
      if (k !== 'action') m.set(`${o.process}\0${s.action}\0${k}`, v)
    }
    return m
  }
  const x = flat(a)
  const y = flat(b)
  const out: OverlayChange[] = []
  for (const key of [...new Set([...x.keys(), ...y.keys()])].sort()) {
    const before = x.get(key)
    const after = y.get(key)
    if (JSON.stringify(before) === JSON.stringify(after)) continue
    const [process, action, k] = key.split('\0') as [string, string, string]
    out.push({ process, action, key: k, before, after })
  }
  return out
}
