import { createHash } from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { TENANT_MODULE } from "../../../modules/tenant"
import { FouladError } from "../errors"
import { withOrderCreditLock } from "../order-credit-lock"
import { erpGatewayConfig, reconcileEvents, type ErpGatewayConfig, type ReconcileResult } from "./client"
import { erpBusinessOf } from "./business"
import { erpEligible, erpSyncEnabled, filedPeriodOf } from "./outbox"
import { erpContractViolation } from "./events"
import { CAUSES, buildRecoveryReport, causeOf, fromUnits, tenantClassOf, toUnits, type SlimRow, type TenantClass, type CauseInfo } from "./recovery-classify"

/**
 * Read-only recovery report and the per-event, human-approved, audited recovery of failed accounting events.
 *
 * Nothing here runs by itself and nothing is ever bulk: a call names at most REQUEUE_MAX_PER_CALL event ids of ONE business, a business
 * is limited to REQUEUE_MAX_PER_DAY recovery actions per rolling day, and every write is bound to the event ids and digest of a dry run.
 *
 * Immutability: the event id and the stored `payload` are never written (guarded updates carry `payload = <read>::jsonb`). `last_error_reason`,
 * `last_http_status`, `attempts`, `created_at` and every earlier `meta` key are never overwritten: each action appends one entry to
 * `meta.recovery.history` (before and after state, actor, role, reason, request id, digest) and one audit log row. The only columns an action
 * moves are `status` (failed_permanent -> pending, for a requeue) and `next_attempt_at` (to now, so the delivery job takes it); the earlier
 * values are in the history entry. `attempts` keeps counting, so a requeued row has exactly the supervised attempt the cap leaves it: if ERP
 * fails it again it is dead-lettered again with the new reason and the old evidence stays in the history.
 *
 * Fail closed on duplicates: before a requeue the ERP is asked, read-only and by the deterministic event id, whether it already holds the
 * document (reconcile). Found -> the row is marked `posted_at_erp` (meta only, the document reference stored) and NOT re-sent. Not found is
 * trusted only for the types whose ledger document carries `sedra_event_id` (LOOKUP_TYPES); a lookup that fails, or a type it cannot see, refuses
 * with `posting_status_unknown`. A lost response (ERP accepted, Core never saw the answer) is therefore detected, not repeated.
 */

export const REQUEUE_MAX_PER_CALL = 25
export const REQUEUE_MAX_PER_DAY = 50
export const RECOVERY_REASON_MIN = 10
/** Event types whose ERP document is found by sedra_event_id in sedra_erp.api.reconcile (Sales Invoice, Payment Entry, Journal Entry, Purchase Invoice). A "missing" answer proves not-posted only for these. */
export const LOOKUP_TYPES: ReadonlySet<string> = new Set(["order.invoiced", "order.returned", "order.cancelled", "payment.captured", "payment.refunded", "deposit.received", "payout.settled", "chargeback.opened", "purchase.invoiced", "purchase.paid", "expense.recorded"])

const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const refuse = (code: "forbidden" | "conflict" | "invalid_input", reason: string, message: string, extra: Record<string, unknown> = {}) => new FouladError(code, message, { reason, ...extra })

/* ---------------------------------------------------------------- read-only report */

