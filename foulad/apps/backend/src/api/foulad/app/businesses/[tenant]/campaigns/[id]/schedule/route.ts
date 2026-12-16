import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { tenantFor } from "../../../../../../../../lib/foulad/tenant-access"
import { audit } from "../../../../../../../../lib/foulad/admin-audit"
import { featureEnabled } from "../../../../../../../../lib/foulad/feature-flags"
import { FouladError } from "../../../../../../../../lib/foulad/errors"
import { campaignOf, campaignViewOf, scheduleCampaign } from "../../../../../../../../lib/foulad/campaigns"

/**
 * POST …/campaigns/:id/schedule { if_revision, dry_run? } — the owner approves this exact revision and Core schedules
 * it (owner only, like website/publish). 409 snapshot_changed if the campaign changed, 409 campaign_overlap if another
 * campaign runs in the same period. Repeating the call for the revision already scheduled returns it (replayed).
 * Audited.
 */
export const POST = appRoute({ limit: 20, body: z.object({ if_revision: z.number().int().min(1), dry_run: z.boolean().optional(), idempotency_key: z.string().max(128).optional() }).strict() }, async (req, b, ctx) => {
  if (!featureEnabled("campaigns")) throw new FouladError("forbidden", "This feature is not enabled", { reason: "feature_disabled", feature: "campaigns" })
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "owner")
  const cp = await campaignOf(req.scope, t.id, req.params.id)
  if (b.dry_run) return { status: "dry_run", preview: { ...(await campaignViewOf(req.scope, cp)), revision_matches: cp.revision === b.if_revision } }
  if ((cp.state === "scheduled" || cp.state === "active") && cp.revision === b.if_revision && cp.approved_by === `user:${ctx!.actor.id}`) return { ...(await campaignViewOf(req.scope, cp)), replayed: true }
  const row = await scheduleCampaign(req.scope, t.id, { id: cp.id, if_revision: b.if_revision }, { type: "user", id: ctx!.actor.id, channel: "app" })
  await audit(req.scope, ctx!.actor, t.id, "campaigns.schedule", "sensitive", { id: cp.id, if_revision: b.if_revision }, { state: row.state, snapshot_hash: row.snapshot_hash })
  return campaignViewOf(req.scope, row)
})
