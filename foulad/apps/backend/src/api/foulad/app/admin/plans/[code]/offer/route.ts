import { z } from "zod"
import { appRoute } from "../../../../_route"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { BUSINESS_MODULE } from "../../../../../../../modules/business"
import { planView } from "../../../../../../../lib/foulad/entitlement-catalog"
import { parseOffer, patchOffer } from "../../../../../../../lib/foulad/commercial-catalogue"

/**
 * PATCH /sedra/app/admin/plans/:code/offer { changes, reason } (Platform Admin)
 * Changes the presentation of the newest active version in place: public, available_for_new, sort, display_name,
 * description, tagline, highlighted, contact. Prices, trial, grace, terms and internal settings belong to the version
 * and change only with a new version (POST /sedra/app/admin/plans), so businesses pinned to a version keep them. Audited.
 */
export const PATCH = appRoute(
  { superAdmin: true, limit: 20, body: z.object({ changes: z.record(z.string(), z.unknown()), reason: z.string().min(3).max(500) }).strict() },
  async (req, b, ctx) => {
    const svc = (req.scope as any).resolve(BUSINESS_MODULE)
    const [plan] = await svc.listPlans({ code: String(req.params.code), status: "active" }, { take: 1, order: { version: "DESC" } })
    if (!plan) throw new FouladError("not_found", "Plan not found", { reason: "plan_not_found" })
    const before = parseOffer(plan.offer)
    const r = patchOffer(before, b.changes)
    if (!r.ok && r.reason === "new_version_required") throw new FouladError("invalid_input", `Only presentation can change in place; create a new plan version for: ${r.keys.join(", ")}`, { reason: "new_version_required", keys: r.keys })
    if (!r.ok) throw new FouladError("invalid_input", "Invalid offer", z.treeifyError((r as any).error))
    const [updated] = await svc.updatePlans([{ id: plan.id, offer: r.offer }])
    const was = Object.fromEntries(Object.keys(r.applied).map((k) => [k, (before as any)?.[k] ?? null]))
    await audit(req.scope, ctx!.actor, null, "admin.plans.offer", "sensitive", { code: plan.code, version: plan.version, changes: r.applied, before: was, reason: b.reason }, { plan_id: plan.id })
    return { plan: planView(updated ?? { ...plan, offer: r.offer }) }
  }
)
