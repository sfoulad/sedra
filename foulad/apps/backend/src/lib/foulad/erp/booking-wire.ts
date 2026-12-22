import { BAHRAIN_VAT_RATE } from "../provision"
import {
  buildCapturedEvent, buildInvoicedEvent, buildRefundedEvent, buildReversedEvent, depositEventId, refundedEventId, reversedEventId, roundMoney,
  type Built, type CapturedEvent, type InvoicedEvent, type InvoicedCore, type RefundedEvent, type ReversedEvent,
} from "./events"

/**
 * Booking financial lifecycle -> existing ERP event types, to the ERP's MERGED advances contract (sedra-erp #125,
 * docs/core-contracts/erp-booking-advances.md). Pure: no container, no database. Nothing here is delivered: the emitter
 * (booking-emit.ts) stores every row `held` with reason HELD_BOOKING_UNCONFIRMED; a person releases rows through the allowlisted,
 * approval-gated release. Every event is a shape the ERP accepts, on the synthetic order key.
 *
 *   key        order_id = `bkg_<booking id>` (a booking id already starts with `bkg_`, so it is the key itself: no double prefix)
 *   deposit    deposit.received `pay_<payment>:deposit` (emit.ts; provider only for credimax|benefit|tap); the link to refund and invoice is
 *              the explicit advance_event_id, never the order id
 *   completed  order.invoiced `inv_<key>:invoiced`, one service line from the price snapshot, `advances` = the deposits applied to it (each
 *              capped at the deposit's unapplied balance and at the invoice total), depends on the deposit events (and on earlier
 *              refunds/reversals of them); the balance is then payment.captured on the key (offline receipts)
 *   cancelled  NO order.cancelled (ERP keeps it 422 without an invoice): only payment.refunded with advance_event_id (the deposit),
 *              depending on the deposit event alone. A retained fee is NEVER emitted (see below); its deposit part stays an unapplied advance
 *   no_show    the same as a cancellation: refund of the non-fee part by advance_event_id, nothing else
 *   reversed   payment.reversed of a deposit on the key, depends on the deposit event only, whatever the booking status
 * Retained cancellation or no-show fee: the VAT treatment is UNDECIDED by ERP (compliance hold Q5, no event, no rule). The fee invoice is
 * planned as a held row with `meta.releasable:false` so it can never be released, even if an allowlist names the type.
 * VAT: the service line is priced net of the VAT Core would charge (rate 10, only when the business is registered); the ERP applies its
 * own template and holds the event with tax_registration_unknown when the date has no registration status.
 */
export const HELD_BOOKING_UNCONFIRMED = "erp_booking_unconfirmed"
/** Still open after ERP #125: Q2 (credit note of a refund after the invoice) and Q5 (VAT of a retained fee). Q1, Q3 and Q4 are answered. */
export const BOOKING_OPEN_QUESTIONS = ["Q2", "Q5"] as const
/** Why a retained-fee row is never releasable. */
export const FEE_VAT_UNDECIDED = "fee_vat_undecided"

export const bookingKey = (bookingId: string) => (bookingId.startsWith("bkg_") ? bookingId : `bkg_${bookingId}`)
export const bookingInvoicedEventId = (bookingId: string) => `inv_${bookingKey(bookingId)}:invoiced`
export const bookingReceiptEventId = (paymentRecordId: string) => `pay_${paymentRecordId}:captured`

export type BookingSnapshot = {
  id: string; service_id: string; customer_id?: string | null; guest?: any; price: unknown; currency_code: string; tax_inclusive?: boolean
  /** When the invoice is dated: completion, no-show or cancellation time (falls back to the service start). */ invoice_at?: unknown; starts_at?: unknown; created_at?: unknown
}
type Opts = { timeZone?: string; vatRegistered: boolean }
export type BookingInvoiceCore = InvoicedCore & { booking_id: string; kind: "service" | "retained_fee"; vat_treatment: "service_standard" | "needs_compliance_validation"; deposit_advance: string }

