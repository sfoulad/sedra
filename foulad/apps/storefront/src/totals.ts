/**
 * VAT display (pure, unit-tested). Core adds VAT only for VAT-registered businesses (owner directive 2026-12-01), so
 * the storefront shows a VAT line only when the cart or order actually carries VAT (tax_total > 0), and mentions VAT
 * before checkout only for a business that charges it (tenant.charges_vat). No VAT: no VAT line, no VAT wording.
 */
import { currencyDecimals } from "./currency-precision"

export function showsVat(o: { tax_total?: unknown } | null | undefined): boolean {
  const n = Number(o?.tax_total ?? 0)
  return Number.isFinite(n) && n > 0
}

/** The note under the cart totals (before an address and delivery are chosen). */
export function cartTotalsNote(locale: string, vatRegistered: boolean): string {
  const ar = locale === "ar"
  if (vatRegistered) return ar ? "تُحسب رسوم التوصيل وضريبة القيمة المضافة عند إتمام الطلب." : "Delivery and VAT are calculated at checkout."
  return ar ? "تُحسب رسوم التوصيل عند إتمام الطلب." : "Delivery is calculated at checkout."
}

/** True once a delivery or pickup option is on the cart; before that the shipping row must not read as a price. */
export function shippingChosen(o: { shipping_methods?: unknown[] } | null | undefined): boolean {
  return (o?.shipping_methods ?? []).length > 0
}

/**
 * The price-basis statement (D16 criterion 6), derived from what Core reports about the business and never from a
 * guess. VAT is added on top of the shown prices (the totals carry a separate VAT line), so a registered business
 * that charges it says "Prices exclude VAT"; a business Core reports as not registered and not charging says "No VAT
 * is charged". Anything else (the fields missing, a registered business whose VAT is not switched on yet) makes no
 * VAT claim at all: null.
 */
export function priceBasis(locale: string, tenant: { vat_registered?: unknown; charges_vat?: unknown } | null | undefined, order?: { tax_total?: unknown } | null): string | null {
  const ar = locale === "ar"
  // Never "No VAT" next to a VAT line: a cart or order that carries VAT makes no claim that contradicts it.
  if (order && showsVat(order) && tenant?.charges_vat !== true) return null
  if (tenant?.charges_vat === true) return ar ? "الأسعار لا تشمل ضريبة القيمة المضافة. تُضاف عند إتمام الطلب." : "Prices exclude VAT. VAT is added at checkout."
  if (tenant?.charges_vat === false && tenant?.vat_registered === false) return ar ? "لا تُحتسب ضريبة قيمة مضافة." : "No VAT is charged."
  return null
}

export type TotalsLine = { key: "subtotal" | "discount" | "shipping" | "tax" | "total"; amount: number }

const digitsOf = (currency: string | undefined) => currencyDecimals(String(currency ?? ""))
const num = (v: unknown) => {
  const n = Number(v ?? 0)
  return Number.isFinite(n) ? n : 0
}

/**
 * The lines shown under a cart, checkout or order, in display order. They always add up to the total:
 *   item_subtotal (items before tax and discounts) - discount_subtotal + shipping_subtotal (before tax) + tax_total
 * which is how Medusa computes `total`. The tax-inclusive item_total, subtotal (items AND shipping) and
 * shipping_total must not be mixed with tax_total: that counted VAT or shipping twice. Amounts are rounded to the
 * currency's minor unit; a rounding remainder is carried by the VAT line (or the discount line), never invented.
 */
export function totalsLines(o: any): TotalsLine[] {
  const f = 10 ** digitsOf(o?.currency_code)
  const r = (v: unknown) => Math.round(num(v) * f)
  // Older responses without the pre-tax fields: fall back to what they carry (no VAT then, as before this change).
  const items = r(o?.item_subtotal ?? o?.item_total ?? 0)
  const discount = r(o?.discount_subtotal ?? o?.discount_total ?? 0)
  const shipping = r(o?.shipping_subtotal ?? o?.shipping_total ?? 0)
  const total = r(o?.total)
  let tax = showsVat(o) ? r(o.tax_total) : 0
  let disc = discount > 0 ? discount : 0
  const rest = total - (items - disc + shipping + tax)
  if (rest !== 0 && Math.abs(rest) <= 2) {
    if (tax > 0) tax += rest
    else if (disc > 0) disc -= rest
  }
  const lines: TotalsLine[] = [{ key: "subtotal", amount: items / f }]
  if (disc > 0) lines.push({ key: "discount", amount: -disc / f })
  lines.push({ key: "shipping", amount: shipping / f })
  if (tax > 0) lines.push({ key: "tax", amount: tax / f })
  lines.push({ key: "total", amount: total / f })
  return lines
}

/**
 * A cart carries VAT although Core says this business charges none (not registered, not charging, not a marketplace whose
 * vendors may be registered). Its tax lines predate the business's current VAT status (a cart priced before the
 * registration rule of 2026-12-01, or before a registration change, that the open-cart recalculation skipped): Core must
 * recalculate them before the shopper sees or pays the total.
 */
export function vatStale(o: { tax_total?: unknown } | null | undefined, tenant: { vat_registered?: unknown; charges_vat?: unknown; is_sedra_marketplace?: unknown } | null | undefined): boolean {
  return showsVat(o) && tenant?.charges_vat === false && tenant?.vat_registered === false && tenant?.is_sedra_marketplace !== true
}
