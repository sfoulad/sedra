import { createHash } from "node:crypto"
import { ContainerRegistrationKeys, generateEntityId } from "@medusajs/framework/utils"
import { FouladError } from "../errors"
import { erpEligible, filedPeriodOf, findByEventId } from "./outbox"
import { erpBusinessOf } from "./business"
import { erpContractViolation, invoicedEventId } from "./events"
import { withOrderCreditLock } from "../order-credit-lock"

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
 *  - Atomic and durable: the claim on the original, the replacement row and both audit rows are written by ONE database transaction that also holds the
 *    per-order credit lock and the original's row lock. An interruption, a failed statement or a failed audit write leaves nothing behind.
 *  - At most one replacement per original, enforced by the unique index on `supersedes`. `already` is answered only when that replacement row exists.
 *    A claim that names no existing replacement (left by the earlier two-commit code) is recovered by running the correction again; a replacement
 *    whose claim was lost gets the claim restored. Neither ever creates a second replacement.
 *  - ERP's closed periods are read BEFORE the transaction (no network call under the lock); everything Core knows is revalidated inside it.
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

type Periods = { from: string; to: string }[] | null

/** Throws unless `date` is outside every closed or filed period Core or ERP knows. Never changes the date. `erpPeriods` was read before the transaction. */
async function assertOpenPeriod(c: any, db: any, input: SupersedeInput, orig: any, fromDate: string, erpPeriods: Periods) {
  const closed = (extra: Record<string, unknown> = {}) => refuse("conflict", "superseding_date_in_closed_period", "The corrected date is in a closed or filed accounting period; choose a date in an open period", extra)
  if (input.newDate === fromDate) throw closed({ blocked_date: fromDate })
  const w = orig.meta?.closed_period
  if (w?.period_start && w?.period_end && input.newDate >= String(w.period_start) && input.newDate <= String(w.period_end)) throw closed({ period_start: w.period_start, period_end: w.period_end })
  const filed = await filedPeriodOf(c, input.tenantId, orig.type, { date: input.newDate }, db)
  if (filed) throw closed({ period_start: filed.period_start, period_end: filed.period_end })
  if (!erpPeriods) throw refuse("unavailable", "superseding_period_check_unavailable", "ERP's closed periods could not be read, so the corrected date cannot be validated; try again")
  const hit = erpPeriods.find((p) => input.newDate >= p.from && input.newDate <= p.to)
  if (hit) throw closed({ period_start: hit.from, period_end: hit.to })
}

/** The amount of the order's invoice still open for this kind of event, re-read now (call inside the credit lock). */
async function remainingEligible(db: any, tenantId: string, orig: any): Promise<{ remaining: number; amount: number }> {
  const orderId = String(orig.payload.order_id)
  const amount = mil(orig.payload.amount)
  if (!Number.isFinite(amount) || amount <= 0) throw refuse("unprocessable", "superseding_amount_basis_unknown", "The blocked event carries no valid amount")
  const { rows: inv } = await db.raw(`select meta->'core'->>'expected_invoice_total' as total from foulad_erp_outbox where deleted_at is null and tenant_id = ? and event_id = ? and status not in ('skipped', 'failed_permanent') limit 1`, [tenantId, invoicedEventId(orderId)])
  const total = mil(inv[0]?.total)
  if (!inv[0] || !Number.isFinite(total) || total <= 0) throw refuse("unprocessable", "superseding_amount_basis_unknown", "The order's invoice total is not known, so the remaining eligible amount cannot be checked")
  // Returns and cancellations credit the invoice by amounts Core does not store: while one is live the remaining amount cannot be known.
  const { rows: other } = await db.raw(`select 1 from foulad_erp_outbox where deleted_at is null and tenant_id = ? and payload->>'order_id' = ? and type in ('order.returned', 'order.cancelled') and status not in ('failed_permanent', 'skipped') limit 1`, [tenantId, orderId])
  if (orig.type === "payment.refunded" && other[0]) throw refuse("unprocessable", "superseding_amount_basis_unknown", "A return or cancellation of this order is live; its credit amount is not stored, so the remaining eligible amount cannot be checked")
  // Every live row of the same kind (pending, sent, held, applied; replacements included, dead letters and skipped rows never), except the blocked original.
  const { rows: used } = await db.raw(`select payload->>'amount' as amount from foulad_erp_outbox where deleted_at is null and tenant_id = ? and type = ? and payload->>'order_id' = ? and status not in ('failed_permanent', 'skipped') and event_id <> ?`, [tenantId, orig.type, orderId, orig.event_id])
  const taken = used.reduce((sum: number, r: any) => sum + (Number.isFinite(mil(r.amount)) ? mil(r.amount) : 0), 0)
  return { remaining: total - taken, amount }
}

