import { z } from "zod"
import { appRoute } from "../../../../_route"
import { tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { republish, republishPreview } from "../../../../../../../lib/foulad/website"
import { audit } from "../../../../../../../lib/foulad/admin-audit"

/**
 * POST …/website/republish { dry_run? } — bring an offline website back online exactly as it was (the last published
 * version; no new version). Owner, like publishing; audited; plan checks as for publishing. Idempotent (changed: false
 * when already live). AI assistants use website.republish, which is an approval.
 */
export const POST = appRoute({ limit: 20, body: z.object({ dry_run: z.boolean().optional(), idempotency_key: z.string().max(200).optional() }).strict() }, async (req, b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
  if (b.dry_run) return { dry_run: true, preview: await republishPreview(req.scope, t.id) }
  const r = await republish(req.scope, t.id, `${ctx!.actor.type}:${ctx!.actor.id}`)
  await audit(req.scope, ctx!.actor, t.id, "website.republish", "sensitive", {}, { changed: r.changed, published_version: r.published_version })
  return r
})