// Only ids, statuses, reasons, an amount and a currency leave the database: never a payload as a whole (it can hold a customer's display name).
const SLIM_SQL = `select o.event_id, o.tenant_id, o.type, o.status, o.attempts, o.last_error_reason, o.last_http_status, o.created_at, o.next_attempt_at,
    (o.payload->>'event_id') is not null as built,
    coalesce(o.payload->>'amount', o.payload->>'total', o.meta->'movement'->>'amount', o.meta->'core'->>'expected_invoice_total', o.meta->'core'->>'total') as amount,
    coalesce(o.payload->>'currency', o.meta->'movement'->>'currency', o.meta->'core'->>'currency') as currency,
    coalesce((o.meta->'recovery'->'acknowledged') is not null, false) as acknowledged,
    coalesce((o.meta->'recovery'->'posted_at_erp') is not null, false) as posted_at_erp,
    coalesce(o.meta->>'superseded_by', (select r.event_id from foulad_erp_outbox r where r.tenant_id = o.tenant_id and r.deleted_at is null and r.status <> 'skipped' and (r.supersedes = o.event_id or r.meta->>'supersedes' = o.event_id) limit 1)) as superseded_by,
    exists (select 1 from foulad_erp_outbox r where r.tenant_id = o.tenant_id and r.deleted_at is null and r.status <> 'skipped' and (r.supersedes = o.event_id or r.meta->>'supersedes' = o.event_id)) as replacement_exists,
    (o.meta->'registration_hold' is not null and o.meta->'registration_hold'->>'resolved_at' is null) as registration_hold,
    exists (select 1 from jsonb_array_elements_text(coalesce(o.depends_on, '[]'::jsonb)) d(event_id)
             join foulad_erp_outbox i on i.tenant_id = o.tenant_id and i.event_id = d.event_id and i.deleted_at is null and i.status = 'failed_permanent') as blocked_by_dead_letter
  from foulad_erp_outbox o where o.deleted_at is null and o.status <> 'applied'`

export async function loadSlimRows(c: any, tenantId?: string): Promise<SlimRow[]> {
  const { rows } = await pg(c).raw(`${SLIM_SQL}${tenantId ? " and o.tenant_id = ?" : ""} order by o.created_at asc`, tenantId ? [tenantId] : [])
  return rows.map((r: any) => ({ ...r, created_at: new Date(r.created_at).toISOString(), blocked_by_dead_letter: r.status === "pending" && r.blocked_by_dead_letter }))
}

/** The classification report for one business or the platform. Read-only: SELECTs only, no ERP call, no write. */
export async function recoveryReport(c: any, opts: { tenantId?: string; now?: Date } = {}) {
  const rows = await loadSlimRows(c, opts.tenantId)
  const ids = [...new Set(rows.map((r) => r.tenant_id))]
  const tenants = ids.length ? await c.resolve(TENANT_MODULE).listTenants({ id: ids }, { take: ids.length, select: ["id", "handle", "status", "settings"] }) : []
  return buildRecoveryReport({ rows, tenants, now: opts.now, scope: opts.tenantId ? { kind: "tenant", tenant_id: opts.tenantId } : { kind: "platform" } })
}

/* ---------------------------------------------------------------- recovery (requeue, acknowledge) */

export type RecoveryMode = "requeue" | "acknowledge_unrecoverable"
export type RecoveryInput = {
  tenantId: string
  mode: RecoveryMode
  eventIds: string[]
  /** Mandatory, at least RECOVERY_REASON_MIN characters. */
  reason: string
  /** Typed by the person; must equal the tenant's real class (a QA fixture is "test", everything else "real"). */
  tenantKind: "real" | "test"
  dryRun: boolean
  /** The digest of the dry run (required to execute). */
  digest?: string
  actor: { id: string; role: string }
  requestId: string
  env?: NodeJS.ProcessEnv
  now?: Date
  /** Read-only ERP lookup by event id; the real reconcile call by default, a fake transport in tests. */
  lookup?: (cfg: ErpGatewayConfig, business: string, ids: string[]) => Promise<ReconcileResult>
  config?: ErpGatewayConfig | null
}

export type RecoveryItem = {
  event_id: string
  type?: string
  status?: string
  cause?: string
  attempts?: number
  last_error_reason?: string | null
  amount?: string | null
  currency?: string | null
  erp_status?: "posted" | "not_posted" | "unknown" | "not_checked"
  erp_document?: string | null
  action: "requeue" | "mark_posted_at_erp" | "acknowledge_unrecoverable" | "refused"
  refusal?: string
  detail?: string
}
export type RecoveryResult = {
  dry_run: boolean
  mode: RecoveryMode
  replayed?: boolean
  tenant_class: TenantClass
  items: RecoveryItem[]
  actionable: string[]
  digest: string
  daily_used: number
  daily_cap: number
  executed: number
}

