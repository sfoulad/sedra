import { appRoute } from "../../_route"
import { clientReadsCompleteness, incompleteReportRefusal } from "../../../../../lib/foulad/app-client"
import { FouladError } from "../../../../../lib/foulad/errors"
import { resolveTenant } from "../../../../../lib/foulad/pipeline"
import { periodOf } from "../../../../../lib/foulad/paging"
import { salesByBusiness, salesSeries, type Interval } from "../../../../../lib/foulad/analytics"
import { parseFilters, salesReport } from "../../../../../lib/foulad/reporting"

/**
 * GET /sedra/app/admin/analytics?from&to&interval=day|week|month&tenant=
 * Optional (additive report): timezone, environment, currency, channel, category, payment_provider, payment_status.
 * Merchant sales (GMV) over time and by business, from single aggregate queries. Amounts are decimal strings.
 */
export const GET = appRoute({ superAdmin: true, limit: 60 }, async (req) => {
  const q = req.query as Record<string, string | undefined>
  const period = periodOf(q, 30)
  const interval = (q.interval ?? "day") as Interval
  if (!["day", "week", "month", "quarter", "year"].includes(interval)) throw new FouladError("invalid_input", "interval must be day, week, month, quarter or year")
  let tenantId: string | undefined
  if (q.tenant) {
    const t = await resolveTenant(req.scope, q.tenant)
    if (!t) throw new FouladError("not_found", "Business not found")
    tenantId = t.id
  }
  const [series, by_business, report] = await Promise.all([
    salesSeries(req.scope, { ...period, interval, tenantId }),
    tenantId ? Promise.resolve(undefined) : salesByBusiness(req.scope, period),
    parseFilters(req.scope, q).then((f) => salesReport(req.scope, f)),
  ])
  // Incomplete rows have null money, which a build without the completeness token cannot read.
  if (!clientReadsCompleteness(req.headers as any) && [...series, ...(by_business ?? [])].some((r: any) => r.completeness === "incomplete")) throw incompleteReportRefusal()
  return {
    period: { from: period.from.toISOString(), to: period.to.toISOString(), interval },
    note: "Merchant sales (GMV), not Sedra revenue. Canceled and draft orders excluded. Buckets are UTC.",
    series,
    ...(by_business ? { by_business } : {}),
    // Additive: filtered report (environment defaults to production; timezone-aware buckets). series/by_business above are unchanged.
    report,
  }
})
