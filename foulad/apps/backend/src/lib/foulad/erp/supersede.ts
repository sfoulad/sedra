import { createHash } from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { FouladError } from "../errors"
import { enqueueErpEvent, filedPeriodOf, findByEventId, sameFinancialContent, type EnqueueResult } from "./outbox"
import { erpContractViolation, invoicedEventId } from "./events"
import { withCreditLock } from "./credit-lock"

/**
 * The only resolution of an event blocked by a closed accounting period: a NEW, audited event under a NEW event id that references the original
 * (owner directive 2026-12-22, item 2).
 *
 *  - Core never changes the accounting date of the original and never reuses its event id. The original row (payload, event id, status) is not
 *    mutated; only its `meta` gains `superseded_by` (and who, when, why), which takes it out of retry and out of the "correction required" count.
 *  - The new event is the original as stored with ONLY `date` changed and a new deterministic event id (`<original>:corr<hash of original id and date>`).
 *    The reference (`supersedes`, `corrects_event_id`) lives in the new row's `meta`, not in the payload: ERP rejects unknown fields and has not
 *    confirmed an additive one (see docs/contracts/erp-gateway.md). A different amount or payload needs a Core-built event and is not offered here.
 *  - Human-only (the capability), tenant-scoped, audited. The corrected date is supplied by the caller and is NEVER adjusted by Core. It is refused
 *    (`superseding_date_in_closed_period`) when it is the blocked date, inside the blocked event's recorded window, inside a VAT period Core filed, or inside
 *    a period ERP reports closed (`closed_periods`); if ERP's list cannot be read the call is refused (`superseding_period_check_unavailable`, fail closed).
 *    The check runs at dry run and again at execute, inside the per-order credit lock, and once more on the queued row (a period filed in between turns the row
 *    into a skipped `closed_period` fact, never a pending one, and the correction is refused and un-claimed).
 *  - Amount cap: the replacement carries the original amount; it must fit what is still eligible on the order (invoice total less every live credit or
 *    receipt of the same kind, re-read inside the lock): `superseding_amount_exceeds_remaining`. Only payment.refunded and payment.captured can be superseded; a live
 *    return or cancellation on the order has no stored amount, so the basis is unknown and the call is refused (`superseding_amount_basis_unknown`).
 *  - Race safety: the original is claimed with ONE guarded update (superseded_by set only while null) before the new row is written; the claim is
 *    undone if the new row cannot be created, so two concurrent corrections can never both post.
 *  - Only an ERP-refused original (full payload stored) can be superseded. A fact Core itself skipped for a filed period stores only ids: it is refused
 *    with `payload_not_stored` until Core can rebuild it.
 */
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const DATE = /^\d{4}-\d{2}-\d{2}$/
const refuse = (code: "forbidden" | "conflict" | "invalid_input" | "not_found" | "unprocessable" | "unavailable", reason: string, message: string, extra: Record<string, unknown> = {}) => new FouladError(code, message, { reason, ...extra })
const validDate = (d: string) => DATE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d

export const correctionEventId = (originalEventId: string, newDate: string) => `${originalEventId}:corr${createHash("sha256").update(`${originalEventId}|${newDate}`).digest("hex").slice(0, 10)}`

export type SupersedeInput = {
  tenantId: string; originalEventId: string; newDate: string; reason: string; by: string
  dryRun?: boolean; correlationId?: string | null; env?: NodeJS.ProcessEnv; now?: Date
  /** Closed periods ERP reports for the business (default: the `closed_periods` report). null = could not be read. Injected by tests. */
  closedPeriods?: (c: any, tenantId: string, date: string) => Promise<{ from: string; to: string }[] | null>
}
export type SupersedeResult = { dry_run: boolean; original_event_id: string; new_event_id: string; type: string; from_date: string; to_date: string; amount: string; remaining_eligible: string; already?: true }

/**
 * Kill switch (owner directive 2026-12-23): the correction is NOT crash-safe (the claim of the original and the insert of the replacement are
 * separate commits), so the capability is refused for every caller until the atomic version has been independently verified. A code constant on
 * purpose: no environment variable, tenant setting or request field can turn it on. Changing it is a reviewed code change.
 */
