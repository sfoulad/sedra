import { appRoute } from "../../../../../../_route"
import { tenantFor } from "../../../../../../../../../lib/foulad/tenant-access"
import { setParticipationStatus, assertParticipationIn } from "../../../../../../../../../lib/foulad/participation"
import { audit } from "../../../../../../../../../lib/foulad/admin-audit"

/** POST …/marketplace/participations/:id/withdraw — leave the marketplace (owner). Listings are unpublished; history stays. */
export const POST = appRoute({ limit: 20 }, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
  await assertParticipationIn(req.scope, req.params.id, t.id, "merchant")
  const r = await setParticipationStatus(req.scope, ctx!.actor, req.params.id, "withdrawn")
  await audit(req.scope, ctx!.actor, t.id, "marketplace.participation.withdraw", "write", { id: req.params.id }, { status: r.status })
  return { participation: r }
})
