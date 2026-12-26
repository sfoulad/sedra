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

/** Group for a null, empty or malformed currency code. Never merged into a real currency, never shown as an empty string. */
export const UNKNOWN_CURRENCY = "unknown_currency"
const CURRENCY_CODE = /^[a-z]{3}$/

/**
 * The ONE normalisation of a currency code for grouping and joining: trimmed, lower case (Medusa stores order currencies
 * lower case; a payment record or billing row may carry "BHD" or " bhd "), and `unknown_currency` for null, empty or
 * anything that is not three letters. The lower-case spelling is also what reports print, so a published `currency_code`
 * keeps the form it always had. Idempotent.
 */
export const normalizeCurrency = (c: unknown): string => {
  const k = typeof c === "string" ? c.trim().toLowerCase() : ""
  return CURRENCY_CODE.test(k) ? k : UNKNOWN_CURRENCY
}

/** Grouping key of a currency code (same as `normalizeCurrency`). */
export const currencyKey = normalizeCurrency

/** True for a real three-letter currency code (not the `unknown_currency` bucket). */
export const isKnownCurrency = (c: unknown): boolean => normalizeCurrency(c) !== UNKNOWN_CURRENCY

/** Two codes are the same currency only when both are real and equal: `unknown_currency` never equals anything, itself included. */
export const sameCurrency = (a: unknown, b: unknown): boolean => isKnownCurrency(a) && normalizeCurrency(a) === normalizeCurrency(b)

/**
 * True when a report declares its figures incomplete (`completeness: "incomplete"`, or the compatibility flag `truncated`).
 * Every consumer of report totals (workforce skills, overview routes, widgets) must check this BEFORE reading a total: an
 * incomplete report has null money fields, and a null must never be read as 0.
 */
export const reportIncomplete = (r: any): boolean => r?.completeness === "incomplete" || r?.truncated === true

/** A money value that is present but is not a finite decimal number (typed, so a caller can tell bad data from a zero). */
export class InvalidMoneyError extends Error {
  readonly code = "invalid_money"
  constructor(readonly value: unknown) {
    super(`Not a finite money amount: ${typeof value === "string" ? JSON.stringify(value) : String(value)}`)
    this.name = "InvalidMoneyError"
  }
}

const DECIMAL_TEXT = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i

/**
 * Exact value of a stored amount (number, decimal string or BigNumber).
 * An ABSENT amount (null, undefined, empty string) is a real zero: an order with no refund has no refunded amount.
 * A PRESENT amount that is not a finite decimal number (text, NaN, Infinity, hex, a boolean, an object) throws
 * `InvalidMoneyError` instead of becoming an invented 0. Valid numbers behave exactly as before.
 */
export function exact(v: unknown) {
  if (v === null || v === undefined || v === "") return MathBN.convert(0)
  if (typeof v === "string" ? !DECIMAL_TEXT.test(v.trim()) : typeof v !== "number" && typeof v !== "bigint" && !(typeof v === "object" && typeof (v as any).isNaN === "function")) throw new InvalidMoneyError(v)
  let n: ReturnType<typeof MathBN.convert>
  try { n = MathBN.convert(typeof v === "string" ? v.trim() : (v as any)) } catch { throw new InvalidMoneyError(v) }
  if (n.isNaN() || !n.isFinite()) throw new InvalidMoneyError(v)
  return n
}

/** Fixed decimal string in the currency's minor units, rounded half away from zero (only ever after summing). */
export const fixedMoney = (v: unknown, currency: string): string => exact(v).toFixed(currencyDecimals(currency), 4)

/** The same figure as a JSON number, for legacy single-currency fields that were numbers before. */
export const legacyNumber = (v: unknown, currency: string): number => Number(fixedMoney(v, currency))

/** Average = total / count, exact, in the currency's minor units; null without a count. */
export const averageMoney = (total: unknown, count: number, currency: string): string | null =>
  count > 0 ? MathBN.div(exact(total), count).toFixed(currencyDecimals(currency), 4) : null

/**
 * A running exact sum. A present but non-numeric amount is EXCLUDED from the sum and counted in `invalid` (reports expose
 * the count as `invalid_amounts`), never added as 0 and never thrown away silently.
 */
export class Sum {
  private v = MathBN.convert(0)
  private bad = 0
  add(x: unknown) {
    try { this.v = MathBN.add(this.v, exact(x)) } catch (e) { if (!(e instanceof InvalidMoneyError)) throw e; this.bad++ }
    return this
  }
  /** Records an input that could not be used (for example a product of two amounts one of which was invalid). */
  reject() { this.bad++; return this }
  value() { return this.v }
  /** How many non-numeric amounts were excluded. */
  get invalid() { return this.bad }
  format(currency: string) { return fixedMoney(this.v, currency) }
}

