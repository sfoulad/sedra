import crypto from "node:crypto"
import { currencyDecimals } from "../money-precision"
import { scheduleOf, termsOf, type PlanRow } from "./installments"
import { externalRefundViolation, persistedTaxRate, refundTaxLines, type ExternalRefundEnrichment, type ExternalRefundInfo, type RefundTaxLine } from "./external-refund-event"
import { splitOverOriginalInvoice, toFils, type OrderTax, type RecordedInvoice } from "./refund-basis"
import { CANCEL_AMOUNT_WIRE_CONFIRMED, cancelAmountViolation } from "./cancel-correction"
import { isPurchaseOrderType, purchaseOrderContractViolation } from "./purchase-order-contract"
import { isQuotationType, quotationContractViolation } from "./quotation-contract"
import { CHARGEBACK_RESOLVED, chargebackResolvedViolation, settledDetailViolation } from "./settlement-event"
import { erpModelTotalFils, invoiceTaxHold, lineTaxTreatment, lineTaxViolation, type LineTaxTreatment, type TaxHoldReason } from "./line-tax-treatment"
import { REGISTRATION_EVENT_FIELDS, registrationContractViolation } from "./registration-event"
import { PSP_FEE_EVENT_TYPES, PSP_FEE_FIELDS, isPspFeeType, pspFeeContractViolation } from "./psp-fee-event"

/**
 * Pure builders of the ERP events (sfoulad/sedra-erp endpoint/sedra_erp/events.py, PR #9 to #12, and adapter/
 * sedra_erp_adapter.py). Deterministic event ids come from the source record, so re-emitting the same fact always yields
 * the same id (ERP is idempotent on it):
 *
 *   order.invoiced     ord_<order id>:invoiced          payment.captured   pay_<payment id>:captured
 *   order.cancelled    ord_<order id>:cancelled         order.returned     ret_<return id>:returned
 *   payment.refunded   ref_<refund id>:refunded         deposit.received   pay_<payment id>:deposit
 *   payment.reversed   rev_<reversal record id>:reversed  (a correction of a mistaken receipt; never a refund row)
 *   payout.settled     psp_<provider>_<reference>:settled                  chargeback.opened  cb_<dispute id>:opened
 *   product.upserted   prd_<variant id>:v<n>            customer.upserted  cus_<customer id>:v<n>
 *   profile.updated    prof_<erp business id>:v<n>
 *
 * Master data events carry a monotonic `version` (ERP applies only newer versions); the version and the content hash are
 * kept in the outbox (see master.ts), so an unchanged record never emits again.
 *
 * Every builder returns the event exactly as ERP validates it (ERP rejects unknown fields with 422) and, separately,
 * Core's own figures (`core`) kept in the outbox row for reconciliation. Money domain (docs/finance.md): only merchant
 * sales are emitted; the ERP ledger is BHD only (anything else is refused with `unsupported_currency` and kept as a
 * dead letter, never dropped). VAT is never recomputed here: lines carry the net price Core charged and Core's own tax
 * figures stay in `core` (ERP applies its Bahrain template from the item tax class: see the contract page).
 */
export const invoicedEventId = (orderId: string) => `ord_${orderId}:invoiced`
export const capturedEventId = (paymentId: string) => `pay_${paymentId}:captured`
/**
 * One event per capture. The first capture of a payment keeps the original id (`capturedEventId`, so rows emitted before
 * per-capture ids stay valid); every later capture of the same payment has its own id and is posted as its own payment.
 */
export const captureEventId = (paymentId: string, captureId: string, first: boolean) => {
  if (first) return capturedEventId(paymentId)
  const id = `pay_${paymentId}:captured:${captureId}`
  return id.length <= 96 ? id : `pay_${crypto.createHash("sha256").update(`${paymentId}:${captureId}`).digest("hex").slice(0, 40)}:captured`
}
export type CaptureRef = { id: string; amount: unknown; created_at?: unknown; first: boolean }

/** The captures of a payment in a stable order (oldest first); the first one carries the original event id. */
export function capturesOf(payment: any): any[] {
  return [...(payment.captures ?? [])].sort((a, b) => (new Date(a.created_at ?? 0).getTime() || 0) - (new Date(b.created_at ?? 0).getTime() || 0) || String(a.id ?? "").localeCompare(String(b.id ?? "")))
}
export const cancelledEventId = (orderId: string) => `ord_${orderId}:cancelled`
export const returnedEventId = (returnId: string) => `ret_${returnId}:returned`
export const refundedEventId = (refundId: string) => `ref_${refundId}:refunded`
export const depositEventId = (paymentId: string) => `pay_${paymentId}:deposit`
/** One event per reversal of an offline payment (payment record of kind `reversal`); replaying the same reversal never makes a second id. */
export const reversedEventId = (reversalRecordId: string) => `rev_${reversalRecordId}:reversed`
/** An unallocated customer receipt: a capture after the books started on an order placed before them (emit.ts enqueueAdvance). */
export const advanceEventId = (paymentId: string, captureId: string) => {
  const id = `pay_${paymentId}:advance:${captureId}`
  return id.length <= 96 ? id : `pay_${crypto.createHash("sha256").update(`${paymentId}:${captureId}`).digest("hex").slice(0, 40)}:advance`
}
export const settledEventId = (provider: string, reference: string) => `psp_${provider}_${reference}:settled`
export const chargebackEventId = (disputeId: string) => `cb_${disputeId}:opened`
/** Expense events (docs/contracts/merchant-expenses.md): the first record, then per edit n (the expense revision after it) a reversal and a new record; a delete has its own reversal id. */
export const expenseRecordedEventId = (expenseId: string) => `exp_${expenseId}:recorded`
export const expenseReversedEventId = (expenseId: string, revision: number) => `exp_${expenseId}:rev${revision}`
export const expenseReRecordedEventId = (expenseId: string, revision: number) => `exp_${expenseId}:rec${revision}`
export const expenseDeletedEventId = (expenseId: string) => `exp_${expenseId}:deleted`
export const productEventId = (variantId: string, version: number) => `prd_${variantId}:v${version}`
export const customerEventId = (customerId: string, version: number) => `cus_${customerId}:v${version}`
export const profileEventId = (erpBusinessId: string, version: number) => `prof_${erpBusinessId}:v${version}`

export const ERP_LEDGER_CURRENCY = "bhd"
export const WALKIN_KEY = "walkin"
/** The item delivery charges are posted against (a non-stock service item sent as `product.upserted`). */
export const DELIVERY_SKU = "SEDRA-DELIVERY"
/** Provider groups ERP knows (events.py PSP_PROVIDERS / PROVIDERS). PSP receipts sit in a clearing account until payout.settled. */
export const ERP_PSP_PROVIDERS = ["credimax", "benefit", "tap"] as const
export type ErpPspProvider = (typeof ERP_PSP_PROVIDERS)[number]
export type ErpProvider = ErpPspProvider | "cash" | "bank_transfer" | "other"

/** `list_price` (optional): the net unit price before any discount, at least `price`. Sent only where a promotion or discount applied; absent means the discount is not recorded, never "no discount" (sedra-erp#58). */
export type AdapterLine = { sku: string; qty: number; price: number; list_price?: number
  /** Only with SEDRA_ERP_LINE_TAX_CLASS and only together: the original tax treatment of the line from its persisted tax lines (line-tax-treatment.ts). */
  tax_class?: LineTaxTreatment["tax_class"]; rate?: string }
export type InvoicedEvent = {
  type: "order.invoiced"; event_id: string; order_id: string; date: string
  customer_id?: string; walkin_key?: string; customer_name: string | null
  lines: AdapterLine[]
  /** Customer advances (deposits) applied explicitly to THIS invoice, atomically with it (sedra-erp erp-booking-advances.md, section 3): 1 to 20 distinct deposits, each amount above 0. Never inferred by ERP. */
  advances?: Array<{ advance_event_id: string; amount: number }>
  /** Only with SEDRA_ERP_LINE_TAX_CLASS: always `false`. Line prices are NET of VAT; the flag pins the ERP to exclusive pricing whatever the business preference says. */
  prices_include_tax?: false
  /** 2 to 12 instalments adding up to the invoice total (ERP payment_plan); only when the order has instalment terms. */
  payment_plan?: PlanRow[]
}
/** Core's own figures for reconciliation (never sent). */
export type InvoicedCore = { currency: string; vat_registered: boolean; item_subtotal: number; discount_total: number; item_tax_total: number; shipping_total: number; shipping_tax_total: number; total: number; expected_invoice_total: number }
export type CapturedEvent = { type: "payment.captured"; event_id: string; order_id: string; date: string; amount: number; provider: ErpProvider }
export type CancelledEvent = { type: "order.cancelled"; event_id: string; order_id: string; date: string; credit_amount?: string; tax_lines?: RefundTaxLine[] }
export type ReturnedEvent = { type: "order.returned"; event_id: string; order_id: string; date: string; lines: { sku: string; qty: number }[] }
/** Refunds recorded outside Sedra add invoice_ref, tax_lines and external_refund (external-refund-event.ts); every other refund keeps the five base fields. */
export type RefundedEvent = { type: "payment.refunded"; event_id: string; order_id: string; date: string; amount: number
  /** Refund of a customer advance (a booking deposit that no invoice absorbed): names the `deposit.received` event; excludes invoice_ref, tax_lines and external_refund (sedra-erp erp-booking-advances.md, section 2). */
  advance_event_id?: string } & Partial<ExternalRefundEnrichment>
/**
 * FINAL contract (contracts issue 39). A reversal cancels the receipt only: ERP posts a NEW reversing entry dated `date` (Dr receivable or
 * advance, Cr bank or cash for `amount`); the original documents are never amended; the invoice is outstanding again; the order value is
 * unchanged; no credit note and no VAT change. `payment_id` is Core's payment record id of the receipt, `original_event_id` the event id of the
 * receipt being reversed (payment.captured, deposit.received or the per-capture id), `reversal_reference` the reversal record id. `amount` is
 * an exact decimal string with the currency's digits (BHD: 3) and never exceeds the original receipt. `date` is the business-local date the
 * reversal was recorded. Tenant and ERP business travel in the envelope, never in the event.
 */
