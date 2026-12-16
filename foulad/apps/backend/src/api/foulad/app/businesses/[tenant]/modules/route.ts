import { appRoute } from "../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { moduleStates } from "../../../../../../lib/foulad/business-modules"

/** GET /sedra/app/businesses/:tenant/modules — every module with enabled, entitled and active flags (members). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id)
  const { modules } = await moduleStates(req.scope, t.id)
  return { tenant_id: t.id, industry: t.industry ?? null, modules }
})
