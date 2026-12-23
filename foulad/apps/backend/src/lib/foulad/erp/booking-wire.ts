import { BAHRAIN_VAT_RATE } from "../provision"
import {
  buildCapturedEvent, buildInvoicedEvent, buildRefundedEvent, buildReversedEvent, depositEventId, localDate, roundMoney,
  type Built, type CapturedEvent, type InvoicedEvent, type InvoicedCore, type RefundedEvent, type ReversedEvent,
} from "./events"

/**
 * Booking financial lifecycle -> existing ERP event types, on the contract ERP ACCEPTED (sedra-erp docs/core-contracts/erp-booking-advances.md,
 * sedra-erp#125, deployed; answers to contracts issue 39 comments 7927059224 and 7958322728). Pure: no container, no database. Nothing here is
 * delivered: the emitter (booking-emit.ts) stores every mapped row `held` with reason erp_booking_unconfirmed, which is NEVER releasable
 * (release-allowlist.ts) until booking readiness has its own independent default-OFF gate (owner directive 2026-12-22). No new wire type, no new
 * outbox type, no migration: only fields ERP already accepts on existing types.
 *
 *   key        order_id = `bkg_<booking id>` (a booking id already starts with `bkg_`)
 *   deposit    deposit.received pay_<payment>:deposit (booking-independent emitter, events.ts): order_id = key (informational), provider for a card gateway
 *   completed  order.invoiced `inv_<key>:invoiced`, one service line from the booking price snapshot, `advances` = the deposits it absorbs, explicit
 *              and atomic (ERP never allocates by itself); depends_on every deposit it names (and the refunds and reversals of those deposits before it)
 *   balance    payment.captured `pay_<payment record>:captured` on the key, after the invoice (offline receipts)
 *   cancelled  NO order.cancelled (ERP refuses it for a never-invoiced order): the deposit is refunded with payment.refunded + advance_event_id,
 *              no credit note, no VAT; a retained fee emits NOTHING (see RETAINED_FEE_INVOICE_BLOCKED_BY)
 *   no_show    nothing (the retained fee is not emitted)
 *   reversed   payment.reversed on the key, original_event_id = the deposit (or the offline receipt), depends_on it; accepted for a never-invoiced key
 *
 * Order of events on one deposit (ERP caps are cumulative over refunds, allocations and reversals, so delivery order is part of the contract):
 * deposit -> every later money event on that deposit depends on the one before it, by accounting instant. An invoice that applies a deposit is one
 * link of that chain; a refund after it is allowed only while the deposit still holds an unapplied remainder.
 *
 * What cannot be mapped is never invented and never sent: it becomes a `held` row with reason HELD_BOOKING_UNMAPPED:<code>, no event payload, outside
 * the release catalogue, so a person sees it in accounting.sync_status (offline receipts and offline refunds with no deposit event to name, a refund of
 * an already-applied deposit that needs a credit note, a reversal or refund dated before its deposit).
 *
 * VAT: the service line is priced net of the VAT Core would charge (rate 10, only when the business is registered); ERP applies its own template and
 * holds the event with tax_registration_unknown when the date has no registration status.
 */
export const HELD_BOOKING_UNCONFIRMED = "erp_booking_unconfirmed"
/** Hold reason of a booking fact that has no accepted ERP mapping (suffix `:<code>`). Not in the release catalogue: never releasable. */
export const HELD_BOOKING_UNMAPPED = "erp_booking_unmapped"
/** ERP's accepted booking contract document, for row meta and docs. */
export const BOOKING_ERP_CONTRACT = "sedra-erp docs/core-contracts/erp-booking-advances.md"
/**
 * A retained cancellation or no-show fee is NOT invoiced (owner, 2026-12-22): its VAT treatment and revenue recognition wait for the VAT
 * compliance decision (#338; ERP erp-booking-advances.md answer 5: "do not emit one until the hold is lifted"). This is a constant, not a flag:
 * nothing turns the emission on. The part of a deposit a cancellation retains therefore stays a customer advance in ERP.
 */
export const RETAINED_FEE_INVOICE_BLOCKED_BY = "vat_compliance_decision_338"

