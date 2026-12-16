import { addDays, daysBetween, r3, num } from "./finance-kit"
import type { L10n } from "./types"

/**
 * The cash forecast (30, 60 and 90 days). A projection from KNOWN flows only, stated as such: the ledger's real cash today, what
 * customers owe and when it is due (adjusted by how late each customer usually pays), what suppliers are owed by due date, open
 * purchase orders, and detected recurring expenses. It deliberately does not include sales or expenses that have not happened
 * or been recorded. Two scenarios are always given, as expected (customers pay when they usually do) and delayed (every
 * customer receipt arrives 30 days later), so the owner sees how much the answer depends on collections. Pure: no I/O.
 */
export type ForecastInput = {
  today: string
  opening_cash: number
  receivables: { invoice: string; customer: string; due_date: string; outstanding: number }[]
  /** Customer NAME (the receivables rows carry the name) to average days paid late, when at least two late payments exist. The caller joins the payment-behaviour report (keyed by customer id) to names through the ageing report. */
  late_days: Record<string, number>
  instalments: { invoice: string; customer: string; due_date: string; remaining: number }[]
  payables: { invoice: string; supplier: string; due_date: string; outstanding: number }[]
  purchase_orders: { order: string; supplier: string; required_by: string; open_balance: number }[]
  recurring: { key: string; label: string; next_expected: string; amount: number; interval_days: number }[]
  /** Overdue receivables older than this many days are not counted as collected within the horizon. */
  stale_overdue_days?: number
}
export type Flow = { date: string; amount: number; kind: "receivable" | "instalment" | "payable" | "purchase_order" | "recurring"; ref: string }
export type Horizon = { days: 30 | 60 | 90; inflow: number; outflow: number; closing_cash: number }
export type Scenario = { name: "expected" | "delayed_30"; horizons: Horizon[]; lowest_cash: number; lowest_on: string; first_negative_on: string | null }
export type Forecast = {
  kind: "projection"
  as_of: string
  actual: { opening_cash: number }
  scenarios: Scenario[]
  excluded: { overdue_over_stale_days: number; stale_overdue_days: number }
  assumptions: L10n[]
  flows: Flow[]
}

export const assumptionsFor = (stale: number): L10n[] => [
  { en: "Starts from the cash and bank balance in your books today.", ar: "يبدأ من رصيد النقد والبنك في دفاترك اليوم." },
  { en: "Customer invoices are collected on their due date, plus the days that customer usually pays late (only when they have paid late at least twice).", ar: "تُحصَّل فواتير العملاء في تاريخ استحقاقها، مع الأيام التي يتأخر بها العميل عادة (فقط إذا تأخر مرتين على الأقل)." },
  { en: `Invoices and instalments already overdue by ${stale} days or less are collected in 14 days; older overdue amounts are not counted as collected.`, ar: `الفواتير والأقساط المتأخرة ${stale} يومًا أو أقل تُحصَّل خلال 14 يومًا؛ المبالغ الأقدم لا تُحتسب محصّلة.` },
  { en: "Instalment plans use each unpaid instalment's due date.", ar: "خطط الأقساط تستخدم تاريخ استحقاق كل قسط غير مدفوع." },
  { en: "Supplier bills are paid on their due date (overdue bills in 7 days); open purchase orders are paid on their required-by date.", ar: "تُدفع فواتير الموردين في تاريخ استحقاقها (المتأخرة خلال 7 أيام)؛ وأوامر الشراء المفتوحة في تاريخ الحاجة إليها." },
  { en: "Recurring expenses repeat at the interval they have had.", ar: "المصروفات المتكررة تتكرر بالفاصل الذي كانت عليه." },
  { en: "Sales and expenses that have not happened or been recorded yet are not included, so this is not a prediction of your final balance.", ar: "المبيعات والمصروفات التي لم تحدث أو لم تُسجَّل بعد غير مشمولة، لذا هذا ليس توقعًا لرصيدك النهائي." },
  { en: "The delayed scenario moves every customer receipt 30 days later.", ar: "سيناريو التأخير يؤخر كل مقبوضات العملاء 30 يومًا." },
]

