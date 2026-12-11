/**
 * The ONE authority on whether a business is VAT registered on a date (owner decision, finding (d) of #328). Checkout,
 * carts, order creation and manual orders (through the Sedra tax provider), expenses (vatStatusOn), the ERP profile and
 * invoice reconciliation all call decideVat(); no other code may read the bare `registered` flag to decide taxation.
 * (The recorded flag is still shown as a setting; showing it is not deciding tax.)
 *
 * Imports nothing from vat.ts (which uses it). Pure and unit-tested.
 *
 * Rules, for the registration recorded in settings.vat = { registered, number, effective_from, effective_to }:
 *  - Never registered (flag off and no effective_to): not_registered.
 *  - effective_from recorded: before it the business is `scheduled` (NOT registered, no VAT); from it, `registered`;
 *    after effective_to (a deregistered business) `deregistered` (no VAT on supplies after that date).
 *  - effective_from NOT recorded (a registration made before dates existed):
 *      basis "supply" (sales, checkout): registered from the beginning, as before this change. Existing businesses with a
 *        plain flag keep exactly their behaviour. A deregistered record without a start date is registered up to and
 *        including effective_to, deregistered after.
 *      basis "expense": UNKNOWN (registered null). Owner decision 2026-12-05: a start date is never invented for a past
 *        expense; the caller must fail visibly (expenses: vat_effective_from_required), never default.
 * `as_of` is a business calendar date (YYYY-MM-DD): the supply date for sales, the expense date for expenses.
 */
export type VatBasis = "supply" | "expense"
export type VatDecisionStatus = "registered" | "not_registered" | "scheduled" | "deregistered" | "unknown"
export type VatDecisionReason = null | "never_registered" | "before_effective_from" | "after_effective_to" | "effective_from_unknown"
export type VatDecision = {
  /** true / false, or null = unknown: never to be treated as registered or as unregistered. */
  registered: boolean | null
  status: VatDecisionStatus
  reason: VatDecisionReason
  effective_from: string | null
  effective_to: string | null
  as_of: string
  basis: VatBasis
}

/** The accounting timezone when a business has none recorded: Bahrain. */
export const DEFAULT_TAX_TIMEZONE = "Asia/Bahrain"

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const validDate = (d: unknown): d is string => {
  if (typeof d !== "string" || !DATE_ONLY.test(d)) return false
  const x = new Date(`${d}T00:00:00Z`)
  return !Number.isNaN(+x) && x.toISOString().slice(0, 10) === d
}
const vatSettingOf = (t: any) => {
  let s = t?.settings
  if (typeof s === "string") {
    try {
      s = JSON.parse(s)
    } catch {
      s = null
    }
  }
  const v = s && typeof s === "object" ? s.vat : null
  return v && typeof v === "object" ? v : null
}

/** The business-calendar date of an instant in the business's accounting timezone (Bahrain by default). */
export function businessDateOf(t: any, at: Date = new Date()): string {
  const fmt = (tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at)
  try {
    return fmt(t?.timezone || DEFAULT_TAX_TIMEZONE)
  } catch {
    return fmt(DEFAULT_TAX_TIMEZONE)
  }
}

export function decideVat(t: any, asOf: string, opts: { basis?: VatBasis } = {}): VatDecision {
  const basis = opts.basis ?? "supply"
  const v = vatSettingOf(t)
  const flagged = !!v && v.registered === true
  const from = v && validDate(v.effective_from) ? v.effective_from : null
  const to = v && validDate(v.effective_to) ? v.effective_to : null
  const base = { effective_from: from, effective_to: to, as_of: asOf, basis }
  const out = (registered: boolean | null, status: VatDecisionStatus, reason: VatDecisionReason): VatDecision => ({ registered, status, reason, ...base })
  if (!validDate(asOf)) return out(null, "unknown", "effective_from_unknown")
  if (!flagged && !to) return out(false, "not_registered", "never_registered")
  if (!from) {
    if (basis === "expense") return out(null, "unknown", "effective_from_unknown")
    // Supply, no recorded start: registered from the beginning (backward compatible), until effective_to when there is one.
    if (to && asOf > to) return out(false, "deregistered", "after_effective_to")
    return out(true, "registered", null)
  }
  if (asOf < from) return out(false, "scheduled", "before_effective_from")
  if (to && asOf > to) return out(false, "deregistered", "after_effective_to")
  return out(true, "registered", null)
}

/** The decision for a supply made now (checkout, carts, orders): as_of is today in the business's accounting timezone. */
export const decideVatNow = (t: any, now: Date = new Date()): VatDecision => decideVat(t, businessDateOf(t, now), { basis: "supply" })

/** The VAT part of the ERP profile: what the ledger posts VAT by is the decision for today, never the bare flag. */
export function profileVatOf(t: any, now: Date = new Date()): { registered: boolean; number: string | null } {
  const v = vatSettingOf(t)
  const number = v && typeof v.number === "string" && v.number ? v.number : null
  return { registered: decideVatNow(t, now).registered === true, number }
}
