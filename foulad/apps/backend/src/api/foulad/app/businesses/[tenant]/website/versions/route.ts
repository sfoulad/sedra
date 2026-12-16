import { appRoute } from "../../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { WEBSITE_MODULE } from "../../../../../../../modules/website"

/** GET …/website/versions — published versions, newest first (members). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id)
  const rows = await (req.scope as any).resolve(WEBSITE_MODULE).listWebsiteVersions({ tenant_id: t.id }, { take: 100, order: { version: "DESC" } })
  return { versions: rows.map((v: any) => ({ version: v.version, theme_id: v.theme_id, published_by: v.published_by, note: v.note, created_at: v.created_at })) }
})
