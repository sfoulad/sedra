import { MathBN } from "@medusajs/framework/utils"
import { currencyDecimals } from "./money-precision"

/**
 * Per-currency money totals for reports.
 *
 * Rule (owner directive 2026-12-25): amounts in different currencies are NEVER added together and never labelled with a
 * currency taken from one row. Reports group by currency first, sum each group exactly (MathBN, no floats) and format
 * with the currency's own minor units (BHD 3, USD/SAR 2, JPY 0). Core has no authoritative exchange-rate source, so
 * there is no converted total anywhere.
 */

/** Lower-case currency key used for grouping (orders carry "bhd"; a payment record may carry "BHD"). */
export const currencyKey = (c: unknown): string => String(c ?? "").trim().toLowerCase()

/** Exact value of a stored amount (number, decimal string or BigNumber); missing or non-numeric counts as 0. */
export function exact(v: unknown) {
  if (v === null || v === undefined || v === "") return MathBN.convert(0)
  try {
    const n = MathBN.convert(v as any)
    return n.isNaN() ? MathBN.convert(0) : n
  } catch {
    return MathBN.convert(0)
  }
}

/** Fixed decimal string in the currency's minor units, rounded half away from zero (only ever after summing). */
export const fixedMoney = (v: unknown, currency: string): string => exact(v).toFixed(currencyDecimals(currency), 4)

/** The same figure as a JSON number, for legacy single-currency fields that were numbers before. */
export const legacyNumber = (v: unknown, currency: string): number => Number(fixedMoney(v, currency))

/** Average = total / count, exact, in the currency's minor units; null without a count. */
export const averageMoney = (total: unknown, count: number, currency: string): string | null =>
  count > 0 ? MathBN.div(exact(total), count).toFixed(currencyDecimals(currency), 4) : null

/** A running exact sum. */
export class Sum {
  private v = MathBN.convert(0)
  add(x: unknown) { this.v = MathBN.add(this.v, exact(x)); return this }
  value() { return this.v }
  format(currency: string) { return fixedMoney(this.v, currency) }
}

/** Groups rows by currency (case-insensitive), keeping the first-seen spelling and sorted by code for stable output. */
export function groupByCurrency<R>(rows: R[], currencyOf: (r: R) => unknown): Array<{ currency_code: string; rows: R[] }> {
  const by = new Map<string, { currency_code: string; rows: R[] }>()
  for (const r of rows) {
    const code = String(currencyOf(r) ?? "")
    const k = currencyKey(code)
    const g = by.get(k) ?? { currency_code: code, rows: [] }
    g.rows.push(r)
    by.set(k, g)
  }
  return [...by.values()].sort((a, b) => currencyKey(a.currency_code).localeCompare(currencyKey(b.currency_code)))
}

/**
 * Backward-compatible legacy fields. With at most one currency the legacy single-total fields keep their meaning
 * (`single` is that currency's figures, or the zero figures when there is none); with several the legacy fields are null
 * and `mixed_currency` is true, so no consumer can read a mixed sum.
 */
export const isMixed = (currencies: unknown[]) => new Set(currencies.map(currencyKey)).size > 1

/**
 * Every row of a paged read. A report must not decide "one currency" (or total "the business") from only its newest
 * page: a row in another currency may be older. `page` must order stably (created_at, then id).
 */
export async function allPages<R>(page: (skip: number, take: number) => Promise<R[]>, take = 1000): Promise<R[]> {
  const out: R[] = []
  for (;;) {
    const rows = await page(out.length, take)
    out.push(...rows)
    if (rows.length < take) return out
  }
}
