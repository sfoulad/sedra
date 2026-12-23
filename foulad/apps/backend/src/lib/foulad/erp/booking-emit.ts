import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { vatRegistrationOf } from "../vat"
import { cancellationTerms } from "../booking/engine"
import { notAReversalRefund } from "./emit"
import { actorFrom, enqueueErpEvent, erpEligible, erpSyncEnabled } from "./outbox"
import { settleDeterministic, type EnqueueSettled as EnqueueResult } from "./enqueue-settle"
import { booksStartFor, ensureErpBusiness, placedBeforeBooks } from "./business"
import { HELD_BOOKING_UNCONFIRMED, planBookingEvents, bookingKey } from "./booking-wire"

/**
 * Booking financial lifecycle to the ERP outbox (booking-wire.ts has the mapping and the open questions Q1 to Q5 of contracts issue 39).
 * Called by the booking status subscriber (completed, cancelled, no_show), by the offline payment reversal of a booking, and by the
 * catch-up sweep. Every row is stored `held` (reason erp_booking_unconfirmed): nothing is delivered until ERP confirms the mapping
 * and a person releases it. Same gates as every emitter (SEDRA_ERP_SYNC, eligible business); tenant derived from the booking row;
 * idempotent because every event id derives from the booking or the money record.
 */
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export const BOOKING_FINANCIAL_STATUSES = ["completed", "cancelled", "no_show"] as const

export async function emitBookingFinancials(c: any, bookingId: string, correlationId: string | null = null, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult[]> {
  if (!erpSyncEnabled(env)) return [{ status: "skipped", reason: "disabled" }]
  const { rows: [b] } = await pg(c).raw(
    `select b.id, b.tenant_id, b.service_id, b.customer_id, b.guest, b.price::text as price, b.currency_code, b.status, b.paid_amount::text as paid_amount, b.deposit_amount::text as deposit_amount,
            b.starts_at, b.created_at, b.updated_at, b.cancellation, b.policy_snapshot, b.payment_collection_id, b.created_by, s.tax_inclusive
       from foulad_booking b left join foulad_booking_service s on s.id = b.service_id where b.id = ? and b.deleted_at is null limit 1`, [bookingId])
  if (!b) return [{ status: "skipped", reason: "booking_not_found" }]
  if (!(BOOKING_FINANCIAL_STATUSES as readonly string[]).includes(b.status)) return [{ status: "skipped", reason: "not_a_financial_status" }]
  const gate = await erpEligible(c, b.tenant_id, env)
  if (!gate.ok) return [{ status: "skipped", reason: gate.reason }]
  const biz = await ensureErpBusiness(c, b.tenant_id, { booksStartAt: booksStartFor(b.created_at) })
  const pre = placedBeforeBooks(biz, b.created_at)
  const tenantId = b.tenant_id as string

  // Retained fee: what the cancellation recorded; a no-show is priced as a cancellation at the moment it was marked (the visit time has passed).
  const terms = b.status === "cancelled" ? b.cancellation : cancellationTerms({ ...b, price: b.price, paid_amount: b.paid_amount, deposit_amount: b.deposit_amount }, new Date(b.updated_at), false)
  const at = b.status === "cancelled" ? b.cancellation?.at ?? b.updated_at : b.updated_at

  // The gateway deposit and its refunds (Medusa), then the offline records of the booking (receipts, refunds, reversals).
  let depositEventIds: string[] = []
  let depositAdvance = "0"
  const refunds: Array<{ id: string; amount: unknown; created_at: any }> = []
  if (b.payment_collection_id) {
    const { rows: pays } = await pg(c).raw(`select p.id, p.amount::text as amount from payment p where p.payment_collection_id = ? and p.deleted_at is null and p.captured_at is not null`, [b.payment_collection_id])
    depositEventIds = pays.map((p: any) => `pay_${p.id}:deposit`)
    depositAdvance = pays.reduce((s: number, p: any) => s + Number(p.amount), 0).toFixed(3)
    if (pays.length) {
      const { rows } = await pg(c).raw(
        `select r.id, r.amount::text as amount, r.created_at from refund r where r.payment_id = any(?) and r.deleted_at is null and r.status <> 'failed' and ${notAReversalRefund("r")} order by r.created_at asc`, [pays.map((p: any) => p.id)])
      refunds.push(...rows)
    }
  }
  const { rows: recs } = await pg(c).raw(
    `select r.id, r.kind, r.amount::text as amount, r.currency_code, r.method, r.received_at, r.created_at, r.note, r.reverses_id, r.medusa_payment_id,
            o.id as original_id, o.amount::text as original_amount, o.medusa_payment_id as original_payment_id
       from foulad_payment_record r left join foulad_payment_record o on o.id = r.reverses_id and o.deleted_at is null
      where r.tenant_id = ? and r.target_type = 'booking' and r.target_id = ? and r.deleted_at is null order by r.created_at asc`, [tenantId, b.id])
  const receipts = recs.filter((r: any) => r.kind === "payment" && !r.medusa_payment_id).map((r: any) => ({ id: r.id, amount: r.amount, received_at: r.received_at, method: r.method, currency_code: r.currency_code }))
  refunds.push(...recs.filter((r: any) => r.kind === "refund" && !r.medusa_payment_id).map((r: any) => ({ id: r.id, amount: r.amount, created_at: r.created_at })))
  const reversals = recs.filter((r: any) => r.kind === "reversal" && r.original_id).map((r: any) => ({
    id: r.id, amount: r.amount, created_at: r.created_at, reason: r.note, original: { record_id: r.original_id, amount: r.original_amount, currency: r.currency_code, medusa_payment_id: r.original_payment_id },
  }))

  const plan = planBookingEvents({
    booking: { id: b.id, service_id: b.service_id, customer_id: b.customer_id, guest: b.guest, price: b.price, currency_code: b.currency_code, tax_inclusive: b.tax_inclusive !== false, starts_at: b.starts_at, created_at: b.created_at, invoice_at: at, status: b.status, paid_amount: b.paid_amount },
    retained: terms?.retained ?? 0, depositAdvance, depositEventIds, receipts, refunds, reversals, cancelledAt: at,
  }, { timeZone: gate.tenant.timezone, vatRegistered: vatRegistrationOf(gate.tenant).registered })

  const actor = actorFrom(b.created_by, correlationId ?? b.id)
  const out: EnqueueResult[] = []
  for (const p of plan) {
    const eventId = p.built.ok ? p.built.event.event_id : `${p.type.replace(/\W/g, "_")}_${bookingKey(b.id)}_${p.sourceId}:unbuildable`.slice(0, 96)
    out.push(settleDeterministic(c, await enqueueErpEvent(c, {
      tenantId, type: p.type, eventId, sourceId: p.sourceId, event: p.built.ok ? p.built.event : null, failure: p.built.ok ? undefined : p.built.reason, actor,
      dependsOn: p.dependsOn, preLedger: pre, hold: HELD_BOOKING_UNCONFIRMED, meta: { ...(p.built.ok && p.built.core ? { core: p.built.core } : {}), booking_lifecycle: p.meta },
    }, env), `booking ${p.type}`))
  }
  return out
}
