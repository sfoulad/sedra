import { partsIn, zonedToUtc, isValidTimeZone, localDate, addDays } from "./booking/time"
import { FouladError } from "./errors"
import { SPECIALIST_DEFAULTS, SPECIALIST_KEYS as SHARED_KEYS, type SpecialistKey } from "./specialist-identity"

/**
 * Living Office contracts (docs/living-office-contracts.md), implemented on Core's existing assignment storage
 * (memory.assignments, foulad_business_assignment) and continuity log (foulad_business_activity). One model: no
 * parallel assignment or agent table. Specialists are a view over Core records; personalisation is stored in the
 * workspace settings.
 */

/* ------------------------------------------------------------------ specialists */

export type { SpecialistKey } from "./specialist-identity"
export type Specialist = {
  key: SpecialistKey
  role: { en: string; ar: string }
  /** Default personal name (personalisation can change it): from specialist-identity.ts. */
  name: { en: string; ar: string }
  /** Assignment kinds this specialist usually carries out. */
  kinds: string[]
  /** Dashboard attention item kinds (GET /sedra/app/businesses/{t}/dashboard) shown as this specialist's pending work. */
  attention_kinds: string[]
  /** Notification `data.type` values sent on this specialist's behalf (approvals: by capability, specialistForCapability). */
  notification_types: string[]
}

/**
 * Living Office behaviour per specialist (Sedra-Apple, 2026-11-30). Keys, personal names and role titles come from
 * the shared identity defaults (specialist-identity.ts, PR #48); only office behaviour is defined here.
 */
const BEHAVIOUR: Record<SpecialistKey, Pick<Specialist, "kinds" | "attention_kinds" | "notification_types">> = {
  manager: { kinds: ["briefing", "review"], attention_kinds: ["domain_issue", "subscription_issue", "marketplace_application"], notification_types: ["business_review", "application", "onboarding"] },
  sales: { kinds: ["general", "fulfilment"], attention_kinds: ["unfulfilled_orders", "upcoming_bookings"], notification_types: ["order", "booking", "customer_request"] },
  finance: { kinds: ["report"], attention_kinds: ["awaiting_offline_payment", "pending_payments"], notification_types: ["accounting_setup"] },
  inventory: { kinds: ["general"], attention_kinds: ["out_of_stock", "low_stock"], notification_types: [] },
  marketing: { kinds: ["general", "report"], attention_kinds: [], notification_types: [] },
  support: { kinds: ["general"], attention_kinds: [], notification_types: ["customer_request"] },
}
export const SPECIALISTS: Specialist[] = SPECIALIST_DEFAULTS.map((d) => ({ key: d.key, role: d.role, name: d.default_name, ...BEHAVIOUR[d.key] }))
export const SPECIALIST_KEYS = SHARED_KEYS
export const KINDS = ["general", "report", "fulfilment", "briefing", "review"] as const

/**
 * Approval routing by capability (Sedra-Apple, 2026-11-30): refunds and payments -> finance; price, catalog and
 * inventory -> inventory; website publishing and promotions -> marketing; orders and bookings -> sales; customers and
 * support -> support; everything else -> manager. Order matters (orders.refund is a refund).
 */
export function specialistForCapability(capability: string | null | undefined): SpecialistKey {
  const c = String(capability ?? "")
  // Approving a Sedra AI run above the cost threshold is a spending decision (owner NA5): finance.
  if (c === "office.ai_run.start") return "finance"
  if (/refund|^payments\.|^finance\.|\.payment\./.test(c)) return "finance"
  if (/^catalog\.|^inventory\.|price/.test(c)) return "inventory"
  if (/^website\.|^promotions\.|^campaigns\.|^calendar\./.test(c)) return "marketing"
  if (/^orders\.|^bookings\./.test(c)) return "sales"
  if (/^customers\.|^support\./.test(c)) return "support"
  return "manager"
}