/** The replacement row of an original, if one really exists (a skipped row is never sent, so it is not one). Rows of the earlier code carry the link in meta only. */
async function replacementOf(db: any, tenantId: string, originalEventId: string): Promise<{ id: string; event_id: string } | null> {
  const { rows } = await db.raw(
    `select id, event_id from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status <> 'skipped' and (supersedes = ? or meta->>'supersedes' = ?)
      order by created_at asc, id asc limit 1`, [tenantId, originalEventId, originalEventId])
  return rows[0] ?? null
}

/** Writes the claim on the original; only while it is still the ERP-refused row that was read. */
async function claimOriginal(trx: any, orig: any, tenantId: string, claim: Record<string, unknown>) {
  const { rows } = await trx.raw(
    `update foulad_erp_outbox set meta = coalesce(meta, '{}'::jsonb) || ?::jsonb, updated_at = now()
      where id = ? and tenant_id = ? and status = 'failed_permanent' and meta->>'erp_code' = 'period_closed' and deleted_at is null returning id`,
    [JSON.stringify(claim), orig.id, tenantId])
  if (!rows?.length) throw refuse("conflict", "not_period_blocked", "Only an event ERP refused with period_closed can be superseded")
}

/** Audit rows are part of the correction: written on the same transaction, so a correction without its audit cannot exist. Actor and reason only; no payload. */
async function audit(trx: any, input: SupersedeInput, orig: any, role: "original" | "replacement", outboxId: string, eventId: string, detail: Record<string, unknown>, summary: Record<string, unknown>) {
  await trx.raw(
    `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, request_id, idempotency_key, duration_ms)
     values (?, 'user', ?, ?, 'accounting.supersede_blocked', 'write', 'success', 'app', ?::jsonb, ?::jsonb, ?, ?, 0)`,
    [generateEntityId(undefined, "aud"), input.by, input.tenantId, JSON.stringify({ role, event_id: eventId, ...detail }), JSON.stringify({ outbox_id: outboxId, type: orig.type, ...summary }), input.correlationId ?? null, `${eventId}:supersede:${role}`])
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

  // Everything that needs the network or a module service is read BEFORE the transaction: nothing slow runs under the lock, and the transaction
  // needs no second connection. It is skipped when a replacement already exists (nothing new will be made).
  const fresh = first.status === "failed_permanent" && !(await replacementOf(pg(c), input.tenantId, first.event_id))
  const erpPeriods: Periods = fresh ? await (input.closedPeriods ?? defaultClosedPeriods)(c, input.tenantId, input.newDate) : null
  const gate = fresh && !input.dryRun ? await erpEligible(c, input.tenantId, input.env ?? process.env) : null
  const business = gate?.ok ? await erpBusinessOf(c, input.tenantId) : null

  // Everything that decides the outcome is read again INSIDE the transaction, under the lock, at dry run and at execute alike. The lock is taken on
  // this transaction, so it is held exactly until the commit or rollback that ends the writes.
  const outcome: SupersedeResult | { superseded_by_other: string } = await pg(c).transaction((trx: any) => withOrderCreditLock(trx, input.tenantId, orderId, async () => {
    const { rows: found } = await trx.raw(`select * from foulad_erp_outbox where event_id = ? and tenant_id = ? and deleted_at is null for update`, [input.originalEventId, input.tenantId])
    const orig = found[0]
    if (!orig) throw refuse("not_found", "supersede_original_not_found", "No such event for this business")
    const payload = orig.payload
    const fromDate = typeof payload?.date === "string" ? payload.date.slice(0, 10) : ""
    if (orig.status === "skipped" && orig.last_error_reason === "closed_period") throw refuse("unprocessable", "payload_not_stored", "Core skipped this fact for a filed period and kept only its ids; it cannot be corrected until Core can rebuild it")
    if (orig.status !== "failed_permanent" || orig.meta?.erp_code !== "period_closed") throw refuse("conflict", "not_period_blocked", "Only an event ERP refused with period_closed can be superseded")
    if (!payload || payload.event_id !== orig.event_id || payload.type !== orig.type || payload.order_id !== orderId || !DATE.test(fromDate)) throw refuse("unprocessable", "payload_not_stored", "The refused event has no stored payload with a date")
    const newId = correctionEventId(orig.event_id, input.newDate)
    if (newId.length > 96) throw refuse("invalid_input", "supersede_event_id_too_long", "The correction event id would exceed 96 characters")
    const base = { dry_run: !!input.dryRun, original_event_id: orig.event_id, new_event_id: newId, type: orig.type as string, from_date: fromDate, to_date: input.newDate }
    const at = (input.now ?? new Date()).toISOString()
    const claimedBy: string | null = orig.meta?.superseded_by ?? null

    const existing = await replacementOf(trx, input.tenantId, orig.event_id)
    if (existing) {
      if (!input.dryRun) {
        await trx.raw(`update foulad_erp_outbox set supersedes = ?, updated_at = now() where id = ? and supersedes is null`, [orig.event_id, existing.id])
        if (claimedBy !== existing.event_id) {
          await claimOriginal(trx, orig, input.tenantId, { superseded_by: existing.event_id, superseded_at: at, superseded_by_actor: input.by, supersede_reason: reason })
          await audit(trx, input, orig, "original", orig.id, orig.event_id, { superseded_by: existing.event_id, recovered: "claim_restored", reason }, {})
        }
      }
      // Committed (a restored claim must survive); the refusal is raised after the transaction.
      if (existing.event_id !== newId) return { superseded_by_other: existing.event_id }
      return { ...base, amount: money(mil(payload.amount)), remaining_eligible: "unchanged", already: true as const }
    }

    // No replacement exists. A claim that is still there is stranded and does not block: this correction takes it over.
    await assertOpenPeriod(c, trx, input, orig, fromDate, erpPeriods)
    const cap = await remainingEligible(trx, input.tenantId, orig)
    if (cap.amount > cap.remaining) throw refuse("conflict", "superseding_amount_exceeds_remaining", "The correction would exceed what is still eligible on this order", { amount: money(cap.amount), remaining_eligible: money(Math.max(0, cap.remaining)) })
    const event = { ...payload, event_id: newId, date: input.newDate }
    const violation = erpContractViolation(event)
    if (violation) throw refuse("unprocessable", "correction_invalid", `The corrected event would not pass the contract: ${violation}`)
    const result: SupersedeResult = { ...base, amount: money(cap.amount), remaining_eligible: money(cap.remaining) }
    if (input.dryRun) return result
    if (!gate) throw refuse("conflict", "correction_not_created", "The event changed while the correction was being prepared; try again")
    if (!gate.ok || !business) throw refuse("conflict", "correction_not_created", `The correction could not be queued: ${gate.ok ? "no_ledger" : gate.reason}`, { status: "skipped" })
    const taken = await trx.raw(`select 1 from foulad_erp_outbox where event_id = ? and deleted_at is null`, [newId])
    if (taken.rows.length) throw refuse("conflict", "correction_not_created", "A different event already uses the correction's event id", { status: "refused" })

    await claimOriginal(trx, orig, input.tenantId, { superseded_by: newId, superseded_at: at, superseded_by_actor: input.by, supersede_reason: reason })
    const rowId = generateEntityId(undefined, "erpo")
    await trx.raw(
      `insert into foulad_erp_outbox (id, event_id, supersedes, tenant_id, erp_business_id, type, source_id, payload, depends_on, meta, actor_type, actor_id, correlation_id, status, attempts, next_attempt_at)
       values (?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, 'user', ?, ?, 'pending', 0, ?)`,
      [rowId, newId, orig.event_id, input.tenantId, business.erp_business_id, orig.type, orig.source_id, JSON.stringify(event), JSON.stringify(Array.isArray(orig.depends_on) ? orig.depends_on : []),
        JSON.stringify({ supersedes: orig.event_id, corrects_event_id: orig.event_id, correction: { kind: "accounting_date", from_date: fromDate, to_date: input.newDate, amount: money(cap.amount), remaining_eligible_before: money(cap.remaining), reason, by: input.by, at, ...(claimedBy ? { recovered_claim: claimedBy } : {}) } }),
        input.by, input.correlationId ?? null, new Date()])
    // Two audit rows that name each other: the original (superseded by) and the replacement (supersedes).
    const dates = { from_date: fromDate, to_date: input.newDate, reason }
    await audit(trx, input, orig, "original", orig.id, orig.event_id, { superseded_by: newId, ...dates }, { amount: money(cap.amount) })
    await audit(trx, input, orig, "replacement", rowId, newId, { supersedes: orig.event_id, ...dates }, { amount: money(cap.amount) })
    // A period filed while this transaction was writing: nothing of the correction is kept.
    if (await filedPeriodOf(c, input.tenantId, orig.type, event, trx)) throw refuse("conflict", "superseding_date_in_closed_period", "The corrected date fell into a period filed while the correction was being made")
    return result
  }))
  if ("superseded_by_other" in outcome) throw refuse("conflict", "already_superseded", "This event was already superseded by another correction", { superseded_by: outcome.superseded_by_other })
  return outcome
}