const canon = (v: any): any => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v)
const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(canon(v))).digest("hex")
const iso = (d: any) => (d ? new Date(d).toISOString() : null)

const historyOf = (row: any): any[] => (Array.isArray(row?.meta?.recovery?.history) ? row.meta.recovery.history : [])
const lastEntry = (row: any) => historyOf(row)[historyOf(row).length - 1]

async function dailyUsed(c: any, tenantId: string, now: Date, db: any = pg(c)): Promise<number> {
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString()
  const { rows } = await db.raw(
    `select count(*)::int as n from foulad_erp_outbox o, jsonb_array_elements(coalesce(o.meta->'recovery'->'history', '[]'::jsonb)) h
      where o.tenant_id = ? and (h->>'at')::timestamptz > ?::timestamptz`, [tenantId, since])
  return rows[0]?.n ?? 0
}

const amountOf = (row: any): { amount: string | null; currency: string } => {
  const cur = String(row.payload?.currency ?? row.meta?.movement?.currency ?? row.meta?.core?.currency ?? "BHD").toUpperCase()
  const raw = row.payload?.amount ?? row.payload?.total ?? row.meta?.movement?.amount ?? row.meta?.core?.expected_invoice_total
  const u = toUnits(raw, cur)
  return { amount: u === null ? null : fromUnits(u, cur), currency: cur }
}

async function loadRows(db: any, tenantId: string, ids: string[]): Promise<any[]> {
  const { rows } = await db.raw(`select * from foulad_erp_outbox where tenant_id = ? and event_id in (${ids.map(() => "?").join(", ")}) and deleted_at is null order by id`, [tenantId, ...ids])
  return rows
}

/** Refund cap: the refunds already pending, sent or applied for the order plus this one may not exceed the invoice total. Exact BHD units, never floats. */
async function refundCapRefusal(c: any, tenantId: string, row: any, db: any): Promise<string | null> {
  const orderId = row.payload?.order_id
  if (typeof orderId !== "string" || !orderId) return "order_unknown"
  const { rows: inv } = await db.raw(`select meta->'core'->>'expected_invoice_total' as total from foulad_erp_outbox where tenant_id = ? and event_id = ? and deleted_at is null and status <> 'skipped' limit 1`, [tenantId, `ord_${orderId}:invoiced`])
  const total = toUnits(inv[0]?.total, "BHD")
  if (total === null) return "invoice_total_unknown"
  const { rows: others } = await db.raw(`select payload->>'amount' as amount from foulad_erp_outbox where tenant_id = ? and deleted_at is null and type = 'payment.refunded' and payload->>'order_id' = ? and status in ('pending','sent','applied') and event_id <> ?`, [tenantId, orderId, row.event_id])
  let sum = toUnits(row.payload?.amount, "BHD")
  if (sum === null) return "amount_unreadable"
  for (const o of others) { const u = toUnits(o.amount, "BHD"); if (u === null) return "amount_unreadable"; sum += u }
  return sum > total ? "refund_exceeds_invoice" : null
}