/** Specialist for a notification (sent as `data.specialist` where known). */
export function specialistForNotification(data: Record<string, any> | undefined | null): SpecialistKey | null {
  if (!data?.type) return null
  if (data.type === "approval") return data.capability ? specialistForCapability(data.capability) : "manager"
  // Customer requests are assigned by kind: cancellation -> sales, return/refund -> support.
  if (data.type === "customer_request") return data.kind === "cancel" ? "sales" : "support"
  return SPECIALISTS.find((s) => s.notification_types.includes(data.type))?.key ?? null
}

/** Collaborators: keys of enabled specialists only; unknown keys are dropped (Sedra-Apple, 2026-11-30). */
export const validCollaborators = (keys: unknown): SpecialistKey[] =>
  Array.isArray(keys) ? [...new Set(keys.filter((k): k is SpecialistKey => typeof k === "string" && (SPECIALIST_KEYS as string[]).includes(k)))].slice(0, 5) : []

/** Personalisation options: the shared fixed lists (specialist-identity.ts). */
export { PERSONALISATION } from "./specialist-identity"

/* ------------------------------------------------------------------ lifecycle */

export const LIFECYCLE = ["queued", "started", "in_progress", "waiting_approval", "blocked", "failed", "completed", "cancelled"] as const
export type Lifecycle = (typeof LIFECYCLE)[number]
/**
 * App-facing state, exactly Sedra-Apple's strings (confirmed 2026-11-30): the stored lifecycle, or one of the
 * execution conditions Core derives (stalled, disconnected, long_running). Core is the source of truth for them.
 */
export type OfficeState = Lifecycle | "stalled" | "disconnected" | "long_running"
export const APP_STATES = ["queued", "started", "in_progress", "waiting_approval", "blocked", "failed", "completed", "stalled", "disconnected", "long_running", "cancelled"] as const
export type Status = "todo" | "in_progress" | "blocked" | "done" | "cancelled"
export type ExecutionMode = "person" | "external_assistant" | "sedra_ai" | "workflow"

/** Compatible summary kept in `status` for existing clients (memory.assignments.*, the brief). */
export const STATUS_OF: Record<Lifecycle, Status> = {
  queued: "todo", started: "in_progress", in_progress: "in_progress", waiting_approval: "blocked", blocked: "blocked", failed: "blocked", completed: "done", cancelled: "cancelled",
}

/** Lifecycle of a row written through the legacy status only (rows before the Living Office, or memory.assignments.save). */
export function lifecycleOf(a: { lifecycle?: string | null; status?: string | null }): Lifecycle {
  if (a.lifecycle && (LIFECYCLE as readonly string[]).includes(a.lifecycle) && STATUS_OF[a.lifecycle as Lifecycle] === a.status) return a.lifecycle as Lifecycle
  return ({ todo: "queued", in_progress: "in_progress", blocked: "blocked", done: "completed", cancelled: "cancelled" } as Record<string, Lifecycle>)[a.status ?? "todo"] ?? "queued"
}

/** Lifecycle events an executor reports (office.assignment.report). `heartbeat` is liveness only (no feed event). */
export const REPORT_EVENTS = ["started", "heartbeat", "progress", "waiting_approval", "blocked", "failed", "completed"] as const
export type ReportEvent = (typeof REPORT_EVENTS)[number]
/** Closed for good. `failed` is terminal for the executor too, but stays open for a person to retry or cancel. */
const TERMINAL: Lifecycle[] = ["completed", "cancelled"]
const RUNNING: Lifecycle[] = ["started", "in_progress"]
/**
 * Allowed report transitions: from -> events. No automatic retries: a failed assignment moves again only through
 * office.assignments.retry (a person), which puts it back to queued.
 */
