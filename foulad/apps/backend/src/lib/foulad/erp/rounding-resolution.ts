import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { FouladError } from "../errors"
import { withOrderCreditLock } from "../order-credit-lock"
import { filedPeriodOf, findByEventId } from "./outbox"

/**
 * Resolution of a one-fil (0.001) accounting discrepancy between a Core figure and the ledger figure for the same document
 * (owner directive 2026-12-23): an authorised person ACKNOWLEDGES and CLOSES it. Nothing is rewritten and nothing is sent.
 *
 *  - Where it arises: `reconcileBusiness` (erp/sweep.ts) asks ERP for the amount of every applied document and stores the answer in the
 *    row's `meta.reconcile` (`erp_amount`, `core_amount`, `status`). A difference of one fil is a `mismatch` for payments, refunds and deposits
 *    (tolerance 0.0005) and `matched` for an invoice (tolerance 0.002), so it is decided here on the exact difference in integer fils, never on that label.
 *  - What the resolution does: one guarded update adds `meta.rounding_resolution` to the ORIGINAL outbox row (the same pattern as `meta.superseded_by`):
 *    original id, actor, role, reason, before and after figures as decimal strings, time, request id. The payload, event id, status and every stored
 *    amount stay byte for byte as they were; the ledger is not contacted, no event is created, no entry is posted. One audit row accompanies it.
 *  - The row then reads `resolved_rounding` (accounting.sync_status: `reconcile.resolved_rounding` and `reconcile_discrepancies`) instead of an
 *    open discrepancy, and the sweep stops re-comparing it.
 *  - Caps: the difference must be exactly one fil (0.001) in either direction; 0 is `nothing_to_resolve`, anything larger is `discrepancy_exceeds_one_fil`.
 *    One resolution per document. The document's date must be outside every VAT period Core filed and every period ERP reports closed; the date is
 *    never changed. A dead-lettered or not-yet-applied document, or one with no ledger figure, is refused.
 */
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const refuse = (code: "forbidden" | "conflict" | "invalid_input" | "not_found" | "unprocessable" | "unavailable", reason: string, message: string, extra: Record<string, unknown> = {}) => new FouladError(code, message, { reason, ...extra })

export const ROUNDING_CAPABILITY = "accounting.resolve_rounding"
export const ROUNDING_STATE = "resolved_rounding"
/** One fil: the smallest BHD unit (3 decimals). */
export const ONE_FIL = 1n
/** Documents that carry an order id (the credit lock key) and a Core basis that Core stores exactly. */
export const ROUNDING_RESOLVABLE_TYPES = ["order.invoiced", "payment.captured", "payment.refunded"] as const
export const ROUNDING_DISCREPANCY_ITEMS_LIMIT = 50

const DECIMAL = /^-?\d{1,12}(\.\d{1,3})?$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const obj = (v: any) => (typeof v === "string" ? JSON.parse(v) : v)

/** An exact decimal (string or number printed by JS, at most 3 decimals) as integer fils; null when it is anything else. Never rounds. */
export function toFils(value: unknown): bigint | null {
  if (value === null || value === undefined || value === "") return null
  if (typeof value !== "string" && typeof value !== "number") return null
  if (typeof value === "number" && !Number.isFinite(value)) return null
  const s = String(value).trim()
  if (!DECIMAL.test(s)) return null
  const neg = s.startsWith("-")
  const [int, frac = ""] = (neg ? s.slice(1) : s).split(".")
  const n = BigInt(int) * 1000n + BigInt(frac.padEnd(3, "0"))
  return neg ? -n : n
}

/** Integer fils as a BHD decimal string with 3 decimals. */
export function filsToString(n: bigint): string {
  const neg = n < 0n
  const a = neg ? -n : n
  return `${neg ? "-" : ""}${a / 1000n}.${String(a % 1000n).padStart(3, "0")}`
}

/** Core's own figure for the document, in fils, from stored data only: the basis `compareWithErp` (erp/sweep.ts) uses. null when it cannot be read exactly. */
export function coreFilsOf(row: any): bigint | null {
  const payload = obj(row?.payload) ?? {}, meta = obj(row?.meta) ?? {}
  switch (row?.type) {
    case "order.invoiced": return toFils(meta.core?.expected_invoice_total)
    case "payment.captured": {
      const amount = toFils(payload.amount), fee = payload.psp_fee === undefined || payload.psp_fee === null ? 0n : toFils(payload.psp_fee)
      return amount === null || fee === null ? null : amount - fee
    }
    case "payment.refunded": return toFils(payload.amount)
    default: return null
  }
}