export const bookingKey = (bookingId: string) => (bookingId.startsWith("bkg_") ? bookingId : `bkg_${bookingId}`)
export const bookingInvoicedEventId = (bookingId: string) => `inv_${bookingKey(bookingId)}:invoiced`
export const bookingReceiptEventId = (paymentRecordId: string) => `pay_${paymentRecordId}:captured`

export type BookingSnapshot = {
  id: string; service_id: string; customer_id?: string | null; guest?: any; price: unknown; currency_code: string; tax_inclusive?: boolean
  /** The instant the booking reached its financial status (completed): the invoice is dated from it, in the business time zone. Never "now". */
  invoice_at?: unknown; starts_at?: unknown; created_at?: unknown
}
type Opts = { timeZone?: string; vatRegistered: boolean }
export type BookingAdvance = { advance_event_id: string; amount: number }
export type BookingInvoiceCore = InvoicedCore & { booking_id: string; kind: "service"; vat_treatment: "service_standard"; deposit_advance: string }

const BHD = "bhd"
const fils = (v: unknown) => Math.round(roundMoney(v, BHD) * 1000)
const fromFils = (n: number) => n / 1000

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

/** The pseudo order the invoice builder prices: one service line from the booking price snapshot. */
function bookingOrder(b: BookingSnapshot, amount: number, opts: Opts) {
  const { net, tax } = splitBookingPrice(amount, b.tax_inclusive !== false, opts.vatRegistered)
  return {
    id: bookingKey(b.id), currency_code: b.currency_code, created_at: b.invoice_at, customer_id: b.customer_id ?? null, metadata: {},
    customer: { first_name: b.guest?.name ?? null, last_name: null },
    items: [{ id: b.service_id, variant_sku: b.service_id, quantity: 1, subtotal: net, discount_subtotal: 0, tax_total: tax }],
    shipping_methods: [], total: roundMoney(net + tax, BHD),
  }
}

/**
 * The invoice of a completed booking (the full price). `advances` are the deposits it absorbs (see planBookingEvents); each is capped here at what the
 * invoice owes, so the sum never passes Core's expected invoice total (ERP allocation_exceeds_invoice stays its own backstop).
 * A retained-fee invoice is REFUSED by design (RETAINED_FEE_INVOICE_BLOCKED_BY): the kind exists so the guard is explicit and tested.
 */
export function buildBookingInvoiceEvent(b: BookingSnapshot, kind: "service" | "retained_fee", amount: unknown, advances: BookingAdvance[], opts: Opts): Built<InvoicedEvent, BookingInvoiceCore> {
  if (kind !== "service") return { ok: false, reason: "invalid_input" }
  if (b.invoice_at === undefined || b.invoice_at === null) return { ok: false, reason: "invalid_input" }   // an undated invoice is never given today's date
  const amt = roundMoney(amount, BHD)
  if (!Number.isFinite(amt) || amt <= 0) return { ok: false, reason: "invalid_amount" }
  const built = buildInvoicedEvent(bookingOrder(b, amt, opts), { timeZone: opts.timeZone, vatRegistered: opts.vatRegistered })
  if (!built.ok) return built
  const allocated = advances.reduce((s, a) => s + fils(a.amount), 0)
  if (advances.some((a) => !(fils(a.amount) > 0)) || allocated > fils(built.core.expected_invoice_total)) return { ok: false, reason: "invalid_amount" }
  return {
    ok: true,
    event: { ...built.event, event_id: bookingInvoicedEventId(b.id), ...(advances.length ? { advances: advances.map((a) => ({ advance_event_id: a.advance_event_id, amount: fromFils(fils(a.amount)) })) } : {}) },
    core: { ...built.core, booking_id: b.id, kind: "service", vat_treatment: "service_standard", deposit_advance: fromFils(allocated).toFixed(3) },
  }
}