const BHD = "bhd"
/** Exact integer fils of a BHD amount (3 decimals): sums and caps never meet a float. */
const fils = (v: unknown) => Math.round(roundMoney(v, BHD) * 1000)
export type BookingAdvance = { advance_event_id: string; amount: number | string }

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
export function buildBookingInvoiceEvent(b: BookingSnapshot, kind: "service" | "retained_fee", amount: unknown, depositAdvance: unknown, opts: Opts, advances: BookingAdvance[] = []): Built<InvoicedEvent, BookingInvoiceCore> {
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
  // advances: 1 to 20 distinct deposits, each > 0, together never above the invoice total (ERP: allocation_exceeds_invoice).
  const applied = advances.reduce((s, a) => s + fils(a.amount), 0)
  if (advances.length > 20 || advances.some((a) => fils(a.amount) <= 0) || new Set(advances.map((a) => a.advance_event_id)).size !== advances.length || applied > fils(built.core.total)) return { ok: false, reason: "invalid_amount" }
  return {
    ok: true,
    event: { ...built.event, event_id: bookingInvoicedEventId(b.id), ...(advances.length ? { advances: advances.map((a) => ({ advance_event_id: a.advance_event_id, amount: roundMoney(a.amount, BHD) })) } : {}) },
    core: { ...built.core, booking_id: b.id, kind, vat_treatment: kind === "retained_fee" ? "needs_compliance_validation" : "service_standard", deposit_advance: roundMoney(depositAdvance ?? 0, BHD).toFixed(3) },
  }
}

/** An offline receipt recorded on the booking (the balance paid at the location), as payment.captured on the key. */
export function buildBookingReceiptEvent(b: { id: string }, rec: { id: string; amount: unknown; received_at: string | Date; method: string; currency_code: string }, opts: { timeZone?: string }): Built<CapturedEvent, { currency: string; provider_id: string | null }> {
  const built = buildCapturedEvent({ id: rec.id, amount: rec.amount, currency_code: rec.currency_code, captured_at: rec.received_at, provider_id: null, captures: [] }, bookingKey(b.id), { timeZone: opts.timeZone, offlineMethod: rec.method })
  return built.ok ? { ok: true, event: { ...built.event, event_id: bookingReceiptEventId(rec.id) }, core: built.core } : built
}

/**
 * The refund of a deposit (a gateway refund of the booking's payment): payment.refunded with advance_event_id = the deposit event and NO
 * invoice_ref, tax_lines or external_refund (ERP: refund_advance_invalid when combined). No credit note, no VAT. `depositDate` (the
 * deposit's local date) guards "dated before the deposit".
 */
export function buildBookingAdvanceRefundEvent(b: { id: string; currency_code: string }, refund: { id: string; amount: unknown; created_at: string | Date }, depositEventIdOf: string, depositDate: string | null, opts: { timeZone?: string }): Built<RefundedEvent> {
  const built = buildRefundedEvent(refund, bookingKey(b.id), b.currency_code, { timeZone: opts.timeZone })
  if (!built.ok) return built
  if (depositDate && built.event.date < depositDate) return { ok: false, reason: "invalid_input" }
  return { ok: true, event: { ...built.event, advance_event_id: depositEventIdOf }, core: undefined }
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
  type: "order.invoiced" | "payment.captured" | "payment.refunded" | "payment.reversed"
  built: Built<any, any>
  sourceId: string
  dependsOn: string[]
  /** Core's own bookkeeping (never sent): which open ERP question the row waits on, VAT note, deposit advance. */
  meta: Record<string, unknown>
  /** false = the row is stored held and can never be released (the release refuses `meta.releasable === false`). */
  releasable?: false
}
/** A captured gateway payment of the booking = one customer deposit in ERP (`pay_<payment id>:deposit`). */
export type BookingDeposit = { payment_id: string; amount: unknown; /** business-local date of the deposit event (ERP refuses a refund dated before it) */ date?: string | null }
export type BookingPlanInput = {
  booking: BookingSnapshot & { status: string; paid_amount: unknown }
  /** cancellationTerms().retained at the moment of the cancellation or no-show: the only money that becomes income without a service. */
  retained: unknown
  deposits: BookingDeposit[]
  receipts: Array<{ id: string; amount: unknown; received_at: string | Date; method: string; currency_code: string }>
  /** `payment_id` set = a gateway refund of that deposit payment; unset = an offline refund record (of an offline receipt). */
  refunds: Array<{ id: string; amount: unknown; created_at: string | Date; payment_id?: string | null }>
  reversals: Array<{ id: string; amount: unknown; created_at: string | Date; reason: unknown; original: { record_id: string; amount: unknown; currency: string; medusa_payment_id?: string | null } }>
  cancelledAt?: string | Date | null
}

