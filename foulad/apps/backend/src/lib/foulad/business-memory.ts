import crypto from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { BUSINESS_MEMORY_MODULE } from "../../modules/business-memory"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { executionModeOf, lifecycleOf } from "./office"
import { rateLimit } from "./rate-limit"
import type { CapabilityContext } from "./registry"

/**
 * AI Business Partner (docs/ai-business-partner.md): shared, persistent business state that Claude, ChatGPT, Sedra's
 * own assistant and people in the Sedra app read and write through the same governed capabilities.
 *
 * Rules enforced here:
 * - Tenant isolation: every query filters on the capability's tenant; ids from another business are "not found".
 * - Minimum necessary: customer personal data (emails, phone numbers, card numbers, IBANs) is removed before storage.
 * - Provenance: every row records who wrote it (person, assistant or system), the assistant's label and the channel.
 * - Optimistic concurrency: edits name the version they read (`if_version`); a stale edit fails with `conflict` and
 *   returns the current version, so two assistants never silently overwrite each other.
 * - Size limits per business, on top of the pipeline's per-actor rate limits.
 */
export const MEMORY_LIMITS = {
  title: 160,
  body: 2000,
  context_body: 400,
  tags: 10,
  tag: 40,
  active_entries: 500,
  open_objectives: 50,
  pending_decisions: 50,
  writes_per_hour_per_business: 300,
} as const

export type SourceType = "person" | "assistant" | "system"
export type Provenance = { source_type: SourceType; source_actor_id: string; source_label: string | null; source_channel: string; source_request_id: string | null }

export const svc = (ctx: Pick<CapabilityContext, "container">) => ctx.container.resolve(BUSINESS_MEMORY_MODULE)

/* ------------------------------------------------------------------ personal data */

const RULES: Array<{ kind: string; re: RegExp; test?: (m: string) => boolean; mask: string }> = [
  { kind: "email", re: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, mask: "[email removed]" },
  { kind: "iban", re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,4})?\b/g, mask: "[bank account removed]" },
  { kind: "card", re: /(?<![\d])(?:\d[ -]?){12,18}\d(?![\d])/g, test: (m) => luhn(m.replace(/\D/g, "")), mask: "[card number removed]" },
  // International numbers (+973 3xxx xxxx) and bare runs of 8 to 15 digits (local mobiles, personal ID numbers).
  // Dates (2026-11-29) and formatted amounts (10,000,000) are not matched.
  { kind: "phone", re: /\+\d[\d -]{6,16}\d|(?<!\d|\d[.,/-])\d{8,15}(?!\d|[.,/-]\d)/g, mask: "[phone removed]" },
]

function luhn(d: string) {
  if (d.length < 13 || d.length > 19) return false
  let sum = 0
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i])
    if (i % 2) { n *= 2; if (n > 9) n -= 9 }
    sum += n
  }
  return sum % 10 === 0
}

/** Removes customer personal data from free text. Returns the cleaned text and which kinds were removed. */
export function screenPersonalData(text: string): { text: string; redactions: string[] } {
  const found = new Set<string>()
  let out = text
  for (const r of RULES) {
    out = out.replace(r.re, (m) => {
      if (r.test && !r.test(m)) return m
      found.add(r.kind)
      return r.mask
    })
  }
  return { text: out, redactions: [...found] }
}

/** Screens several fields at once; null/undefined pass through. */
export function screenFields<T extends Record<string, any>>(fields: T): { fields: T; redactions: string[] } {
  const all = new Set<string>()
  const out: any = {}
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === "string") {
      const s = screenPersonalData(v)
      s.redactions.forEach((x) => all.add(x))
      out[k] = s.text
    } else if (Array.isArray(v)) {
      out[k] = v.map((x) => {
        if (typeof x === "string") { const s = screenPersonalData(x); s.redactions.forEach((y) => all.add(y)); return s.text }
        if (x && typeof x === "object") { const s = screenFields(x); s.redactions.forEach((y) => all.add(y)); return s.fields }
        return x
      })
    } else out[k] = v
  }
  return { fields: out, redactions: [...all] }
}

