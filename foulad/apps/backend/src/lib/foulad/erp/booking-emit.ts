import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { vatRegistrationOf } from "../vat"
import { notAReversalRefund } from "./emit"
import { actorFrom, enqueueErpEvent, erpEligible, erpSyncEnabled } from "./outbox"
import { settleDeterministic, type EnqueueSettled as EnqueueResult } from "./enqueue-settle"
import { booksStartFor, ensureErpBusiness, placedBeforeBooks } from "./business"
import { HELD_BOOKING_UNCONFIRMED, HELD_BOOKING_UNMAPPED, planBookingEvents } from "./booking-wire"

/**
 * Booking financial lifecycle to the ERP outbox (booking-wire.ts has the mapping, on the contract ERP accepted in sedra-erp#125).
 * Called by the booking status subscriber (completed, cancelled, no_show), by the offline payment reversal of a booking, and by the catch-up sweep.
 * Every mapped row is stored `held` (reason erp_booking_unconfirmed, NEVER releasable, see release-allowlist.ts) and a fact with no accepted mapping is a
 * payload-free `held` stub (reason erp_booking_unmapped:<code>): nothing is delivered. Same gates as every emitter (SEDRA_ERP_SYNC, eligible business);
 * tenant derived from the booking row; idempotent because every event id derives from the booking or the money record. Accounting dates come from the
 * booking's own status transition (foulad_booking_event) and the money records' own dates, in the business time zone; nothing is dated "now".
 */
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export const BOOKING_FINANCIAL_STATUSES = ["completed", "cancelled", "no_show"] as const