export type ReversedEvent = {
  type: "payment.reversed"; event_id: string; order_id: string; payment_id: string; original_event_id: string; reversal_reference: string
  amount: string; currency: string; date: string; reason: string; authorized_by_role: "owner"
}
/** `order_id` is the booking key, informational only (ERP keeps it in the remark). `provider` is a card provider only; `psp_fee` needs a provider and is below the amount, and Core sets it only from a gateway-reported figure (none is exposed today). */
export type DepositEvent = { type: "deposit.received"; event_id: string; order_id?: string; date: string; amount: number; customer_id?: string; walkin_key?: string; customer_name?: string; provider?: ErpPspProvider; psp_fee?: number }
export type SettledEvent = { type: "payout.settled"; event_id: string; date: string; provider: ErpPspProvider; amount: number; reference?: string }
export type ChargebackEvent = { type: "chargeback.opened"; event_id: string; order_id: string; date: string; provider: ErpPspProvider; amount: number; fee: number }
export type ProductEvent = {
  type: "product.upserted"; event_id: string; product_id: string; variant_id?: string | null; sku: string; version: number; name_en: string; name_ar?: string | null
  uom: string; tax_class: "standard" | "zero" | "exempt"; accounting_category: string; is_stock_item: boolean; cost?: number | null
}
export type CustomerEvent = {
  type: "customer.upserted"; event_id: string; customer_id: string; version: number; customer_type: "individual" | "company"; name_en: string; name_ar?: string | null
  vat_number?: string | null; billing_address?: { line1: string; line2?: string | null; city: string; po_box?: string | null }
}
export type ErpProfile = {
  names: { legal_en: string; legal_ar?: string | null; trading_en?: string | null; trading_ar?: string | null }; cr_number: string
  vat: { registered: boolean; number?: string | null; rate: 10 }; country: "Bahrain"; currency: "BHD"; fiscal_year_start: string
  address: { line1: string; line2?: string | null; city: string; po_box?: string | null }; phone?: string | null; email?: string | null; version: number
}
export type ProfileEvent = { type: "profile.updated"; event_id: string; profile: ErpProfile }

export type BuildFailure = "unsupported_currency" | "no_lines" | "invalid_amount" | "invalid_input" | "marketplace_unsupported"
  /** ERP's own settlement detail codes (sedra-erp#123), see settlement-event.ts. */
  | "settlement_incomplete" | "settlement_identity_mismatch" | "settlement_fee_exceeds_gross"
  /** Tax-treatment holds (SEDRA_ERP_LINE_TAX_CLASS only, line-tax-treatment.ts): the invoice is kept as a `held` row with this reason, never dead-lettered, never sent. */
  | TaxHoldReason
  /** A refund that cannot be placed exactly on the original invoice (refund-basis.ts): held for a person, never sent. */
  | "invoice_amended" | "invoice_unverified"
export type Built<T, C = undefined> = { ok: true; event: T; core: C } | { ok: false; reason: BuildFailure }

export function roundMoney(v: unknown, currency: string): number {
  const d = currencyDecimals(currency)
  const n = Number(v ?? 0)
  if (!Number.isFinite(n)) return NaN
  // Round half away from zero on the decimal string to avoid binary float artefacts (1.0005 -> 1.001).
  const f = 10 ** d
  return Math.sign(n) * Math.round(Math.abs(n) * f + 1e-9) / f
}

/** The calendar date (YYYY-MM-DD) of an instant in the business's timezone. */
export function localDate(at: Date | string, timeZone = "Asia/Bahrain"): string {
  const d = at instanceof Date ? at : new Date(at)
  const fmt = (tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d)
  try {
    return fmt(timeZone)
  } catch {
    return fmt("Asia/Bahrain")
  }
}

const num = (v: unknown) => Number(v ?? 0)
const BHD = "bhd"
export const isBhd = (c: unknown) => String(c ?? "").toLowerCase() === ERP_LEDGER_CURRENCY

/** The sku a Core line is posted under: variant SKU, else variant id, else line id (the same rule product sync uses). */
export const lineSku = (i: any) => String(i.variant_sku || i.variant_id || i.id)

/**
 * order.invoiced from a Medusa order (query.graph with ORDER_FIELDS). Each line's price is the net unit price before VAT
 * and after discounts ((subtotal - discount_subtotal) / quantity, currency decimals). When the rounded unit price times
 * the quantity does not give the line's net amount, the last unit carries the difference as a second line of the same
 * sku (a few fils at most), so the invoice net equals Core's. Delivery is a line of the service item DELIVERY_SKU.
 */
export function buildInvoicedEvent(order: any, opts: { timeZone?: string; vatRegistered: boolean; lineTaxClass?: boolean }): Built<InvoicedEvent, InvoicedCore> {
  const cur = String(order.currency_code ?? "").toLowerCase()
  if (!isBhd(cur)) return { ok: false, reason: "unsupported_currency" }
  const items: any[] = (order.items ?? []).filter((i: any) => num(i.quantity) > 0)
  if (!items.length) return { ok: false, reason: "no_lines" }
  const lines: AdapterLine[] = []
  let discount = 0
  let net = 0
  for (const i of items) {
    const qty = num(i.quantity)
    const itemDiscount = i.discount_subtotal !== undefined && i.discount_subtotal !== null
      ? num(i.discount_subtotal)
      : (i.adjustments ?? []).reduce((s: number, a: any) => s + num(a.amount), 0)
    discount += itemDiscount
    const lineNet = roundMoney(num(i.subtotal) - itemDiscount, cur)
    const price = roundMoney(lineNet / qty, cur)
    if (!Number.isFinite(price) || price < 0 || !Number.isFinite(lineNet)) return { ok: false, reason: "invalid_amount" }
    net += lineNet
    const sku = lineSku(i)
    const residue = roundMoney(lineNet - price * qty, cur)
    const list = itemDiscount > 0 ? roundMoney(num(i.subtotal) / qty, cur) : undefined
    const treatment = opts.lineTaxClass ? lineTaxTreatment(i.tax_lines) : null
    const withList = (p: number): AdapterLine => ({ ...(list !== undefined && Number.isFinite(list) && list >= p ? { sku, qty: 0, price: p, list_price: list } : { sku, qty: 0, price: p }), ...(treatment ?? {}) })
    if (residue !== 0 && Number.isInteger(qty) && qty >= 2 && price + residue >= 0) {
      lines.push({ ...withList(price), qty: qty - 1 }, { ...withList(roundMoney(price + residue, cur)), qty: 1 })
    } else {
      lines.push({ ...withList(price), qty })
    }
  }
  let shippingNet = 0
  let shippingTax = 0
  // Delivery net per tax treatment: one group and one line (the summed shipping), unless the flag is on and the methods were taxed differently.
  // Several groups never reach the wire: the ERP posts all delivery under ONE sku with ONE class, so invoiceTaxHold holds that invoice.
  let chargedRaw = items.reduce((s, i) => s + (num(i.subtotal) - (i.discount_subtotal !== undefined && i.discount_subtotal !== null ? num(i.discount_subtotal) : (i.adjustments ?? []).reduce((a: number, x: any) => a + num(x.amount), 0)) + num(i.tax_total)), 0)
  const deliveryGroups = new Map<string, { net: number; treatment: LineTaxTreatment | null }>()
  for (const m of order.shipping_methods ?? []) {
    const gross = m.subtotal !== undefined && m.subtotal !== null ? num(m.subtotal) : num(m.amount)
    const net1 = roundMoney(gross - num(m.discount_subtotal), cur)
    if (!Number.isFinite(net1) || net1 < 0) return { ok: false, reason: "invalid_amount" }
    shippingNet += net1
    shippingTax += num(m.tax_total)
    chargedRaw += gross - num(m.discount_subtotal) + num(m.tax_total)
    const treatment = opts.lineTaxClass ? lineTaxTreatment(m.tax_lines) : null
    const key = treatment ? `${treatment.tax_class}|${treatment.rate}` : ""
    deliveryGroups.set(key, { net: (deliveryGroups.get(key)?.net ?? 0) + net1, treatment })
  }
  shippingNet = roundMoney(shippingNet, cur)
  if (shippingNet > 0) for (const g of deliveryGroups.values()) if (roundMoney(g.net, cur) > 0) lines.push({ sku: DELIVERY_SKU, qty: 1, price: roundMoney(g.net, cur), ...(g.treatment ?? {}) })
  if (opts.lineTaxClass) {
    const hold = invoiceTaxHold(lines, DELIVERY_SKU)
    if (hold) return { ok: false, reason: hold }
    const model = erpModelTotalFils(lines)
    if (model !== null && (model !== Math.round(roundMoney(chargedRaw, cur) * 1000))) return { ok: false, reason: "held_total_drift" }
  }
  const name = [order.customer?.first_name, order.customer?.last_name].map((s: any) => String(s ?? "").trim()).filter(Boolean).join(" ")
  const itemTax = roundMoney(items.reduce((s, i) => s + num(i.tax_total), 0), cur)
  const shippingTaxR = roundMoney(shippingTax, cur)
  const date = localDate(order.created_at, opts.timeZone)
  const expectedTotal = roundMoney(net + shippingNet + itemTax + shippingTaxR, cur)
  const terms = termsOf(order.metadata)
  const billToBusiness = !!order.customer_id && order.metadata?.bill_to === "business" && businessPartyEnabled()
  return {
    ok: true,
    event: {
      type: "order.invoiced",
      event_id: invoicedEventId(order.id),
      order_id: order.id,
      date,
      ...(order.customer_id ? { customer_id: billToBusiness ? businessPartyId(String(order.customer_id)) : String(order.customer_id) } : { walkin_key: WALKIN_KEY }),
      customer_name: order.customer_id ? (billToBusiness ? clean(order.metadata?.bill_to_name, 140) || name.slice(0, 140) || null : name.slice(0, 140) || null) : "Walk-in customer",
      lines,
      ...(opts.lineTaxClass && lines.some((l) => l.tax_class) ? { prices_include_tax: false as const } : {}),
      ...(terms && expectedTotal > 0 ? { payment_plan: scheduleOf(terms, date, expectedTotal, cur) } : {}),
    },
    core: {
      currency: cur,
      vat_registered: opts.vatRegistered,
      item_subtotal: roundMoney(items.reduce((s, i) => s + num(i.subtotal), 0), cur),
      discount_total: roundMoney(discount, cur),
      item_tax_total: itemTax,
      shipping_total: shippingNet,
      shipping_tax_total: shippingTaxR,
      total: roundMoney(order.total ?? order.summary?.current_order_total ?? 0, cur),
      // What the ERP invoice should come to if it carries Core's net figures and Core's tax (reconciliation reference).
      expected_invoice_total: expectedTotal,
    },
  }
}

/** The ERP provider group of a Medusa payment provider id (and, for offline payments, the recorded method). */
export function providerOf(providerId: unknown, offlineMethod?: string | null): ErpProvider {
  const p = String(providerId ?? "").toLowerCase()
  if (/(^|[_-])tap([_-]|$)/.test(p)) return "tap"
  if (p.includes("benefit")) return "benefit"
  if (p.includes("credimax")) return "credimax"
  const m = String(offlineMethod ?? "")
  if (m === "bank_transfer") return "bank_transfer"
  if (m.startsWith("cash")) return "cash"
  return "other"
}