/* ------------------------------------------------------------------ provenance */

// Built from a string: some transpilers mangle U+2028/U+2029 inside regex literals.
const UNSAFE_CHARS = new RegExp("[\\p{Cc}\\p{Cf}\\u2028\\u2029]", "gu")
const cleanLabel = (s?: string | null) => {
  const v = String(s ?? "").normalize("NFKC").replace(UNSAFE_CHARS, "").replace(/\s+/g, " ").trim()
  return v ? v.slice(0, 80) : null
}

/** Who is writing: a person, an assistant (AI connection, labelled with the client it connected from) or the system. */
export async function provenanceOf(ctx: CapabilityContext): Promise<Provenance> {
  const base = { source_actor_id: ctx.actor.id, source_channel: ctx.channel, source_request_id: ctx.requestId ?? null }
  if (ctx.actor.type === "user") return { ...base, source_type: "person", source_label: null }
  if (ctx.actor.type !== "api_client") return { ...base, source_type: "system", source_label: cleanLabel(ctx.actor.name) }
  let label = cleanLabel(ctx.actor.name)
  try {
    const [cl] = await ctx.container.resolve(TENANT_MODULE).listApiClients({ id: ctx.actor.id }, { take: 1 })
    label = cleanLabel(cl?.scopes?.connected?.client) ?? cleanLabel(cl?.name) ?? label
  } catch {
    /* the label is informational */
  }
  return { ...base, source_type: "assistant", source_label: label }
}

export const isPerson = (ctx: CapabilityContext) => ctx.actor.type === "user"

/** Per-business write budget for shared memory (one runaway assistant cannot flood the business's state). */
export function assertWriteBudget(tenantId: string) {
  const rl = rateLimit(`memory:${tenantId}`, MEMORY_LIMITS.writes_per_hour_per_business, 3_600_000)
  if (!rl.allowed) throw new FouladError("rate_limited", "This business's memory write limit was reached. Try again later.", { retry_after_ms: rl.retryAfterMs })
}

/* ------------------------------------------------------------------ concurrency */

const TABLES = {
  memory: "foulad_memory_entry", objective: "foulad_business_objective", decision: "foulad_business_decision", policy: "foulad_business_policy",
  plan: "foulad_business_plan", assignment: "foulad_business_assignment", recommendation: "foulad_business_recommendation",
} as const
export type EntityType = "memory" | "objective" | "decision" | "handoff" | "policy" | "plan" | "assignment" | "recommendation" | "review" | "settings" | "alert"

/**
 * Atomic compare-and-set on a row's version (and optional status). Returns the new version, or throws `conflict`
 * with the current version so the caller can re-read and merge. `bump` = false keeps the version (status change of
 * an append-only memory row being superseded).
 */
export async function claimVersion(
  ctx: CapabilityContext,
  table: keyof typeof TABLES,
  id: string,
  expected: number,
  o: { status?: string[]; set?: Record<string, string | null>; bump?: boolean } = {}
): Promise<number> {
  const pg = ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const sets = [`updated_at = now()`, ...(o.bump === false ? [] : [`version = version + 1`]), ...Object.keys(o.set ?? {}).map((k) => `"${k.replace(/[^a-z_]/g, "")}" = ?`)]
  const params: any[] = [...Object.values(o.set ?? {}), id, ctx.tenantId, expected]
  let where = `id = ? and tenant_id = ? and version = ? and deleted_at is null`
  if (o.status?.length) { where += ` and status in (${o.status.map(() => "?").join(", ")})`; params.push(...o.status) }
  const res = await pg.raw(`update "${TABLES[table]}" set ${sets.join(", ")} where ${where} returning version`, params)
  const row = res?.rows?.[0]
  if (row) return Number(row.version)
  const cur = await pg.raw(`select version, status from "${TABLES[table]}" where id = ? and tenant_id = ? and deleted_at is null`, [id, ctx.tenantId])
  const c = cur?.rows?.[0]
  if (!c) throw new FouladError("not_found", "Not found")
  throw new FouladError("conflict", "This item was changed since you read it. Read it again and re-apply your change.", { reason: "version_mismatch", current_version: Number(c.version), current_status: c.status })
}

