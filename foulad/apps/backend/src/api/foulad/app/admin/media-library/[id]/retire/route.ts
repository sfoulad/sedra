import { z } from "zod"
import { appRoute } from "../../../../_route"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { withdrawPlatformMedia } from "../../../../../../../lib/foulad/platform-media"

/**
 * POST /sedra/app/admin/media-library/:id/retire { reason } — stop offering an image (for example when its licence is in
 * doubt). Websites already using it keep working until the business replaces it. Platform administrators only.
 */
export const POST = appRoute({ superAdmin: true, body: z.object({ reason: z.string().min(3).max(300) }).strict() }, async (req, b, ctx) => {
  const r = await withdrawPlatformMedia(req.scope, (req.params as any).id, b.reason)
  await audit(req.scope, ctx!.actor, null, "admin.media_library.retire", "write", { id: (req.params as any).id, reason: b.reason }, { status: r.status })
  return r
})