export type RoundingFigures = { core_amount: string; erp_amount: string; difference: string }
export type RoundingAnalysis =
  | { ok: true; figures: RoundingFigures; fils: bigint }
  | { ok: false; reason: "no_ledger_figure" | "discrepancy_figures_unreadable" | "nothing_to_resolve" | "discrepancy_exceeds_one_fil"; figures?: RoundingFigures; fils?: bigint }

/** The exact difference (ledger minus Core) of one applied row, in fils. Pure. */
export function analyseRounding(row: any): RoundingAnalysis {
  const rec = obj(obj(row?.meta)?.reconcile)
  if (!rec || !["mismatch", "matched"].includes(rec.status) || rec.erp_amount === null || rec.erp_amount === undefined) return { ok: false, reason: "no_ledger_figure" }
  const core = coreFilsOf(row), erp = toFils(rec.erp_amount)
  if (core === null || erp === null) return { ok: false, reason: "discrepancy_figures_unreadable" }
  const fils = erp - core
  const figures = { core_amount: filsToString(core), erp_amount: filsToString(erp), difference: filsToString(fils) }
  if (fils === 0n) return { ok: false, reason: "nothing_to_resolve", figures, fils }
  const abs = fils < 0n ? -fils : fils
  if (abs !== ONE_FIL) return { ok: false, reason: "discrepancy_exceeds_one_fil", figures, fils }
  return { ok: true, figures, fils }
}

/** `resolved_rounding` while the stored resolution is on the row and the ledger figure it was made against is still the one recorded. */
export const resolutionOf = (row: any) => {
  const r = obj(obj(row?.meta)?.rounding_resolution)
  return r && r.state === ROUNDING_STATE ? r : null
}

// ---------------------------------------------------------------- closed periods

export type ClosedPeriodsReader = (c: any, tenantId: string, date: string) => Promise<{ from: string; to: string }[] | null>
async function defaultClosedPeriods(c: any, tenantId: string, date: string): Promise<{ from: string; to: string }[] | null> {
  try {
    const { runFinanceReport } = require("./finance-reports")
    const r: any = await runFinanceReport(c, tenantId, { report: "closed_periods", to: date })
    if (!r?.available || !Array.isArray(r.data?.periods)) return null
    return r.data.periods.map((p: any) => ({ from: String(p.from).slice(0, 10), to: String(p.to).slice(0, 10) }))
  } catch {
    return null
  }
}
/** Swappable by tests only; production always reads ERP's closed_periods report. */
export const closedPeriodsSource: { read: ClosedPeriodsReader } = { read: defaultClosedPeriods }

/** Throws unless `date` is outside every period Core filed and every period ERP reports closed. Fails closed when ERP's list cannot be read. Never changes the date. */
async function assertOpenPeriod(c: any, tenantId: string, type: string, date: string, reader: ClosedPeriodsReader) {
  const closed = (extra: Record<string, unknown>) => refuse("conflict", "rounding_period_closed", "The document is dated inside a closed or filed accounting period", extra)
  const filed = await filedPeriodOf(c, tenantId, type, { date })
  if (filed) throw closed({ period_start: filed.period_start, period_end: filed.period_end })
  const periods = await reader(c, tenantId, date)
  if (!periods) throw refuse("unavailable", "rounding_period_check_unavailable", "ERP's closed periods could not be read, so the period cannot be checked; try again")
  const hit = periods.find((p) => date >= p.from && date <= p.to)
  if (hit) throw closed({ period_start: hit.from, period_end: hit.to })
}

// ---------------------------------------------------------------- resolution

export type RoundingInput = {
  tenantId: string; eventId: string; reason: string; by: string; role?: string
  dryRun?: boolean; correlationId?: string | null; now?: Date
  closedPeriods?: ClosedPeriodsReader
}
export type RoundingResult = {
  dry_run: boolean; state: typeof ROUNDING_STATE; original_event_id: string; type: string; document_date: string
  before: RoundingFigures & { state: "open_discrepancy" }
  after: { core_amount: string; erp_amount: string; difference_open: string; accepted_difference: string; state: typeof ROUNDING_STATE }
  already?: true; resolved_at?: string; resolved_by?: string
}

const resultOf = (rec: any, dryRun: boolean, already?: true): RoundingResult => ({ dry_run: dryRun, state: ROUNDING_STATE, original_event_id: rec.original_event_id, type: rec.type, document_date: rec.document_date, before: rec.before, after: rec.after, ...(already ? { already, resolved_at: rec.resolved_at, resolved_by: rec.actor_id } : {}) })

