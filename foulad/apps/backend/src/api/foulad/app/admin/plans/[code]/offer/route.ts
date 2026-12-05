import { z } from "zod"
import { appRoute } from "../../../../_route"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { BUSINESS_MODULE } from "../../../../../../../modules/business"
import { planView } from "../../../../../../../lib/foulad/entitlement-catalog"
import { OfferSchema, parseOffer, PRESENTATION_KEYS } from "../../../../../../../lib/foulad/commercial-catalogue"

/**
 * PATCH /sedra/app/admin/plans/:code/offer { changes, reason } (Platform Admin)
 * Changes the presentation of the newest active version in place: public, available_for_new, sort, display_name,
 * description, tagline, highlighted, contact. Prices, trial, grace, terms and internal settings belong to the version
 * and change only with a new version (POST /sedra/app/admin/plans), so businesses pinned to a version keep them. Audited.
 */
const Changes = OfferSchema.pick(Object.fromEntries(PRESENTATION_KEYS.map((k) => [k, true])) as any).partial()

export const PATCH = appRoute(
  { superAdmin: true, limit: 20, body: z.object({ changes: z.record(z.string(), z.unknown()), reason: z.string().min(3).max(500) }).strict() },
  async (req, b, ctx) => {
    const bad = Object.keys(b.changes).filter((k) => !(PRESENTATION_KEYS as readonly string[]).includes(k))
    if (bad.length) throw new FouladError("invalid_input", `Only presentation can change in place; create a new plan version for: ${bad.join(", ")}`, { reason: "new_version_required", keys: bad })
    const p = (Changes as any).strict().safeParse(b.changes)
    if (!p.success) throw new FouladError("invalid_input", "Invalid offer", z.treeifyError(p.error))
    const svc = (req.scope as any).resolve(BUSINESS_MODULE)
    const [plan] = await svc.listPlans({ code: String(req.params.code), status: "active" }, { take: 1, order: { version: "DESC" } })
    if (!plan) throw new FouladError("not_found", "Plan not found", { reason: "plan_not_found" })
    const current = parseOffer(plan.offer) ?? OfferSchema.parse({})
    const offer = OfferSchema.parse({ ...current, ...p.data })
    const [updated] = await svc.updatePlans([{ id: plan.id, offer }])
    await audit(req.scope, ctx!.actor, null, "admin.plans.offer", "sensitive", { code: plan.code, version: plan.version, changes: p.data, reason: b.reason }, { plan_id: plan.id })
    return { plan: planView(updated ?? { ...plan, offer }) }
  }
)