export const SUPERSEDE_BLOCKED_AVAILABLE: boolean = false

export function assertSupersedeAvailable(): void {
  if (!SUPERSEDE_BLOCKED_AVAILABLE) throw refuse("unavailable", "supersede_blocked_unavailable", "Correcting an event blocked by a closed period is temporarily unavailable. Nothing was changed; the blocked event is kept as it is.", { retryable: false })
}

export const SUPERSEDABLE_TYPES = ["payment.refunded", "payment.captured"] as const
const mil = (x: unknown) => Math.round(Number(x) * 1000)
const money = (m: number) => (m / 1000).toFixed(3)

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

/** Throws unless `date` is outside every closed or filed period Core or ERP knows. Never changes the date. */
async function assertOpenPeriod(c: any, input: SupersedeInput, orig: any, fromDate: string) {
  const closed = (extra: Record<string, unknown> = {}) => refuse("conflict", "superseding_date_in_closed_period", "The corrected date is in a closed or filed accounting period; choose a date in an open period", extra)
  if (input.newDate === fromDate) throw closed({ blocked_date: fromDate })
  const w = orig.meta?.closed_period
  if (w?.period_start && w?.period_end && input.newDate >= String(w.period_start) && input.newDate <= String(w.period_end)) throw closed({ period_start: w.period_start, period_end: w.period_end })
  const filed = await filedPeriodOf(c, input.tenantId, orig.type, { date: input.newDate })
  if (filed) throw closed({ period_start: filed.period_start, period_end: filed.period_end })
  const erpPeriods = await (input.closedPeriods ?? defaultClosedPeriods)(c, input.tenantId, input.newDate)
  if (!erpPeriods) throw refuse("unavailable", "superseding_period_check_unavailable", "ERP's closed periods could not be read, so the corrected date cannot be validated; try again")
  const hit = erpPeriods.find((p) => input.newDate >= p.from && input.newDate <= p.to)
  if (hit) throw closed({ period_start: hit.from, period_end: hit.to })
}

/** The amount of the order's invoice still open for this kind of event, re-read now (call inside the credit lock). */
async function remainingEligible(c: any, tenantId: string, orig: any): Promise<{ remaining: number; amount: number }> {
  const orderId = String(orig.payload.order_id)
  const amount = mil(orig.payload.amount)
  if (!Number.isFinite(amount) || amount <= 0) throw refuse("unprocessable", "superseding_amount_basis_unknown", "The blocked event carries no valid amount")
  const { rows: inv } = await pg(c).raw(`select meta->'core'->>'expected_invoice_total' as total from foulad_erp_outbox where deleted_at is null and tenant_id = ? and event_id = ? and status not in ('skipped', 'failed_permanent') limit 1`, [tenantId, invoicedEventId(orderId)])
  const total = mil(inv[0]?.total)
  if (!inv[0] || !Number.isFinite(total) || total <= 0) throw refuse("unprocessable", "superseding_amount_basis_unknown", "The order's invoice total is not known, so the remaining eligible amount cannot be checked")
  // Returns and cancellations credit the invoice by amounts Core does not store: while one is live the remaining amount cannot be known.
  const { rows: other } = await pg(c).raw(`select 1 from foulad_erp_outbox where deleted_at is null and tenant_id = ? and payload->>'order_id' = ? and type in ('order.returned', 'order.cancelled') and status not in ('failed_permanent', 'skipped') limit 1`, [tenantId, orderId])
  if (orig.type === "payment.refunded" && other[0]) throw refuse("unprocessable", "superseding_amount_basis_unknown", "A return or cancellation of this order is live; its credit amount is not stored, so the remaining eligible amount cannot be checked")
  // Every live row of the same kind (pending, sent, held, applied; replacements included, dead letters and skipped rows never), except the blocked original.
  const { rows: used } = await pg(c).raw(`select payload->>'amount' as amount from foulad_erp_outbox where deleted_at is null and tenant_id = ? and type = ? and payload->>'order_id' = ? and status not in ('failed_permanent', 'skipped') and event_id <> ?`, [tenantId, orig.type, orderId, orig.event_id])
  const taken = used.reduce((sum: number, r: any) => sum + (Number.isFinite(mil(r.amount)) ? mil(r.amount) : 0), 0)
  return { remaining: total - taken, amount }
}

