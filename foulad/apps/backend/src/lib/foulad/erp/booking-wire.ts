import { BAHRAIN_VAT_RATE } from "../provision"
import {
  buildCancelledEvent, buildCapturedEvent, buildInvoicedEvent, buildRefundedEvent, buildReversedEvent, depositEventId, roundMoney,
  type Built, type CancelledEvent, type CapturedEvent, type InvoicedEvent, type InvoicedCore, type RefundedEvent, type ReversedEvent,
} from "./events"

/**
 * Booking financial lifecycle -> existing ERP event types (contracts issue 39, Core proposal comment 7927059224).
 * Pure: no container, no database. Nothing here is delivered: the emitter (booking-emit.ts) stores every row `held` with reason
 * HELD_BOOKING_UNCONFIRMED until ERP answers Q1 to Q5 of that proposal. No new wire type or field: each event is the exact
 * shape the ERP already accepts for an order, with a synthetic order key.
 *
 *   key        order_id = `bkg_<booking id>` (a booking id already starts with `bkg_`, so it is the key itself: no double prefix)
 *   deposit    deposit.received, unchanged (pay_<payment>:deposit, no order_id)   [Q1: may it carry the key?]
 *   completed  order.invoiced   `inv_<key>:invoiced`, one service line from the booking price snapshot
 *   balance    payment.captured `pay_<payment record>:captured` on the key, after the invoice (offline receipts of the booking)
 *   cancelled  no fee: order.cancelled `inv_<key>:cancelled`, then payment.refunded;  fee retained: order.invoiced for the fee only,
 *              then payment.refunded for the rest   [Q2 credit note for a never-invoiced deposit, Q3 advance allocation, Q5 fee as income]
 *   no_show    the retained fee as an invoice for the fee amount only (cancellationTerms.retained), nothing if no fee
 *   reversed   payment.reversed on the key, original_event_id = the deposit or receipt event   [Q4 reversal of a never-invoiced key]
 * VAT: the service line is priced net of the VAT Core would charge (rate 10, only when the business is registered); the ERP applies its
 * own template and holds the event with tax_registration_unknown when the date has no registration status. The VAT treatment of a
 * retained fee is NOT decided here: `core.vat_treatment` says "needs_compliance_validation" on it.
 */
export const HELD_BOOKING_UNCONFIRMED = "erp_booking_unconfirmed"
export const BOOKING_OPEN_QUESTIONS = ["Q1", "Q2", "Q3", "Q4", "Q5"] as const

export const bookingKey = (bookingId: string) => (bookingId.startsWith("bkg_") ? bookingId : `bkg_${bookingId}`)
export const bookingInvoicedEventId = (bookingId: string) => `inv_${bookingKey(bookingId)}:invoiced`
export const bookingCancelledEventId = (bookingId: string) => `inv_${bookingKey(bookingId)}:cancelled`
export const bookingReceiptEventId = (paymentRecordId: string) => `pay_${paymentRecordId}:captured`

export type BookingSnapshot = {
  id: string; service_id: string; customer_id?: string | null; guest?: any; price: unknown; currency_code: string; tax_inclusive?: boolean
  /** When the invoice is dated: completion, no-show or cancellation time (falls back to the service start). */ invoice_at?: unknown; starts_at?: unknown; created_at?: unknown
}
type Opts = { timeZone?: string; vatRegistered: boolean }
export type BookingInvoiceCore = InvoicedCore & { booking_id: string; kind: "service" | "retained_fee"; vat_treatment: "service_standard" | "needs_compliance_validation"; deposit_advance: string }

const BHD = "bhd"

/** Net and VAT of a gross-or-net booking price. Unregistered business: no VAT, the price is the net. */
export function splitBookingPrice(amount: unknown, taxInclusive: boolean, vatRegistered: boolean): { net: number; tax: number } {
  const gross = roundMoney(amount, BHD)
  if (!vatRegistered) return { net: gross, tax: 0 }
  if (taxInclusive) {
    const tax = roundMoney((gross * BAHRAIN_VAT_RATE) / (100 + BAHRAIN_VAT_RATE), BHD)
    return { net: roundMoney(gross - tax, BHD), tax }
  }
  return { net: gross, tax: roundMoney((gross * BAHRAIN_VAT_RATE) / 100, BHD) }
}