export async function emitBookingFinancials(c: any, bookingId: string, correlationId: string | null = null, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult[]> {
  if (!erpSyncEnabled(env)) return [{ status: "skipped", reason: "disabled" }]
  const { rows: [b] } = await pg(c).raw(
    `select b.id, b.tenant_id, b.service_id, b.customer_id, b.guest, b.price::text as price, b.currency_code, b.status, b.paid_amount::text as paid_amount,
            b.starts_at, b.created_at, b.cancellation, b.payment_collection_id, b.created_by, s.tax_inclusive
       from foulad_booking b left join foulad_booking_service s on s.id = b.service_id where b.id = ? and b.deleted_at is null limit 1`, [bookingId])
  if (!b) return [{ status: "skipped", reason: "booking_not_found" }]
  // Any other status plans only the reversal of a gateway deposit (a mistaken payment record is reversed whatever the booking's status; ERP accepts a
  // reversal on an order id with no invoice and needs no booking transition for it).
  const financial = (BOOKING_FINANCIAL_STATUSES as readonly string[]).includes(b.status)
  if (!financial && !(await pg(c).raw(`select 1 from foulad_payment_record r join foulad_payment_record o on o.id = r.reverses_id and o.deleted_at is null where r.tenant_id = ? and r.target_type = 'booking' and r.target_id = ? and r.kind = 'reversal' and r.deleted_at is null and o.medusa_payment_id is not null limit 1`, [b.tenant_id, b.id])).rows[0]) return [{ status: "skipped", reason: "not_a_financial_status" }]
  const gate = await erpEligible(c, b.tenant_id, env)
  if (!gate.ok) return [{ status: "skipped", reason: gate.reason }]
  const tenantId = b.tenant_id as string

  // The accounting instant of the status: the transition's own record (a later edit of the booking never moves it). No record, no event: never "now".
  const { rows: [st] } = await pg(c).raw(
    `select created_at from foulad_booking_event where tenant_id = ? and booking_id = ? and type = 'status' and to_status = ? and deleted_at is null order by created_at desc limit 1`, [tenantId, b.id, b.status])
  const statusAt = st?.created_at ?? (b.status === "cancelled" ? b.cancellation?.at ?? null : null)
  if (financial && !statusAt) return [{ status: "skipped", reason: "status_time_unknown" }]
  const biz = await ensureErpBusiness(c, tenantId, { booksStartAt: booksStartFor(b.created_at) })
  const pre = placedBeforeBooks(biz, b.created_at)

  // The gateway deposits (Medusa), what was refunded from each, then the offline records of the booking (receipts, refunds, reversals).
  const deposits: Array<{ payment_id: string; amount: unknown; captured_at: unknown; usable: boolean }> = []
  const refunds: Array<{ id: string; amount: unknown; at: any; payment_id?: string | null }> = []
  if (b.payment_collection_id) {
    const { rows: pays } = await pg(c).raw(`select p.id, coalesce((select sum(cp.amount) from capture cp where cp.payment_id = p.id and cp.deleted_at is null), p.amount)::text as amount, p.captured_at from payment p where p.payment_collection_id = ? and p.deleted_at is null and p.captured_at is not null`, [b.payment_collection_id])
    if (pays.length) {
      // Only a deposit whose own event is a real one (not skipped before the books, not dead-lettered) can be named by an invoice or a refund.
      const { rows: sent } = await pg(c).raw(
        `select x.source_id, x.payload->>'amount' as amount from foulad_erp_outbox x where x.deleted_at is null and x.tenant_id = ? and x.type = 'deposit.received' and x.source_id = any(?) and x.payload->>'event_id' is not null and x.status in ('pending', 'sent', 'applied')`,
        [tenantId, pays.map((p: any) => p.id)])
      // The amount ERP knows is the stored deposit event's (the captured sum, never payment.amount): caps and advances must agree with it on a partial capture.
      const ok = new Map<string, string | null>(sent.map((r: any) => [r.source_id, r.amount ?? null]))
      for (const p of pays) deposits.push({ payment_id: p.id, amount: ok.get(p.id) ?? p.amount, captured_at: p.captured_at, usable: ok.has(p.id) })
      const { rows } = await pg(c).raw(
        `select r.id, r.amount::text as amount, r.created_at, r.payment_id from refund r where r.payment_id = any(?) and r.deleted_at is null and r.status <> 'failed' and ${notAReversalRefund("r")} order by r.created_at asc`, [pays.map((p: any) => p.id)])
      refunds.push(...rows.map((r: any) => ({ id: r.id, amount: r.amount, at: r.created_at, payment_id: r.payment_id })))
    }
  }
  const { rows: recs } = await pg(c).raw(
    `select r.id, r.kind, r.amount::text as amount, r.currency_code, r.method, r.received_at, r.created_at, r.note, r.reverses_id, r.medusa_payment_id,
            o.id as original_id, o.amount::text as original_amount, o.medusa_payment_id as original_payment_id
       from foulad_payment_record r left join foulad_payment_record o on o.id = r.reverses_id and o.deleted_at is null
      where r.tenant_id = ? and r.target_type = 'booking' and r.target_id = ? and r.deleted_at is null order by r.created_at asc`, [tenantId, b.id])
  const receipts = recs.filter((r: any) => r.kind === "payment" && !r.medusa_payment_id).map((r: any) => ({ id: r.id, amount: r.amount, received_at: r.received_at, method: r.method, currency_code: r.currency_code }))
  // An offline refund is dated by its own received_at (when the money moved), a reversal by the time it was recorded.
  refunds.push(...recs.filter((r: any) => r.kind === "refund" && !r.medusa_payment_id).map((r: any) => ({ id: r.id, amount: r.amount, at: r.received_at ?? r.created_at, payment_id: null })))
  const reversals = recs.filter((r: any) => r.kind === "reversal" && r.original_id).map((r: any) => ({
    id: r.id, amount: r.amount, at: r.created_at, reason: r.note, original: { record_id: r.original_id, amount: r.original_amount, currency: r.currency_code, medusa_payment_id: r.original_payment_id },
  }))

  const plan = planBookingEvents({
    booking: { id: b.id, service_id: b.service_id, customer_id: b.customer_id, guest: b.guest, price: b.price, currency_code: b.currency_code, tax_inclusive: b.tax_inclusive !== false, starts_at: b.starts_at, created_at: b.created_at, invoice_at: statusAt, status: b.status, paid_amount: b.paid_amount },
    retained: 0, deposits: deposits as any, receipts, refunds, reversals,
  }, { timeZone: gate.tenant.timezone, vatRegistered: vatRegistrationOf(gate.tenant).registered })

  const actor = actorFrom(b.created_by, correlationId ?? b.id)
  const out: EnqueueResult[] = []
  for (const p of plan) {
    out.push(settleDeterministic(c, await enqueueErpEvent(c, {
      tenantId, type: p.type, eventId: p.eventId, sourceId: p.sourceId, event: p.built.ok && !p.unmapped ? p.built.event : null,
      failure: p.built.ok ? undefined : p.built.reason, actor, dependsOn: p.dependsOn, preLedger: pre,
      ...(p.unmapped ? { heldRow: `${HELD_BOOKING_UNMAPPED}:${p.unmapped}` } : { hold: HELD_BOOKING_UNCONFIRMED }),
      // `releasable:false` (release refuses it) marks a row that must never leave even if a catalogue ever listed its hold reason.
      meta: { ...(p.built.ok && p.built.core ? { core: p.built.core } : {}), booking_lifecycle: p.meta, ...(p.releasable === false ? { releasable: false } : {}) },
    }, env), `booking ${p.type}`))
  }
  return out
}
