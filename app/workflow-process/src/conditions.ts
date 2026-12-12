// Transition conditions an administrator writes in a configuration file — `when:` on a step.
//
// A condition is an AND of simple conditions. Each simple condition looks at ONE field of the record
// with one of four comparisons, or names a preset the domain supplies:
//
//   { field: classification, op: in,      values: [accept, forward] }
//   { field: receivedAt,     op: between, min: "2026-01-01" }          // either bound may be left out
//   { field: decisionNumber, op: has }
//   { field: closedAt,       op: empty }
//   { preset: overdue }                                                 // the domain decides what it means
//
// ⭐ WHY SO SMALL. This is the language a person who is not a developer edits, and validates before it
//    goes live. Every comparison added here is one more thing that file can say and the validator has to
//    understand. Anything richer is logic, and logic is code — the boundary the configuration contract
//    draws on purpose: configuration selects, orders and parameterises steps that already exist; it never
//    writes new behaviour.
//
// ⚠️ `has` IS NOT `requiresFact`. The fact gates judge truthiness, so 0 and '' count as "not done" —
//    right for a timestamp, wrong for a count or an amount someone typed as 0. A condition on a field is
//    about whether the field holds a value: 0 holds a value, '' and [] do not.

/** The four comparisons. Adding one is a change to the configuration contract, not to a file. */
export const CONDITION_OPS = ['has', 'empty', 'in', 'between'] as const
export type ConditionOp = typeof CONDITION_OPS[number]

export interface FieldCondition {
  field: string
  op: ConditionOp
  /** `in` only. Compared as text, so a number written as 3 matches a stored "3". */
  values?: unknown[]
  /** `between` only — inclusive. Numbers compare as numbers; anything else as text (ISO dates sort as text). */
  min?: unknown
  max?: unknown
}

export interface PresetCondition {
  preset: string
  /** Free parameters for the preset — the domain that defines it reads them. */
  [key: string]: unknown
}

export type Condition = FieldCondition | PresetCondition

/**
 * A preset the domain supplies: "every level has given its opinion", "overdue", "required fields
 * complete". The engine knows only the name; what the words mean for a record is the domain's call.
 */
export type ConditionPreset = (input: {
  record: { id: string; data: Record<string, unknown> } | null | undefined
  spec: PresetCondition
  facts: Record<string, unknown>
  /** The step being guarded (its `action`) — a preset whose meaning depends on where in the process it stands
   *  ("the fields the steps before this one asked for") reads it; most ignore it. */
  step?: string
}) => boolean

export type ConditionPresets = Record<string, ConditionPreset>

export const isPreset = (c: Condition): c is PresetCondition =>
  typeof (c as PresetCondition).preset === 'string'

const hasValue = (v: unknown): boolean =>
  v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0)

const asNumber = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return null
}

/** Compare `a` with `b`: numbers as numbers when both are numbers, otherwise as text. */
function compare(a: unknown, b: unknown): number {
  const x = asNumber(a)
  const y = asNumber(b)
  if (x !== null && y !== null) return x === y ? 0 : x < y ? -1 : 1
  return String(a).localeCompare(String(b))
}

/** One simple condition against one record. A preset the domain did not supply never holds. */
export function conditionHolds(
  c: Condition,
  record: { id: string; data: Record<string, unknown> } | null | undefined,
  presets: ConditionPresets = {},
  facts: Record<string, unknown> = {},
  step?: string,
): boolean {
  if (isPreset(c)) {
    const fn = Object.prototype.hasOwnProperty.call(presets, c.preset) ? presets[c.preset] : undefined
    return fn ? fn({ record, spec: c, facts, ...(step !== undefined ? { step } : {}) }) === true : false
  }
  const data = record?.data ?? {}
  const v = Object.prototype.hasOwnProperty.call(data, c.field) ? data[c.field] : undefined
  switch (c.op) {
    case 'has': return hasValue(v)
    case 'empty': return !hasValue(v)
    case 'in': {
      if (!hasValue(v)) return false
      const allowed = new Set((c.values ?? []).map(String))
      return Array.isArray(v) ? v.some((x) => allowed.has(String(x))) : allowed.has(String(v))
    }
    case 'between': {
      if (!hasValue(v)) return false
      if (hasValue(c.min) && compare(v, c.min) < 0) return false
      if (hasValue(c.max) && compare(v, c.max) > 0) return false
      return true
    }
    default: return false
  }
}

/** Vietnamese, for the officer looking at a button that will not press. */
export function describeCondition(c: Condition, label: (field: string) => string = (f) => f): string {
  if (isPreset(c)) return `điều kiện «${c.preset}»`
  const f = `«${label(c.field)}»`
  switch (c.op) {
    case 'has': return `${f} phải có giá trị`
    case 'empty': return `${f} phải để trống`
    case 'in': return `${f} phải là một trong: ${(c.values ?? []).map(String).join(', ')}`
    case 'between': {
      const lo = hasValue(c.min) ? `từ ${String(c.min)}` : ''
      const hi = hasValue(c.max) ? `đến ${String(c.max)}` : ''
      return `${f} phải nằm trong khoảng ${[lo, hi].filter(Boolean).join(' ')}`.trim()
    }
    default: return f
  }
}

/** The first condition that does not hold, or null when all do — AND, in declared order. */
export function firstUnmet(
  when: readonly Condition[] | undefined,
  record: { id: string; data: Record<string, unknown> } | null | undefined,
  presets: ConditionPresets = {},
  facts: Record<string, unknown> = {},
  step?: string,
): Condition | null {
  for (const c of when ?? []) if (!conditionHolds(c, record, presets, facts, step)) return c
  return null
}