export const isUniqueViolation = (e: any) => e?.code === "23505" || /unique|duplicate key/i.test(String(e?.message ?? ""))

/* ------------------------------------------------------------------ activity */

export async function logActivity(ctx: CapabilityContext, p: Provenance, row: { entity_type: EntityType; entity_id?: string | null; action: string; summary: string; details?: any }) {
  try {
    return await svc(ctx).createBusinessActivities({
      tenant_id: ctx.tenantId!, entity_type: row.entity_type, entity_id: row.entity_id ?? null, action: row.action, summary: row.summary.slice(0, 300), details: row.details ?? null,
      actor_type: p.source_type, actor_id: p.source_actor_id, actor_label: p.source_label, channel: p.source_channel, request_id: p.source_request_id,
    })
  } catch (e) {
    // The change itself succeeded; the narrative log is best-effort (the security audit log is written by the pipeline).
    ctx.container.resolve("logger")?.warn?.(`[business-memory] activity log failed: ${(e as Error).message}`)
    return null
  }
}

/* ------------------------------------------------------------------ views */

const at = (d: any) => (d ? new Date(d).toISOString() : null)
const sourceView = (type: string, id: string, label: string | null, channel: string, when: any) => ({ type, id, label, channel, at: at(when) })

export function entryView(e: any, o: { truncate?: number } = {}) {
  const long = o.truncate && e.body?.length > o.truncate
  return {
    id: e.id, lineage_id: e.lineage_id, version: e.version, key: e.key ?? null, kind: e.kind, topic: e.topic ?? null, title: e.title,
    body: long ? `${e.body.slice(0, o.truncate)}…` : e.body, ...(long ? { truncated: true } : {}),
    tags: e.tags ?? [], status: e.status, assurance: e.assurance ?? "unverified", confirmed_by: e.confirmed_by ?? null, refs: e.refs ?? [], expires_at: at(e.expires_at), redactions: e.redactions ?? [],
    source: sourceView(e.source_type, e.source_actor_id, e.source_label, e.source_channel, e.created_at), updated_at: at(e.updated_at),
  }
}

export function objectiveView(o: any) {
  return {
    id: o.id, version: o.version, title: o.title, description: o.description ?? null, kpi: o.kpi ?? "manual", currency_code: o.currency_code ?? null,
    period_start: at(o.period_start), period_end: at(o.period_end), metric: o.metric ?? null, unit: o.unit ?? null,
    last_measured_value: o.last_measured_value ?? null, last_measured_at: at(o.last_measured_at),
    baseline_value: o.baseline_value ?? null, target_value: o.target_value ?? null, current_value: o.current_value ?? null,
    due_date: at(o.due_date), priority: o.priority, status: o.status, progress_note: o.progress_note ?? null,
    status_changed_by: o.status_changed_by ?? null, status_changed_at: at(o.status_changed_at), redactions: o.redactions ?? [],
    source: sourceView(o.source_type, o.source_actor_id, o.source_label, o.source_channel, o.created_at), updated_at: at(o.updated_at),
  }
}

export function decisionView(d: any) {
  return {
    id: d.id, version: d.version, title: d.title, statement: d.statement, rationale: d.rationale ?? null, alternatives: d.alternatives ?? [],
    reversible: d.reversible, objective_id: d.objective_id ?? null, subject: d.subject_type ? { type: d.subject_type, id: d.subject_id } : null, status: d.status,
    proposed_by: sourceView(d.proposed_by_type, d.proposed_by_id, d.proposed_by_label, d.proposed_channel, d.created_at),
    decided_by: d.decided_by ?? null, decided_at: at(d.decided_at), decision_note: d.decision_note ?? null, supersedes_id: d.supersedes_id ?? null,
    redactions: d.redactions ?? [], updated_at: at(d.updated_at),
  }
}

