import { appRoute } from "../../../../../../../_route"
import { tenantFor } from "../../../../../../../../../../lib/foulad/tenant-access"
import { setParticipationStatus, assertParticipationIn } from "../../../../../../../../../../lib/foulad/participation"
import { audit } from "../../../../../../../../../../lib/foulad/admin-audit"

/** POST …/marketplace/operator/participants/:id/suspend — suspend a business (operator); its listings are unpublished. */
export const POST = appRoute({ limit: 30 }, async (req, _b, ctx) => {
  const m = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "manager")
  await assertParticipationIn(req.scope, req.params.id, m.id, "marketplace")
  const r = await setParticipationStatus(req.scope, ctx!.actor, req.params.id, "suspended")
  await audit(req.scope, ctx!.actor, m.id, "marketplace.participation.suspend", "sensitive", { id: req.params.id }, { status: r.status })
  return { participation: r }
})