/** payment.captured from a Medusa payment with its captures. amount = the captured sum (currency decimals). */
export function buildCapturedEvent(payment: any, orderId: string, opts: { timeZone?: string; offlineMethod?: string | null; capture?: CaptureRef }): Built<CapturedEvent, { currency: string; provider_id: string | null }> {
  const cur = String(payment.currency_code ?? "").toLowerCase()
  if (!isBhd(cur)) return { ok: false, reason: "unsupported_currency" }
  // With `capture`, the event is that one capture (its own id and amount); without it, the captured sum under the original id.
  const cap = opts.capture
  const amount = cap ? roundMoney(num(cap.amount), cur) : capturedSum(payment, cur)
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "invalid_amount" }
  return {
    ok: true,
    event: { type: "payment.captured", event_id: cap ? captureEventId(payment.id, cap.id, cap.first) : capturedEventId(payment.id), order_id: orderId, date: localDate(cap?.created_at ?? capturedAt(payment), opts.timeZone), amount, provider: providerOf(payment.provider_id, opts.offlineMethod) },
    core: { currency: cur, provider_id: payment.provider_id ?? null },
  }
}

function capturedSum(payment: any, cur: string) {
  const caps: any[] = payment.captures ?? []
  return roundMoney(caps.length ? caps.reduce((s, c) => s + num(c.amount), 0) : num(payment.amount), cur)
}
const capturedAt = (payment: any) => payment.captured_at ?? (payment.captures ?? []).map((c: any) => c.created_at).filter(Boolean).sort().pop() ?? new Date()

/**
 * deposit.received: a captured payment that settles a booking (no order, so no invoice yet): a customer advance in ERP.
 * `booking.id` becomes the informational order_id (the booking key, bkg_<id>); the link to the invoice or a refund is the explicit advance_event_id, never this.
 * `provider` is sent for the three card gateways only (ERP then books the receipt to PSP Clearing until payout.settled; without it the receipt goes straight to
 * Bank and later overstates it): a cash, bank or other payment carries none. `psp_fee` only when the gateway adapter reported an exact fee (`opts.gatewayFee`):
 * no adapter exposes one today, so none is sent and none is ever estimated.
 */
/**
 * SEDRA_ERP_DEPOSIT_PROVIDER (fail-closed, OFF unless 1/true/on/yes): send the deposit's advance-contract fields on deposit.received: `provider`
 * (credimax|benefit|tap; routes the receipt to PSP Clearing in ERP), `psp_fee` (only when the gateway exposes it) and the booking `order_id`.
 * Enable only after sedra-erp #125 is DEPLOYED and compatibility is verified: an older ERP refuses the unknown field (422) and the deposit would
 * dead-letter. OFF = the event is byte-identical to what main sent before this contract.
 */
export const DEPOSIT_PROVIDER_ENV = "SEDRA_ERP_DEPOSIT_PROVIDER"
export const depositProviderEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(1|true|on|yes)$/i.test(String(env[DEPOSIT_PROVIDER_ENV] ?? "").trim())

export function buildDepositEvent(payment: any, booking: { id?: string | null; customer_id?: string | null; customer_name?: string | null }, opts: { timeZone?: string; pspFee?: unknown; /** depositProviderEnabled(env); absent = off */ withProvider?: boolean }): Built<DepositEvent, { currency: string; provider_id: string | null }> {
  const cur = String(payment.currency_code ?? "").toLowerCase()
  if (!isBhd(cur)) return { ok: false, reason: "unsupported_currency" }
  const amount = capturedSum(payment, cur)
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "invalid_amount" }
  const name = String(booking.customer_name ?? "").trim().slice(0, 140)
  const provider = providerOf(payment.provider_id)
  const on = opts.withProvider === true
  const psp = on && (ERP_PSP_PROVIDERS as readonly string[]).includes(provider) ? (provider as ErpPspProvider) : null
  const fee = psp && opts.pspFee !== undefined && opts.pspFee !== null ? roundMoney(opts.pspFee, cur) : null
  if (fee !== null && !(Number.isFinite(fee) && fee >= 0 && fee < amount)) return { ok: false, reason: "invalid_amount" }
  return {
    ok: true,
    event: {
      type: "deposit.received", event_id: depositEventId(payment.id), ...(on && booking.id ? { order_id: booking.id.startsWith("bkg_") ? booking.id : `bkg_${booking.id}` } : {}), date: localDate(capturedAt(payment), opts.timeZone), amount,
      ...(booking.customer_id ? { customer_id: String(booking.customer_id) } : { walkin_key: WALKIN_KEY }),
      customer_name: booking.customer_id ? name || undefined : "Walk-in customer",
      ...(psp ? { provider: psp } : {}), ...(psp && fee !== null ? { psp_fee: fee } : {}),
    },
    core: { currency: cur, provider_id: payment.provider_id ?? null },
  }
}

/** order.cancelled: a full credit note for what is still returnable (ERP never edits or cancels an issued invoice). */
export function buildCancelledEvent(order: { id: string; currency_code?: string; canceled_at?: string | Date | null }, opts: { timeZone?: string }, correction?: { credit_amount: string; tax_lines: RefundTaxLine[] }): Built<CancelledEvent> {
  if (!isBhd(order.currency_code)) return { ok: false, reason: "unsupported_currency" }
  // With a correction (earlier credits exist) the event carries only the REMAINING amount and its tax lines; without it, the full credit note.
  return { ok: true, event: { type: "order.cancelled", event_id: cancelledEventId(order.id), order_id: order.id, date: localDate(order.canceled_at ?? new Date(), opts.timeZone), ...(correction ? { credit_amount: correction.credit_amount, tax_lines: correction.tax_lines } : {}) }, core: undefined }
}

/** order.returned: the received return lines (sku, qty), merged per sku (ERP refuses a duplicate sku). */
export function buildReturnedEvent(order: any, ret: any, opts: { timeZone?: string }): Built<ReturnedEvent> {
  if (!isBhd(order.currency_code)) return { ok: false, reason: "unsupported_currency" }
  const bySku = new Map<string, number>()
  const itemOf = new Map<string, any>((order.items ?? []).map((i: any) => [String(i.id), i]))
  for (const ri of ret.items ?? []) {
    const item = itemOf.get(String(ri.item_id))
    const qty = num(ri.received_quantity ?? ri.quantity)
    if (!item || !(qty > 0)) continue
    const sku = lineSku(item)
    bySku.set(sku, (bySku.get(sku) ?? 0) + qty)
  }
  if (!bySku.size) return { ok: false, reason: "no_lines" }
  return {
    ok: true,
    event: { type: "order.returned", event_id: returnedEventId(ret.id), order_id: order.id, date: localDate(ret.received_at ?? ret.updated_at ?? new Date(), opts.timeZone), lines: [...bySku].map(([sku, qty]) => ({ sku, qty })) },
    core: undefined,
  }
}

/** An exact decimal string with exactly `decimals` places from a decimal string or number; null when it is not a positive amount with at most that many places. */
export function exactDecimal(v: unknown, decimals: number): string | null {
  const raw = typeof v === "number" ? (Number.isFinite(v) ? v.toFixed(Math.max(decimals, 6)) : "") : typeof v === "string" ? v.trim() : ""
  const m = /^(\d+)(?:\.(\d+))?$/.exec(raw)
  if (!m) return null
  const frac = (m[2] ?? "").replace(/0+$/, "")
  if (frac.length > decimals) return null
  const out = `${m[1].replace(/^0+(?=\d)/, "")}.${frac.padEnd(decimals, "0")}`
  return /[1-9]/.test(out) ? out : null
}

/** payment.reversed from one reversal record of an offline payment (one event per reversal). BHD only, like the rest of the ledger. */
export function buildReversedEvent(
  r: { id: string; amount: unknown; created_at: string | Date; reason: unknown },
  ctx: { orderId: string; paymentRecordId: string; originalEventId: string; originalAmount: unknown; currency: unknown },
  opts: { timeZone?: string },
): Built<ReversedEvent> {
  if (!isBhd(ctx.currency)) return { ok: false, reason: "unsupported_currency" }
  const dec = currencyDecimals("bhd")
  const amount = exactDecimal(r.amount, dec)
  const original = exactDecimal(ctx.originalAmount, dec)
  // Exact comparison on the 3-decimal strings (fils as integers): a reversal never exceeds its receipt.
  if (!amount || !original || Number(amount.replace(".", "")) > Number(original.replace(".", ""))) return { ok: false, reason: "invalid_amount" }
  const reason = String(r.reason ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 140)
  if (!reason) return { ok: false, reason: "invalid_input" }
  return {
    ok: true,
    event: {
      type: "payment.reversed", event_id: reversedEventId(r.id), order_id: ctx.orderId, payment_id: ctx.paymentRecordId, original_event_id: ctx.originalEventId, reversal_reference: r.id,
      amount, currency: "BHD", date: localDate(r.created_at, opts.timeZone), reason, authorized_by_role: "owner",
    },
    core: undefined,
  }
}

/** The order as refund-basis.ts reads it: the lines rebuilt as the invoice builds them, and the persisted tax and rate of each line. */
function orderTaxOf(order: any): OrderTax {
  const built = buildInvoicedEvent(order, { vatRegistered: true })
  const tax = (sku: string, l: any) => ({ sku, tax: num(l.tax_total).toFixed(3), rate: persistedTaxRate(l.tax_lines) ?? "" })
  return {
    lines: built.ok ? built.event.lines : [],
    tax: [...(order.items ?? []).filter((i: any) => num(i.quantity) > 0).map((i: any) => tax(lineSku(i), i)), ...(order.shipping_methods ?? []).map((m: any) => tax(DELIVERY_SKU, m))],
  }
}

/** The original invoice of an order and the splits of its earlier refunds: when given, a refund is split over it (refund-basis.ts). */
export type OriginalInvoice = { invoice: RecordedInvoice; priorLines: RefundTaxLine[][] }

/**
 * payment.refunded from one Medusa refund row (one event per refund, so two refunds on a payment never collide).
 * With `opts.external` (a refund recorded outside Sedra and confirmed) the event also carries invoice_ref, tax_lines (the
 * refund's exact-decimal share of the invoice) and external_refund, so ERP can issue the credit note; without it the event is
 * exactly what it always was. With `opts.standalone` (an offline or gateway refund that is no return, cancellation or reversal; owner
 * decision on contracts issue 39) the event carries invoice_ref and tax_lines only; `external_refund` is not required. `priorRefunded`
 * (decimal string) is what earlier standalone refunds of the order already took from the invoice. With `original` the split is taken
 * from the invoice as recorded (refund-basis.ts) and not from the order as it stands.
 */
export function buildRefundedEvent(refund: { id: string; amount: unknown; created_at: string | Date }, orderId: string, currency: unknown, opts: { timeZone?: string; external?: { order: any; info: ExternalRefundInfo; priorRefunded?: string; original?: OriginalInvoice }; standalone?: { order: any; priorRefunded?: string; original?: OriginalInvoice } }): Built<RefundedEvent> {
  if (!isBhd(currency)) return { ok: false, reason: "unsupported_currency" }
  const amount = roundMoney(refund.amount, BHD)
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "invalid_amount" }
  const base = { type: "payment.refunded" as const, event_id: refundedEventId(refund.id), order_id: orderId, date: localDate(refund.created_at, opts.timeZone), amount }
  if (!opts.external && !opts.standalone) return { ok: true, event: base, core: undefined }
  const src = opts.external ?? opts.standalone!
  const split = src.original
    ? splitOverOriginalInvoice(src.original.invoice, orderTaxOf(src.order), src.original.priorLines, toFils(amount), toFils(src.priorRefunded ?? 0))
    : refundTaxLines(src.order, amount.toFixed(3), DELIVERY_SKU, src.priorRefunded)
  if (!split.ok) return { ok: false, reason: split.reason }
  const pair = { invoice_ref: invoicedEventId(orderId), tax_lines: split.tax_lines }
  // A standalone refund (no return, cancellation or reversal) carries the pair only; ERP issues the money-only credit note from it.
  return { ok: true, event: opts.external ? { ...base, ...pair, external_refund: opts.external.info } : { ...base, ...pair }, core: undefined }
}