/** Decide one row. Pure with respect to the database except for the reads it needs (all tenant-scoped). Never writes. */
async function decide(c: any, input: RecoveryInput, row: any | undefined, eventId: string, env: NodeJS.ProcessEnv, db: any): Promise<RecoveryItem> {
  if (!row || row.tenant_id !== input.tenantId) return { event_id: eventId, action: "refused", refusal: "not_found" }
  const slim: SlimRow = { event_id: row.event_id, tenant_id: row.tenant_id, type: row.type, status: row.status, attempts: row.attempts, last_error_reason: row.last_error_reason, created_at: row.created_at, built: !!row.payload?.event_id, acknowledged: !!row.meta?.recovery?.acknowledged }
  const cause: CauseInfo | null = causeOf(slim)
  const { amount, currency } = amountOf(row)
  const base: RecoveryItem = { event_id: row.event_id, type: row.type, status: row.status, cause: cause?.key, attempts: row.attempts, last_error_reason: row.last_error_reason ?? null, amount, currency, erp_status: "not_checked", action: "refused" }
  const no = (refusal: string, detail?: string): RecoveryItem => ({ ...base, refusal, ...(detail ? { detail } : {}) })
  if (row.status !== "failed_permanent") return no("not_failed_permanent")
  // A period-blocked original that accounting.supersede_blocked already replaced is finished: sending it again would post the fact twice.
  // Double-posting guard (same rule as supersede.ts replacementOf): a LIVE replacement that names this original (the `supersedes` column, or meta.supersedes
  // on rows of the earlier code) means the fact is carried by the correction, whether or not the original's claim (meta.superseded_by) survived. A skipped
  // replacement is never sent, so it is not live. A claim with no live replacement is its own class: the correction must be re-run.
  const { rows: rep } = await db.raw(`select event_id from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status <> 'skipped' and (supersedes = ? or meta->>'supersedes' = ?) order by created_at asc, id asc limit 1`, [input.tenantId, row.event_id, row.event_id])
  if (rep.length) return no("superseded_by_correction", String(rep[0].event_id))
  if (row.meta?.superseded_by) return no("superseded_replacement_missing", "re-run the correction (accounting.supersede_blocked) for this original; a person chooses the date")
  if (row.meta?.recovery?.acknowledged) return no("already_acknowledged")
  if (row.meta?.recovery?.posted_at_erp) return no("already_posted_at_erp")
  if (input.mode === "acknowledge_unrecoverable") {
    if (!cause || cause.retryable) return no("cause_is_retryable", "requeue it instead")
    return { ...base, action: "acknowledge_unrecoverable" }
  }
  // requeue
  const ev = row.payload
  if (!ev || typeof ev !== "object" || ev.event_id !== row.event_id || ev.type !== row.type) return no("payload_invalid")
  const violation = erpContractViolation(ev)
  if (violation) return no("payload_invalid", violation)
  if (!cause?.retryable) return no("cause_not_retryable", cause?.key)
  if (!erpSyncEnabled(env)) return no("erp_sync_off")
  const gate = await erpEligible(c, input.tenantId, env)
  if (!gate.ok) return no("tenant_not_eligible", gate.reason)
  const biz = await erpBusinessOf(c, input.tenantId)
  if (!biz || biz.state !== "ready" || biz.erp_business_id !== row.erp_business_id) return no("business_not_ready")
  if (await filedPeriodOf(c, input.tenantId, row.type, ev)) return no("closed_period")
  const deps: string[] = Array.isArray(row.depends_on) ? row.depends_on.filter((d: unknown) => typeof d === "string") : []
  if (deps.length) {
    const { rows } = await db.raw(`select event_id, status from foulad_erp_outbox where tenant_id = ? and deleted_at is null and event_id in (${deps.map(() => "?").join(", ")})`, [input.tenantId, ...deps])
    const ok = new Set(rows.filter((r: any) => ["pending", "sent", "applied"].includes(r.status)).map((r: any) => r.event_id))
    if (deps.some((d) => !ok.has(d))) return no("dependency_unavailable")
  }
  if (row.type === "payment.refunded") { const r = await refundCapRefusal(c, input.tenantId, row, db); if (r) return no(`financial_eligibility:${r}`) }
  return { ...base, action: "requeue" } // the ERP lookup decides requeue versus mark_posted_at_erp (resolveErp)
}

