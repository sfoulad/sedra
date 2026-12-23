import { createHash } from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { generateEntityId } from "@medusajs/framework/utils"
import { FouladError } from "../errors"
import { enqueueErpEvent, filedPeriodOf, findByEventId, findByEventIdOn, sameFinancialContent } from "./outbox"
import { erpContractViolation, invoicedEventId } from "./events"
import { withCreditLock } from "./credit-lock"
import { withOrderCreditLock } from "../order-credit-lock"
import { withHolderSlot } from "../refund-lock"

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
 *    The check runs at dry run and again at execute, inside the per-order credit lock, and once more when the replacement is built (a period filed in between
 *    refuses the correction and the transaction rolls back: no claim and no skipped row survive).
 *  - Amount cap: the replacement carries the original amount; it must fit what is still eligible on the order (invoice total less every live credit or
 *    receipt of the same kind, re-read inside the lock): `superseding_amount_exceeds_remaining`. Only payment.refunded and payment.captured can be superseded; a live
 *    return or cancellation on the order has no stored amount, so the basis is unknown and the call is refused (`superseding_amount_basis_unknown`).
 *  - Atomic and durable (owner directive 2026-12-23): the claim of the original (superseded_by, who, when, why), the replacement row and BOTH audit rows are
 *    written on ONE database transaction that also holds the order credit lock (`withOrderCreditLock` on that transaction, so the lock and the writes
 *    die together on a crash or a lost connection). A kill, a throw or a lost connection at any point leaves nothing or everything: the original is never
 *    superseded without its replacement and never twice. There is no undo step to lose. The replacement id is deterministic (`correctionEventId`) and
 *    its unique index refuses a duplicate even if the lock were bypassed; the claim is a guarded update (superseded_by set only while null). A replay
 *    answers `already: true` only after reading the replacement and checking tenant, `supersedes` and content; an original whose recorded replacement does not
 *    exist (damage from before this change) is refused with `supersede_replacement_missing` and handled by supersede-recovery.ts.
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
  /** Test seam only (crash-safety tests): not an input of the capability. Called with the transaction at each write point of the execute. */
  fault?: (point: SupersedeFaultPoint, trx: any) => Promise<void> | void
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

/** Test seam (never reachable from the capability): called with the transaction at each point of the execute, so a test can throw or kill the connection there. */
export type SupersedeFaultPoint = "after_lock" | "after_claim" | "after_insert" | "after_audit_original" | "after_audit_replacement" | "before_commit"

/** A container whose PG connection is the transaction: every read inside the lock sees the same snapshot and uses no other pooled connection. */
const onTrx = (c: any, trx: any) => ({ resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? trx : c.resolve(k)) })