/** payout.settled: the provider paid its net into the bank. `reference` is the provider's own settlement or batch id. */
export function buildSettledEvent(s: { provider: string; reference: string; amount: unknown; settled_at: string | Date; currency?: unknown }, opts: { timeZone?: string }): Built<SettledEvent> {
  if (!isBhd(s.currency ?? BHD)) return { ok: false, reason: "unsupported_currency" }
  if (!(ERP_PSP_PROVIDERS as readonly string[]).includes(s.provider) || !/^[A-Za-z0-9_.:@-]{1,64}$/.test(s.reference)) return { ok: false, reason: "invalid_input" }
  const amount = roundMoney(s.amount, BHD)
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "invalid_amount" }
  return { ok: true, event: { type: "payout.settled", event_id: settledEventId(s.provider, s.reference), date: localDate(s.settled_at, opts.timeZone), provider: s.provider as ErpPspProvider, amount, reference: s.reference }, core: undefined }
}

/** chargeback.opened: the provider took a disputed payment back (amount plus its fee). */
export function buildChargebackEvent(d: { id: string; order_id: string; provider: string; amount: unknown; fee?: unknown; opened_at: string | Date; currency?: unknown }, opts: { timeZone?: string }): Built<ChargebackEvent> {
  if (!isBhd(d.currency ?? BHD)) return { ok: false, reason: "unsupported_currency" }
  if (!(ERP_PSP_PROVIDERS as readonly string[]).includes(d.provider)) return { ok: false, reason: "invalid_input" }
  const amount = roundMoney(d.amount, BHD)
  const fee = roundMoney(d.fee ?? 0, BHD)
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(fee) || fee < 0) return { ok: false, reason: "invalid_amount" }
  return { ok: true, event: { type: "chargeback.opened", event_id: chargebackEventId(d.id), order_id: d.order_id, date: localDate(d.opened_at, opts.timeZone), provider: d.provider as ErpPspProvider, amount, fee }, core: undefined }
}

/* ------------------------------------------------------------------ master data */

