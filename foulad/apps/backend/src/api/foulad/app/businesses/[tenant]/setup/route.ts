import { appRoute } from "../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { readiness } from "../../../../../../lib/foulad/onboarding/readiness"

/** GET /sedra/app/businesses/:tenant/setup — setup checklist, launch readiness and next recommended actions. */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id)
  return readiness(req.scope, t)
})