/** Audit row on the transaction, same table and columns as createAuditLogs; once per (capability, idempotency key). Never swallows an error: the transaction must fail with it. */
async function insertAudit(trx: any, row: { actor_id: string; tenant_id: string; idempotency_key: string; request_id: string | null; input_redacted: Record<string, unknown>; result_summary: Record<string, unknown> }) {
  await trx.raw(
    `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, request_id, idempotency_key, duration_ms)
     select ?, 'user', ?, ?, 'accounting.supersede_blocked', 'write', 'success', 'app', ?::jsonb, ?::jsonb, ?, ?, 0
      where not exists (select 1 from foulad_audit_log where tenant_id = ? and capability = 'accounting.supersede_blocked' and idempotency_key = ? and deleted_at is null)`,
    [generateEntityId(undefined, "aud"), row.actor_id, row.tenant_id, JSON.stringify(row.input_redacted), JSON.stringify(row.result_summary), row.request_id, row.idempotency_key, row.tenant_id, row.idempotency_key])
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
  const decide = async (ct: any, read: (id: string) => Promise<any>): Promise<{ done: SupersedeResult } | { done?: undefined; orig: any; newId: string; event: any; fromDate: string; cap: { remaining: number; amount: number }; result: SupersedeResult }> => {
    const orig = await read(input.originalEventId)
    if (!orig || orig.tenant_id !== input.tenantId) throw refuse("not_found", "supersede_original_not_found", "No such event for this business")
    const payload = orig.payload
    const fromDate = typeof payload?.date === "string" ? payload.date.slice(0, 10) : ""
    if (orig.status === "skipped" && orig.last_error_reason === "closed_period") throw refuse("unprocessable", "payload_not_stored", "Core skipped this fact for a filed period and kept only its ids; it cannot be corrected until Core can rebuild it")
    if (orig.status !== "failed_permanent" || orig.meta?.erp_code !== "period_closed") throw refuse("conflict", "not_period_blocked", "Only an event ERP refused with period_closed can be superseded")
    if (!payload || payload.event_id !== orig.event_id || payload.type !== orig.type || payload.order_id !== orderId || !DATE.test(fromDate)) throw refuse("unprocessable", "payload_not_stored", "The refused event has no stored payload with a date")
    const newId = correctionEventId(orig.event_id, input.newDate)
    if (newId.length > 96) throw refuse("invalid_input", "supersede_event_id_too_long", "The correction event id would exceed 96 characters")
    const base = { dry_run: !!input.dryRun, original_event_id: orig.event_id, new_event_id: newId, type: orig.type as string, from_date: fromDate, to_date: input.newDate }
    const event = { ...payload, event_id: newId, date: input.newDate }
    const recorded = typeof orig.meta?.superseded_by === "string" ? orig.meta.superseded_by : null
    if (recorded) {
      // Success only when the recorded replacement really exists and is this correction (tenant, reference and content all match).
      const rep = await read(recorded)
      const intact = !!rep && rep.tenant_id === input.tenantId && rep.meta?.supersedes === orig.event_id && rep.payload?.event_id === recorded
      if (!intact) throw refuse("conflict", "supersede_replacement_missing", "This event is marked as superseded but its replacement does not exist; it needs recovery and nothing was changed", { superseded_by: recorded })
      if (recorded === newId) {
        if (!sameFinancialContent(rep.payload, event)) throw refuse("conflict", "supersede_replacement_missing", "The stored replacement does not match this correction; nothing was changed", { superseded_by: recorded })
        return { done: { ...base, amount: money(mil(payload.amount)), remaining_eligible: "unchanged", already: true as const } as SupersedeResult }
      }
      throw refuse("conflict", "already_superseded", "This event was already superseded by another correction", { superseded_by: recorded })
    }
    // Damage from before the atomic flow can leave a live replacement under an original that does not point at it: never create a second one.
    const { rows: live } = await pg(ct).raw(`select event_id from foulad_erp_outbox where deleted_at is null and tenant_id = ? and meta->>'supersedes' = ? limit 1`, [input.tenantId, orig.event_id])
    if (live[0]) throw refuse("conflict", "supersede_replacement_exists", "A replacement of this event already exists although the event does not point at it; it needs recovery and nothing was changed", { replacement: live[0].event_id })
    await assertOpenPeriod(ct, input, orig, fromDate)
    const cap = await remainingEligible(ct, input.tenantId, orig)
    if (cap.amount > cap.remaining) throw refuse("conflict", "superseding_amount_exceeds_remaining", "The correction would exceed what is still eligible on this order", { amount: money(cap.amount), remaining_eligible: money(Math.max(0, cap.remaining)) })
    const violation = erpContractViolation(event)
    if (violation) throw refuse("unprocessable", "correction_invalid", `The corrected event would not pass the contract: ${violation}`)
    return { orig, newId, event, fromDate, cap, result: { ...base, amount: money(cap.amount), remaining_eligible: money(cap.remaining) } as SupersedeResult }
  }

  if (input.dryRun) {
    // Read-only: the same decision under the same lock, no transaction of its own.
    const d = await withCreditLock(c, input.tenantId, orderId, () => decide(c, (id) => findByEventId(c, id)))
    return d.done ?? d.result
  }

  const at = (input.now ?? new Date()).toISOString()
  const fault = async (point: SupersedeFaultPoint, trx: any) => { await input.fault?.(point, trx) }
  // One holder slot (at most pool - 3 per process), then ONE transaction that takes the credit lock, decides, and writes everything.
  return withHolderSlot(() => pg(c).transaction(async (trx: any) => withOrderCreditLock(trx, input.tenantId, orderId, async () => {
    const ct = onTrx(c, trx)
    await fault("after_lock", trx)
    const d = await decide(ct, (id) => findByEventIdOn(trx, id))
    if (d.done) return d.done
    const { orig, newId, event, fromDate, cap, result } = d
    // The row lock on the original serialises any other writer of it (retry_failed included) until commit.
    await trx.raw(`select id from foulad_erp_outbox where id = ? and deleted_at is null for update`, [orig.id])
    // Claim, with everything the original gets, in ONE guarded statement (compare-and-set).
    const claim = await trx.raw(
      `update foulad_erp_outbox set meta = coalesce(meta, '{}'::jsonb) || ?::jsonb, updated_at = now()
        where id = ? and tenant_id = ? and status = 'failed_permanent' and meta->>'erp_code' = 'period_closed' and meta->>'superseded_by' is null and deleted_at is null returning id`,
      [JSON.stringify({ superseded_by: newId, superseded_at: at, superseded_by_actor: input.by, supersede_reason: reason }), orig.id, input.tenantId])
    if (!claim.rows?.length) throw refuse("conflict", "already_superseded", "This event was just superseded by another correction")
    await fault("after_claim", trx)
    const created = await enqueueErpEvent(ct, {
      tenantId: input.tenantId, type: orig.type, eventId: newId, sourceId: orig.source_id, event,
      actor: { type: "user", id: input.by, correlation_id: input.correlationId ?? null },
      dependsOn: Array.isArray(orig.depends_on) ? orig.depends_on : [],
      meta: { supersedes: orig.event_id, corrects_event_id: orig.event_id, correction: { kind: "accounting_date", from_date: fromDate, to_date: input.newDate, amount: money(cap.amount), remaining_eligible_before: money(cap.remaining), reason, by: input.by, at } },
    }, input.env ?? process.env, { trx })
    // A period filed since the check is refused here and nothing of this transaction survives (no skipped row, no claim).
    if (created.status === "skipped" && created.reason === "closed_period") throw refuse("conflict", "superseding_date_in_closed_period", "The corrected date fell into a period filed while the correction was being made")
    const ok = created.status === "created" && created.row.status === "pending"
    if (!ok) throw refuse("conflict", "correction_not_created", created.status === "skipped" ? `The correction could not be queued: ${created.reason}` : created.status === "exists" ? "A row already uses the correction's event id" : "A different event already uses the correction's event id", { status: created.status })
    await fault("after_insert", trx)
    // Two audit rows that name each other (actor and reason only; no payload, no secrets), in the same transaction: a committed supersession always has them.
    const audit = (role: "original" | "replacement", outboxId: string, eventId: string, other: Record<string, string>) => insertAudit(trx, {
      actor_id: input.by, tenant_id: input.tenantId, idempotency_key: `${eventId}:supersede:${role}`, request_id: input.correlationId ?? null,
      input_redacted: { role, event_id: eventId, ...other, from_date: fromDate, to_date: input.newDate, reason }, result_summary: { outbox_id: outboxId, type: orig.type, amount: money(cap.amount) },
    })
    await audit("original", orig.id, orig.event_id, { superseded_by: newId })
    await fault("after_audit_original", trx)
    await audit("replacement", created.row.id, newId, { supersedes: orig.event_id })
    await fault("after_audit_replacement", trx)
    await fault("before_commit", trx)
    return result
  })))
}
