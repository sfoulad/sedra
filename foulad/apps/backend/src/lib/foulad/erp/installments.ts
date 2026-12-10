import { currencyDecimals } from "../money-precision"

/**
 * Instalment terms for an order (Apple installments contract). Core keeps only the terms on the order (`metadata.installments`:
 * how many instalments and the days between them). The schedule itself is computed when the invoice is sent to the books
 * (`payment_plan` on `order.invoiced`, already supported by ERP, and read back with the `payment_plans` report), from the
 * ledger's own invoice total, so the instalments always add up to the invoice. Core adds no new ERP event for this.
 */
export type InstallmentTerms = { count: number; interval_days: number }
export type PlanRow = { due_date: string; amount: number }

export const MIN_INSTALLMENTS = 2
export const MAX_INSTALLMENTS = 12
export const MIN_INTERVAL_DAYS = 7
export const MAX_INTERVAL_DAYS = 92

/** The terms stored on an order, or null when absent or not valid (an invalid stored value never blocks the invoice). */
export function termsOf(metadata: unknown): InstallmentTerms | null {
  const t = (metadata as any)?.installments
  if (!t || typeof t !== "object") return null
  const count = Number(t.count), interval = Number(t.interval_days)
  if (!Number.isInteger(count) || count < MIN_INSTALLMENTS || count > MAX_INSTALLMENTS) return null
  if (!Number.isInteger(interval) || interval < MIN_INTERVAL_DAYS || interval > MAX_INTERVAL_DAYS) return null
  return { count, interval_days: interval }
}

const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 864e5).toISOString().slice(0, 10)

/**
 * Equal instalments of `total` in the currency's decimals, the first due on the invoice date and the rest every
 * `interval_days`; the last instalment carries the rounding difference so the amounts add up exactly. Pure.
 */
export function scheduleOf(terms: InstallmentTerms, invoiceDate: string, total: number, currency: string): PlanRow[] {
  const d = currencyDecimals(currency)
  const unit = 10 ** d
  const cents = Math.round(total * unit)
  const each = Math.floor(cents / terms.count)
  const rows: PlanRow[] = []
  let left = cents
  for (let i = 0; i < terms.count; i++) {
    const c = i === terms.count - 1 ? left : each
    left -= c
    rows.push({ due_date: addDays(invoiceDate, i * terms.interval_days), amount: c / unit })
  }
  return rows
}

export type OutstandingInstalment = { invoice: string; order_id: string | null; customer: string | null; currency: string | null; due_date: string; amount: string; paid: string; remaining: string; status: "overdue" | "upcoming" | "partial" }

/**
 * The instalments still owed, from ERP's `payment_plans` report data (decimal strings already): one row per unpaid or partly
 * paid instalment, ordered by due date, with counts and the overdue total ERP computed. Pure; computes no accounting beyond
 * subtracting ERP's own paid figure from ERP's own amount.
 */
export function outstandingOf(data: any, status?: "overdue" | "upcoming" | "partial") {
  const rows: OutstandingInstalment[] = []
  for (const p of Array.isArray(data?.plans) ? data.plans : []) {
    for (const r of Array.isArray(p?.instalments) ? p.instalments : []) {
      if (r?.status !== "overdue" && r?.status !== "upcoming" && r?.status !== "partial") continue
      if (status && r.status !== status) continue
      const remaining = (Math.round((Number(r.amount) - Number(r.paid)) * 1000) / 1000).toFixed(3)
      rows.push({ invoice: String(p.invoice), order_id: p.order_id ?? null, customer: p.customer ?? null, currency: p.currency ?? null, due_date: String(r.due_date), amount: String(r.amount), paid: String(r.paid), remaining, status: r.status })
    }
  }
  rows.sort((a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : a.invoice < b.invoice ? -1 : 1))
  const count = (s: string) => rows.filter((r) => r.status === s).length
  return { instalments: rows, counts: { overdue: count("overdue"), upcoming: count("upcoming"), partial: count("partial") }, overdue_total_bhd: data?.overdue_total_bhd ?? null }
}