export function buildFlows(i: ForecastInput): { flows: Flow[]; stale: number } {
  const stale = i.stale_overdue_days ?? 60, flows: Flow[] = []
  let staleTotal = 0
  const inPlan = new Set(i.instalments.map((x) => x.invoice))
  for (const r of i.receivables) {
    if (inPlan.has(r.invoice) || !(r.outstanding !== 0) || !r.due_date) continue
    if (r.outstanding < 0) { flows.push({ date: i.today, amount: 0, kind: "receivable", ref: r.invoice }); continue } // a credit note is netted by the ledger in the customer's balance, never counted as cash
    const late = Math.max(0, Math.round(i.late_days[r.customer] ?? 0))
    const overdue = daysBetween(r.due_date, i.today)
    if (overdue > stale) { staleTotal += r.outstanding; continue }
    flows.push({ date: overdue > 0 ? addDays(i.today, 14) : addDays(r.due_date, late), amount: r.outstanding, kind: "receivable", ref: r.invoice })
  }
  for (const r of i.instalments) {
    if (!(r.remaining > 0) || !r.due_date) continue
    const overdue = daysBetween(r.due_date, i.today)
    if (overdue > stale) { staleTotal += r.remaining; continue }
    flows.push({ date: overdue > 0 ? addDays(i.today, 14) : r.due_date, amount: r.remaining, kind: "instalment", ref: r.invoice })
  }
  for (const r of i.payables) if (r.outstanding > 0) flows.push({ date: daysBetween(r.due_date, i.today) > 0 ? addDays(i.today, 7) : r.due_date, amount: -r.outstanding, kind: "payable", ref: r.invoice })
  for (const r of i.purchase_orders) if (r.open_balance > 0) flows.push({ date: r.required_by < i.today ? addDays(i.today, 7) : r.required_by, amount: -r.open_balance, kind: "purchase_order", ref: r.order })
  for (const r of i.recurring) {
    // An interval below one day (or not a number) would never advance: it is refused, not looped on.
    const step = Math.floor(r.interval_days)
    if (!Number.isFinite(step) || step < 1 || !(r.amount > 0) || !r.next_expected) continue
    let d = r.next_expected
    for (let guard = 0; d < i.today && guard < 400; guard++) d = addDays(d, step)
    for (let n = 0; n < 200 && daysBetween(i.today, d) <= 90; n++, d = addDays(d, step)) flows.push({ date: d, amount: -r.amount, kind: "recurring", ref: r.key })
  }
  return { flows: flows.filter((f) => f.amount !== 0).sort((a, b) => a.date.localeCompare(b.date)), stale: r3(staleTotal) }
}

function scenario(i: ForecastInput, flows: Flow[], name: Scenario["name"], shift: number): Scenario {
  const f = flows.map((x) => (x.amount > 0 && shift ? { ...x, date: addDays(x.date, shift) } : x))
  const within = (days: number) => f.filter((x) => daysBetween(i.today, x.date) <= days)
  const horizons = ([30, 60, 90] as const).map((days) => {
    const w = within(days), inflow = r3(w.filter((x) => x.amount > 0).reduce((a, x) => a + x.amount, 0)), outflow = r3(-w.filter((x) => x.amount < 0).reduce((a, x) => a + x.amount, 0))
    return { days, inflow, outflow, closing_cash: r3(i.opening_cash + inflow - outflow) }
  })
  let bal = i.opening_cash, lowest = bal, lowestOn = i.today, firstNeg: string | null = bal < 0 ? i.today : null
  for (const x of within(90).sort((a, b) => a.date.localeCompare(b.date))) {
    bal += x.amount
    if (bal < lowest) { lowest = bal; lowestOn = x.date }
    if (bal < 0 && !firstNeg) firstNeg = x.date
  }
  return { name, horizons, lowest_cash: r3(lowest), lowest_on: lowestOn, first_negative_on: firstNeg }
}

/** Null when the ledger's cash today is not known: a forecast never starts from zero or from a missing number. */
export function forecast(i: ForecastInput): Forecast | null {
  if (typeof i.opening_cash !== "number" || !Number.isFinite(i.opening_cash)) return null
  const { flows, stale } = buildFlows(i)
  return {
    kind: "projection", as_of: i.today, actual: { opening_cash: r3(i.opening_cash) },
    scenarios: [scenario(i, flows, "expected", 0), scenario(i, flows, "delayed_30", 30)],
    excluded: { overdue_over_stale_days: stale, stale_overdue_days: i.stale_overdue_days ?? 60 },
    assumptions: assumptionsFor(i.stale_overdue_days ?? 60), flows: flows.slice(0, 200),
  }
}
export { num }
