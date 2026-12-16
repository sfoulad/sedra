import { currencyDecimals } from "./money-precision"

/**
 * Read-only audit of stored money amounts against their currency's precision (pure logic; the runner is
 * scripts/audit-amount-precision.ts). Nothing is ever rounded, rewritten or deleted: stored and historical amounts
 * stay as they are, and this only counts the ones that a stricter validator would not accept today.
 */

export type AuditColumn = { table: string; column: string; currencyColumn: string; where?: string; note?: string }

/** Every table that stores a money amount next to its currency. Medusa core tables are included where Sedra writes them. */
export const AUDIT_COLUMNS: AuditColumn[] = [
  { table: "price", column: "amount", currencyColumn: "currency_code", note: "variant prices and delivery option fees" },
  { table: "promotion_application_method", column: "value", currencyColumn: "currency_code", where: "type = 'fixed' and currency_code is not null", note: "fixed discounts" },
  { table: "foulad_booking_service", column: "price", currencyColumn: "currency_code" },
  { table: "foulad_booking", column: "price", currencyColumn: "currency_code" },
  { table: "foulad_booking", column: "deposit_amount", currencyColumn: "currency_code" },
  { table: "foulad_booking", column: "paid_amount", currencyColumn: "currency_code" },
  { table: "foulad_payment_record", column: "amount", currencyColumn: "currency_code", note: "offline payments" },
  { table: "foulad_expense", column: "amount", currencyColumn: "currency_code" },
  { table: "foulad_vendor_order", column: "subtotal", currencyColumn: "currency_code" },
  { table: "foulad_vendor_order", column: "commission", currencyColumn: "currency_code", note: "computed share, not an input" },
  { table: "foulad_vendor_order", column: "payout", currencyColumn: "currency_code", note: "computed share, not an input" },
  { table: "foulad_billing_invoice", column: "subtotal", currencyColumn: "currency_code" },
  { table: "foulad_billing_invoice", column: "total", currencyColumn: "currency_code" },
  { table: "foulad_billing_ledger", column: "amount", currencyColumn: "currency_code" },
  { table: "foulad_vend_transaction", column: "amount", currencyColumn: "currency_code" },
]

/** Number of significant fractional digits in a decimal string ("12.500" -> 2, "1.0005" -> 4, "3" -> 0, "1e-7" -> 7). */
export function significantDecimals(text: string): number {
  const s = String(text ?? "").trim().toLowerCase()
  const m = /^[+-]?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/.exec(s)
  if (!m || (m[1] === "" && (m[2] ?? "") === "")) return 0
  const frac = (m[2] ?? "").replace(/0+$/, "")
  return Math.max(0, frac.length - Number(m[3] ?? 0))
}

/** True when the stored amount has more decimals than the currency allows. Exact (string based), never float. */
export const exceedsPrecision = (amount: string, currency: string): boolean => significantDecimals(amount) > currencyDecimals(currency)

export type AmountRow = { currency: string | null; amount: string | null; n: number }
export type ColumnAudit = {
  table: string; column: string; note?: string
  total: number; over_precision: number
  by_currency: Record<string, { decimals: number; total: number; over_precision: number; examples: string[] }>
}

/** Summarises `(currency, amount, count)` groups of one column. Null amounts and null currencies are skipped / counted as "(none)". */
export function auditColumn(col: AuditColumn, rows: AmountRow[], maxExamples = 5): ColumnAudit {
  const out: ColumnAudit = { table: col.table, column: col.column, ...(col.note ? { note: col.note } : {}), total: 0, over_precision: 0, by_currency: {} }
  for (const r of rows) {
    if (r.amount === null || r.amount === undefined) continue
    const cur = (r.currency ?? "").toLowerCase() || "(none)"
    const b = (out.by_currency[cur] ??= { decimals: currencyDecimals(cur), total: 0, over_precision: 0, examples: [] })
    const n = Number(r.n) || 0
    b.total += n; out.total += n
    if (exceedsPrecision(r.amount, cur)) {
      b.over_precision += n; out.over_precision += n
      if (b.examples.length < maxExamples) b.examples.push(r.amount)
    }
  }
  return out
}

/** The one statement per column: distinct amounts per currency with their row counts (read only). Identifiers come from AUDIT_COLUMNS, never from input. */
export const auditSql = (c: AuditColumn): string =>
  `select lower(${c.currencyColumn}) as currency, ${c.column}::text as amount, count(*)::int as n from ${c.table} where deleted_at is null${c.where ? ` and ${c.where}` : ""} group by 1, 2`

/** Money tables that are deliberately not audited here (Medusa core order, cart and payment data; Sedra never rewrites them). */
export const AUDIT_NOT_COVERED = ["order_line_item", "order_shipping_method", "order_transaction", "order_summary", "cart", "cart_line_item", "cart_shipping_method", "payment", "capture", "refund", "payment_collection", "price_list"]

/**
 * Runs the audit through a knex-like connection: one transaction per column, `set transaction read only` BEFORE the
 * select, so even a bug in a query cannot write. A column whose table is missing is reported as skipped.
 */
export async function runAmountAudit(pg: any, columns: AuditColumn[], onColumn?: (r: ColumnAudit) => void) {
  const results: ColumnAudit[] = []
  const skipped: { table: string; column: string; reason: string }[] = []
  for (const col of columns) {
    try {
      const rows = await pg.transaction(async (trx: any) => {
        await trx.raw("set transaction read only")
        return (await trx.raw(auditSql(col))).rows
      })
      const r = auditColumn(col, rows)
      results.push(r)
      onColumn?.(r)
    } catch (e: any) {
      skipped.push({ table: col.table, column: col.column, reason: String(e?.message ?? e).slice(0, 160) })
    }
  }
  return { results, skipped }
}