export async function resolveRoundingDiscrepancy(c: any, input: RoundingInput): Promise<RoundingResult> {
  if (!input.tenantId) throw refuse("invalid_input", "rounding_tenant_required", "a rounding resolution is tenant-scoped")
  if (!input.by) throw refuse("invalid_input", "rounding_actor_required", "a rounding resolution is made by a person")
  const reason = String(input.reason ?? "").trim()
  if (reason.length < 3 || reason.length > 300) throw refuse("invalid_input", "rounding_reason_required", "A reason of 3 to 300 characters is required")
  const first = await findByEventId(c, input.eventId)
  // Another business's document reads exactly like a missing one.
  if (!first || first.tenant_id !== input.tenantId) throw refuse("not_found", "rounding_document_not_found", "No such document for this business")
  if (!(ROUNDING_RESOLVABLE_TYPES as readonly string[]).includes(first.type)) throw refuse("unprocessable", "rounding_type_not_supported", "Only an invoice, a payment receipt or a refund can be resolved here")
  const orderId = typeof first.payload?.order_id === "string" ? first.payload.order_id : ""
  if (!orderId) throw refuse("unprocessable", "rounding_order_unknown", "The document carries no order")

  // Everything that decides the outcome is read again INSIDE the order lock, at dry run and at execute alike.
  return withOrderCreditLock(c, input.tenantId, orderId, async () => {
    const row = await findByEventId(c, input.eventId)
    if (!row || row.tenant_id !== input.tenantId) throw refuse("not_found", "rounding_document_not_found", "No such document for this business")
    const prior = resolutionOf(row)
    if (prior) {
      if (prior.reason === reason) return resultOf(prior, !!input.dryRun, true)
      throw refuse("conflict", "already_resolved", "This document already has its one rounding resolution", { resolved_at: prior.resolved_at })
    }
    if (row.status === "failed_permanent") throw refuse("conflict", "document_dead_lettered", "The document is dead-lettered; resolve that first. A rounding resolution does not apply to it")
    if (row.status !== "applied") throw refuse("conflict", "document_not_applied", "Only a document the ledger has applied can be resolved")
    const a = analyseRounding(row)
    if (!a.ok) {
      const code = a.reason === "nothing_to_resolve" ? "unprocessable" : a.reason === "discrepancy_exceeds_one_fil" ? "conflict" : "unprocessable"
      const msg = a.reason === "nothing_to_resolve" ? "Core and the ledger agree exactly; there is nothing to resolve"
        : a.reason === "discrepancy_exceeds_one_fil" ? "Only a difference of exactly 0.001 (one fil) can be resolved here"
        : a.reason === "no_ledger_figure" ? "The ledger's figure for this document has not been recorded by reconciliation yet"
        : "The stored figures are not exact amounts"
      throw refuse(code, a.reason, msg, a.figures ? { ...a.figures } : {})
    }
    const date = typeof row.payload?.date === "string" ? row.payload.date.slice(0, 10) : ""
    if (!DATE.test(date)) throw refuse("unprocessable", "rounding_document_date_unknown", "The document has no stored date, so its period cannot be checked")
    await assertOpenPeriod(c, input.tenantId, row.type, date, input.closedPeriods ?? closedPeriodsSource.read)

    const at = (input.now ?? new Date()).toISOString()
    const record = {
      version: 1, state: ROUNDING_STATE, original_event_id: row.event_id, original_outbox_id: row.id, type: row.type, document_date: date,
      actor_id: input.by, actor_role: input.role ?? "unknown", reason, request_id: input.correlationId ?? null, resolved_at: at,
      before: { ...a.figures, state: "open_discrepancy" as const },
      after: { core_amount: a.figures.core_amount, erp_amount: a.figures.erp_amount, difference_open: "0.000", accepted_difference: a.figures.difference, state: ROUNDING_STATE },
    }
    if (input.dryRun) return resultOf(record, true)

    // ONE guarded update: only while the row is applied and has no resolution. Payload, event id, status and amounts are not touched.
    const claim = await pg(c).raw(
      `update foulad_erp_outbox set meta = jsonb_set(coalesce(meta, '{}'::jsonb), '{rounding_resolution}', ?::jsonb, true), updated_at = now()
        where id = ? and tenant_id = ? and status = 'applied' and deleted_at is null and meta->'rounding_resolution' is null returning id`,
      [JSON.stringify(record), row.id, input.tenantId])
    if (!claim.rows?.length) throw refuse("conflict", "already_resolved", "This document was just resolved by another request")
    try {
      await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
        actor_type: "user", actor_id: input.by, tenant_id: input.tenantId, capability: ROUNDING_CAPABILITY, action_class: "write", status: "success", channel: "app",
        input_redacted: { event_id: row.event_id, type: row.type, reason, ...record.before },
        result_summary: { outbox_id: row.id, state: ROUNDING_STATE, accepted_difference: record.after.accepted_difference, actor_role: record.actor_role },
        request_id: input.correlationId ?? null, idempotency_key: `${row.event_id}:rounding_resolution`, duration_ms: 0,
      })
    } catch {
      c.resolve?.("logger")?.warn?.(`[erp] could not audit rounding resolution of ${row.id}`)
    }
    return resultOf(record, false)
  })
}