/** The invoice of a booking: the full price on completion, or only the retained fee (cancelled with fee, no-show). Built by the order builder from a one-line pseudo order. */
export function buildBookingInvoiceEvent(b: BookingSnapshot, kind: "service" | "retained_fee", amount: unknown, depositAdvance: unknown, opts: Opts): Built<InvoicedEvent, BookingInvoiceCore> {
  const key = bookingKey(b.id)
  const amt = roundMoney(amount, BHD)
  if (!Number.isFinite(amt) || amt <= 0) return { ok: false, reason: "invalid_amount" }
  const { net, tax } = splitBookingPrice(amt, b.tax_inclusive !== false, opts.vatRegistered)
  const order = {
    id: key, currency_code: b.currency_code, created_at: b.invoice_at ?? b.starts_at ?? b.created_at, customer_id: b.customer_id ?? null, metadata: {},
    customer: { first_name: b.guest?.name ?? null, last_name: null },
    items: [{ id: b.service_id, variant_sku: b.service_id, quantity: 1, subtotal: net, discount_subtotal: 0, tax_total: tax }],
    shipping_methods: [], total: roundMoney(net + tax, BHD),
  }
  const built = buildInvoicedEvent(order, { timeZone: opts.timeZone, vatRegistered: opts.vatRegistered })
  if (!built.ok) return built
  return {
    ok: true,
    event: { ...built.event, event_id: bookingInvoicedEventId(b.id) },
    core: { ...built.core, booking_id: b.id, kind, vat_treatment: kind === "retained_fee" ? "needs_compliance_validation" : "service_standard", deposit_advance: roundMoney(depositAdvance ?? 0, BHD).toFixed(3) },
  }
}

export function buildBookingCancelledEvent(b: { id: string; currency_code: string }, cancelledAt: string | Date, opts: { timeZone?: string }): Built<CancelledEvent> {
  const built = buildCancelledEvent({ id: bookingKey(b.id), currency_code: b.currency_code, canceled_at: cancelledAt }, opts)
  return built.ok ? { ok: true, event: { ...built.event, event_id: bookingCancelledEventId(b.id) }, core: undefined } : built
}

/** An offline receipt recorded on the booking (the balance paid at the location), as payment.captured on the key. */
export function buildBookingReceiptEvent(b: { id: string }, rec: { id: string; amount: unknown; received_at: string | Date; method: string; currency_code: string }, opts: { timeZone?: string }): Built<CapturedEvent, { currency: string; provider_id: string | null }> {
  const built = buildCapturedEvent({ id: rec.id, amount: rec.amount, currency_code: rec.currency_code, captured_at: rec.received_at, provider_id: null, captures: [] }, bookingKey(b.id), { timeZone: opts.timeZone, offlineMethod: rec.method })
  return built.ok ? { ok: true, event: { ...built.event, event_id: bookingReceiptEventId(rec.id) }, core: built.core } : built
}

/** A refund (gateway refund row or offline refund record) of a booking, on the key. */
export function buildBookingRefundEvent(b: { id: string; currency_code: string }, refund: { id: string; amount: unknown; created_at: string | Date }, opts: { timeZone?: string }): Built<RefundedEvent> {
  return buildRefundedEvent(refund, bookingKey(b.id), b.currency_code, { timeZone: opts.timeZone })
}

/** payment.reversed of a booking receipt: the original is the deposit event of the gateway payment, else the receipt event of the reversed record. */
export function buildBookingReversedEvent(
  b: { id: string },
  rev: { id: string; amount: unknown; created_at: string | Date; reason: unknown },
  original: { record_id: string; amount: unknown; currency: string; medusa_payment_id?: string | null },
  opts: { timeZone?: string },
): Built<ReversedEvent> {
  const originalEventId = original.medusa_payment_id ? depositEventId(original.medusa_payment_id) : bookingReceiptEventId(original.record_id)
  return buildReversedEvent(rev, { orderId: bookingKey(b.id), paymentRecordId: original.record_id, originalEventId, originalAmount: original.amount, currency: original.currency }, opts)
}

/* ------------------------------------------------------------------ the plan of one booking */

