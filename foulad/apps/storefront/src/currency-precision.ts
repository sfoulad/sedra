/**
 * Currency precision (ISO 4217 minor units) for formatting prices. A COPY of CURRENCY_DECIMALS in the backend's
 * apps/backend/src/lib/foulad/money-precision.ts, which is the source of truth (Core also sends it to Apple as
 * `currency_precision` in tenant.config.get). test/unit/currency-precision-sync.test.mjs fails when the two differ,
 * so change the backend table first and copy it here. Currencies not listed use 2 decimals.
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

export function currencyDecimals(currency: string): number {
  const c = String(currency ?? "").toLowerCase()
  return Object.prototype.hasOwnProperty.call(CURRENCY_DECIMALS, c) ? CURRENCY_DECIMALS[c] : DEFAULT_CURRENCY_DECIMALS
}
