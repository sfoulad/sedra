import { z } from "zod"
import { appRoute } from "../../../../_route"
import { tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { getSite, publish } from "../../../../../../../lib/foulad/website"
import { audit } from "../../../../../../../lib/foulad/admin-audit"

/** POST …/website/publish { note? } — publish the draft as a new version (owner; entitlement website_publishing). Audited. */
export const POST = appRoute({ limit: 20, body: z.object({ note: z.string().max(200).optional(), if_revision: z.string().max(32).optional() }).strict() }, async (req, b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
  // Additive: if_revision (from the draft the owner is looking at) refuses a draft that changed meanwhile (409 snapshot_changed).
  const expected = b.if_revision ? { revision: b.if_revision, theme_id: (await getSite(req.scope, t.id)).theme_id, approval: true } : undefined
  const r = await publish(req.scope, t.id, `${ctx!.actor.type}:${ctx!.actor.id}`, b.note, true, expected)
  await audit(req.scope, ctx!.actor, t.id, "website.publish", "sensitive", b, { version: r.version })
  return { published_version: r.version, published_at: r.site.published_at }
})