/** An offline receipt recorded on the booking (the balance paid at the location), as payment.captured on the key. Dated by the receipt's own date. */
export function buildBookingReceiptEvent(b: { id: string }, rec: { id: string; amount: unknown; received_at: string | Date; method: string; currency_code: string }, opts: { timeZone?: string }): Built<CapturedEvent, { currency: string; provider_id: string | null }> {
  const built = buildCapturedEvent({ id: rec.id, amount: rec.amount, currency_code: rec.currency_code, captured_at: rec.received_at, provider_id: null, captures: [] }, bookingKey(b.id), { timeZone: opts.timeZone, offlineMethod: rec.method })
  return built.ok ? { ok: true, event: { ...built.event, event_id: bookingReceiptEventId(rec.id) }, core: built.core } : built
}

/** The refund of a booking deposit: payment.refunded on the key naming the deposit (`advance_event_id`), with none of the credit-note fields. */
export function buildBookingAdvanceRefundEvent(b: { id: string; currency_code: string }, refund: { id: string; amount: unknown; created_at: string | Date }, advanceEventId: string, opts: { timeZone?: string }): Built<RefundedEvent> {
  const built = buildRefundedEvent(refund, bookingKey(b.id), b.currency_code, { timeZone: opts.timeZone })
  return built.ok ? { ok: true, event: { ...built.event, advance_event_id: advanceEventId }, core: undefined } : built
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
  type: "order.invoiced" | "payment.captured" | "payment.refunded" | "payment.reversed"
  built: Built<any, any>
  sourceId: string
  /** The event id the row carries (needed when `built` failed or the fact is unmapped). */
  eventId: string
  /** Event ids that must be applied before this one is sent (checked by the delivery job). */
  dependsOn: string[]
  /** Set when the fact has no accepted ERP mapping: the row is a `held` stub with this code, no event payload, never releasable. */
  unmapped?: string
  /** Core's own bookkeeping (never sent). */
  meta: Record<string, unknown>
  /** false = the row is also stored with meta.releasable:false, which the release refuses whatever the allowlist says. */
  releasable?: false
}
export type BookingDepositInput = {
  payment_id: string; amount: unknown; captured_at: string | Date
  /** True when its deposit.received row carries a real event and was not skipped or dead-lettered: only then can an invoice or refund name it. */
  usable: boolean
}
export type BookingMoneyOut = {
  id: string; amount: unknown
  /** The ACCOUNTING instant: a gateway refund's creation, an offline record's own received_at. Dates the event in the business time zone and orders the chain. */
  at: string | Date
}
export type BookingPlanInput = {
  booking: BookingSnapshot & { status: string; paid_amount: unknown }
  /** cancellationTerms().retained: informational. A retained fee is never invoiced (RETAINED_FEE_INVOICE_BLOCKED_BY). */
  retained: unknown
  deposits: BookingDepositInput[]
  receipts: Array<{ id: string; amount: unknown; received_at: string | Date; method: string; currency_code: string }>
  /** `payment_id` names the gateway deposit refunded; an offline refund record has none and cannot be mapped. */
  refunds: Array<BookingMoneyOut & { payment_id?: string | null }>
  reversals: Array<BookingMoneyOut & { reason: unknown; original: { record_id: string; amount: unknown; currency: string; medusa_payment_id?: string | null } }>
}

const at = (v: string | Date) => (v instanceof Date ? v : new Date(v)).getTime()

/**
 * The ordered ERP events one booking owes, from its status. Pure and idempotent: every id derives from the booking or the money record, so planning
 * twice gives the same ids. A status with no financial fact (hold, confirmed, expired, rescheduled, a no-show, a cancellation with nothing refunded)
 * plans nothing. Nothing is dated "now": a completed booking without its completion instant plans nothing (the invoice would be undated).
 */
