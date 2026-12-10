import type { SpecialistKey } from "../specialist-identity"

/** Merchant-visible text: always both languages (owner rule: bilingual en/ar for every merchant-visible text). */
export type L10n = { en: string; ar: string }

/**
 * Merchant parameters, limited to the types the app renders natively (living-workforce-core.md §6.1.1). Durations are
 * in hours here (the app shows hours); `time_of_day` is "HH:MM" in the business's time zone.
 */
export type ParamSpec = { label: L10n; help: L10n } & (
  | { type: "integer"; min: number; max: number; default: number }
  | { type: "hours"; min: number; max: number; default: number }
  | { type: "percentage"; min: number; max: number; default: number }
  | { type: "boolean"; default: boolean }
  | { type: "time_of_day"; default: string }
  | { type: "enum"; options: { value: string; label: L10n }[]; default: string }
)
export type Params = Record<string, number | boolean | string>

export type Recipients = "managers_and_owners" | "owners"
export type Severity = "info" | "warning" | "critical"

/** A subject currently in the watched condition (computed deterministically from Core data on every evaluation). */
export type Breach = {
  /** Unique per business across ALL specialists while open: e.g. "order_unpaid:order_123". */
  subject_key: string
  subject_type: string
  subject_id: string
  severity: Severity
  /** Facts for people (order number, amounts, product names), never customer personal data. */
  data: Record<string, unknown>
  /** Escalation deadlines, ascending by level. Each level fires at most once per episode. */
  escalations?: { level: number; at: Date; to: Recipients }[]
}

export type Notice = {
  title: L10n; body: L10n; severity: Severity; requires_action?: boolean
  /** Presentation metadata for the apps (structured advice, related specialist, navigation target); merged into the notification data. */
  data?: Record<string, unknown>
}
/** A recommendation the specialist records for the business (memory.recommendations.propose); people accept or decline it. */
export type RecSpec = { category: "pricing" | "merchandising" | "marketing" | "website" | "operations" | "customers" | "other"; title: L10n; body: L10n; proposed_action?: { capability: string; input: Record<string, unknown>; note?: string }; evidence: { source: string; summary: string }[] }
export type TaskSpec = { title: L10n; detail: L10n; priority: "low" | "normal" | "high" | "urgent"; due_at?: Date | null }

/** What a monitor skill reports after one evaluation. */
export type Evaluation = { breaches: Breach[]; decision: Record<string, unknown>; /** Earliest future deadline worth an extra evaluation. */ next_check_at?: Date | null }

export type SkillDef = {
  key: string
  version: string
  specialist: SpecialistKey
  kind: "monitor" | "scheduled"
  title: L10n
  description: L10n
  /** When it runs, in plain words for the app. */
  triggers_text: L10n
  /** Catalogue skills this one delivers (consolidated duplicates, status file ids). */
  covers: string[]
  params: Record<string, ParamSpec>
  /**
   * Least privilege: the only capabilities this skill may call, through the normal pipeline, as its specialist's
   * system actor. The actor's scopes are derived from exactly these. Sensitive capabilities are never listed:
   * a skill can only prepare approvals or tasks for people.
   */
  capabilities: string[]
  /** Medusa / Sedra events that wake it (evaluated at once, coalesced per business). */
  events: string[]
  schedule: { every_minutes: number } | { daily_at_param: string }
  max_attempts?: number
  /** Monitors: evaluate the current breaches. */
  evaluate?: (ctx: any) => Promise<Evaluation>
  /** Monitors: what people are told when episodes open, escalate or resolve (null: tell nobody). */
  notice?: (ctx: any, kind: "opened" | "escalated" | "resolved", episodes: any[], level?: number) => Notice | null
  /** Monitors: the person's task created for each opened episode (null: no task). */
  task?: (ctx: any, episode: any) => TaskSpec | null
  /** Monitors: a recommendation recorded for each opened episode (null: none). The skill must declare memory.recommendations.propose. */
  recommend?: (ctx: any, episode: any) => RecSpec | null
  /** Who hears about newly opened episodes. Escalations name their own recipients. */
  notify?: Recipients
  /** Scheduled skills: one execution per schedule slot. */
  run?: (ctx: any) => Promise<{ decision: Record<string, unknown> }>
}
