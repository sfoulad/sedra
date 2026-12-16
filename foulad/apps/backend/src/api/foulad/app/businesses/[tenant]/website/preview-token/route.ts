import { z } from "zod"
import { appRoute } from "../../../../_route"
import { tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { createPreviewToken } from "../../../../../../../lib/foulad/website"

/**
 * POST …/website/preview-token { theme_id?, theme_version? } — a 24-hour token to view the draft on the storefront
 * (manager). With theme_id (additive): that Theme Store theme built from the business's real data; the draft is not changed.
 */
export const POST = appRoute({ limit: 30, body: z.object({ theme_id: z.string().max(40).optional(), theme_version: z.number().int().min(1).optional() }).passthrough() }, async (req, b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "manager")
  return createPreviewToken(req.scope, t.id, { theme_id: b.theme_id, theme_version: b.theme_version })
})