// ---------------------------------------------------------------- report

export type RoundingItem = {
  event_id: string; type: string; source_id: string; date: string | null
  state: "open_discrepancy" | "within_tolerance" | "resolved_rounding"
  core_amount: string | null; erp_amount: string | null; difference: string | null; resolvable: boolean
  resolution?: { resolved_at: string; resolved_by: string; reason: string }
}

/**
 * A "matched" row is an item only when the invoice tolerance hides a difference of exactly one fil (analyseRounding). Decided in SQL so the
 * report never loads a business's whole reconciled history; the figures are the ones coreFilsOf reads, and an unreadable one is not an item.
 */
// No literal question mark: the query builder reads one as a binding placeholder.
const DECIMAL_SQL = `'^-{0,1}[0-9]{1,12}(\\.[0-9]{1,3}){0,1}$'`
const num = (expr: string) => `case when btrim(${expr}) ~ ${DECIMAL_SQL} then btrim(${expr})::numeric end`
const CORE_SQL = `case type
  when 'order.invoiced' then ${num("meta->'core'->>'expected_invoice_total'")}
  when 'payment.captured' then ${num("payload->>'amount'")} - case when payload->>'psp_fee' is null then 0 else ${num("payload->>'psp_fee'")} end
  else ${num("payload->>'amount'")} end`
const HIDDEN_ONE_FIL_SQL = `abs(${num("meta->'reconcile'->>'erp_amount'")} - ${CORE_SQL}) = 0.001`

/** One-fil items of a business for reconciliation: open mismatches, invoice differences hidden by the invoice tolerance, and resolved ones. Tenant-scoped, read-only, bounded. */
export async function roundingDiscrepancyItems(c: any, tenantId: string): Promise<{ items: RoundingItem[]; count: number; open_count: number; has_more: boolean }> {
  const { rows } = await pg(c).raw(
    `select event_id, type, source_id, status, payload, meta, count(*) over ()::int as total,
            count(*) filter (where meta->'rounding_resolution'->>'state' is distinct from '${ROUNDING_STATE}') over ()::int as open_total
       from foulad_erp_outbox
      where tenant_id = ? and deleted_at is null and status = 'applied' and type = any(?) and meta->'reconcile' is not null
        and (meta->'rounding_resolution' is not null or meta->'reconcile'->>'status' = 'mismatch' or (meta->'reconcile'->>'status' = 'matched' and ${HIDDEN_ONE_FIL_SQL}))
      order by created_at asc, id asc limit ?`, [tenantId, [...ROUNDING_RESOLVABLE_TYPES], ROUNDING_DISCREPANCY_ITEMS_LIMIT])
  const all: RoundingItem[] = []
  for (const r of rows) {
    const a = analyseRounding(r)
    const res = resolutionOf(r)
    const status = obj(r.meta)?.reconcile?.status
    const f = a.ok || a.figures ? a.figures! : null
    const payload = obj(r.payload) ?? {}
    all.push({
      event_id: r.event_id, type: r.type, source_id: r.source_id, date: typeof payload.date === "string" ? payload.date.slice(0, 10) : null,
      state: res ? ROUNDING_STATE : status === "mismatch" ? "open_discrepancy" : "within_tolerance",
      core_amount: f?.core_amount ?? null, erp_amount: f?.erp_amount ?? null, difference: f?.difference ?? null,
      resolvable: !res && a.ok === true,
      ...(res ? { resolution: { resolved_at: res.resolved_at, resolved_by: res.actor_id, reason: res.reason } } : {}),
    })
  }
  const count = Number(rows[0]?.total ?? 0)
  return { items: all, count, open_count: Number(rows[0]?.open_total ?? 0), has_more: count > all.length }
}
