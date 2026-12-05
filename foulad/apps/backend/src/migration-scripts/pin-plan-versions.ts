import type { MedusaContainer } from "@medusajs/framework/types"
import { TENANT_MODULE } from "../modules/tenant"
import { isTestBusiness } from "../lib/foulad/test-business"
import { resolvePlan } from "../lib/foulad/plans"
import { writeTenantSettingKeys } from "../lib/foulad/tenant-settings"

/**
 * One-time pinning of plan versions (commercial engine E3). Every business gets `plan_code` and `plan_version` set to
 * the plan version it resolves to today, so nothing it can use changes now, and a later plan version reaches it only
 * through the audited migrate action. Businesses already pinned, and businesses with no plan at all (no plan code and no
 * default plan), are left as they are.
 *
 * Also counts, without changing anything, the real (non-test) businesses whose pinned plan explicitly excludes a feature
 * that is enforced from this release (ai_integrations, erp_accounting, expenses), so an operator can see who is affected.
 * Logs counts only, never business names or content. Never fails a deploy.
 */
export const NEWLY_ENFORCED = ["ai_integrations", "erp_accounting", "expenses"] as const

export async function pinPlanVersions(c: any) {
  const tenants: any[] = await c.resolve(TENANT_MODULE).listTenants({}, { take: 10000, select: ["id", "handle", "settings"] })
  let pinned = 0, already = 0, no_plan = 0
  const excluded: Record<string, number> = Object.fromEntries(NEWLY_ENFORCED.map((k) => [k, 0]))
  for (const t of tenants) {
    const s = typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings ?? {}
    const plan = await resolvePlan(c, t)
    if (!plan) { no_plan += 1; continue }
    if (!isTestBusiness(t)) for (const k of NEWLY_ENFORCED) if (plan.entitlements?.features?.[k] === false) excluded[k] += 1
    if (s.plan_code === plan.code && Number.isInteger(s.plan_version)) { already += 1; continue }
    await writeTenantSettingKeys(c, t.id, { plan_code: plan.code, plan_version: plan.version })
    pinned += 1
  }
  return { businesses: tenants.length, pinned, already_pinned: already, no_plan, real_businesses_excluded_by_plan: excluded }
}

export default async function pinPlanVersionsScript({ container }: { container: MedusaContainer }) {
  const log: any = container.resolve("logger")
  try {
    log.info(`[sedra] plans: pin versions ${JSON.stringify(await pinPlanVersions(container))}`)
  } catch (e) {
    log.warn(`[sedra] plans: pin versions failed: ${(e as Error).message}`)
  }
}
