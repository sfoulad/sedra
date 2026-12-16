import { addDays, daysBetween, r3 } from "./finance-kit"

/**
 * Recurring expense detection (Zain). A recurring expense is the same payee or category paid at a steady interval in a similar
 * amount, seen at least three times. Only recorded expenses are used; nothing is guessed. Pure: no I/O.
 */
export type ExpenseRow = { date: string; amount: number; key: string; label: string }
export type Recurring = { key: string; label: string; interval_days: number; cadence: "weekly" | "monthly" | "quarterly"; amount: number; last_date: string; last_amount: number; next_expected: string; occurrences: number; missed: boolean; days_overdue: number; increased: boolean; increase_pct: number | null }

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const cadenceOf = (d: number): { cadence: Recurring["cadence"]; days: number } | null => (d >= 6 && d <= 8 ? { cadence: "weekly", days: 7 } : d >= 26 && d <= 35 ? { cadence: "monthly", days: 30 } : d >= 85 && d <= 95 ? { cadence: "quarterly", days: 91 } : null)

export function detectRecurring(rows: ExpenseRow[], today: string, o: { min_occurrences?: number; amount_tolerance?: number } = {}): Recurring[] {
  const min = o.min_occurrences ?? 3, tol = o.amount_tolerance ?? 0.15
  const groups = new Map<string, ExpenseRow[]>()
  for (const r of rows) if (r.key && r.date && Number.isFinite(r.amount) && r.amount > 0) groups.set(r.key, [...(groups.get(r.key) ?? []), r])
  const out: Recurring[] = []
  for (const [key, g] of groups) {
    if (g.length < min) continue
    const sorted = [...g].sort((a, b) => a.date.localeCompare(b.date))
    const gaps = sorted.slice(1).map((r, i) => daysBetween(sorted[i].date, r.date)).filter((d) => d > 0)
    if (gaps.length < min - 1) continue
    const cad = cadenceOf(median(gaps))
    if (!cad) continue
    // Every gap must be near the cadence (one skipped period is allowed), otherwise it is irregular spending, not a subscription.
    const regular = gaps.filter((d) => Math.abs(d - cad.days) <= Math.max(3, cad.days * 0.15)).length
    if (regular < gaps.length - 1 || regular < min - 1) continue
    const amounts = sorted.map((r) => r.amount), med = median(amounts)
    if (!amounts.every((a) => Math.abs(a - med) / med <= tol * 3)) continue
    const last = sorted[sorted.length - 1], next = addDays(last.date, cad.days)
    const overdue = Math.max(0, daysBetween(next, today))
    const prior = median(amounts.slice(0, -1)), incr = last.amount > prior * 1.1
    out.push({
      key, label: last.label, interval_days: cad.days, cadence: cad.cadence, amount: r3(med), last_date: last.date, last_amount: r3(last.amount), next_expected: next, occurrences: sorted.length,
      missed: overdue > Math.max(5, cad.days * 0.25), days_overdue: overdue, increased: incr, increase_pct: incr ? Math.round(((last.amount - prior) / prior) * 1000) / 10 : null,
    })
  }
  return out.sort((a, b) => b.amount - a.amount)
}
