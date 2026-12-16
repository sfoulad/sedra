import { appRoute } from "../../../../../_route"
import { tenantFor } from "../../../../../../../../lib/foulad/tenant-access"
import { merchantOnlyActor } from "../../../../../../../../lib/foulad/merchant-only"
import { DecisionBody, approveRequest } from "../../../../../../../../lib/foulad/api-client-consent"

/** POST /sedra/app/businesses/:tenant/api-clients/:id/approve { scopes?, role? } — approve as requested, or with fewer permissions or a lower role (never more). Owners by membership only; people only (ADR 0015). */
export const POST = appRoute({ limit: 20, body: DecisionBody }, async (req, b, ctx) => {
  const t = await tenantFor(req.scope, { ...merchantOnlyActor(ctx!.actor), context: "merchant" }, req.params.tenant, "owner")
  return approveRequest(req.scope, ctx!.actor, t.id, req.params.id, b as any)
})