/**
 * Percent change from `previous` to `current`, exact: ((current - previous) / |previous|) * 100 rounded half away from
 * zero to `decimals` places (0 = whole percent, 1 = one decimal). null when `previous` is zero or either side is not a
 * number (a change from nothing is not a percentage). Never returns -0. Use this everywhere a report shows a change, so
 * every surface rounds the same way.
 */
export function pctChange(current: unknown, previous: unknown, decimals = 1): number | null {
  let cur: ReturnType<typeof exact>, prev: ReturnType<typeof exact>
  try { cur = exact(current); prev = exact(previous) } catch (e) { if (e instanceof InvalidMoneyError) return null; throw e }
  if (prev.isZero()) return null
  const out = Number(MathBN.div(MathBN.mult(MathBN.sub(cur, prev), 100), prev.abs()).toFixed(decimals, 4))
  return out === 0 ? 0 : out
}

/**
 * Groups rows by normalised currency (`normalizeCurrency`: case-insensitive, trimmed), sorted by code for stable output.
 * A group of a real currency keeps the FIRST-SEEN spelling of its code (as stored, as published since #460): grouping
 * never rewrites a published code's case. null, empty or malformed codes form the explicit `unknown_currency` group.
 */
export function groupByCurrency<R>(rows: R[], currencyOf: (r: R) => unknown): Array<{ currency_code: string; rows: R[] }> {
  const by = new Map<string, { currency_code: string; rows: R[] }>()
  for (const r of rows) {
    const raw = currencyOf(r)
    const k = normalizeCurrency(raw)
    const g = by.get(k) ?? { currency_code: k === UNKNOWN_CURRENCY ? k : String(raw), rows: [] }
    g.rows.push(r)
    by.set(k, g)
  }
  return [...by.values()].sort((a, b) => normalizeCurrency(a.currency_code).localeCompare(normalizeCurrency(b.currency_code)))
}

/**
 * Backward-compatible legacy fields. With at most one currency the legacy single-total fields keep their meaning
 * (`single` is that currency's figures, or the zero figures when there is none); with several the legacy fields are null
 * and `mixed_currency` is true, so no consumer can read a mixed sum.
 */
export const isMixed = (currencies: unknown[]) => new Set(currencies.map(currencyKey)).size > 1

/** Upper bound of rows any report paging helper reads (about 20 pages of 1000); a read that hits it is reported `truncated`, never silently partial. */
export const MAX_REPORT_ROWS = 20000

/**
 * Bounded, de-duplicated paged read. Offset paging over a newest-first list is not stable while rows are inserted (every
 * later page shifts by one and a row comes back twice), so rows are de-duplicated by `idOf`; the read stops at the first
 * short page, at `maxRows`, or after a fixed number of pages (a page source that ignores `skip` cannot loop forever).
 * `truncated` is true only when the cap was reached while more rows may exist. `page` must order stably (created_at, id).
 */
export async function boundedPages<R>(page: (skip: number, take: number) => Promise<R[]>, opts: { take?: number; maxRows?: number; idOf?: (r: R) => unknown } = {}): Promise<{ rows: R[]; truncated: boolean }> {
  const take = opts.take ?? 1000, maxRows = opts.maxRows ?? MAX_REPORT_ROWS, idOf = opts.idOf ?? ((r: any) => r?.id)
  const seen = new Set<unknown>()
  const rows: R[] = []
  let skip = 0
  for (let i = 0, max = Math.ceil(maxRows / take) + 1; i < max; i++) {
    const got = await page(skip, take)
    skip += got.length
    for (const r of got) {
      const id = idOf(r)
      if (id !== undefined && id !== null) { if (seen.has(id)) continue; seen.add(id) }
      rows.push(r)
    }
    if (got.length < take || got.length > take) return { rows, truncated: false }
    if (rows.length >= maxRows) return { rows, truncated: true }
  }
  return { rows, truncated: true }
}

/** `boundedPages` rows only (de-duplicated and capped at MAX_REPORT_ROWS). Prefer `boundedPages` where the caller can report `truncated`. */
export async function allPages<R>(page: (skip: number, take: number) => Promise<R[]>, take = 1000): Promise<R[]> {
  return (await boundedPages(page, { take })).rows
}