export type PlannedBookingEvent = {
  type: "order.invoiced" | "order.cancelled" | "payment.captured" | "payment.refunded" | "payment.reversed"
  built: Built<any, any>
  sourceId: string
  dependsOn: string[]
  /** Core's own bookkeeping (never sent): which open ERP question the row waits on, VAT note, deposit advance. */
  meta: Record<string, unknown>
}
export type BookingPlanInput = {
  booking: BookingSnapshot & { status: string; paid_amount: unknown }
  /** cancellationTerms().retained at the moment of the cancellation or no-show: the only money that becomes income without a service. */
  retained: unknown
  /** Money taken online (gateway deposit) that is a customer advance in ERP (deposit.received). */
  depositAdvance: unknown
  depositEventIds: string[]
  receipts: Array<{ id: string; amount: unknown; received_at: string | Date; method: string; currency_code: string }>
  refunds: Array<{ id: string; amount: unknown; created_at: string | Date }>
  reversals: Array<{ id: string; amount: unknown; created_at: string | Date; reason: unknown; original: { record_id: string; amount: unknown; currency: string; medusa_payment_id?: string | null } }>
  cancelledAt?: string | Date | null
}

const positive = (v: unknown) => Number.isFinite(roundMoney(v, BHD)) && roundMoney(v, BHD) > 0

/**
 * The ordered ERP events one booking owes, from its status. Pure and idempotent: every id derives from the booking or the money
 * record, so planning twice gives the same ids. A status with no financial fact (hold, confirmed, expired, rescheduled, a free
 * cancellation with nothing paid, a no-show with no fee) plans nothing. The refund of a booking is never planned from a reversal.
 */
export function planBookingEvents(input: BookingPlanInput, opts: Opts): PlannedBookingEvent[] {
  const b = input.booking
  const out: PlannedBookingEvent[] = []
  const questions = (...q: string[]) => ({ waits_on: q })
  const inv = bookingInvoicedEventId(b.id)
  const cancelled = bookingCancelledEventId(b.id)
  let anchor: string | null = null
  const invoice = (kind: "service" | "retained_fee", amount: unknown, at: unknown) => {
    out.push({
      type: "order.invoiced", sourceId: b.id, dependsOn: [],
      built: buildBookingInvoiceEvent({ ...b, invoice_at: at }, kind, amount, input.depositAdvance, opts),
      meta: { booking: b.id, kind, ...questions("Q3", ...(kind === "retained_fee" ? ["Q5"] : [])), ...(kind === "retained_fee" ? { vat_treatment: "needs_compliance_validation" } : {}) },
    })
    anchor = inv
  }
  const paid = positive(b.paid_amount)
  if (b.status === "completed") {
    invoice("service", b.price, b.invoice_at)
  } else if (b.status === "cancelled" || b.status === "no_show") {
    if (positive(input.retained)) invoice("retained_fee", input.retained, b.invoice_at ?? input.cancelledAt)
    else if (b.status === "cancelled" && paid) {
      out.push({ type: "order.cancelled", sourceId: b.id, dependsOn: [], built: buildBookingCancelledEvent(b, input.cancelledAt ?? new Date(), opts), meta: { booking: b.id, ...questions("Q2") } })
      anchor = cancelled
    }
  }
  if (!anchor) return out
  for (const r of input.receipts) {
    out.push({ type: "payment.captured", sourceId: r.id, dependsOn: [anchor], built: buildBookingReceiptEvent(b, r, opts), meta: { booking: b.id, ...questions("Q3") } })
  }
  for (const r of input.reversals) {
    const original = r.original.medusa_payment_id ? depositEventId(r.original.medusa_payment_id) : bookingReceiptEventId(r.original.record_id)
    out.push({ type: "payment.reversed", sourceId: r.id, dependsOn: [original], built: buildBookingReversedEvent(b, r, r.original, opts), meta: { booking: b.id, ...questions("Q4") } })
  }
  for (const r of input.refunds) {
    out.push({
      type: "payment.refunded", sourceId: r.id, dependsOn: [anchor, ...input.depositEventIds],
      built: buildBookingRefundEvent(b, r, opts),
      // After completion a refund needs a credit note of the invoice that Core does not send (no booking return flow): ERP answer Q2.
      meta: { booking: b.id, ...questions("Q2"), ...(b.status === "completed" ? { requires_credit_note: true } : {}) },
    })
  }
  return out
}