const src = (r: any) => sourceView(r.source_type, r.source_actor_id, r.source_label, r.source_channel, r.created_at)
const decided = (r: any) => ({ decided_by: r.decided_by ?? null, decided_at: at(r.decided_at), decision_note: r.decision_note ?? null })

export function policyView(p: any) {
  return { id: p.id, version: p.version, title: p.title, statement: p.statement, rule_type: p.rule_type, params: p.params ?? null, enforcement: p.enforcement, status: p.status, supersedes_id: p.supersedes_id ?? null, ...decided(p), source: src(p), updated_at: at(p.updated_at) }
}

export function planView(p: any, o: { truncate?: number } = {}) {
  const long = o.truncate && p.body && p.body.length > o.truncate
  return {
    id: p.id, version: p.version, kind: p.kind, objective_id: p.objective_id ?? null, title: p.title, summary: p.summary ?? null,
    body: long ? `${p.body.slice(0, o.truncate)}…` : p.body ?? null, ...(long ? { truncated: true } : {}),
    period_start: at(p.period_start), period_end: at(p.period_end), status: p.status, decided_by: p.decided_by ?? null, decided_at: at(p.decided_at), source: src(p), updated_at: at(p.updated_at),
  }
}

export function assignmentView(a: any, doneIds?: Set<string>) {
  const deps: string[] = a.depends_on ?? []
  const waiting = doneIds ? deps.filter((d) => !doneIds.has(d)) : null
  return {
    id: a.id, version: a.version, plan_id: a.plan_id ?? null, objective_id: a.objective_id ?? null, title: a.title, detail: a.detail ?? null,
    executor: a.executor, assignee: { type: a.assignee_type, id: a.assignee_id ?? null }, priority: a.priority, status: a.status, progress: a.progress ?? 0,
    blocker: a.blocker ?? null, depends_on: deps, ...(waiting ? { waiting_on: waiting, ready: waiting.length === 0 && ["todo", "blocked"].includes(a.status) } : {}),
    due_at: at(a.due_at), overdue: !!a.due_at && !["done", "cancelled"].includes(a.status) && new Date(a.due_at).getTime() < Date.now(),
    completed_at: at(a.completed_at), result_note: a.result_note ?? null, refs: a.refs ?? [], source: src(a), updated_at: at(a.updated_at),
    // Living Office (additive): detailed lifecycle, specialist and execution mode; see office.ts for the mapping.
    lifecycle: lifecycleOf(a), specialist: a.specialist ?? null, kind: a.kind ?? null, execution_mode: executionModeOf(a),
  }
}

export function recommendationView(r: any) {
  return {
    id: r.id, version: r.version, category: r.category, title: r.title, body: r.body, evidence: r.evidence ?? [], proposed_action: r.proposed_action ?? null,
    objective_id: r.objective_id ?? null, plan_id: r.plan_id ?? null, status: r.status, expires_at: at(r.expires_at), ...decided(r), decision_id: r.decision_id ?? null, source: src(r), updated_at: at(r.updated_at),
  }
}

export function reviewView(r: any, o: { full?: boolean } = {}) {
  return {
    id: r.id, cadence: r.cadence, period_start: at(r.period_start), period_end: at(r.period_end), status: r.status,
    ...(o.full ? { pack: r.pack } : { headline: r.pack?.headline ?? null }),
    prepared_by: { type: r.prepared_by_type, id: r.prepared_by_id }, reviewed_by: r.reviewed_by ?? null, reviewed_at: at(r.reviewed_at), notes: r.notes ?? null, created_at: at(r.created_at),
  }
}

export function activityView(a: any) {
  return { id: a.id, at: at(a.created_at), entity_type: a.entity_type, entity_id: a.entity_id ?? null, action: a.action, summary: a.summary, details: a.details ?? null, actor: { type: a.actor_type, id: a.actor_id, label: a.actor_label ?? null, channel: a.channel } }
}

export const newLineageId = () => `mln_${crypto.randomBytes(10).toString("hex")}`
export const notExpired = (e: any, now = Date.now()) => !e.expires_at || new Date(e.expires_at).getTime() > now