const MOVES: Record<Lifecycle, ReportEvent[]> = {
  queued: ["started", "waiting_approval", "blocked", "failed", "completed"],
  started: ["heartbeat", "progress", "waiting_approval", "blocked", "failed", "completed"],
  in_progress: ["heartbeat", "progress", "waiting_approval", "blocked", "failed", "completed"],
  waiting_approval: ["started", "progress", "blocked", "failed", "completed"],
  blocked: ["started", "progress", "waiting_approval", "failed", "completed"],
  failed: [],
  completed: [],
  cancelled: [],
}
export function nextLifecycle(from: Lifecycle, ev: ReportEvent): Lifecycle {
  if (!MOVES[from].includes(ev)) throw new FouladError("conflict", `A ${from} assignment cannot report ${ev}`, { reason: from === "failed" ? "retry_requires_person" : "invalid_transition", current_lifecycle: from })
  return ev === "progress" || ev === "heartbeat" ? (from === "started" && ev === "heartbeat" ? "started" : "in_progress") : (ev as Lifecycle)
}
export const isTerminal = (l: Lifecycle) => TERMINAL.includes(l)
export const isRunning = (l: Lifecycle) => RUNNING.includes(l)

/* ------------------------------------------------------------------ heartbeat and execution conditions */

/**
 * Heartbeat timeout (owner, 2026-11-30): default 5 minutes, configurable with SEDRA_OFFICE_HEARTBEAT_TIMEOUT_MIN
 * (1-60). Worker leases (Sedra AI, workflows) last LEASE_FACTOR timeouts and are renewed by each heartbeat.
 */
export const HEARTBEAT_INTERVAL_S = 60
export const DEFAULT_HEARTBEAT_TIMEOUT_MIN = 5
export const LEASE_FACTOR = 3
export function heartbeatTimeoutMs(env: Record<string, string | undefined> = process.env) {
  const n = Number(env.SEDRA_OFFICE_HEARTBEAT_TIMEOUT_MIN)
  return (Number.isInteger(n) && n >= 1 && n <= 60 ? n : DEFAULT_HEARTBEAT_TIMEOUT_MIN) * 60_000
}

export function executionModeOf(a: { execution_mode?: string | null; executor?: string | null }): ExecutionMode {
  if (a.execution_mode && ["person", "external_assistant", "sedra_ai", "workflow"].includes(a.execution_mode)) return a.execution_mode as ExecutionMode
  return a.executor === "assistant" ? "external_assistant" : a.executor === "scheduled" ? "workflow" : "person"
}
export const leased = (m: ExecutionMode) => m === "sedra_ai" || m === "workflow"

/**
 * Execution condition of a running assignment (lifecycle started or in_progress), checked in this order:
 * 1. disconnected: positive evidence the executor is gone. External assistant: its AI connection is revoked,
 *    disabled or no longer on the business (`connectionLost`). Sedra AI / workflow: the worker lease expired
 *    (no heartbeat for LEASE_FACTOR x timeout), or the worker released it on shutdown (lease_expires_at = now).
 * 2. stalled: no heartbeat or report within the heartbeat timeout, without evidence of loss.
 * 3. long_running: heartbeats still arrive, but the time since `started` exceeds the expected duration the executor
 *    reported with `started` (expected_duration_s). Without it there is no long_running.
 * People never get a condition (their tasks become overdue instead). Waiting, blocked, failed and finished
 * assignments are not running and get none.
 */
export type Condition = "stalled" | "disconnected" | "long_running"
export function conditionOf(a: any, nowMs: number, o: { connectionLost?: boolean; timeoutMs?: number } = {}): { condition: Condition | null; since: string | null } {
  const l = lifecycleOf(a)
  const mode = executionModeOf(a)
  if (!isRunning(l) || mode === "person") return { condition: null, since: null }
  const timeout = o.timeoutMs ?? heartbeatTimeoutMs()
  const last = +new Date(a.last_report_at ?? a.updated_at ?? a.created_at)
  if (mode === "external_assistant" && o.connectionLost) return { condition: "disconnected", since: new Date(nowMs).toISOString() }
  if (leased(mode)) {
    const lease = a.lease_expires_at ? +new Date(a.lease_expires_at) : last + LEASE_FACTOR * timeout
    if (nowMs > lease) return { condition: "disconnected", since: new Date(lease).toISOString() }
  }
  if (nowMs - last > timeout) return { condition: "stalled", since: new Date(last + timeout).toISOString() }
  if (a.expected_duration_s && a.started_at) {
    const started = +new Date(a.started_at)
    const expected = a.expected_duration_s * 1000
    if (nowMs - started > expected) return { condition: "long_running", since: new Date(started + expected).toISOString() }
  }
  return { condition: null, since: null }
}

