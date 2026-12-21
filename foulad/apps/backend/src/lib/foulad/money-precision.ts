import { FouladError } from "./errors"

/**
 * Decimal-precision check for money amounts entered as JSON numbers (BHD has 3 decimals, USD 2).
 *
 * `Math.round(n * 1000) === n * 1000` is wrong for binary floats: 1.005 * 1000 is 1004.9999999999999 and
 * 4.03 * 1000 is 4030.0000000000005, so valid amounts were rejected. The scaled value is compared with its nearest
 * integer within a tolerance instead. The tolerance is absolute for small amounts and relative for large ones (the
 * spacing of doubles grows with magnitude), and always far below the 0.5 that separates a real extra digit
 * (1.0005 scales to 1000.5).
 */
export function hasAtMostDecimals(n: number, decimals: number): boolean {
  if (typeof n !== "number" || !Number.isFinite(n)) return false
  const scaled = Math.abs(n) * 10 ** decimals
  const tolerance = Math.max(1e-6, scaled * 1e-12)
  return Math.abs(Math.round(scaled) - scaled) < tolerance
}

/**
 * The currency precision table: ONE source of truth for Core, the storefront and Apple (the storefront keeps a copy
 * in sync by a unit test; Apple reads it as `currency_decimals` in tenant.config.get). ISO 4217 minor units.
 * Currencies not listed use 2 (SAR, AED, QAR, USD, EUR, GBP ...).
 */
export const CURRENCY_DECIMALS: Readonly<Record<string, number>> = Object.freeze({
  // 3 decimals
  bhd: 3, kwd: 3, omr: 3, jod: 3, tnd: 3, lyd: 3, iqd: 3,
  // 0 decimals
  bif: 0, clp: 0, djf: 0, gnf: 0, isk: 0, jpy: 0, kmf: 0, krw: 0, pyg: 0, rwf: 0, ugx: 0, uyi: 0, vnd: 0, vuv: 0, xaf: 0, xof: 0, xpf: 0,
  // 4 decimals
  clf: 4, uyw: 4,
})
export const DEFAULT_CURRENCY_DECIMALS = 2

/** Number of minor-unit digits of a currency code (case-insensitive); 2 when not listed. */
export function currencyDecimals(currency: string): number {
  const c = String(currency ?? "").toLowerCase()
  return Object.prototype.hasOwnProperty.call(CURRENCY_DECIMALS, c) ? CURRENCY_DECIMALS[c] : DEFAULT_CURRENCY_DECIMALS
}

/** True when the amount has at most the currency's decimals (see hasAtMostDecimals). */
export const hasAtMostCurrencyDecimals = (n: number, currency: string): boolean => hasAtMostDecimals(n, currencyDecimals(currency))

/** The widest precision in the table: the schema-level bound before the business currency is known. */
export const MAX_CURRENCY_DECIMALS = Math.max(DEFAULT_CURRENCY_DECIMALS, ...Object.values(CURRENCY_DECIMALS))

/**
 * Throws invalid_input (details.reason "too_many_decimals", the reason delivery, offline payments and expenses
 * already return) when the amount has more decimals than the currency allows. Check only values being WRITTEN:
 * stored amounts are never rounded or rejected. `undefined` is skipped so optional fields can be passed straight in.
 */
export function assertCurrencyPrecision(amount: number | undefined | null, currency: string, field = "amount"): void {
  if (amount === undefined || amount === null) return
  const d = currencyDecimals(currency)
  if (!hasAtMostDecimals(amount, d)) {
    throw new FouladError("invalid_input", `At most ${d} decimals`, { reason: "too_many_decimals", decimals: d, currency_code: String(currency).toLowerCase(), field })
  }
}

/**
 * Update-time variant of assertCurrencyPrecision: a value equal to the one already stored is not being written, so a
 * legacy over-precise amount never blocks an unrelated edit. Only a changed (or new) value is validated.
 */
export function assertChangedCurrencyPrecision(next: number | undefined | null, stored: number | string | undefined | null, currency: string, field = "amount"): void {
  if (next === undefined || next === null) return
  if (stored !== undefined && stored !== null && Number(stored) === Number(next)) return
  assertCurrencyPrecision(next, currency, field)
}

/**
 * A money amount being WRITTEN, sent either as a JSON number (unchanged behaviour) or as an exact decimal string
 * ("12.345"). A string is parsed without rounding: more decimals than the currency allows is refused with
 * `too_many_decimals` (details: decimals, currency_code, field), anything that is not a plain decimal with
 * `invalid_amount`. Returns the number the commerce workflows take; `undefined`/`null` pass through.
 */
export function moneyInput(value: number | string | undefined | null, currency: string, field = "amount", opts: { allowZero?: boolean } = {}): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "number") {
    assertCurrencyPrecision(value, currency, field)
    return value
  }
  const text = String(value).trim()
  if (!/^\d+(\.\d+)?$/.test(text)) throw new FouladError("invalid_input", "The amount must be a decimal number such as 12.345", { reason: "invalid_amount", field })
  const d = currencyDecimals(currency)
  if ((text.split(".")[1] ?? "").length > d) {
    throw new FouladError("invalid_input", `At most ${d} decimals`, { reason: "too_many_decimals", decimals: d, currency_code: String(currency).toLowerCase(), field })
  }
  const n = Number(text)
  if (!opts.allowZero && n === 0) throw new FouladError("invalid_input", "The amount must be more than zero", { reason: "invalid_amount", field })
  return n
}

/**
 * Whether `amount` fits in what is left to refund of a captured payment, compared exactly in minor units of the currency
 * (a refund of 0.001 BHD above the captured amount must be refused: Medusa's own guard tolerates sub-rounding overruns).
 * `captured` and `refunded` are the sums of the payment's captures and refunds in major units.
 */
export function refundFitsRemaining(amount: number, captured: number, refunded: number, currency: string): boolean {
  const f = 10 ** currencyDecimals(currency)
  return Math.round(amount * f) <= Math.round(captured * f) - Math.round(refunded * f)
}
