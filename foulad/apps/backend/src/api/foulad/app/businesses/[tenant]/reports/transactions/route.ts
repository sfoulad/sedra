import { appRoute } from "../../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { includeCanceledParam, parseFilters, salesTransactions } from "../../../../../../../lib/foulad/reporting"

/** GET /sedra/app/businesses/{tenant}/reports/transactions — orders and reservations behind this business's sales report. Unpaid filters leave canceled rows out unless include_canceled=true. */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id) // business-wide figures: not for marketplace vendor seats
  return salesTransactions(req.scope, await parseFilters(req.scope, { ...(req.query as any), tenant: undefined, timezone: (req.query as any).timezone ?? t.timezone }, t.id), { includeCanceled: includeCanceledParam((req.query as any).include_canceled) })
})
