import { appRoute } from "../../../../../_route"
import { tenantFor } from "../../../../../../../../lib/foulad/tenant-access"
import { merchantOnlyActor } from "../../../../../../../../lib/foulad/merchant-only"
import { rejectRequest } from "../../../../../../../../lib/foulad/api-client-consent"

/** POST /sedra/app/businesses/:tenant/api-clients/:id/reject — reject the request for this business. Owners by membership only; people only (ADR 0015). */
export const POST = appRoute({ limit: 20 }, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, { ...merchantOnlyActor(ctx!.actor), context: "merchant" }, req.params.tenant, "owner")
  return rejectRequest(req.scope, ctx!.actor, t.id, req.params.id)
})