/** Read-only ERP lookup by event id for the items that would be requeued. Fail closed. */
type Lookup = { res: ReconcileResult } | { error: string }
async function resolveErp(c: any, input: RecoveryInput, items: RecoveryItem[], env: NodeJS.ProcessEnv, cached?: Lookup): Promise<Lookup | undefined> {
  const pending = items.filter((i) => i.action === "requeue")
  if (!pending.length) return cached
  const fail = (detail: string): Lookup => { for (const i of pending) { i.action = "refused"; i.refusal = "posting_status_unknown"; i.erp_status = "unknown"; i.detail = detail } return { error: detail } }
  let look: Lookup | undefined = cached
  if (!look) {
    const cfg = input.config === undefined ? erpGatewayConfig(env) : input.config
    const biz = await erpBusinessOf(c, input.tenantId)
    if (!cfg || !biz) look = { error: "gateway_not_configured" }
    else {
      try { look = { res: await (input.lookup ?? ((cf, b, ids) => reconcileEvents(cf, b, ids)))(cfg, biz.erp_business_id, pending.map((i) => i.event_id)) } } catch { look = { error: "lookup_failed" } }
    }
  }
  if ("error" in look) return fail(look.error) && look
  if (look.res.kind !== "ok") return fail(`lookup_failed:${look.res.reason}`) && look
  const res = look.res
  for (const i of pending) {
    const f = res.found?.[i.event_id]
    if (f) { i.erp_status = "posted"; i.erp_document = typeof f.document === "string" ? f.document : null; i.action = "mark_posted_at_erp"; continue }
    if (res.missing.includes(i.event_id) && LOOKUP_TYPES.has(i.type!)) { i.erp_status = "not_posted"; continue }
    i.action = "refused"; i.refusal = "posting_status_unknown"; i.erp_status = "unknown"; i.detail = LOOKUP_TYPES.has(i.type!) ? "not_in_lookup_answer" : "type_not_visible_to_lookup"
  }
  return look
}

const digestOf = (input: RecoveryInput, rows: Map<string, any>, items: RecoveryItem[]) =>
  sha({ tenant: input.tenantId, mode: input.mode, items: items.filter((i) => i.action !== "refused").map((i) => { const r = rows.get(i.event_id); return [i.event_id, i.action, i.refusal ?? null, r?.status ?? null, r?.last_error_reason ?? null, r?.attempts ?? null, r ? sha(r.payload ?? null) : null, i.erp_status ?? null, i.erp_document ?? null] }) })

function validate(input: RecoveryInput, env: NodeJS.ProcessEnv) {
  if (!input.tenantId) throw refuse("invalid_input", "recovery_tenant_required", "Recovery is tenant-scoped")
  const ids = [...new Set(input.eventIds ?? [])]
  if (!ids.length) throw refuse("invalid_input", "recovery_event_ids_required", "Name the event ids to recover (there is no default and no bulk mode)")
  if (ids.length > REQUEUE_MAX_PER_CALL) throw refuse("invalid_input", "recovery_cap_per_call", `At most ${REQUEUE_MAX_PER_CALL} events per call`, { cap: REQUEUE_MAX_PER_CALL })
  if (String(input.reason ?? "").trim().length < RECOVERY_REASON_MIN) throw refuse("invalid_input", "recovery_reason_required", `A reason of at least ${RECOVERY_REASON_MIN} characters is required`)
  if (!input.dryRun && !input.digest) throw refuse("invalid_input", "recovery_not_bound_to_preview", "Executing requires the digest of a dry run; a request without it is never executed")
  if (!erpSyncEnabled(env)) throw refuse("conflict", "erp_sync_off", "Accounting sync is switched off; nothing is recovered while it is off")
  return ids
}

async function tenantClassOfId(c: any, tenantId: string): Promise<TenantClass> {
  const [t] = await c.resolve(TENANT_MODULE).listTenants({ id: tenantId }, { take: 1, select: ["id", "handle", "status", "settings"] })
  if (!t) throw refuse("invalid_input", "unknown_tenant", "Unknown business")
  return tenantClassOf(t)
}

async function plan(c: any, input: RecoveryInput, ids: string[], env: NodeJS.ProcessEnv, db: any, locked?: any[], cached?: Lookup) {
  const rows = locked ?? (await loadRows(db, input.tenantId, ids))
  const byId = new Map<string, any>(rows.map((r: any) => [r.event_id, r]))
  const items: RecoveryItem[] = []
  for (const id of ids) items.push(await decide(c, input, byId.get(id), id, env, db))
  const lookup = input.mode === "requeue" ? await resolveErp(c, input, items, env, cached) : undefined
  return { items, byId, lookup, digest: digestOf(input, byId, items) }
}

/**
 * Dry run (writes nothing) or execution of a per-event recovery. Execution runs in one transaction: the order credit locks first, then the
 * row locks, then the plan is made again and must produce exactly the approved digest; any difference refuses with nothing written.
 */