export async function supersedeBlockedEvent(c: any, input: SupersedeInput): Promise<SupersedeResult> {
  if (!input.tenantId) throw refuse("invalid_input", "supersede_tenant_required", "supersede is tenant-scoped")
  if (!input.by) throw refuse("invalid_input", "supersede_actor_required", "a correction is made by a person")
  if (!validDate(input.newDate)) throw refuse("invalid_input", "supersede_date_invalid", "newDate must be a real calendar date, YYYY-MM-DD")
  const reason = String(input.reason ?? "").trim()
  if (reason.length < 3 || reason.length > 300) throw refuse("invalid_input", "supersede_reason_required", "A reason of 3 to 300 characters is required")
  const first = await findByEventId(c, input.originalEventId)
  // Another business's event reads exactly like a missing one.
  if (!first || first.tenant_id !== input.tenantId) throw refuse("not_found", "supersede_original_not_found", "No such event for this business")
  if (!SUPERSEDABLE_TYPES.includes(first.type)) throw refuse("unprocessable", "supersede_type_not_supported", "Only a refund or a payment receipt can be corrected here")
  const orderId = typeof first.payload?.order_id === "string" ? first.payload.order_id : ""
  if (!orderId) throw refuse("unprocessable", "payload_not_stored", "The refused event has no stored payload with an order")

  // Everything that decides the outcome is read again INSIDE the lock, at dry run and at execute alike.
  return withCreditLock(c, input.tenantId, orderId, async () => {
    const orig = await findByEventId(c, input.originalEventId)
    if (!orig || orig.tenant_id !== input.tenantId) throw refuse("not_found", "supersede_original_not_found", "No such event for this business")
    const payload = orig.payload
    const fromDate = typeof payload?.date === "string" ? payload.date.slice(0, 10) : ""
    if (orig.status === "skipped" && orig.last_error_reason === "closed_period") throw refuse("unprocessable", "payload_not_stored", "Core skipped this fact for a filed period and kept only its ids; it cannot be corrected until Core can rebuild it")
    if (orig.status !== "failed_permanent" || orig.meta?.erp_code !== "period_closed") throw refuse("conflict", "not_period_blocked", "Only an event ERP refused with period_closed can be superseded")
    if (!payload || payload.event_id !== orig.event_id || payload.type !== orig.type || payload.order_id !== orderId || !DATE.test(fromDate)) throw refuse("unprocessable", "payload_not_stored", "The refused event has no stored payload with a date")
    const newId = correctionEventId(orig.event_id, input.newDate)
    if (newId.length > 96) throw refuse("invalid_input", "supersede_event_id_too_long", "The correction event id would exceed 96 characters")
    const base = { dry_run: !!input.dryRun, original_event_id: orig.event_id, new_event_id: newId, type: orig.type as string, from_date: fromDate, to_date: input.newDate }
    if (orig.meta?.superseded_by) {
      if (orig.meta.superseded_by === newId) return { ...base, amount: money(mil(payload.amount)), remaining_eligible: "unchanged", already: true as const }
      throw refuse("conflict", "already_superseded", "This event was already superseded by another correction", { superseded_by: orig.meta.superseded_by })
    }
    await assertOpenPeriod(c, input, orig, fromDate)
    const cap = await remainingEligible(c, input.tenantId, orig)
    if (cap.amount > cap.remaining) throw refuse("conflict", "superseding_amount_exceeds_remaining", "The correction would exceed what is still eligible on this order", { amount: money(cap.amount), remaining_eligible: money(Math.max(0, cap.remaining)) })
    const event = { ...payload, event_id: newId, date: input.newDate }
    const violation = erpContractViolation(event)
    if (violation) throw refuse("unprocessable", "correction_invalid", `The corrected event would not pass the contract: ${violation}`)
    const result: SupersedeResult = { ...base, amount: money(cap.amount), remaining_eligible: money(cap.remaining) }
    if (input.dryRun) return result

    const at = (input.now ?? new Date()).toISOString()
    // Claim the original (compare-and-set); the loser of a race refuses.
    const claim = await pg(c).raw(
      `update foulad_erp_outbox set meta = jsonb_set(coalesce(meta, '{}'::jsonb), '{superseded_by}', to_jsonb(?::text), true), updated_at = now()
        where id = ? and tenant_id = ? and status = 'failed_permanent' and meta->>'erp_code' = 'period_closed' and meta->>'superseded_by' is null and deleted_at is null returning id`,
      [newId, orig.id, input.tenantId])
    if (!claim.rows?.length) throw refuse("conflict", "already_superseded", "This event was just superseded by another correction")
    const undo = () => pg(c).raw(`update foulad_erp_outbox set meta = meta - 'superseded_by', updated_at = now() where id = ? and tenant_id = ? and meta->>'superseded_by' = ?`, [orig.id, input.tenantId, newId])
    let created: EnqueueResult
    try {
      created = await enqueueErpEvent(c, {
        tenantId: input.tenantId, type: orig.type, eventId: newId, sourceId: orig.source_id, event,
        actor: { type: "user", id: input.by, correlation_id: input.correlationId ?? null },
        dependsOn: Array.isArray(orig.depends_on) ? orig.depends_on : [],
        meta: { supersedes: orig.event_id, corrects_event_id: orig.event_id, correction: { kind: "accounting_date", from_date: fromDate, to_date: input.newDate, amount: money(cap.amount), remaining_eligible_before: money(cap.remaining), reason, by: input.by, at } },
      }, input.env ?? process.env)
    } catch (e) {
      await undo()
      throw e
    }
    // A period filed since the check turns the new row into a skipped closed_period fact (never pending): the correction is refused.
    if (created.status === "created" && created.row.status === "skipped" && created.row.last_error_reason === "closed_period") {
      await undo()
      throw refuse("conflict", "superseding_date_in_closed_period", "The corrected date fell into a period filed while the correction was being made")
    }
    const ok = (created.status === "created" && created.row.status === "pending") || (created.status === "exists" && sameFinancialContent(created.row.payload, event))
    if (!ok) {
      await undo()
      // skipped: not queued; refused: a row with other content already stands under the correction's id (never rewritten).
      throw refuse("conflict", "correction_not_created", created.status === "skipped" ? `The correction could not be queued: ${created.reason}` : "A different event already uses the correction's event id", { status: created.status })
    }
    await pg(c).raw(
      `update foulad_erp_outbox set meta = meta || ?::jsonb, updated_at = now() where id = ? and tenant_id = ? and meta->>'superseded_by' = ?`,
      [JSON.stringify({ superseded_at: at, superseded_by_actor: input.by, supersede_reason: reason }), orig.id, input.tenantId, newId])
    // Two audit rows that name each other: the original (superseded by) and the replacement (supersedes). Actor and reason only; no payload, no secrets.
    const audit = async (role: "original" | "replacement", outboxId: string, eventId: string, other: Record<string, string>) => {
      try {
        await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
          actor_type: "user", actor_id: input.by, tenant_id: input.tenantId, capability: "accounting.supersede_blocked", action_class: "write", status: "success", channel: "app",
          input_redacted: { role, event_id: eventId, ...other, from_date: fromDate, to_date: input.newDate, reason },
          result_summary: { outbox_id: outboxId, type: orig.type, amount: money(cap.amount) }, request_id: input.correlationId ?? null, idempotency_key: `${eventId}:supersede:${role}`, duration_ms: 0,
        })
      } catch {
        c.resolve?.("logger")?.warn?.(`[erp] could not audit supersede of ${orig.id}`)
      }
    }
    await audit("original", orig.id, orig.event_id, { superseded_by: newId })
    await audit("replacement", created.status === "created" ? created.row.id : orig.id, newId, { supersedes: orig.event_id })
    return result
  })
}
