import { appRoute } from "../../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { parseFilters, salesReport } from "../../../../../../../lib/foulad/reporting"
import { withExpenses } from "../../../../../../../lib/foulad/expenses"

/**
 * GET /sedra/app/businesses/{tenant}/reports/sales — this business's sales report (same filters and definitions as the
 * platform report; tenant fixed). Additive for managers and owners: summary.by_currency[].expenses_total and
 * .net_before_tax, and an `expenses` block (see docs/contracts/merchant-expenses.md).
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id) // business-wide figures: not for marketplace vendor seats
  const f = await parseFilters(req.scope, { ...(req.query as any), tenant: undefined, timezone: (req.query as any).timezone ?? t.timezone }, t.id)
  return withExpenses(req.scope, ctx!.actor, t, f, await salesReport(req.scope, f))
})
