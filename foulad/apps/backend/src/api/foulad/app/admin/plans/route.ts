import { z } from "zod"
import { appRoute } from "../../_route"
import { FouladError } from "../../../../../lib/foulad/errors"
import { audit } from "../../../../../lib/foulad/admin-audit"
import { MODULES } from "../../../../../lib/foulad/business-modules"
import { BUSINESS_MODULE } from "../../../../../modules/business"
import { catalogKeys, planView, PLAN_CLASS_LABEL } from "../../../../../lib/foulad/entitlement-catalog"
import { OfferSchema, parseOffer } from "../../../../../lib/foulad/commercial-catalogue"

const hiddenCopy = (o: any) => (o ? { ...o, public: false } : null)

/**
 * GET /sedra/app/admin/plans — every plan version (configuration, not code). Each plan carries classification
 * (commercial | sandbox | internal_test | development), display_name and offerable (only active commercial plans).
 * Query: classification=commercial to list only offerable plans. Live billing is not active (billing_live=false).
 */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const rows = await (req.scope as any).resolve(BUSINESS_MODULE).listPlans({}, { take: 500, order: { code: "ASC", version: "DESC" } })
  const cls = (req.query as any).classification
  const plans = rows.map(planView).filter((p: any) => !cls || p.classification === cls)
  return { plans, classifications: PLAN_CLASS_LABEL }
})

const Ent = z.object({
  modules: z.record(z.string(), z.boolean()).default({}),
  features: z.record(z.string(), z.boolean()).default({}),
  limits: z.record(z.string(), z.number().int().min(0).nullable()).default({}),
}).strict()

/**
 * POST /sedra/app/admin/plans { code, name, description?, entitlements, prices?, is_default?, offer? }
 * offer: the commercial offer of this version (public catalogue; lib/foulad/commercial-catalogue.ts). Without it the
 * previous version's offer is kept, hidden (public: false) until an administrator publishes it, so a mistyped price
 * is never public by accident.
 * Creates a NEW VERSION of a plan (older versions stay for businesses that use them). Prices are optional
 * configuration and are not charged by anything until platform billing is activated. Audited.
 */
export const POST = appRoute(
  { superAdmin: true, limit: 20, body: z.object({
    code: z.string().regex(/^[a-z0-9-]{2,40}$/), name: z.string().min(1).max(80), description: z.string().max(500).optional(),
    entitlements: Ent, prices: z.record(z.string(), z.unknown()).nullable().optional(), is_default: z.boolean().optional(),
    classification: z.enum(["commercial", "sandbox", "internal_test", "development"]).optional(), display_name: z.string().min(1).max(80).optional(), offer: OfferSchema.nullable().optional(),
  }).strict() },
  async (req, b, ctx) => {
    const unknown = Object.keys(b.entitlements.modules).filter((m) => !MODULES.some((d) => d.id === m))
    if (unknown.length) throw new FouladError("invalid_input", `Unknown modules: ${unknown.join(", ")}`)
    const known = catalogKeys()
    const bad = [...Object.keys(b.entitlements.features).map((k) => `features.${k}`), ...Object.keys(b.entitlements.limits).map((k) => `limits.${k}`)].filter((k) => !known.has(k))
    if (bad.length) throw new FouladError("invalid_input", `Unknown entitlement keys: ${bad.join(", ")}`, { unknown_keys: bad, catalog: "/sedra/app/admin/entitlements/catalog" })
    // A commercial plan's prices are owner-approved configuration; nothing charges them until billing is live.
    const svc = (req.scope as any).resolve(BUSINESS_MODULE)
    const prev = await svc.listPlans({ code: b.code }, { take: 1, order: { version: "DESC" } })
    if (b.is_default) {
      const defaults = await svc.listPlans({ is_default: true }, { take: 100 })
      if (defaults.length) await svc.updatePlans(defaults.map((p: any) => ({ id: p.id, is_default: false })))
    }
    const plan = await svc.createPlans({ ...b, classification: b.classification ?? prev[0]?.classification ?? null, display_name: b.display_name ?? null, version: (prev[0]?.version ?? 0) + 1, status: "active", prices: b.prices ?? null, is_default: !!b.is_default, offer: b.offer !== undefined ? b.offer : hiddenCopy(parseOffer(prev[0]?.offer)) })
    await audit(req.scope, ctx!.actor, null, "admin.plans.create", "sensitive", b, { plan_id: plan.id, version: plan.version })
    return { plan: planView(plan) }
  }
)
