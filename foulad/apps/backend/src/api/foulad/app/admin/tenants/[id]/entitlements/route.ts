import { z } from "zod"
import { appRoute } from "../../../../_route"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { resolveTenant } from "../../../../../../../lib/foulad/pipeline"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { entitlementsOf, invalidateModuleGate } from "../../../../../../../lib/foulad/business-modules"
import { BUSINESS_MODULE } from "../../../../../../../modules/business"
import { TENANT_MODULE } from "../../../../../../../modules/tenant"
import { catalogKeys, explainEntitlements, overrideProblem } from "../../../../../../../lib/foulad/entitlement-catalog"
import { assignPlan } from "../../../../../../../lib/foulad/plans"

const Body = z.object({
  plan_code: z.string().regex(/^[a-z0-9-]{2,40}$/).optional(),
  /** Additive: an exact active version (default: the latest active). The business stays on it until migrated. */
  plan_version: z.number().int().min(1).optional(),
  override: z.object({
    key: z.string().regex(/^(modules|features|limits)\.[a-z0-9._-]{1,60}$/),
    value: z.union([z.boolean(), z.number().int().min(0), z.null()]),
    reason: z.string().min(3).max(300),
    expires_at: z.iso.datetime().optional(),
  }).optional(),
  remove_override: z.string().optional(),
}).strict()

/**
 * POST /sedra/app/admin/tenants/:id/entitlements — assign a plan and/or set or remove an override (audited).
 * { plan_code, plan_version? } | { override: { key: "modules.reservations", value: true, reason, expires_at? } } | { remove_override: "<key>" }
 */
export const POST = appRoute({ superAdmin: true, limit: 30, body: Body }, async (req, b, ctx) => {
  const t = await resolveTenant(req.scope, req.params.id)
  if (!t) throw new FouladError("not_found", "Business not found")
  const svc = (req.scope as any).resolve(BUSINESS_MODULE)
  if (b.plan_version !== undefined && !b.plan_code) throw new FouladError("invalid_input", "plan_version needs plan_code")
  if (b.override) {
    const problem = overrideProblem(b.override)
    if (problem === "override_expired") throw new FouladError("invalid_input", "expires_at must be in the future", { reason: problem })
    if (problem === "override_needs_expiry") throw new FouladError("invalid_input", "A custom allowance on an accounting feature needs expires_at", { reason: problem, key: b.override.key })
  }
  if (b.plan_code) await assignPlan(req.scope, t.id, b.plan_code, { version: b.plan_version })
  if (b.override) {
    const existing = await svc.listEntitlementOverrides({ tenant_id: t.id, key: b.override.key }, { take: 10 })
    if (existing.length) await svc.deleteEntitlementOverrides(existing.map((o: any) => o.id))
    await svc.createEntitlementOverrides({ tenant_id: t.id, ...b.override, expires_at: b.override.expires_at ? new Date(b.override.expires_at) : null, granted_by: ctx!.actor.id })
  }
  if (b.remove_override) {
    const existing = await svc.listEntitlementOverrides({ tenant_id: t.id, key: b.remove_override }, { take: 10 })
    if (existing.length) await svc.deleteEntitlementOverrides(existing.map((o: any) => o.id))
  }
  invalidateModuleGate(t.id)
  // An override or plan that grants features.erp_accounting asks for the ledger at once (idempotent, best effort).
  await require("../../../../../../../lib/foulad/erp/hooks").afterMerchantDetailsChanged(req.scope, t.id, "plan_changed")
  const result = await entitlementsOf(req.scope, t.id)
  const warnings = b.override && !catalogKeys().has(b.override.key) ? [{ code: "unknown_entitlement_key", key: b.override.key, message: "This key is not in the entitlement catalog and has no effect" }] : []
  const [plan] = result.plan ? await svc.listPlans({ code: result.plan.code, version: result.plan.version }, { take: 1 }) : []
  await audit(req.scope, ctx!.actor, t.id, "admin.entitlements.set", "sensitive", b, { plan: result.plan, overrides: result.overrides.length })
  return { tenant_id: t.id, ...result, definitions: explainEntitlements(result, plan ?? null), warnings }
})