export async function recoverEvents(c: any, input: RecoveryInput): Promise<RecoveryResult> {
  const env = input.env ?? process.env
  const now = input.now ?? new Date()
  const ids = validate(input, env)
  const klass = await tenantClassOfId(c, input.tenantId)
  const typed = klass === "synthetic_qa" ? "test" : "real"
  if (input.tenantKind !== typed) throw refuse("forbidden", "tenant_kind_mismatch", klass === "synthetic_qa" ? "This is a test business: type tenant_kind \"test\" to recover its rows" : "This is a real business: a QA or test business cannot be recovered as real, and a real one cannot be typed as test", { tenant_class: klass })
  if (klass === "demo") throw refuse("forbidden", "demo_tenant", "Demo businesses are not recovered")
  const used = await dailyUsed(c, input.tenantId, now)
  const base = { mode: input.mode, tenant_class: klass, daily_used: used, daily_cap: REQUEUE_MAX_PER_DAY }

  if (input.dryRun) {
    const p = await plan(c, input, ids, env, pg(c))
    const actionable = p.items.filter((i) => i.action !== "refused").map((i) => i.event_id)
    return { ...base, dry_run: true, items: p.items, actionable, digest: p.digest, executed: 0 }
  }
  // The ERP lookup (a network call) is made BEFORE the transaction so no database lock waits on it; its answer is part of the digest and is
  // compared with the dry run again under the locks, together with the database state.
  const pre = await plan(c, input, ids, env, pg(c))
  return pg(c).transaction(async (trx: any) => {
    const owners = await loadRows(trx, input.tenantId, ids)
    const orderIds = [...new Set(owners.map((r: any) => r.payload?.order_id).filter((x: unknown): x is string => typeof x === "string" && !!x))]
    return withOrderCreditLock(trx, input.tenantId, orderIds, async () => {
      await trx.raw(`select id from foulad_erp_outbox where tenant_id = ? and event_id in (${ids.map(() => "?").join(", ")}) and deleted_at is null order by id for update`, [input.tenantId, ...ids])
      const rows = await loadRows(trx, input.tenantId, ids)
      // Idempotent replay: every row already carries an entry of this approved digest.
      const done = rows.filter((r: any) => lastEntry(r)?.digest === input.digest && lastEntry(r)?.mode === input.mode)
      if (done.length && done.length === ids.length && rows.length === ids.length) {
        const items: RecoveryItem[] = rows.map((r: any) => ({ event_id: r.event_id, type: r.type, status: r.status, action: lastEntry(r).action, ...(lastEntry(r).erp_document ? { erp_document: lastEntry(r).erp_document } : {}) }))
        return { ...base, dry_run: false, replayed: true, items, actionable: ids, digest: input.digest!, executed: 0 }
      }
      if (done.length) throw refuse("conflict", "recovery_set_changed", "Some of these events were already recovered by this approval and some were not; nothing was written", { digest: input.digest })
      if (used + ids.length > REQUEUE_MAX_PER_DAY) throw refuse("forbidden", "recovery_cap_per_day", `At most ${REQUEUE_MAX_PER_DAY} recovery actions per business per day (${used} used)`, { cap: REQUEUE_MAX_PER_DAY, used })
      const p = await plan(c, input, ids, env, trx, rows, pre.lookup)
      if (p.digest !== input.digest || p.items.some((i) => i.action === "refused") || pre.digest !== input.digest) throw refuse("conflict", "recovery_set_changed", "The events or the ERP posting status changed since the dry run, or an event is no longer eligible. Nothing was written; run a dry run again.", { digest_matches: p.digest === input.digest, refused: p.items.filter((i) => i.action === "refused").map((i) => ({ event_id: i.event_id, refusal: i.refusal })).slice(0, 25) })
      for (const item of p.items) {
        const row = p.byId.get(item.event_id)
        const before = { status: row.status, attempts: row.attempts, last_error_reason: row.last_error_reason ?? null, last_http_status: row.last_http_status ?? null, next_attempt_at: iso(row.next_attempt_at), erp_not_ready_since: row.meta?.erp_not_ready_since ?? null }
        const requeue = item.action === "requeue"
        const after = { status: requeue ? "pending" : row.status, attempts: row.attempts, next_attempt_at: requeue ? now.toISOString() : before.next_attempt_at }
        const entry = { at: now.toISOString(), mode: input.mode, action: item.action, actor_id: input.actor.id, role: input.actor.role, reason: input.reason.trim(), request_id: input.requestId, digest: input.digest, cause: item.cause, tenant_kind: input.tenantKind, before, after, ...(item.erp_document ? { erp_document: item.erp_document } : {}) }
        const meta: any = { ...(row.meta ?? {}), recovery: { ...(row.meta?.recovery ?? {}), history: [...historyOf(row), entry] } }
        if (item.action === "acknowledge_unrecoverable") meta.recovery.acknowledged = { at: entry.at, by: input.actor.id, role: input.actor.role, reason: entry.reason, request_id: input.requestId, cause: item.cause }
        if (item.action === "mark_posted_at_erp") meta.recovery.posted_at_erp = { at: entry.at, by: input.actor.id, document: item.erp_document ?? null, request_id: input.requestId }
        if (requeue && row.meta?.erp_not_ready_since) meta.erp_not_ready_since = null // the 7-day clock would dead-letter the row on its first answer; the old value is in the history
        const guard = [row.id, input.tenantId, row.last_error_reason ?? null, row.attempts, JSON.stringify(row.payload)]
        const { rows: out } = await trx.raw(
          requeue
            ? `update foulad_erp_outbox set status = 'pending', next_attempt_at = ?::timestamptz, meta = ?::jsonb, updated_at = now() where id = ? and tenant_id = ? and status = 'failed_permanent' and last_error_reason is not distinct from ? and attempts = ? and payload = ?::jsonb and deleted_at is null returning id`
            : `update foulad_erp_outbox set meta = ?::jsonb, updated_at = now() where id = ? and tenant_id = ? and status = 'failed_permanent' and last_error_reason is not distinct from ? and attempts = ? and payload = ?::jsonb and deleted_at is null returning id`,
          requeue ? [now.toISOString(), JSON.stringify(meta), ...guard] : [JSON.stringify(meta), ...guard])
        if (!out?.length) throw refuse("conflict", "recovery_set_changed", "An event changed while it was being recovered; nothing was written", { event_id: item.event_id })
      }
      return { ...base, dry_run: false, items: p.items, actionable: ids, digest: p.digest, executed: p.items.length, daily_used: used + p.items.length, __entries: p.items.map((i) => ({ i, row: p.byId.get(i.event_id) })) } as any
    })
  }).then(async (out: any) => {
    const entries = out.__entries
    delete out.__entries
    if (entries) await auditRecovery(c, input, entries)
    return out as RecoveryResult
  })
}

/** One append-only audit log row per event (the in-row history is the authoritative copy and is written in the same transaction). */
async function auditRecovery(c: any, input: RecoveryInput, entries: { i: RecoveryItem; row: any }[]) {
  for (const { i, row } of entries) {
    try {
      await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
        actor_type: "user", actor_id: input.actor.id, tenant_id: input.tenantId,
        capability: input.mode === "requeue" ? "accounting.requeue_event" : "accounting.acknowledge_unrecoverable", action_class: "write", status: "success", channel: "app",
        input_redacted: { event_id: row.event_id, type: row.type, reason: input.reason.trim().slice(0, 300), actor_role: input.actor.role, tenant_kind: input.tenantKind },
        result_summary: { action: i.action, before_status: "failed_permanent", after_status: i.action === "requeue" ? "pending" : "failed_permanent", attempts: row.attempts, cause: i.cause ?? null, erp_document: i.erp_document ?? null },
        error: null, request_id: input.requestId, idempotency_key: `${input.mode}:${row.event_id}:${input.digest}`, duration_ms: 0,
      })
    } catch { c.resolve?.("logger")?.warn?.(`[erp] could not audit recovery of ${row.id}`) }
  }
}

export { CAUSES }
