import { addDays, erpReport, num } from "./finance-kit"
import { detectRecurring, type ExpenseRow, type Recurring } from "./finance-recurring"
import { forecast, type Forecast, type ForecastInput } from "./finance-forecast"

/**
 * Reads what the forecast and the briefing need from the ledger and Core's own expense records. Every report that cannot be read
 * leaves its part out and is listed in `missing`, so the result says exactly what it was built from. Nothing is estimated here.
 */
export type Loaded = { input: ForecastInput | null; recurring: Recurring[]; missing: string[]; currency: string; excluded_currencies?: ExcludedCurrency[] }

/** Expenses left out of a total because they are in another currency (Core has no exchange rate): code and how many. */
export type ExcludedCurrency = { currency_code: string; count: number }

/**
 * Keeps the expenses that may be added to the business-currency totals. An expense without a currency code is taken as
 * the business currency. When the tenant has NO currency on record, nothing can be matched, so every coded expense is
 * excluded (never guessed from a row) and only uncoded ones stay. What is excluded is returned, never dropped silently.
 */
export function splitExpensesByCurrency<T extends { currency_code?: unknown }>(rows: T[], tenantCurrency: unknown): { kept: T[]; excluded_currencies: ExcludedCurrency[] } {
  const own = String(tenantCurrency ?? "").trim().toLowerCase()
  const kept: T[] = [], counts = new Map<string, number>()
  for (const e of rows) {
    const code = String(e.currency_code ?? "").trim().toLowerCase()
    if (!code || (own && code === own)) kept.push(e)
    else counts.set(code, (counts.get(code) ?? 0) + 1)
  }
  return { kept, excluded_currencies: [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency_code, count]) => ({ currency_code, count })) }
}

/** Detection rows plus the currencies left out. Null when the first page cannot be read. */
export type ExpenseLoad = { rows: ExpenseRow[]; excluded_currencies: ExcludedCurrency[] }

/** Recorded expenses of the last `days` days as detection rows (payee or category as the key), up to 600 rows. */
export async function loadExpenseRows(ctx: any, days: number): Promise<ExpenseRow[] | null> {
  return (await loadExpenseRowsDetailed(ctx, days))?.rows ?? null
}

/** Same rows as `loadExpenseRows`, and the other-currency expenses it left out (`excluded_currencies`). */
export async function loadExpenseRowsDetailed(ctx: any, days: number): Promise<ExpenseLoad | null> {
  const today = ctx.now.toISOString().slice(0, 10)
  const out: ExpenseRow[] = []
  const counts = new Map<string, number>()
  let cursor: string | undefined
  for (let page = 0; page < 3; page++) {
    const r: any = await ctx.tryCall("finance.expenses.list", { from_date: addDays(today, -days), to_date: today, limit: 200, ...(cursor ? { cursor } : {}) })
    if (!r.ok) return page === 0 ? null : finish(out, counts)
    // Business currency only: expenses in another currency are never added to these totals (no exchange rate in Core).
    const { kept, excluded_currencies } = splitExpensesByCurrency<any>(r.data?.expenses ?? [], ctx.tenant?.currency)
    for (const x of excluded_currencies) counts.set(x.currency_code, (counts.get(x.currency_code) ?? 0) + x.count)
    for (const e of kept) {
      const amount = num(e.amount)
      if (!e.date || !Number.isFinite(amount)) continue
      const payee = String(e.supplier ?? "").trim()
      out.push({ date: String(e.date).slice(0, 10), amount, key: payee ? `s:${payee.toLowerCase()}` : `c:${e.category}`, label: payee || String(e.category_label ?? e.category) })
    }
    cursor = r.data?.next_cursor ?? undefined
    if (!cursor) break
  }
  return finish(out, counts)
}

const finish = (rows: ExpenseRow[], counts: Map<string, number>): ExpenseLoad => ({ rows, excluded_currencies: [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency_code, count]) => ({ currency_code, count })) })

