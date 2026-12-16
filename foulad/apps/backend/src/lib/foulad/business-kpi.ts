import { TENANT_MODULE } from "../../modules/tenant"
import { parseFilters, salesReport } from "./reporting"

/**
 * Objective KPIs measured from Sedra's own sales analytics (the same definitions as finance.sales_report and the
 * dashboard: production orders and reservations, per currency, never summed across currencies). Values are read
 * from the authoritative records at request time; the business workspace stores only targets and snapshots.
 */
export const KPIS = {
  net_sales: { label: "Net sales", money: true },
  total_sales: { label: "Total sales", money: true },
  orders_count: { label: "Orders", money: false },
  average_order_value: { label: "Average order value", money: true },
  reservations_count: { label: "Reservations", money: false },
  discounts: { label: "Discounts given", money: true },
  manual: { label: "Reported manually", money: false },
} as const
export type Kpi = keyof typeof KPIS

export type Measurement = { kpi: Kpi; value: number | null; currency_code: string | null; from: string; to: string; source: "finance.sales_report" }

export async function measureKpi(container: any, tenantId: string, kpi: Kpi, from: Date, to: Date, currency?: string | null): Promise<Measurement | null> {
  if (kpi === "manual" || from >= to) return null
  const f = await parseFilters(container, { from: from.toISOString(), to: to.toISOString(), timezone: "UTC" }, tenantId)
  const rep = await salesReport(container, f, { breakdowns: false })
  let cur = currency?.toLowerCase()
  if (!cur) cur = String((await container.resolve(TENANT_MODULE).retrieveTenant(tenantId)).default_currency_code ?? "bhd").toLowerCase()
  const row = (rep.summary.by_currency as any[]).find((r) => String(r.currency_code).toLowerCase() === cur)
  const n = (x: any) => (x === null || x === undefined ? 0 : Number(x))
  const orders = n(row?.orders_count)
  const values: Record<Exclude<Kpi, "manual">, number | null> = {
    net_sales: n(row?.net_sales), total_sales: n(row?.total_sales), orders_count: orders, reservations_count: n(row?.reservations_count), discounts: n(row?.discounts),
    average_order_value: orders ? Math.round((n(row?.net_sales) / orders) * 1000) / 1000 : null,
  }
  return { kpi, value: values[kpi], currency_code: KPIS[kpi].money ? cur : null, from: from.toISOString(), to: to.toISOString(), source: "finance.sales_report" }
}

/** The period of the same length immediately before [from, to) (used for automatic baselines). */
export const previousPeriod = (from: Date, to: Date) => ({ from: new Date(from.getTime() - (to.getTime() - from.getTime())), to: from })

/** Progress against target, with a simple pace check (linear over the objective's period). Pure. */
export function progressOf(o: { target_value?: number | null; baseline_value?: number | null; period_start?: any; period_end?: any }, current: number | null, now = Date.now()) {
  if (current === null || current === undefined) return { current: null, status: "no_data" as const }
  const target = o.target_value ?? null
  const baseline = o.baseline_value ?? null
  const pct = target ? Math.round((current / target) * 1000) / 10 : null
  const vsBase = baseline ? Math.round(((current - baseline) / baseline) * 1000) / 10 : null
  let elapsed: number | null = null
  if (o.period_start && o.period_end) {
    const s = new Date(o.period_start).getTime(), e = new Date(o.period_end).getTime()
    elapsed = Math.min(1, Math.max(0, (now - s) / (e - s)))
  }
  const expected = target !== null && elapsed !== null ? target * elapsed : null
  const status = target === null ? ("tracking" as const) : current >= target ? ("achieved" as const) : elapsed === 0 ? ("not_started" as const)
    : expected !== null && current >= expected * 0.9 ? ("on_track" as const) : expected !== null ? ("behind" as const) : ("tracking" as const)
  return { current, target, baseline, percent_of_target: pct, change_vs_baseline_percent: vsBase, period_elapsed_percent: elapsed === null ? null : Math.round(elapsed * 1000) / 10, status }
}
