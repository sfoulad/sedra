import { appRoute } from "../../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { commissionsReport, merchantMarketplaceSales, parseFilters, periodView } from "../../../../../../../lib/foulad/reporting"

/**
 * GET /sedra/app/businesses/{tenant}/reports/marketplace — channel reporting for marketplaces:
 * as_participant = this business's shares sold in other marketplaces; as_operator = commissions of the marketplace it runs.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id) // business-wide figures: not for marketplace vendor seats
  const f = await parseFilters(req.scope, { ...(req.query as any), tenant: undefined, marketplace: undefined, timezone: (req.query as any).timezone ?? t.timezone }, t.id)
  return {
    period: periodView(f), environment: f.environment,
    as_participant: await merchantMarketplaceSales(req.scope, f),
    as_operator: t.mode === "marketplace" ? await commissionsReport(req.scope, { ...f, tenantId: undefined, marketplaceId: t.id }) : null,
  }
})
