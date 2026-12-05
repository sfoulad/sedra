import { z } from "zod"
import { appRoute } from "../../../../../../../_route"
import { tenantFor } from "../../../../../../../../../../lib/foulad/tenant-access"
import { moderateListing, assertListingIn } from "../../../../../../../../../../lib/foulad/participation"
import { audit } from "../../../../../../../../../../lib/foulad/admin-audit"

/** POST …/marketplace/operator/listings/:id/moderate { approve, note? } — publish or reject (operator). */
export const POST = appRoute(
  { limit: 120, body: z.object({ approve: z.boolean(), note: z.string().max(500).optional() }).strict() },
  async (req, b, ctx) => {
    const m = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "manager")
    await assertListingIn(req.scope, req.params.id, m.id, "marketplace")
    const r = await moderateListing(req.scope, ctx!.actor, req.params.id, b)
    await audit(req.scope, ctx!.actor, m.id, "marketplace.listing.moderate", "write", b, { listing_id: r.id, status: r.status })
    return { listing: r }
  }
)
