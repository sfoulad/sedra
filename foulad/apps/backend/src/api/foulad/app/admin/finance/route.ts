import { appRoute } from "../../_route"
import { clientReadsCompleteness, incompleteReportRefusal } from "../../../../../lib/foulad/app-client"
import { periodOf } from "../../../../../lib/foulad/paging"
import { financeSummary } from "../../../../../lib/foulad/analytics"
import { adminFinanceReports, parseFilters } from "../../../../../lib/foulad/reporting"

/**
 * GET /sedra/app/admin/finance?from&to — separated ledgers: merchant sales, marketplace shares, Sedra platform revenue.
 * The original fields (period, merchant_sales, marketplace, sedra_platform_revenue) are unchanged and unfiltered.
 * Additive: reports { merchant_sales, subscriptions, marketplace_commissions, sedra_platform } built with the shared
 * filters (timezone, interval, environment, tenant, currency, channel, ...; see /sedra/app/admin/finance/filters).
 * The reports share one set of database reads per request (no cache across requests; see docs/finance.md).
 */
export const GET = appRoute({ superAdmin: true, limit: 60 }, async (req) => {
  const legacy = await financeSummary(req.scope, periodOf(req.query, 30))
  if (legacy.merchant_sales.completeness === "incomplete" && !clientReadsCompleteness(req.headers as any)) throw incompleteReportRefusal()
  const f = await parseFilters(req.scope, req.query as any)
  return { ...legacy, reports: await adminFinanceReports(req.scope, f) }
})