const positive = (v: unknown) => Number.isFinite(roundMoney(v, BHD)) && roundMoney(v, BHD) > 0
const ms = (v: unknown) => { const t = v instanceof Date ? v.getTime() : Date.parse(String(v ?? "")); return Number.isFinite(t) ? t : 0 }

/**
 * The ordered ERP events one booking owes, from its status. Pure and idempotent: every id derives from the booking or the money
 * record, so planning twice gives the same ids. A status with no financial fact (hold, confirmed, expired, rescheduled, a free
 * cancellation with nothing paid, a no-show with no fee) plans nothing; a reversal of a deposit is planned whatever the status.
 */
export function planBookingEvents(input: BookingPlanInput, opts: Opts): PlannedBookingEvent[] {
  const b = input.booking
  const out: PlannedBookingEvent[] = []
  const inv = bookingInvoicedEventId(b.id)
  const financial = b.status === "completed" || b.status === "cancelled" || b.status === "no_show"
  const completed = b.status === "completed"
  const feeCase = financial && !completed && positive(input.retained)
  const invoiceAt = ms(b.invoice_at ?? b.starts_at ?? b.created_at)

  // Per deposit: what is still unapplied. ERP caps a refund by amount - refunds - reversals - allocations, a reversal by amount - refunds - reversals.
  const dep = new Map(input.deposits.map((d) => [depositEventId(d.payment_id), { ...d, event_id: depositEventId(d.payment_id), total: fils(d.amount), claimed: 0, allocated: 0 }]))
  const depositsSorted = [...dep.values()].sort((a, c) => a.event_id.localeCompare(c.event_id))
  const depositTotal = depositsSorted.reduce((s, d) => s + d.total, 0)
  // A fee case refunds only the non-fee part of the deposits; the fee stays an unapplied advance (ERP defines no event for it).
  let refundable = feeCase ? Math.max(0, depositTotal - fils(input.retained)) : Infinity

  type Move = { kind: "refund" | "reversal"; at: number; id: string; event_id: string; deposit: string; row: PlannedBookingEvent; amount: number; post: boolean }
  const moves: Move[] = []
  const legacyRefunds: typeof input.refunds = []
  // Deposit refunds: advance refunds, unless they follow a completion invoice (then the advance may be applied: the credit-note path, Q2).
  for (const r of input.refunds) {
    const d = r.payment_id ? dep.get(depositEventId(r.payment_id)) : undefined
    const post = completed && ms(r.created_at) > invoiceAt
    if (!d || post || !financial) { legacyRefunds.push(r); continue }
    const built = buildBookingAdvanceRefundEvent(b, r, d.event_id, d.date ?? null, opts)
    moves.push({ kind: "refund", at: ms(r.created_at), id: r.id, event_id: refundedEventId(r.id), deposit: d.event_id, amount: fils(r.amount), post: false,
      row: { type: "payment.refunded", sourceId: r.id, dependsOn: [d.event_id], built, meta: { booking: b.id, waits_on: [], advance_refund: true } } })
  }
  for (const r of input.reversals) {
    if (!r.original.medusa_payment_id) continue
    const d = dep.get(depositEventId(r.original.medusa_payment_id))
    if (!d) continue
    const built = buildBookingReversedEvent(b, r, r.original, opts)
    moves.push({ kind: "reversal", at: ms(r.created_at), id: r.id, event_id: reversedEventId(r.id), deposit: d.event_id, amount: fils(r.amount), post: completed && ms(r.created_at) > invoiceAt,
      row: { type: "payment.reversed", sourceId: r.id, dependsOn: [d.event_id], built, meta: { booking: b.id, waits_on: [] } } })
  }
  moves.sort((a, c) => a.at - c.at || a.id.localeCompare(c.id))
  const settle = (m: Move) => {
    const d = dep.get(m.deposit)!
    const free = m.kind === "refund" ? d.total - d.claimed - d.allocated : d.total - d.claimed
    const overFee = m.kind === "refund" && m.amount > refundable
    if (m.row.built.ok && (m.amount > free || overFee)) m.row.built = { ok: false, reason: "invalid_amount" }
    if (!m.row.built.ok) return
    d.claimed += m.amount
    if (m.kind === "refund") refundable -= m.amount
  }
  for (const m of moves.filter((x) => !x.post)) settle(m)

  // The invoice of a completed booking applies what is left of each deposit, never more than the invoice total. A fee invoice applies none.
  let anchor: string | null = null
  const advances: BookingAdvance[] = []
  const dependsOn: string[] = []
  if (completed) {
    const { net, tax } = positive(b.price) ? splitBookingPrice(b.price, b.tax_inclusive !== false, opts.vatRegistered) : { net: 0, tax: 0 }
    let left = fils(net + tax)
    for (const d of depositsSorted) {
      if (advances.length >= 20 || left <= 0) break
      const apply = Math.min(d.total - d.claimed - d.allocated, left)
      if (apply <= 0) continue
      d.allocated += apply; left -= apply
      advances.push({ advance_event_id: d.event_id, amount: apply / 1000 })
      dependsOn.push(d.event_id)
    }
    for (const m of moves) if (!m.post && m.row.built.ok && advances.some((a) => a.advance_event_id === m.deposit)) dependsOn.push(m.event_id)
  }
  for (const m of moves.filter((x) => x.post)) settle(m)

  const invoice = (kind: "service" | "retained_fee", amount: unknown, at: unknown) => {
    const fee = kind === "retained_fee"
    out.push({
      type: "order.invoiced", sourceId: b.id, dependsOn,
      built: buildBookingInvoiceEvent({ ...b, invoice_at: at }, kind, amount, depositTotal / 1000, opts, advances),
      meta: { booking: b.id, kind, waits_on: fee ? ["Q5"] : [], ...(fee ? { vat_treatment: "needs_compliance_validation", releasable_blocked_reason: FEE_VAT_UNDECIDED } : {}), ...(advances.length ? { advances } : {}) },
      ...(fee ? { releasable: false as const } : {}),
    })
    anchor = inv
  }
  if (completed) invoice("service", b.price, b.invoice_at)
  else if (financial && positive(input.retained)) invoice("retained_fee", input.retained, b.invoice_at ?? input.cancelledAt)

  // Deposit refunds and reversals: independent of the invoice (they depend on the deposit event alone), never on a cancellation event.
  for (const m of moves) {
    // A reversal after the deposit was applied to the invoice would relieve an allocated advance: not released without a person's review.
    const afterAllocation = m.kind === "reversal" && m.post && advances.some((a) => a.advance_event_id === m.deposit)
    out.push(afterAllocation ? { ...m.row, releasable: false, meta: { ...m.row.meta, releasable_blocked_reason: "reversal_after_allocation" } } : m.row)
  }
  if (!anchor) return out
  const feeRow = feeCase
  const block = feeRow ? { releasable: false as const } : {}
  for (const r of input.receipts) {
    out.push({ type: "payment.captured", sourceId: r.id, dependsOn: [anchor], built: buildBookingReceiptEvent(b, r, opts), meta: { booking: b.id, waits_on: feeRow ? ["Q5"] : [] }, ...block })
  }
  for (const r of input.reversals) {
    if (r.original.medusa_payment_id) continue
    out.push({ type: "payment.reversed", sourceId: r.id, dependsOn: [bookingReceiptEventId(r.original.record_id)], built: buildBookingReversedEvent(b, r, r.original, opts), meta: { booking: b.id, waits_on: feeRow ? ["Q5"] : [] }, ...block })
  }
  for (const r of legacyRefunds) {
    out.push({
      type: "payment.refunded", sourceId: r.id, dependsOn: [anchor, ...depositsSorted.map((d) => d.event_id)],
      built: buildBookingRefundEvent(b, r, opts),
      // After completion a refund needs a credit note of the invoice that Core does not send (no booking return flow): ERP answer Q2.
      meta: { booking: b.id, waits_on: ["Q2"], ...(completed ? { requires_credit_note: true } : {}) }, ...block,
    })
  }
  return out
}
