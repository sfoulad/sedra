import { z } from "zod"
import { appRoute } from "../../../../_route"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { migratePlanVersion } from "../../../../../../../lib/foulad/plans"

/**
 * POST /sedra/app/admin/plans/:code/migrate { to_version?, from_version?, tenant_ids?, reason } (Platform Admin)
 * Moves businesses on this plan code to another active version (default: the latest). New versions never change existing
 * businesses by themselves; this explicit, audited action does. `dry_run: true` previews the same result (businesses that would
 * move, skipped businesses) and changes nothing. Without tenant_ids every business on the code (or only
 * those pinned to from_version) moves. Returns the businesses moved and their previous versions.
 */
export const POST = appRoute(
  { superAdmin: true, limit: 10, body: z.object({
    to_version: z.number().int().min(1).optional(), from_version: z.number().int().min(1).optional(),
    tenant_ids: z.array(z.string().regex(/^ten_[0-9A-Z]{26}$/)).min(1).max(1000).optional(), dry_run: z.boolean().optional(), reason: z.string().min(3).max(500),
  }).strict() },
  async (req, b, ctx) => {
    const r = await migratePlanVersion(req.scope, String(req.params.code), b)
    if (!b.dry_run) await audit(req.scope, ctx!.actor, null, "admin.plans.migrate", "sensitive", { code: req.params.code, ...b }, { to_version: r.to_version, moved: r.moved, skipped: r.skipped.length })
    return r
  }
)
