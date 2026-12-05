import { appRoute } from "../../../../../../_route"
import { tenantFor } from "../../../../../../../../../lib/foulad/tenant-access"
import { unpublishListing, assertListingIn } from "../../../../../../../../../lib/foulad/participation"

/** POST …/marketplace/listings/:id/unpublish — stop selling an item in the marketplace (manager of the business or the operator). */
export const POST = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  await assertListingIn(req.scope, req.params.id, t.id)
  return { listing: await unpublishListing(req.scope, ctx!.actor, req.params.id) }
})
