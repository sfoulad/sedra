import { z } from "zod"
import { appRoute } from "../../../../../../../_route"
import { tenantFor } from "../../../../../../../../../../lib/foulad/tenant-access"
import { decideParticipation, assertParticipationIn } from "../../../../../../../../../../lib/foulad/participation"
import { audit } from "../../../../../../../../../../lib/foulad/admin-audit"

/** POST …/marketplace/operator/participants/:id/decide { approve, commission_rate?, note? } (operator). Approval shares stock locations with the marketplace channel. */
export const POST = appRoute(
  { limit: 30, body: z.object({ approve: z.boolean(), commission_rate: z.number().min(0).max(50).optional(), note: z.string().max(500).optional() }).strict() },
  async (req, b, ctx) => {
    const m = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "manager")
    await assertParticipationIn(req.scope, req.params.id, m.id, "marketplace")
    const r = await decideParticipation(req.scope, ctx!.actor, req.params.id, b)
    await audit(req.scope, ctx!.actor, m.id, "marketplace.participation.decide", "sensitive", b, { participation_id: r.id, status: r.status })
    return { participation: r }
  }
)
