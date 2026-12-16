import { z } from "zod"
import { appRoute } from "../../../../_route"
import { tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { unpublish, unpublishPreview } from "../../../../../../../lib/foulad/website"
import { audit } from "../../../../../../../lib/foulad/admin-audit"

/**
 * POST …/website/unpublish { note?, dry_run? } — take the published website offline (owner, like publishing; audited).
 * Customers see a "temporarily closed" page and the online store takes no new orders; the published version, the draft
 * and the version history are kept. A scheduled publish is voided. Idempotent (changed: false when already offline).
 * dry_run returns what would happen and writes nothing. AI assistants use website.unpublish, which is an approval.
 */
export const POST = appRoute({ limit: 20, body: z.object({ note: z.string().max(200).optional(), dry_run: z.boolean().optional(), idempotency_key: z.string().max(200).optional() }).strict() }, async (req, b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
  if (b.dry_run) return { dry_run: true, preview: await unpublishPreview(req.scope, t.id) }
  const r = await unpublish(req.scope, t.id, `${ctx!.actor.type}:${ctx!.actor.id}`, b.note)
  await audit(req.scope, ctx!.actor, t.id, "website.unpublish", "sensitive", { note: b.note ?? null }, { changed: r.changed, published_version: r.published_version, voided_schedule_id: r.voided_schedule_id ?? null })
  return r
})
