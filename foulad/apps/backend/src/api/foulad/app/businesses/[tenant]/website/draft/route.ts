import { z } from "zod"
import { appRoute } from "../../../../_route"
import { tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { updateDraft } from "../../../../../../../lib/foulad/website"
import { assistedPatch } from "../../../../../../../lib/foulad/capabilities/website"
import { ASSISTED_BY, type AssistedBy } from "../../../../../../../lib/foulad/apple-fm/shapes"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { vendorScopeIn } from "../../../../../../../lib/foulad/authz"

/**
 * POST …/website/draft { theme_id?, if_revision?, assisted_by?, branding?, home?, pages?, navigation?, footer?, seo?, contact?, social?, announcement? }
 * (manager). Never publishes. assisted_by (additive 2026-12-01): "on_device" | "cloud" | "template" | "manual"; recorded in
 * draft_changed_by, and AI-assisted changes are validated in full first (docs/contracts/apple-fm.md).
 */
export const POST = appRoute({ limit: 60, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "manager")
  const { theme_id, if_revision, assisted_by, ...raw } = b as any
  if (assisted_by !== undefined && !(ASSISTED_BY as readonly string[]).includes(assisted_by)) throw new FouladError("invalid_input", "Unknown assisted_by", { reason: "invalid_assisted_by", allowed: ASSISTED_BY })
  const rev = typeof if_revision === "string" ? if_revision : null
  const patch = await assistedPatch(req.scope, t.id, { patch: raw, theme_id, if_revision: rev, assisted_by: assisted_by as AssistedBy | undefined }, vendorScopeIn(ctx!.actor, t.id))
  const r = await updateDraft(req.scope, t.id, patch, theme_id, rev, { type: "user", id: ctx!.actor.id, channel: "app", ...(assisted_by ? { assisted_by } : {}) })
  return { draft: r.site.draft, theme_id: r.site.theme_id, warnings: r.warnings, draft_revision: r.revision }
})
