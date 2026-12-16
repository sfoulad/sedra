import { appRoute } from "../../../../_route"
import { tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { merchantOnlyActor } from "../../../../../../../lib/foulad/merchant-only"
import { pendingRequestsFor } from "../../../../../../../lib/foulad/api-client-consent"

/**
 * GET /sedra/app/businesses/:tenant/api-clients/requests — credential requests waiting for this business's owner
 * (ADR 0015): requested permissions and role, purpose, issuer and expiry. Owners by membership only; people only.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, { ...merchantOnlyActor(ctx!.actor), context: "merchant" }, req.params.tenant, "owner")
  return { requests: await pendingRequestsFor(req.scope, ctx!.actor, t.id) }
})