export function planBookingEvents(input: BookingPlanInput, opts: Opts): PlannedBookingEvent[] {
  const b = input.booking
  const key = bookingKey(b.id)
  const inv = bookingInvoicedEventId(b.id)
  const completed = b.status === "completed"
  const invoiceAt = completed && b.invoice_at !== undefined && b.invoice_at !== null ? at(b.invoice_at as any) : null
  if (completed && invoiceAt === null) return []
  // A status with no financial fact still plans the reversal of a gateway deposit (a mistaken payment record is reversed whatever the status).
  const financial = completed || b.status === "cancelled" || b.status === "no_show"
  const out: PlannedBookingEvent[] = []
  const ref = { booking: b.id, contract: BOOKING_ERP_CONTRACT }
  const unmapped = (type: PlannedBookingEvent["type"], sourceId: string, eventId: string, code: string, extra: Record<string, unknown> = {}) =>
    out.push({ type, built: { ok: false, reason: "invalid_input" }, sourceId, eventId, dependsOn: [], unmapped: code, meta: { ...ref, unmapped: code, ...extra } })

  // Per deposit: what it still holds as an unapplied advance, and the last money event on it (the chain).
  type Dep = { eventId: string; applied: number; left: number; usable: boolean; date: string; last: string | null; order: number }
  const deps = new Map<string, Dep>()
  ;[...input.deposits].sort((x, y) => at(x.captured_at) - at(y.captured_at) || x.payment_id.localeCompare(y.payment_id)).forEach((d, i) => {
    deps.set(d.payment_id, { eventId: depositEventId(d.payment_id), applied: 0, left: fils(d.amount), usable: d.usable, date: localDate(d.captured_at, opts.timeZone), last: null, order: i })
  })

  type Move = { kind: "refund" | "reversal"; at: number; id: string; row: any }
  const moves: Move[] = [
    ...input.refunds.map((r) => ({ kind: "refund" as const, at: at(r.at), id: r.id, row: r })),
    ...input.reversals.map((r) => ({ kind: "reversal" as const, at: at(r.at), id: r.id, row: r })),
  ].filter((m) => financial || (m.kind === "reversal" && !!(m.row as BookingPlanInput["reversals"][number]).original.medusa_payment_id)).sort((x, y) => x.at - y.at || x.id.localeCompare(y.id))
  const receiptIds = new Set(input.receipts.map((r) => r.id))

  let invoiced = false
  const doMove = (m: Move) => {
    const afterInvoice = invoiced
    if (m.kind === "refund") {
      const r = m.row as BookingPlanInput["refunds"][number]
      const eventId = `ref_${r.id}:refunded`
      const d = r.payment_id ? deps.get(r.payment_id) : undefined
      if (!r.payment_id) return unmapped("payment.refunded", r.id, eventId, "offline_refund_has_no_deposit_event", afterInvoice ? { requires_credit_note: true } : {})
      if (!d || !d.usable) return unmapped("payment.refunded", r.id, eventId, "deposit_event_not_available")
      const amount = fils(r.amount)
      if (amount > d.left) return unmapped("payment.refunded", r.id, eventId, afterInvoice ? "refund_after_invoice_needs_credit_note" : "refund_exceeds_advance", afterInvoice ? { requires_credit_note: true } : {})
      const built = buildBookingAdvanceRefundEvent(b, { id: r.id, amount: r.amount, created_at: r.at }, d.eventId, opts)
      if (built.ok && built.event.date < d.date) return unmapped("payment.refunded", r.id, eventId, "refund_dated_before_deposit")
      d.left -= amount
      const dependsOn = [d.eventId, ...(d.last ? [d.last] : []), ...(afterInvoice && d.last !== inv ? [inv] : [])]
      out.push({ type: "payment.refunded", built, sourceId: r.id, eventId, dependsOn: [...new Set(dependsOn)], meta: { ...ref, advance_event_id: d.eventId, ...(afterInvoice ? { after_invoice: true } : {}) } })
      d.last = eventId
      return
    }
    const r = m.row as BookingPlanInput["reversals"][number]
    const eventId = `rev_${r.id}:reversed`
    const payId = r.original.medusa_payment_id
    if (payId) {
      const d = deps.get(payId)
      if (!d || !d.usable) return unmapped("payment.reversed", r.id, eventId, "deposit_event_not_available")
      const amount = fils(r.amount)
      if (amount > d.left) return unmapped("payment.reversed", r.id, eventId, "reversal_exceeds_advance")
      const built = buildBookingReversedEvent(b, { id: r.id, amount: r.amount, created_at: r.at, reason: r.reason }, r.original, opts)
      if (built.ok && built.event.date < d.date) return unmapped("payment.reversed", r.id, eventId, "reversal_dated_before_deposit")
      d.left -= amount
      // A reversal after the deposit was applied to the invoice relieves an allocated advance in ERP (its cap ignores allocations): never released.
      const afterAllocation = afterInvoice && d.applied > 0
      out.push({ type: "payment.reversed", built, sourceId: r.id, eventId, dependsOn: [...new Set([d.eventId, ...(d.last ? [d.last] : []), ...(afterInvoice && d.last !== inv ? [inv] : [])])], meta: { ...ref, original: d.eventId, ...(afterAllocation ? { releasable_blocked_reason: "reversal_after_allocation" } : {}) }, ...(afterAllocation ? { releasable: false as const } : {}) })
      d.last = eventId
      return
    }
    // The reversal of an offline receipt: the receipt exists as an ERP event only after the invoice.
    if (!completed || !receiptIds.has(r.original.record_id)) return unmapped("payment.reversed", r.id, eventId, "receipt_without_invoice")
    out.push({ type: "payment.reversed", built: buildBookingReversedEvent(b, { id: r.id, amount: r.amount, created_at: r.at, reason: r.reason }, r.original, opts), sourceId: r.id, eventId,
      dependsOn: [bookingReceiptEventId(r.original.record_id)], meta: { ...ref, original: bookingReceiptEventId(r.original.record_id) } })
  }

  // 1. Money moved out of a deposit before the completion, in accounting order.
  const before = invoiceAt === null ? moves : moves.filter((m) => m.at <= invoiceAt)
  const after = invoiceAt === null ? [] : moves.filter((m) => m.at > invoiceAt)
  before.forEach(doMove)

  // 2. The invoice of a completed booking, applying the deposits' remaining advance (oldest deposit first) up to what the invoice owes.
  if (completed) {
    const plain = buildBookingInvoiceEvent({ ...b, invoice_at: b.invoice_at }, "service", b.price, [], opts)
    const owes = plain.ok ? fils(plain.core.expected_invoice_total) : 0
    const advances: BookingAdvance[] = []
    const used: Dep[] = []
    let room = owes
    for (const d of [...deps.values()].sort((x, y) => x.order - y.order)) {
      if (!d.usable || d.left <= 0 || room <= 0) continue
      const take = Math.min(d.left, room)
      advances.push({ advance_event_id: d.eventId, amount: fromFils(take) })
      used.push(d); room -= take
    }
    const built = buildBookingInvoiceEvent({ ...b, invoice_at: b.invoice_at }, "service", b.price, advances, opts)
    const dependsOn = [...new Set(used.flatMap((d) => [d.eventId, ...(d.last ? [d.last] : [])]))]
    out.push({
      type: "order.invoiced", sourceId: b.id, eventId: inv, built, dependsOn,
      meta: { ...ref, kind: "service", advances: advances.map((a) => ({ advance_event_id: a.advance_event_id, amount: a.amount.toFixed(3) })), ...(input.deposits.some((d) => !d.usable) ? { deposits_not_applied: input.deposits.filter((d) => !d.usable).map((d) => depositEventId(d.payment_id)) } : {}) },
    })
    if (built.ok) {
      for (const [i, d] of used.entries()) { d.left -= fils(advances[i].amount); d.applied += fils(advances[i].amount); d.last = inv }
      invoiced = true
    }
    // 3. The balance paid at the location, after the invoice. A failed invoice leaves nothing to attach a receipt to: they wait with it.
    for (const r of input.receipts) {
      out.push({ type: "payment.captured", built: buildBookingReceiptEvent(b, r, opts), sourceId: r.id, eventId: bookingReceiptEventId(r.id), dependsOn: [inv], meta: { ...ref } })
    }
    // 4. Money out of a deposit after the invoice (the unapplied remainder only).
    after.forEach(doMove)
  } else if (financial) {
    // No invoice exists for a cancelled booking (and no fee is invoiced): an offline receipt has no ERP event to hang on.
    for (const r of input.receipts) unmapped("payment.captured", r.id, bookingReceiptEventId(r.id), "receipt_without_invoice")
  }
  return out
}