/** The state the office shows: a derived condition while running, else the stored lifecycle. */
export function officeState(a: any, nowMs: number, o: { connectionLost?: boolean; timeoutMs?: number } = {}): { state: OfficeState; state_since: string | null } {
  const c = conditionOf(a, nowMs, o)
  return c.condition ? { state: c.condition, state_since: c.since } : { state: lifecycleOf(a), state_since: null }
}

/* ------------------------------------------------------------------ schedules (recurring assignments) */

export type Schedule = { at?: string; rrule?: string; timezone: string }
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]

/**
 * Supported RFC 5545 subset: FREQ=DAILY|WEEKLY|MONTHLY; INTERVAL (1-31); BYDAY (weekly: MO..SU list); BYMONTHDAY
 * (monthly: 1-28); BYHOUR (0-23); BYMINUTE (0-59). Times are wall-clock in the schedule's IANA timezone (DST-safe).
 */
export function parseRrule(s: string) {
  const parts = Object.fromEntries(s.replace(/^RRULE:/i, "").split(";").filter(Boolean).map((p) => { const [k, v] = p.split("="); return [k.toUpperCase(), (v ?? "").toUpperCase()] }))
  const bad = (m: string) => { throw new FouladError("invalid_input", `Unsupported schedule rule: ${m}`, { reason: "invalid_schedule" }) }
  const allowed = new Set(["FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "BYHOUR", "BYMINUTE"])
  for (const k of Object.keys(parts)) if (!allowed.has(k)) bad(`${k} is not supported`)
  const freq = parts.FREQ
  if (!["DAILY", "WEEKLY", "MONTHLY"].includes(freq)) bad("FREQ must be DAILY, WEEKLY or MONTHLY")
  const int = (v: string | undefined, lo: number, hi: number, d: number) => { if (v === undefined) return d; const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) bad(`value ${v}`); return n }
  const interval = int(parts.INTERVAL, 1, 31, 1)
  const hour = int(parts.BYHOUR, 0, 23, 7)
  const minute = int(parts.BYMINUTE, 0, 59, 0)
  const byday = parts.BYDAY ? parts.BYDAY.split(",").map((d: string) => { const i = DAYS.indexOf(d); if (i < 0) bad(`BYDAY ${d}`); return i }) : null
  if (byday && freq !== "WEEKLY") bad("BYDAY is only supported with FREQ=WEEKLY")
  const monthday = parts.BYMONTHDAY !== undefined ? int(parts.BYMONTHDAY, 1, 28, 1) : null
  if (monthday !== null && freq !== "MONTHLY") bad("BYMONTHDAY is only supported with FREQ=MONTHLY")
  return { freq: freq as "DAILY" | "WEEKLY" | "MONTHLY", interval, hour, minute, byday, monthday }
}

export function validateSchedule(s: Schedule) {
  if (!isValidTimeZone(s.timezone)) throw new FouladError("invalid_input", "Unknown timezone", { reason: "invalid_schedule" })
  if (!!s.at === !!s.rrule) throw new FouladError("invalid_input", "A schedule has either `at` (once) or `rrule` (recurring)", { reason: "invalid_schedule" })
  if (s.at && isNaN(+new Date(s.at))) throw new FouladError("invalid_input", "Invalid `at` time", { reason: "invalid_schedule" })
  if (s.rrule) parseRrule(s.rrule)
}

/**
 * The first occurrence strictly after `after`. Recurrences are anchored to `anchor` (the schedule's creation) for
 * INTERVAL > 1. Returns null for a one-off schedule already past.
 */
export function nextOccurrence(s: Schedule, after: Date, anchor: Date = after): Date | null {
  if (s.at) { const t = new Date(s.at); return t > after ? t : null }
  const r = parseRrule(s.rrule!)
  const hhmm = `${String(r.hour).padStart(2, "0")}:${String(r.minute).padStart(2, "0")}`
  const anchorDay = localDate(anchor, s.timezone)
  const dayIndex = (d: string) => Math.round((+new Date(`${d}T00:00:00Z`) - +new Date(`${anchorDay}T00:00:00Z`)) / 864e5)
  let day = localDate(after, s.timezone)
  for (let i = 0; i < 800; i++, day = addDays(day, 1)) {
    const [y, m, dd] = day.split("-").map(Number)
    const wd = new Date(Date.UTC(y, m - 1, dd)).getUTCDay()
    let ok = false
    if (r.freq === "DAILY") ok = ((dayIndex(day) % r.interval) + r.interval) % r.interval === 0
    else if (r.freq === "WEEKLY") ok = (r.byday ?? [partsIn(anchor, s.timezone).weekday]).includes(wd) && ((Math.floor(dayIndex(day) / 7) % r.interval) + r.interval) % r.interval === 0
    else {
      const a = partsIn(anchor, s.timezone)
      const months = (y - a.year) * 12 + (m - a.month)
      const md = r.monthday ?? Math.min(a.day, 28)
      ok = dd === md && months >= 0 && months % r.interval === 0
    }
    if (!ok) continue
    const t = zonedToUtc(day, hhmm, s.timezone)
    if (t > after) return t
  }
  return null
}

/** Business local time and the office lighting period (morning 5-12, afternoon 12-17, evening 17-21, night). */
export function businessTime(nowMs: number, timezone: string) {
  const tz = isValidTimeZone(timezone) ? timezone : "Asia/Bahrain"
  const p = partsIn(new Date(nowMs), tz)
  const period = p.hour >= 5 && p.hour < 12 ? "morning" : p.hour >= 12 && p.hour < 17 ? "afternoon" : p.hour >= 17 && p.hour < 21 ? "evening" : "night"
  return { timezone: tz, local_date: `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`, local_time: `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`, weekday: p.weekday, period }
}

/* ------------------------------------------------------------------ views and events */

export const at = (d: any) => (d ? new Date(d).toISOString() : null)

/**
 * Feed `source` (Sedra-Apple contract): the work stream an event belongs to, exactly one of commerce_event,
 * scheduled_workflow, assistant (the merchant's own connected assistant) or sedra_ai (Sedra's native execution).
 * Who acted is in `actor` (a person, an assistant or Sedra). Returns null for records outside these streams
 * (people's own tasks, memory edits): they stay in memory.activity.list and are not office events.
 */
export type Source = "commerce_event" | "scheduled_workflow" | "assistant" | "sedra_ai"
export function streamOf(mode: ExecutionMode | null): Source | null {
  return mode === "sedra_ai" ? "sedra_ai" : mode === "external_assistant" ? "assistant" : mode === "workflow" ? "scheduled_workflow" : null
}
/** Who wrote a record, as a stream: Sedra's native execution, an external assistant, or a Core job. */
export function sourceOf(actorType: string | null | undefined, channel: string | null | undefined): Source | null {
  if (channel === "sedra_ai") return "sedra_ai"
  if (actorType === "assistant") return "assistant"
  if (actorType === "system") return "scheduled_workflow"
  return null
}
/** Feed `origin` (Sedra-Apple contract): system | ai_recommendation | assistant. Unknown values mean assistant. */
export type Origin = "system" | "ai_recommendation" | "assistant"

/** The office view of an assignment (additive to assignmentView in business-memory.ts). */
export function officeAssignmentView(a: any, nowMs: number, o: { connectionLost?: boolean } = {}) {
  const { state, state_since } = officeState(a, nowMs, o)
  const lifecycle = lifecycleOf(a)
  const mode = executionModeOf(a)
  return {
    id: a.id, version: a.version, specialist: a.specialist ?? null, title: a.title, instruction: a.detail ?? null, kind: a.kind ?? "general",
    state, state_since, lifecycle, status: a.status, progress: a.progress ?? 0,
    started_at: at(a.started_at), last_heartbeat_at: at(a.last_report_at), expected_duration_s: a.expected_duration_s ?? null, retry_count: a.retry_count ?? 0,
    blocker: ["blocked", "failed", "waiting_approval"].includes(lifecycle) ? a.blocker ?? null : null,
    execution_mode: mode, source: streamOf(mode), executor: a.executor, assignee: { type: a.assignee_type, id: a.assignee_id ?? null },
    collaborators: a.collaborators ?? [], recurring: !!a.schedule?.rrule, schedule: a.schedule ?? null, next_run_at: at(a.next_run_at), recurrence_of: a.recurrence_of ?? null,
    priority: a.priority, due_at: at(a.due_at), completed_at: at(a.completed_at), result_note: a.result_note ?? null, refs: a.refs ?? [],
    created_by: { type: a.source_type, label: a.source_label ?? null }, created_at: at(a.created_at), updated_at: at(a.updated_at),
  }
}

/** Legacy assignment activity actions mapped to lifecycle event types. */
const LEGACY_ACTION: Record<string, string> = { created: "queued", todo: "queued", in_progress: "in_progress", blocked: "blocked", done: "completed", cancelled: "cancelled" }

/**
 * A continuity-log row as an office feed event. Every event is a real record written when the change happened; the
 * feed never synthesises activity.
 */
export function officeEvent(r: any) {
  const d = r.details ?? {}
  // Event kinds use Sedra-Apple's underscore form: assignment_started, assignment_disconnected, order_placed, ...
  let type: string
  if (r.entity_type === "assignment") type = `assignment_${d.event ?? LEGACY_ACTION[r.action] ?? r.action}`
  else if (r.entity_type === "commerce") type = r.action
  else type = `${r.entity_type}_${r.action}`
  // An assignment event belongs to its assignment's stream (a person cancelling Sedra AI work is a sedra_ai event).
  const source: Source | null = r.entity_type === "commerce" ? "commerce_event" : r.entity_type === "assignment" && d.execution_mode ? streamOf(d.execution_mode) : sourceOf(r.actor_type, r.channel)
  if (!source) return null
  const origin: Origin = r.entity_type === "recommendation" && r.actor_type !== "person" ? "ai_recommendation" : r.entity_type !== "commerce" && (r.actor_type === "assistant" || r.channel === "sedra_ai") ? "assistant" : "system"
  return {
    id: r.id, at: at(r.created_at), type, entity: { type: r.entity_type, id: r.entity_id ?? null }, summary: r.summary,
    specialist: d.specialist ?? null, state: d.state ?? d.lifecycle ?? null, lifecycle: d.lifecycle ?? null, progress: d.progress ?? null, kind: d.kind ?? null,
    severity: d.severity ?? null, note: d.note ?? d.blocker ?? null, refs: d.refs ?? null,
    ...(r.entity_type === "commerce" ? { data: d.data ?? null } : {}),
    source, origin, actor: { type: r.actor_type, id: r.actor_id, label: r.actor_label ?? null },
  }
}

/** Details recorded with an assignment lifecycle event. */
export function eventDetails(a: any, event: string, extra: Record<string, unknown> = {}) {
  return { event, lifecycle: lifecycleOf(a), state: (["stalled", "disconnected", "long_running"] as string[]).includes(event) ? event : lifecycleOf(a), specialist: a.specialist ?? null, kind: a.kind ?? null, execution_mode: executionModeOf(a), progress: a.progress ?? 0, ...extra }
}