const clean = (v: unknown, max: number) => {
  const s = String(v ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim()
  return s.slice(0, max)
}

/** product.upserted for one variant. Core has no per-product tax exemption today, so the class is "standard" (ERP applies VAT only when the business is VAT registered). */
export function buildProductEvent(product: any, variant: any, version: number): Built<ProductEvent> {
  const sku = String(variant?.sku || variant?.id || "").trim()
  if (!sku || sku.length > 64 || !/^[A-Za-z0-9_.:@-]{1,64}$/.test(String(product?.id ?? ""))) return { ok: false, reason: "invalid_input" }
  const vTitle = clean(variant.title, 80)
  const base = clean(product.title, 140)
  if (!base) return { ok: false, reason: "invalid_input" }
  const nameEn = (vTitle && !/^default( variant)?$/i.test(vTitle) && vTitle !== base ? `${base} - ${vTitle}` : base).slice(0, 140)
  if (!nameEn) return { ok: false, reason: "invalid_input" }
  const category = clean((product.categories ?? [])[0]?.name, 80).replace(/[<>"\\]/g, "") || "Products"
  const nameAr = clean(product.metadata?.title_ar, 140)
  return {
    ok: true,
    event: {
      type: "product.upserted", event_id: productEventId(variant.id, version), product_id: String(product.id), variant_id: variant.id ? String(variant.id) : null, sku, version,
      name_en: nameEn, name_ar: nameAr || null, uom: "Nos", tax_class: "standard", accounting_category: category, is_stock_item: variant.manage_inventory === true, cost: null,
    },
    core: undefined,
  }
}

/** The delivery service item (one per business, sent once as master data; sku DELIVERY_SKU). */
export function buildDeliveryItemEvent(version: number): ProductEvent {
  return { type: "product.upserted", event_id: productEventId("delivery", version), product_id: "delivery", variant_id: null, sku: DELIVERY_SKU, version, name_en: "Delivery", name_ar: "التوصيل", uom: "Nos", tax_class: "standard", accounting_category: "Services", is_stock_item: false, cost: null }
}

const VAT_NUMBER_ERP = /^[0-9]{8,20}$/

/**
 * Business party (customer classification, owner decision 2026-12-10). A customer who also trades as a business has a second,
 * separate accounting party for the company (customer_id "<id>:biz", type company). The personal party is never retyped and
 * keeps all of its past invoices, so a person who represents a company never has personal transactions moved to it. An order is
 * billed to the company only when it carries metadata.bill_to = "business". Off until ERP confirms the contract
 * (SEDRA_ERP_BUSINESS_PARTY=1): without it every invoice still goes to the personal party.
 */
export const businessPartyId = (customerId: string) => `${customerId}:biz`
export const businessPartyEnabled = (env: NodeJS.ProcessEnv = process.env) => env.SEDRA_ERP_BUSINESS_PARTY === "1"

/** customer.upserted for the company party, from the merchant's business profile on that customer. Nothing from shopper data. */
export function buildBusinessPartyEvent(customerId: string, profile: any, version: number): Built<CustomerEvent> {
  const id = businessPartyId(String(customerId ?? ""))
  if (!/^[A-Za-z0-9_.:@-]{1,64}$/.test(id)) return { ok: false, reason: "invalid_input" }
  const name = clean(profile?.company_name, 140)
  if (!name) return { ok: false, reason: "invalid_input" }
  const vat = String(profile?.vat_number ?? "").replace(/[\s-]/g, "")
  const a = profile?.billing_address
  const line1 = clean(a?.line1, 140), city = clean(a?.city, 140)
  return {
    ok: true,
    event: {
      type: "customer.upserted", event_id: customerEventId(id, version), customer_id: id, version, customer_type: "company", name_en: name,
      name_ar: null, vat_number: VAT_NUMBER_ERP.test(vat) ? vat : null,
      ...(line1 && city ? { billing_address: { line1, line2: clean(a.line2, 140) || null, city, po_box: clean(a.po_box, 140) || null } } : {}),
    },
    core: undefined,
  }
}

/**
 * customer.upserted. Data minimisation: name, type, VAT number (companies) and a billing address when the customer has a
 * default billing one. No email, phone or other contact data is sent: ERP accepts them but accounting does not need them.
 */
export function buildCustomerEvent(customer: any, version: number): Built<CustomerEvent> {
  const id = String(customer?.id ?? "")
  if (!/^[A-Za-z0-9_.:@-]{1,64}$/.test(id)) return { ok: false, reason: "invalid_input" }
  const company = clean(customer.company_name, 140)
  const person = [customer.first_name, customer.last_name].map((s: any) => clean(s, 70)).filter(Boolean).join(" ")
  const vat = String(customer.metadata?.vat_number ?? "").replace(/[\s-]/g, "")
  const isCompany = !!company || VAT_NUMBER_ERP.test(vat)
  const nameEn = (isCompany ? company || person : person) || `Customer ${id.slice(-6)}`
  const nameAr = clean(customer.metadata?.name_ar, 140)
  const bill = (customer.addresses ?? []).find((a: any) => a.is_default_billing) ?? null
  const line1 = clean(bill?.address_1, 140)
  const city = clean(bill?.city, 140)
  return {
    ok: true,
    event: {
      type: "customer.upserted", event_id: customerEventId(id, version), customer_id: id, version, customer_type: isCompany ? "company" : "individual", name_en: nameEn.slice(0, 140),
      name_ar: nameAr || null, vat_number: VAT_NUMBER_ERP.test(vat) ? vat : null,
      ...(line1 && city ? { billing_address: { line1, line2: clean(bill.address_2, 140) || null, city, po_box: clean(bill.postal_code, 140) || null } } : {}),
    },
    core: undefined,
  }
}

/**
 * The merchant profile snapshot ERP's profile.py validates. Core's profile has no structured city, no fiscal year and may
 * lack the commercial registration number; an explicit `settings.erp_profile` override on the (test) business supplies
 * what is missing. Nothing is invented: a business whose snapshot is incomplete is not provisioned and reports why.
 */
export type ProfileInput = {
  tenant: { name: string; settings?: any }
  vat: { registered: boolean; number: string | null }
  names: { legal_en?: string | null; legal_ar?: string | null; trading_en?: string | null; trading_ar?: string | null }
  cr_number?: string | null
  address: { line1?: string | null; city?: string | null; po_box?: string | null }
  phone?: string | null
  email?: string | null
}

const stripNameChars = (v: unknown, max: number) => clean(v, max).replace(/[<>"'\\]/g, "")

export function buildProfile(input: ProfileInput, version: number): { ok: true; profile: ErpProfile } | { ok: false; missing: string[] } {
  const o = (input.tenant.settings?.erp_profile && typeof input.tenant.settings.erp_profile === "object" ? input.tenant.settings.erp_profile : {}) as Record<string, any>
  const legalEn = stripNameChars(input.names.legal_en || input.names.trading_en || input.tenant.name, 140)
  const cr = clean(o.cr_number ?? input.cr_number, 30)
  const line1 = clean(o.address_line1 ?? input.address.line1, 140)
  const city = clean(o.city ?? input.address.city, 140)
  const missing: string[] = []
  if (!legalEn) missing.push("names.legal_en")
  if (!/^[A-Za-z0-9/-]{3,30}$/.test(cr)) missing.push("cr_number")
  if (!line1) missing.push("address.line1")
  if (!city) missing.push("address.city")
  if (input.vat.registered && !VAT_NUMBER_ERP.test(String(input.vat.number ?? ""))) missing.push("vat.number")
  if (missing.length) return { ok: false, missing }
  const phone = clean(input.phone, 24)
  const email = clean(input.email, 190)
  return {
    ok: true,
    profile: {
      names: { legal_en: legalEn, legal_ar: stripNameChars(input.names.legal_ar, 140) || null, trading_en: stripNameChars(input.names.trading_en, 140) || null, trading_ar: stripNameChars(input.names.trading_ar, 140) || null },
      cr_number: cr,
      vat: { registered: input.vat.registered, number: input.vat.registered ? input.vat.number : null, rate: 10 },
      country: "Bahrain", currency: "BHD",
      fiscal_year_start: [o.fiscal_year_start, input.tenant.settings?.accounting_setup?.fiscal_year_start].map(String).find((v) => /^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/.test(v)) ?? "01-01",
      address: { line1, line2: null, city, po_box: clean(o.po_box ?? input.address.po_box, 140) || null },
      phone: /^\+?[0-9 ()-]{6,24}$/.test(phone) ? phone : null,
      email: /^[^@\s]{1,64}@[^@\s]{1,120}\.[^@\s]{2,20}$/.test(email) ? email : null,
      version,
    },
  }
}

/** Stable JSON: keys sorted at every level so the hash does not depend on property order. */
function canon(v: any): any {
  if (Array.isArray(v)) return v.map(canon)
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canon(v[k])]))
  return v
}
export const contentHash = (event: Record<string, unknown>) => {
  const { event_id: _id, version: _v, ...rest } = event as any
  if (rest.profile) rest.profile = { ...rest.profile, version: undefined }
  return crypto.createHash("sha256").update(JSON.stringify(canon(rest))).digest("hex")
}


/* ------------------------------------------------------------------ the contract, mirrored */

const ID_RE = /^[A-Za-z0-9_.:-]{8,96}$/
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,29}$/
const SHORT_RE = /^[A-Za-z0-9_.:@-]{1,64}$/
const ERP_TYPES = ["order.invoiced", "payment.captured", "order.returned", "order.cancelled", "payment.refunded", "payment.reversed", "deposit.received", "payout.settled", "chargeback.opened", "customer.upserted", "product.upserted", "profile.updated", "purchase.invoiced", "purchase.paid", "bank.cleared", "department.upserted", "bank_account.upserted", "bank.statement_imported", "vat.period_closed", "opening.receivable", "cost_center.upserted", "asset.acquired", "budget.set", "expense.recorded", "expense.reversed", "supplier.upserted", "purchase.returned", "purchase.refunded", "tax.registration_upserted", "inventory.adjusted", "inventory.counted", "inventory.written_off", "inventory.reversed", "supplier.advance_paid", "supplier.advance_allocated", "vat.payment_recorded", "opening.payable", "opening.balance", "bank.allocated", "bank.allocation_reversed", "bank.allocation_corrected", ...PSP_FEE_EVENT_TYPES] as const
export type ErpEventType = (typeof ERP_TYPES)[number]
export const ERP_EVENT_TYPES: readonly ErpEventType[] = ERP_TYPES

const ALLOWED: Record<ErpEventType, string[]> = {
  "order.invoiced": ["type", "event_id", "order_id", "date", "customer_id", "walkin_key", "customer_name", "lines", "prices_include_tax", "payment_plan", "advances"],
  "payment.captured": ["type", "event_id", "order_id", "date", "amount", "psp_fee", "provider"],
  "order.returned": ["type", "event_id", "order_id", "date", "lines"],
  // credit_amount + tax_lines (amount-aware cancel, cancel-correction.ts) are accepted by the mirror only once ERP confirms them; until then they are held, never sent.
  "order.cancelled": ["type", "event_id", "order_id", "date", ...(CANCEL_AMOUNT_WIRE_CONFIRMED ? ["credit_amount", "tax_lines"] : [])],
  "payment.refunded": ["type", "event_id", "order_id", "date", "amount", "invoice_ref", "tax_lines", "external_refund", "advance_event_id"],
  // Final contract of contracts issue 39 (docs/contracts/erp-gateway.md); emitted only behind the same gates as payment.refunded.
  "payment.reversed": ["type", "event_id", "order_id", "payment_id", "original_event_id", "reversal_reference", "amount", "currency", "date", "reason", "authorized_by_role"],
  "deposit.received": ["type", "event_id", "order_id", "date", "amount", "customer_id", "walkin_key", "customer_name", "provider", "psp_fee"],
  "payout.settled": ["type", "event_id", "date", "provider", "amount", "reference", "gross", "fee_total", "adjustment"],  // = SETTLED_EXTRA_FIELDS (settlement-event.ts); literal here: settlement-event imports this module, a top-level read would hit an import cycle
  "chargeback.opened": ["type", "event_id", "order_id", "date", "amount", "fee", "provider"],
  "customer.upserted": ["type", "event_id", "customer_id", "version", "name_en", "name_ar", "customer_type", "email", "phone", "billing_address", "vat_number"],
  "product.upserted": ["type", "event_id", "product_id", "variant_id", "sku", "version", "name_en", "name_ar", "uom", "tax_class", "accounting_category", "is_stock_item", "cost"],
  "profile.updated": ["type", "event_id", "profile"],
  "purchase.invoiced": ["type", "event_id", "date", "supplier_id", "supplier_name", "bill_no", "lines", "vat", "advances", "purchase_order_event_id"],
  "purchase.paid": ["type", "event_id", "date", "purchase_event_id", "amount", "paid_from"],
  // sedra-erp docs/core-contracts/erp-expenses.md (supplier.upserted) and erp-purchasing-banking.md (returns and refunds), on ERP main; available once ERP posts "deployed".
  "supplier.upserted": ["type", "event_id", "supplier_id", "version", "name_en", "name_ar", "vat_number", "commercial_registration", "billing_address", "email", "phone"],
  "purchase.returned": ["type", "event_id", "date", "purchase_event_id", "lines", "reason"],
  "purchase.refunded": ["type", "event_id", "date", "purchase_return_event_id", "amount", "paid_to"],
  // erp-purchasing-banking.md supplier advances: a payment on account, then its allocation to a bill (or `advances` on purchase.invoiced).
  "supplier.advance_paid": ["type", "event_id", "date", "supplier_id", "supplier_name", "amount", "paid_from", "purchase_order_event_id", "reference"],
  "supplier.advance_allocated": ["type", "event_id", "date", "advance_event_id", "purchase_event_id", "amount"],
  "bank.cleared": ["type", "event_id", "date", "items"],
  // Bank statement allocation (contracts issue 39, proposal v1; docs/contracts/bank-allocation.md). Same gates as the other banking events.
  "bank.allocated": ["type", "event_id", "allocation_id", "bank_account_code", "statement_line_id", "date", "items", "authorized_by_role", "note"],
  "bank.allocation_reversed": ["type", "event_id", "allocation_id", "reverses", "reason", "date", "authorized_by_role"],
  "bank.allocation_corrected": ["type", "event_id", "allocation_id", "version", "supersedes", "bank_account_code", "statement_line_id", "date", "items", "authorized_by_role", "note", "reason"],
  "department.upserted": ["type", "event_id", "code", "name_en", "parent_code"],
  "bank_account.upserted": ["type", "event_id", "code", "account_name", "bank_name", "iban", "account_number", "is_default"],
  "bank.statement_imported": ["type", "event_id", "bank_account_code", "lines"],
  "vat.period_closed": ["type", "event_id", "period_start", "period_end", "return_reference"],
  "opening.receivable": ["type", "event_id", "order_id", "date", "amount", "customer_id", "walkin_key", "customer_name"],
  // sedra-erp docs/core-contracts/erp-accounting-setup.md (opening balances) and erp-tax-registration.md (VAT payments); validated by opening_rules.py and events.py.
  "opening.payable": ["type", "event_id", "date", "supplier_id", "supplier_name", "bill_no", "amount", "due_date"],
  "opening.balance": ["type", "event_id", "date", "lines"],
  "vat.payment_recorded": ["type", "event_id", "date", "direction", "amount", "period_start", "period_end", "return_reference", "paid_from", "reference"],
  "cost_center.upserted": ["type", "event_id", "code", "name_en", "parent_code"],
  "asset.acquired": ["type", "event_id", "date", "name", "category", "cost", "salvage_value", "useful_life_months", "paid_from", "cost_center"],
  "budget.set": ["type", "event_id", "category", "year", "amount", "cost_center"],
  // Legacy-compatible shape only (docs/core-contracts/erp-expenses.md in sedra-erp): the extended fields are not sent by Core, and a rate never is.
  "expense.recorded": ["type", "event_id", "date", "category", "description", "amount", "vat_amount", "paid_from"],
  "expense.reversed": ["type", "event_id", "date", "original_event_id", "reason"],
  // Dated tri-state registration (issue 39; ERP erp-tax-registration.md). Not emitted until activation: see registration-event.ts.
  "tax.registration_upserted": REGISTRATION_EVENT_FIELDS,
  // Inventory movements (ERP inventory_events.py ALLOWED; docs/core-contracts/erp-inventory-movements.md). Held, never delivered, until the ERP says it is deployed.
  "inventory.adjusted": ["type", "event_id", "source_ref", "sku", "effective_at", "reason", "quantity", "warehouse", "unit_cost"],
  "inventory.counted": ["type", "event_id", "source_ref", "sku", "effective_at", "reason", "quantity", "warehouse", "unit_cost"],
  "inventory.written_off": ["type", "event_id", "source_ref", "sku", "effective_at", "reason", "quantity", "warehouse"],
  "inventory.reversed": ["type", "event_id", "source_ref", "original_event_id", "effective_at", "reason"],
  // Provider fee events (sedra-erp docs/core-contracts/erp-provider-fees.md): validated by psp-fee-event.ts; emitted only behind SEDRA_ERP_PSP_FEE_EVENTS (off by default).
  "psp_fee.returned": PSP_FEE_FIELDS["psp_fee.returned"],
  "psp_fee.corrected": PSP_FEE_FIELDS["psp_fee.corrected"],
  "psp_fee.hold_resolved": PSP_FEE_FIELDS["psp_fee.hold_resolved"],
  "psp_fee.receipts_settled": PSP_FEE_FIELDS["psp_fee.receipts_settled"],
}

/** order.invoiced `advances` (ERP `_customer_advances`, code `advances_invalid`): 1 to 20 distinct {advance_event_id, amount} with a positive 3-decimal amount. */
function advancesViolation(a: unknown, money: (v: unknown) => boolean): string | null {
  if (a === undefined) return null
  if (!Array.isArray(a) || a.length < 1 || a.length > 20) return "advances_invalid: 1 to 20 advances"
  for (const x of a) if (!x || typeof x !== "object" || Object.keys(x).sort().join() !== "advance_event_id,amount" || typeof x.advance_event_id !== "string" || !ID_RE.test(x.advance_event_id) || !money(x.amount)) return "advances_invalid: advance_event_id and amount"
  return new Set(a.map((x: any) => x.advance_event_id)).size === a.length ? null : "advances_invalid: duplicate advance"
}

/** deposit.received `provider` and `psp_fee` (ERP `_deposit_psp`, code `deposit_psp_invalid`): a card provider only; a fee needs a provider and stays below the amount. */
function depositPspViolation(ev: any, money: (v: unknown, zero?: boolean) => boolean): string | null {
  if (ev.provider !== undefined && !(ERP_PSP_PROVIDERS as readonly string[]).includes(ev.provider)) return "deposit_psp_invalid: provider is credimax, benefit or tap only"
  if (ev.psp_fee === undefined) return null
  if (ev.provider === undefined) return "deposit_psp_invalid: psp_fee needs a provider"
  return money(ev.psp_fee, true) && ev.psp_fee < ev.amount ? null : "deposit_psp_invalid: psp_fee must be below the amount"
}

/** ERP's inventory reason sets per event type (inventory_events.py REASONS); a reversal's reason is a free lower case code. */
export const ERP_INVENTORY_REASONS = {
  "inventory.adjusted": ["correction", "found", "lost", "theft", "sample", "other"],
  "inventory.counted": ["cycle_count", "full_count", "opening"],
  "inventory.written_off": ["damaged", "expired", "other"],
} as const
const INVENTORY_TYPES = ["inventory.adjusted", "inventory.counted", "inventory.written_off", "inventory.reversed"]
const RECEIVED_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

/** inventory_events.validate, mirrored: the first violated rule as `field: reason`, or null. */
function inventoryContractViolation(ev: any): string | null {
  const t = ev.type as string
  if (typeof ev.source_ref !== "string" || !SHORT_RE.test(ev.source_ref)) return "source_ref: invalid"
  const m = typeof ev.effective_at === "string" ? RECEIVED_RE.exec(ev.effective_at) : null
  if (!m || Number.isNaN(Date.parse(m[1])) || Number(m[2] ?? 0) > 23 || Number(m[3] ?? 0) > 59 || Number(m[4] ?? 0) > 59) return "effective_at: ISO date or date and time expected"
  const code = (v: unknown, allowed?: readonly string[]) => typeof v === "string" && /^[a-z][a-z0-9_]{1,39}$/.test(v) && (!allowed || allowed.includes(v))
  if (t === "inventory.reversed") {
    if (typeof ev.original_event_id !== "string" || !ID_RE.test(ev.original_event_id)) return "original_event_id: invalid"
    if (ev.original_event_id === ev.event_id) return "original_event_id: a reversal cannot reverse itself"
    return code(ev.reason) ? null : "reason: lower case code of 2 to 40 characters"
  }
  if (typeof ev.sku !== "string" || ev.sku.length < 1 || ev.sku.length > 64 || /[\u0000-\u001f]/.test(ev.sku)) return "sku: invalid"
  if (!code(ev.reason, ERP_INVENTORY_REASONS[t as keyof typeof ERP_INVENTORY_REASONS])) return "reason: not allowed for this event type"
  if (ev.warehouse != null && (typeof ev.warehouse !== "string" || ev.warehouse.length < 1 || ev.warehouse.length > 140 || /[\u0000-\u001f]/.test(ev.warehouse))) return "warehouse: invalid"
  const q = ev.quantity
  if (typeof q !== "number" && typeof q !== "string") return "quantity: number expected"
  const n = Number(q)
  if (typeof q === "string" && !/^-?\d+(\.\d+)?$/.test(q)) return "quantity: not a number"
  if (!Number.isFinite(n) || Math.abs(n) > 1e6) return "quantity: out of range"
  if (Math.abs(Math.round(n * 1000) - n * 1000) > 1e-6) return "quantity: at most 3 decimal places"
  if (n === 0 && t !== "inventory.counted") return "quantity: must not be zero"
  if (n < 0 && t !== "inventory.adjusted") return "quantity: must not be negative"
  if (ev.unit_cost != null) {
    const c = ev.unit_cost
    if (typeof c !== "number" && typeof c !== "string") return "unit_cost: number expected"
    const u = Number(c)
    if (!Number.isFinite(u) || u <= 0 || u > 1e9) return "unit_cost: out of range"
    if (Math.abs(Math.round(u * 1e6) - u * 1e6) > 1e-3) return "unit_cost: at most 6 decimal places"
    if (t === "inventory.adjusted" && n < 0) return "unit_cost: only for an increase"
  }
  return null
}

/** Bank statement allocation (proposal v1): ids, exact BHD decimal strings and the three event shapes. */
export const ALLOCATION_ID_RE = /^alc_[0-9a-f]{24}$/
export const STATEMENT_LINE_RE = /^[A-Za-z0-9_.:-]{8,90}#\d{1,3}$/
const ALLOCATION_AMOUNT_RE = /^\d{1,9}\.\d{3}$/
function allocationContractViolation(ev: any): string | null {
  if (ev.event_id.length > 90) return "event_id: at most 90 characters"
  if (typeof ev.allocation_id !== "string" || !ALLOCATION_ID_RE.test(ev.allocation_id)) return "allocation_id: invalid"
  const dateOk = typeof ev.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(ev.date) && !Number.isNaN(Date.parse(ev.date)) && new Date(ev.date).toISOString().slice(0, 10) === ev.date
  if (!dateOk) return "date: ISO date expected"
  if (!["manager", "owner"].includes(ev.authorized_by_role)) return "authorized_by_role: manager or owner"
  const text = (v: unknown, required: boolean) => (v === undefined && !required) || (typeof v === "string" && (!required || v.trim().length > 0) && v.length <= 140 && !/[\u0000-\u001f<>]/.test(v))
  if (ev.type === "bank.allocation_reversed") {
    if (ev.event_id !== `alloc_${ev.allocation_id}:reversed`) return "event_id: must be alloc_<allocation_id>:reversed"
    if (typeof ev.reverses !== "string" || !new RegExp(`^alloc_${ev.allocation_id}:v[0-9]{1,3}$`).test(ev.reverses)) return "reverses: a version of this allocation"
    return text(ev.reason, true) ? null : "reason: invalid"
  }
  if (!CODE_RE.test(String(ev.bank_account_code ?? ""))) return "bank_account_code: invalid"
  if (typeof ev.statement_line_id !== "string" || !STATEMENT_LINE_RE.test(ev.statement_line_id) || Number(ev.statement_line_id.split("#")[1]) > 499) return "statement_line_id: invalid"
  if (!text(ev.note, false)) return "note: invalid"
  if (!Array.isArray(ev.items) || ev.items.length < 1 || ev.items.length > 50) return "items: 1 to 50 items"
  const seen = new Set<string>()
  for (const [i, it] of ev.items.entries()) {
    const extra = Object.keys(it ?? {}).filter((k) => !["event_id", "amount"].includes(k))
    if (!it || extra.length || typeof it.event_id !== "string" || !ID_RE.test(it.event_id)) return `items[${i}]: invalid`
    if (seen.has(it.event_id)) return "items: distinct event ids"
    seen.add(it.event_id)
    if (typeof it.amount !== "string" || !ALLOCATION_AMOUNT_RE.test(it.amount) || !/[1-9]/.test(it.amount)) return `items[${i}].amount: invalid`
  }
  if (ev.type === "bank.allocated") return ev.event_id === `alloc_${ev.allocation_id}:v1` ? null : "event_id: must be alloc_<allocation_id>:v1"
  if (!Number.isInteger(ev.version) || ev.version < 2 || ev.version > 999) return "version: 2 or more"
  if (ev.event_id !== `alloc_${ev.allocation_id}:v${ev.version}`) return "event_id: must be alloc_<allocation_id>:v<version>"
  if (ev.supersedes !== `alloc_${ev.allocation_id}:v${ev.version - 1}`) return "supersedes: the previous version of this allocation"
  return text(ev.reason, true) ? null : "reason: invalid"
}

/** ERP's closed sets (events.py ASSET_CATEGORIES and EXPENSE_CATEGORIES). */
export const ASSET_CATEGORIES = ["equipment", "furniture", "vehicle", "it", "other"] as const
export const BUDGET_CATEGORIES = ["rent", "utilities", "salaries", "marketing", "supplies", "bank_fees", "other"] as const
/** ERP's closed set of `expense.recorded` categories (the same seven as budgets). */
export const ERP_EXPENSE_CATEGORIES = BUDGET_CATEGORIES

/**
 * A Core-side mirror of ERP's event validation (events.py): the first violated rule as `field: reason`, or null. An event
 * that fails here would be a permanent 422 at ERP, so Core keeps it as a dead letter before sending it.
 */
export function erpContractViolation(ev: any): string | null {
  if (!ev || typeof ev !== "object") return "event: object expected"
  if (ev.type === CHARGEBACK_RESOLVED) return chargebackResolvedViolation(ev)   // held proposal: erp/settlement-event.ts
  if (isPurchaseOrderType(ev.type)) return purchaseOrderContractViolation(ev)   // purchase_order.* events: erp/purchase-order-contract.ts
  if (isPspFeeType(ev.type)) return pspFeeContractViolation(ev)   // psp_fee.* events: erp/psp-fee-event.ts
  if (isQuotationType(ev.type)) return quotationContractViolation(ev)   // quotation.* events: erp/quotation-contract.ts
  const t = ev.type as ErpEventType
  if (!ERP_TYPES.includes(t)) return "type: unsupported"
  for (const k of Object.keys(ev)) if (!ALLOWED[t].includes(k)) return `${k}: unknown field`
  if (typeof ev.event_id !== "string" || !ID_RE.test(ev.event_id)) return "event_id: invalid"
  const money = (v: unknown, zero = false) => typeof v === "number" && Number.isFinite(v) && (zero ? v >= 0 : v > 0) && v <= 1e9 && Math.abs(Math.round(v * 1000) - v * 1000) < 1e-6
  const dateOk = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))
  if (t === "tax.registration_upserted") return registrationContractViolation(ev)
  if (INVENTORY_TYPES.includes(t)) return inventoryContractViolation(ev)
  const lifecycleOrder = ["order.returned", "order.cancelled", "payment.refunded", "payment.reversed", "payment.captured", "order.invoiced", "chargeback.opened", "opening.receivable"]
  if (lifecycleOrder.includes(t) && (typeof ev.order_id !== "string" || !ID_RE.test(ev.order_id))) return "order_id: invalid"
  const DATELESS = ["supplier.upserted", "customer.upserted", "product.upserted", "profile.updated", "department.upserted", "bank_account.upserted", "bank.statement_imported", "vat.period_closed", "cost_center.upserted", "budget.set", "tax.registration_upserted"]
  if (!DATELESS.includes(t) && !dateOk(ev.date)) return "date: ISO date expected"
  const party = () => {
    const c = ev.customer_id, w = ev.walkin_key
    if ((c === undefined || c === null) === (w === undefined || w === null)) return "customer_id/walkin_key: exactly one"
    if (!SHORT_RE.test(String(c ?? w))) return "customer_id/walkin_key: invalid"
    if (ev.customer_name != null && (typeof ev.customer_name !== "string" || ev.customer_name.length > 140)) return "customer_name: invalid"
    return null
  }
  const skuLines = (withPrice: boolean, taxFields = false) => {
    if (!Array.isArray(ev.lines) || ev.lines.length < 1 || ev.lines.length > 200) return "lines: 1 to 200 lines"
    const seen = new Set<string>()
    for (const [i, l] of ev.lines.entries()) {
      const extra = Object.keys(l ?? {}).filter((k) => !(withPrice ? ["sku", "qty", "price", "list_price", ...(taxFields ? ["tax_class", "rate"] : [])] : ["sku", "qty"]).includes(k))
      if (!l || extra.length || typeof l.sku !== "string" || l.sku.length < 1 || l.sku.length > 64) return `lines[${i}]: invalid`
      if (!money(l.qty) || l.qty > 1e6) return `lines[${i}].qty: invalid`
      if (withPrice && !money(l.price, true)) return `lines[${i}].price: invalid`
      if (withPrice && l.list_price !== undefined && (!money(l.list_price, true) || l.list_price < l.price)) return `lines[${i}].list_price: invalid`
      const tax = taxFields ? lineTaxViolation(l, `lines[${i}]`) : null
      if (tax) return tax
      if (!withPrice) {
        if (seen.has(l.sku)) return "lines: duplicate sku"
        seen.add(l.sku)
      }
    }
    return null
  }
  const planViolation = (plan: unknown, invoiceDate: string) => {
    if (plan === undefined) return null
    if (!Array.isArray(plan) || plan.length < 2 || plan.length > 12) return "payment_plan: 2 to 12 instalments"
    let last = invoiceDate
    for (const [i, r] of plan.entries()) {
      if (!r || Object.keys(r).sort().join() !== "amount,due_date") return `payment_plan[${i}]: due_date and amount`
      if (!dateOk(r.due_date) || r.due_date < last || (i > 0 && r.due_date === last)) return `payment_plan[${i}].due_date: ascending and not before the invoice date`
      if (!money(r.amount)) return `payment_plan[${i}].amount: invalid`
      last = r.due_date
    }
    return null
  }
  switch (t) {
    case "order.invoiced": return party() ?? skuLines(true, true) ?? (ev.prices_include_tax !== undefined && ev.prices_include_tax !== false ? "prices_include_tax: false or absent (line prices are net)" : null) ?? planViolation(ev.payment_plan, ev.date) ?? advancesViolation(ev.advances, money)
    case "order.returned": return skuLines(false)
    case "order.cancelled": return cancelAmountViolation(ev)
    case "payment.captured":
      if (!money(ev.amount)) return "amount: invalid"
      if (ev.provider !== undefined && !["credimax", "benefit", "tap", "cash", "bank_transfer", "other"].includes(ev.provider)) return "provider: invalid"
      return null
    case "payment.refunded":
      if (ev.advance_event_id !== undefined) {
        // The refund of a customer advance: no invoice, no credit note, no VAT, so none of the enrichment fields (ERP refund_advance_invalid).
        if (typeof ev.advance_event_id !== "string" || !ID_RE.test(ev.advance_event_id)) return "refund_advance_invalid: advance_event_id invalid"
        if (["invoice_ref", "tax_lines", "external_refund"].some((k) => ev[k] !== undefined)) return "refund_advance_invalid: advance_event_id excludes invoice_ref, tax_lines and external_refund"
        return money(ev.amount) ? null : "amount: invalid"
      }
      return (money(ev.amount) ? null : "amount: invalid") ?? externalRefundViolation(ev)
    case "payment.reversed":
      if (ev.event_id.length > 90) return "event_id: at most 90 characters"
      for (const f of ["payment_id", "original_event_id", "reversal_reference"]) if (typeof ev[f] !== "string" || !ID_RE.test(ev[f])) return `${f}: invalid`
      if (typeof ev.amount !== "string" || !/^\d{1,9}\.\d{3}$/.test(ev.amount) || !/[1-9]/.test(ev.amount)) return "amount: invalid"
      if (ev.currency !== "BHD") return "currency: BHD only"
      if (typeof ev.reason !== "string" || !ev.reason.trim() || ev.reason.length > 140 || /[\u0000-\u001f]/.test(ev.reason)) return "reason: invalid"
      return ev.authorized_by_role === "owner" ? null : "authorized_by_role: owner"
    case "opening.receivable": return (money(ev.amount) ? null : "amount: invalid") ?? party()
    case "deposit.received": return (money(ev.amount) ? null : "amount: invalid") ?? depositPspViolation(ev, money) ?? party()
    case "payout.settled":
      if (!ERP_PSP_PROVIDERS.includes(ev.provider)) return "provider: invalid"
      return money(ev.amount) ? (ev.reference === undefined || SHORT_RE.test(String(ev.reference)) ? settledDetailViolation(ev) : "reference: invalid") : "amount: invalid"
    case "chargeback.opened":
      if (!ERP_PSP_PROVIDERS.includes(ev.provider)) return "provider: invalid"
      return money(ev.amount) && money(ev.fee ?? 0, true) ? null : "amount: invalid"
    case "customer.upserted":
      if (!SHORT_RE.test(String(ev.customer_id ?? ""))) return "customer_id: invalid"
      if (!["individual", "company"].includes(ev.customer_type)) return "customer_type: invalid"
      if (!Number.isInteger(ev.version) || ev.version < 1) return "version: invalid"
      if (typeof ev.name_en !== "string" || !ev.name_en || ev.name_en.length > 140) return "name_en: required"
      if (ev.vat_number && !VAT_NUMBER_ERP.test(ev.vat_number)) return "vat_number: invalid"
      if (ev.billing_address && (!ev.billing_address.line1 || !ev.billing_address.city)) return "billing_address: line1 and city required"
      return null
    case "product.upserted":
      if (!SHORT_RE.test(String(ev.product_id ?? "")) || !SHORT_RE.test(String(ev.sku ?? ""))) return "product_id/sku: invalid"
      if (!["standard", "zero", "exempt"].includes(ev.tax_class)) return "tax_class: invalid"
      if (!Number.isInteger(ev.version) || ev.version < 1) return "version: invalid"
      if (typeof ev.name_en !== "string" || !ev.name_en || ev.name_en.length > 140) return "name_en: required"
      if (typeof ev.is_stock_item !== "boolean" || typeof ev.accounting_category !== "string" || !ev.accounting_category || /[<>"\\]/.test(ev.accounting_category)) return "is_stock_item/accounting_category: invalid"
      return null
    case "purchase.invoiced":
      if (!SHORT_RE.test(String(ev.supplier_id ?? ""))) return "supplier_id: invalid"
      if (ev.supplier_name != null && (typeof ev.supplier_name !== "string" || ev.supplier_name.length < 1 || ev.supplier_name.length > 140 || /[\u0000-\u001f]/.test(ev.supplier_name))) return "supplier_name: invalid"
      if (!SHORT_RE.test(String(ev.bill_no ?? ""))) return "bill_no: invalid"
      if (ev.vat !== undefined && typeof ev.vat !== "boolean") return "vat: boolean"
      if (ev.purchase_order_event_id !== undefined && (typeof ev.purchase_order_event_id !== "string" || !ID_RE.test(ev.purchase_order_event_id))) return "purchase_order_event_id: invalid"
      if (ev.advances !== undefined) {
        const a = ev.advances
        if (!Array.isArray(a) || a.length < 1 || a.length > 20) return "advances: 1 to 20 advances"
        for (const x of a) if (!x || typeof x !== "object" || Object.keys(x).sort().join() !== "advance_event_id,amount" || typeof x.advance_event_id !== "string" || !ID_RE.test(x.advance_event_id) || !money(x.amount)) return "advances: advance_event_id and amount"
        if (new Set(a.map((x: any) => x.advance_event_id)).size !== a.length) return "advances: duplicate advance"
      }
      return skuLines(true)
    case "supplier.advance_paid":
      if (!SHORT_RE.test(String(ev.supplier_id ?? ""))) return "supplier_id: invalid"
      if (ev.supplier_name != null && (typeof ev.supplier_name !== "string" || ev.supplier_name.length < 1 || ev.supplier_name.length > 140 || /[\u0000-\u001f]/.test(ev.supplier_name))) return "supplier_name: invalid"
      if (ev.paid_from !== undefined && !["bank", "cash"].includes(ev.paid_from)) return "paid_from: bank or cash"
      if (ev.purchase_order_event_id !== undefined && (typeof ev.purchase_order_event_id !== "string" || !ID_RE.test(ev.purchase_order_event_id))) return "purchase_order_event_id: invalid"
      if (ev.reference != null && (typeof ev.reference !== "string" || ev.reference.length > 140 || /[\u0000-\u001f]/.test(ev.reference))) return "reference: invalid"
      return money(ev.amount) ? null : "amount: invalid"
    case "supplier.advance_allocated":
      for (const f of ["advance_event_id", "purchase_event_id"]) if (typeof ev[f] !== "string" || !ID_RE.test(ev[f])) return `${f}: invalid`
      return money(ev.amount) ? null : "amount: invalid"
    case "purchase.paid":
      if (typeof ev.purchase_event_id !== "string" || !ID_RE.test(ev.purchase_event_id)) return "purchase_event_id: invalid"
      if (ev.paid_from !== undefined && !["bank", "cash"].includes(ev.paid_from)) return "paid_from: bank or cash"
      return money(ev.amount) ? null : "amount: invalid"
    case "supplier.upserted": {
      if (!SHORT_RE.test(String(ev.supplier_id ?? ""))) return "supplier_id: invalid"
      if (!Number.isInteger(ev.version) || ev.version < 1) return "version: invalid"
      if (typeof ev.name_en !== "string" || !ev.name_en.trim() || ev.name_en.length > 140 || /[\u0000-\u001f<>]/.test(ev.name_en)) return "name_en: required"
      if (ev.name_ar != null && (typeof ev.name_ar !== "string" || ev.name_ar.length > 140 || /[\u0000-\u001f<>]/.test(ev.name_ar))) return "name_ar: invalid"
      if (ev.email != null && (typeof ev.email !== "string" || ev.email.length > 190 || !/^[^@\s]{1,64}@[^@\s]{1,120}\.[^@\s]{2,20}$/.test(ev.email))) return "email: invalid"
      if (ev.phone != null && (typeof ev.phone !== "string" || !/^\+?[0-9 ()-]{6,24}$/.test(ev.phone))) return "phone: invalid"
      if (ev.vat_number != null && (typeof ev.vat_number !== "string" || !VAT_NUMBER_ERP.test(ev.vat_number))) return "vat_number: invalid"
      if (ev.commercial_registration != null && (typeof ev.commercial_registration !== "string" || !/^[A-Za-z0-9/-]{3,30}$/.test(ev.commercial_registration))) return "commercial_registration: invalid"
      const b = ev.billing_address
      if (b != null) {
        if (typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((k) => !["line1", "line2", "city", "po_box"].includes(k))) return "billing_address: invalid"
        for (const k of ["line1", "city"]) if (typeof b[k] !== "string" || !b[k].trim() || b[k].length > 140) return `billing_address.${k}: required`
        for (const k of ["line2", "po_box"]) if (b[k] != null && (typeof b[k] !== "string" || b[k].length > 140)) return `billing_address.${k}: invalid`
      }
      return null
    }
    case "purchase.returned":
      if (typeof ev.purchase_event_id !== "string" || !ID_RE.test(ev.purchase_event_id)) return "purchase_event_id: invalid"
      if (ev.event_id.length > 90) return "event_id: at most 90 characters for a purchase return"
      if (ev.reason != null && (typeof ev.reason !== "string" || ev.reason.length > 140 || /[\u0000-\u001f]/.test(ev.reason))) return "reason: invalid"
      return skuLines(false)
    case "psp_fee.returned": case "psp_fee.corrected": case "psp_fee.hold_resolved": case "psp_fee.receipts_settled": return pspFeeContractViolation(ev)   // handled above; kept for exhaustiveness
    case "inventory.adjusted": case "inventory.counted": case "inventory.written_off": case "inventory.reversed": return inventoryContractViolation(ev)   // handled above; kept for exhaustiveness
    case "purchase.refunded":
      if (typeof ev.purchase_return_event_id !== "string" || !ID_RE.test(ev.purchase_return_event_id)) return "purchase_return_event_id: invalid"
      if (ev.paid_to !== undefined && !["bank", "cash"].includes(ev.paid_to)) return "paid_to: bank or cash"
      return money(ev.amount) ? null : "amount: invalid"
    case "bank.cleared":
      if (!Array.isArray(ev.items) || ev.items.length < 1 || ev.items.length > 200 || !ev.items.every((i: unknown) => typeof i === "string" && ID_RE.test(i)) || new Set(ev.items).size !== ev.items.length) return "items: 1 to 200 distinct event ids"
      return null
    case "bank.allocated":
    case "bank.allocation_reversed":
    case "bank.allocation_corrected":
      return allocationContractViolation(ev)
    case "department.upserted":
      if (!CODE_RE.test(String(ev.code ?? ""))) return "code: invalid"
      if (typeof ev.name_en !== "string" || !ev.name_en.trim() || ev.name_en.length > 140 || /[\u0000-\u001f<>]/.test(ev.name_en)) return "name_en: required"
      if (ev.parent_code !== undefined && (!CODE_RE.test(String(ev.parent_code)) || ev.parent_code === ev.code)) return "parent_code: invalid"
      return null
    case "cost_center.upserted":
      if (!CODE_RE.test(String(ev.code ?? ""))) return "code: invalid"
      if (typeof ev.name_en !== "string" || !ev.name_en.trim() || ev.name_en.length > 100 || /[\u0000-\u001f<>]/.test(ev.name_en)) return "name_en: required"
      if (ev.parent_code !== undefined && (!CODE_RE.test(String(ev.parent_code)) || ev.parent_code === ev.code)) return "parent_code: invalid"
      return null
    case "asset.acquired": {
      if (typeof ev.name !== "string" || !ev.name.trim() || ev.name.length > 140 || /[\u0000-\u001f<>]/.test(ev.name)) return "name: required"
      if (!(ASSET_CATEGORIES as readonly string[]).includes(ev.category)) return "category: invalid"
      if (!Number.isInteger(ev.useful_life_months) || ev.useful_life_months < 3 || ev.useful_life_months > 600) return "useful_life_months: 3 to 600"
      if (ev.paid_from !== undefined && !["bank", "cash"].includes(ev.paid_from)) return "paid_from: bank or cash"
      if (ev.cost_center !== undefined && !CODE_RE.test(String(ev.cost_center))) return "cost_center: invalid"
      if (!money(ev.cost)) return "cost: invalid"
      if (ev.salvage_value !== undefined && !money(ev.salvage_value, true)) return "salvage_value: invalid"
      return (ev.salvage_value ?? 0) < ev.cost ? null : "salvage_value: must be below the cost"
    }
    case "expense.recorded":
      if (!(ERP_EXPENSE_CATEGORIES as readonly string[]).includes(ev.category)) return "category: invalid"
      if (!money(ev.amount)) return "amount: invalid"
      if (ev.vat_amount !== undefined && (!money(ev.vat_amount) || ev.vat_amount >= ev.amount)) return "vat_amount: invalid"
      if (ev.paid_from !== undefined && !["bank", "cash"].includes(ev.paid_from)) return "paid_from: bank or cash"
      if (ev.description !== undefined && (typeof ev.description !== "string" || ev.description.length > 140 || /[\u0000-\u001f]/.test(ev.description))) return "description: invalid"
      return null
    case "expense.reversed":
      if (typeof ev.original_event_id !== "string" || !ID_RE.test(ev.original_event_id)) return "original_event_id: invalid"
      if (ev.reason !== undefined && (typeof ev.reason !== "string" || ev.reason.length > 140 || /[\u0000-\u001f]/.test(ev.reason))) return "reason: invalid"
      return null
    case "budget.set":
      if (!(BUDGET_CATEGORIES as readonly string[]).includes(ev.category)) return "category: invalid"
      if (!Number.isInteger(ev.year) || ev.year < 2000 || ev.year > 2100) return "year: 2000 to 2100"
      if (ev.cost_center !== undefined && !CODE_RE.test(String(ev.cost_center))) return "cost_center: invalid"
      return money(ev.amount) ? null : "amount: invalid"
    case "bank_account.upserted":
      if (!CODE_RE.test(String(ev.code ?? ""))) return "code: invalid"
      for (const f of ["account_name", "bank_name"]) if (typeof ev[f] !== "string" || !ev[f].trim() || ev[f].length > 140 || /[\u0000-\u001f<>]/.test(ev[f])) return `${f}: required`
      if (ev.iban !== undefined && !/^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$/.test(String(ev.iban))) return "iban: invalid"
      if (ev.account_number !== undefined && !/^[A-Za-z0-9 -]{4,34}$/.test(String(ev.account_number))) return "account_number: invalid"
      if (ev.is_default !== undefined && typeof ev.is_default !== "boolean") return "is_default: boolean"
      return null
    case "bank.statement_imported": {
      if (!CODE_RE.test(String(ev.bank_account_code ?? ""))) return "bank_account_code: invalid"
      if (!Array.isArray(ev.lines) || ev.lines.length < 1 || ev.lines.length > 500) return "lines: 1 to 500 lines"
      for (const [i, l] of ev.lines.entries()) {
        const extra = Object.keys(l ?? {}).filter((k) => !["date", "description", "reference", "deposit", "withdrawal"].includes(k))
        if (!l || extra.length || !dateOk(l.date)) return `lines[${i}]: invalid`
        if ((l.deposit === undefined) === (l.withdrawal === undefined)) return `lines[${i}]: exactly one of deposit or withdrawal`
        if (!money(l.deposit ?? l.withdrawal)) return `lines[${i}]: amount invalid`
        for (const f of ["description", "reference"]) if (l[f] !== undefined && (typeof l[f] !== "string" || l[f].length > 140 || /[\u0000-\u001f]/.test(l[f]))) return `lines[${i}].${f}: invalid`
      }
      return null
    }
    case "vat.period_closed":
      if (!dateOk(ev.period_start) || !dateOk(ev.period_end) || ev.period_end < ev.period_start) return "period: start and end ISO dates, end not before start"
      return typeof ev.return_reference === "string" && SHORT_RE.test(ev.return_reference) ? null : "return_reference: invalid"
    case "vat.payment_recorded":
      if (!["pay", "refund"].includes(ev.direction)) return "direction: pay or refund"
      if (ev.paid_from !== undefined && !["bank", "cash"].includes(ev.paid_from)) return "paid_from: bank or cash"
      if (!money(ev.amount)) return "amount: invalid"
      if (!dateOk(ev.period_start) || !dateOk(ev.period_end) || ev.period_end < ev.period_start) return "period: start and end ISO dates, end not before start"
      if (typeof ev.return_reference !== "string" || !SHORT_RE.test(ev.return_reference)) return "return_reference: invalid"
      return ev.reference === undefined || (typeof ev.reference === "string" && ev.reference.length >= 1 && ev.reference.length <= 140 && !/[\u0000-\u001f]/.test(ev.reference)) ? null : "reference: invalid"
    case "opening.payable":
      if (typeof ev.supplier_id !== "string" || !SHORT_RE.test(ev.supplier_id)) return "supplier_id: invalid"
      if (ev.supplier_name !== undefined && (typeof ev.supplier_name !== "string" || ev.supplier_name.trim().length < 1 || ev.supplier_name.length > 140 || /[\u0000-\u001f]/.test(ev.supplier_name))) return "supplier_name: invalid"
      if (typeof ev.bill_no !== "string" || !SHORT_RE.test(ev.bill_no)) return "bill_no: invalid"
      if (ev.due_date !== undefined && (!dateOk(ev.due_date) || ev.due_date < ev.date)) return "due_date: ISO date, not before the opening date"
      return money(ev.amount) ? null : "amount: invalid"
    case "opening.balance": {
      if (!Array.isArray(ev.lines) || ev.lines.length < 2 || ev.lines.length > 50) return "lines: 2 to 50 lines"
      let assets = 0, equity = 0
      const seen = new Set<string>()
      for (const [i, l] of ev.lines.entries()) {
        const extra = Object.keys(l ?? {}).filter((k) => !["kind", "amount", "bank_account_code", "equity_account"].includes(k))
        if (!l || extra.length || !["bank", "cash", "equity"].includes(l.kind)) return `lines[${i}]: invalid`
        if (!money(l.amount)) return `lines[${i}].amount: invalid`
        if (l.bank_account_code !== undefined && (l.kind !== "bank" || typeof l.bank_account_code !== "string" || !SHORT_RE.test(l.bank_account_code))) return `lines[${i}].bank_account_code: invalid`
        if (l.equity_account !== undefined && (l.kind !== "equity" || !["opening_balance_equity", "capital", "retained_earnings"].includes(l.equity_account))) return `lines[${i}].equity_account: invalid`
        const key = `${l.kind}:${l.bank_account_code ?? l.equity_account ?? ""}`
        if (seen.has(key)) return `lines[${i}]: the same ${l.kind} line twice`
        seen.add(key)
        const thousandths = Math.round(l.amount * 1000)
        if (l.kind === "equity") equity += thousandths
        else assets += thousandths
      }
      if (!assets || !equity) return "lines: at least one bank or cash line and one equity line"
      return assets === equity ? null : "lines: bank and cash must equal equity"
    }
    case "profile.updated":
      return ev.profile && typeof ev.profile === "object" && Number.isInteger(ev.profile.version) ? null : "profile: invalid"
  }
}

/* ------------------------------------------------------------------ source field lists */

/** ORDER_FIELDS plus Medusa's tax lines (rates): read only for refunds recorded outside Sedra. */
export const REFUND_TAX_ORDER_FIELDS_EXTRA = ["items.tax_lines.rate", "shipping_methods.tax_lines.rate"]
export const ORDER_FIELDS = [
  "id", "currency_code", "created_at", "canceled_at", "customer_id", "sales_channel_id", "total", "metadata",
  "customer.first_name", "customer.last_name",
  "items.id", "items.product_id", "items.quantity", "items.variant_id", "items.variant_sku", "items.subtotal", "items.discount_subtotal", "items.tax_total", "items.adjustments.amount",
  "shipping_methods.amount", "shipping_methods.subtotal", "shipping_methods.discount_subtotal", "shipping_methods.tax_total",
]

export const PAYMENT_FIELDS = ["id", "amount", "currency_code", "provider_id", "captured_at", "payment_collection_id", "captures.id", "captures.amount", "captures.created_at", "captures.created_by"]
