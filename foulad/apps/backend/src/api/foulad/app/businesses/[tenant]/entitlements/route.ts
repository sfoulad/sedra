import { appRoute } from "../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { entitlementsOf } from "../../../../../../lib/foulad/business-modules"
import { explainEntitlements } from "../../../../../../lib/foulad/entitlement-catalog"
import { BUSINESS_MODULE } from "../../../../../../modules/business"

/**
 * GET /sedra/app/businesses/:tenant/entitlements — plan, modules, features, limits and active overrides (members).
 * Additive: definitions[] explains every key (name en/ar, state included | custom_allowance | available_not_included |
 * not_implemented, enforcement) so the app never shows raw keys.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id)
  const ent = await entitlementsOf(req.scope, t.id)
  const [plan] = ent.plan ? await (req.scope as any).resolve(BUSINESS_MODULE).listPlans({ code: ent.plan.code, version: ent.plan.version }, { take: 1 }) : []
  return { tenant_id: t.id, ...ent, definitions: explainEntitlements(ent, plan ?? null) }
})