export async function loadForecastInputs(ctx: any): Promise<Loaded> {
  const today = ctx.now.toISOString().slice(0, 10)
  const missing: string[] = []
  const cf = await erpReport(ctx, "cash_flow", { from: addDays(today, -89), to: today })
  const currency = cf?.currency ?? String(ctx.tenant.currency ?? "").toUpperCase()
  const opening = cf ? num(cf.data.closing_cash) : NaN
  if (!Number.isFinite(opening)) missing.push("cash_flow")
  const rec = await erpReport(ctx, "receivables", { period: "today" })
  if (!rec) missing.push("receivables")
  const ageing = await erpReport(ctx, "receivables_ageing", { period: "today" })
  const beh = await erpReport(ctx, "customer_payment_behaviour", { from: addDays(today, -364), to: today })
  const plans = await erpReport(ctx, "payment_plans", { period: "today" })
  if (!plans) missing.push("payment_plans")
  const pay = await erpReport(ctx, "payables", { period: "today" })
  if (!pay) missing.push("payables")
  const com = await erpReport(ctx, "commitments", { period: "today" })
  if (!com) missing.push("commitments")
  // The behaviour report is keyed by customer id and the receivables rows carry the name: the ageing report joins them.
  // Instalments of a plan in another currency are amounts of that currency. They are left out here, so the invoice is
  // counted once from the receivables report, whose open amount is already in the ledger currency.
  const ledgerPlans = (plans?.data.plans ?? []).filter((p: any) => !p.currency || String(p.currency).toUpperCase() === String(currency).toUpperCase())
  const nameOf = new Map<string, string>()
  for (const c of ageing?.data.customers ?? []) if (c.customer_id) nameOf.set(String(c.customer_id), String(c.customer))
  const late: Record<string, number> = {}
  for (const c of beh?.data.customers ?? []) { const n = nameOf.get(String(c.customer_id)); if (n && num(c.late_payments) >= 2 && Number.isFinite(num(c.avg_days_late))) late[n] = num(c.avg_days_late) }
  const load = await loadExpenseRowsDetailed(ctx, 190)
  const rows = load?.rows ?? null
  if (rows === null) missing.push("expenses")
  const recurring = rows ? detectRecurring(rows, today) : []
  const excluded_currencies = load?.excluded_currencies ?? []
  if (!Number.isFinite(opening)) return { input: null, recurring, missing, currency, excluded_currencies }
  const input: ForecastInput = {
    today, opening_cash: opening, stale_overdue_days: Number(ctx.params?.stale_overdue_days) || undefined,
    receivables: (rec?.data.rows ?? []).filter((r: any) => num(r.outstanding) > 0 && !r.credit_note && r.due_date).map((r: any) => ({ invoice: String(r.invoice), customer: String(r.customer), due_date: String(r.due_date).slice(0, 10), outstanding: num(r.outstanding) })),
    late_days: late,
    instalments: ledgerPlans.flatMap((p: any) => (p.instalments ?? []).filter((i: any) => i.status !== "paid" && i.due_date).map((i: any) => ({ invoice: String(p.invoice), customer: String(p.customer), due_date: String(i.due_date).slice(0, 10), remaining: num(i.amount) - (num(i.paid) || 0) })).filter((i: any) => i.remaining > 0)),
    payables: (pay?.data.invoices ?? []).filter((b: any) => num(b.outstanding) > 0 && b.due_date).map((b: any) => ({ invoice: String(b.invoice), supplier: String(b.supplier), due_date: String(b.due_date).slice(0, 10), outstanding: num(b.outstanding) })),
    purchase_orders: (com?.data.open_purchase_orders ?? []).filter((o: any) => num(o.open_balance) > 0 && o.required_by).map((o: any) => ({ order: String(o.order), supplier: String(o.supplier), required_by: String(o.required_by).slice(0, 10), open_balance: num(o.open_balance) })),
    recurring: recurring.map((r) => ({ key: r.key, label: r.label, next_expected: r.next_expected, amount: r.amount, interval_days: r.interval_days })),
  }
  return { input, recurring, missing, currency, excluded_currencies }
}

export async function loadForecast(ctx: any): Promise<{ forecast: Forecast | null; loaded: Loaded }> {
  const loaded = await loadForecastInputs(ctx)
  return { forecast: loaded.input ? forecast(loaded.input) : null, loaded }
}
