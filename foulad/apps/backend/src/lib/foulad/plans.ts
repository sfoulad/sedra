import { BUSINESS_MODULE } from "../../modules/business"
import { BILLING_MODULE } from "../../modules/billing"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { writeTenantSettingKeys } from "./tenant-settings"
import { invalidateModuleGate } from "./business-modules"

/**
 * The one place that decides which plan version a business is on (commercial engine E3, E4).
 *
 * The business's settings are the only source: `plan_code` and `plan_version`. The billing account's `plan_code` is a
 * copy kept in step by `assignPlan`. A business pinned to a version keeps it, even after that version is retired, so a
 * new plan version never silently changes an existing customer's prices or entitlements. Moving businesses to a newer
 * version is `migratePlanVersion`, an explicit, audited platform-admin action.
 *
 * Without a pinned version (businesses created before pinning, until the backfill runs) the latest active version of
 * the code applies, which was the behaviour before pinning. Without a code, the default plan applies.
 */
type C = any

const settingsOf = (t: any) => (typeof t?.settings === "string" ? JSON.parse(t.settings) : t?.settings ?? {})

export async function resolvePlan(c: C, tenantOrId: any): Promise<any | null> {
  const tenant = typeof tenantOrId === "string" ? await c.resolve(TENANT_MODULE).retrieveTenant(tenantOrId) : tenantOrId
  const s = settingsOf(tenant)
  const b = c.resolve(BUSINESS_MODULE)
  const code = typeof s.plan_code === "string" ? s.plan_code : undefined
  const version = Number.isInteger(s.plan_version) ? (s.plan_version as number) : undefined
  if (code && version !== undefined) {
    const [pinned] = await b.listPlans({ code, version }, { take: 1 })
    if (pinned) return pinned
  }
  const [plan] = await b.listPlans(code ? { code, status: "active" } : { is_default: true, status: "active" }, { take: 1, order: { version: "DESC" } })
  return plan ?? null
}

/**
 * Assigns a plan to a business: settings get the code and the exact version (the latest active one unless a version is
 * named, which must be active), and the billing account's copy follows. Used by the admin entitlement and billing routes
 * and by self-service registration, so the two copies can no longer disagree.
 */
export async function assignPlan(c: C, tenantId: string, code: string, opts: { version?: number } = {}) {
  const b = c.resolve(BUSINESS_MODULE)
  const [plan] = await b.listPlans(opts.version !== undefined ? { code, version: opts.version, status: "active" } : { code, status: "active" }, { take: 1, order: { version: "DESC" } })
  if (!plan) throw new FouladError("not_found", opts.version !== undefined ? `Plan ${code} version ${opts.version} is not active` : "Plan not found", { reason: "plan_not_found" })
  await writeTenantSettingKeys(c, tenantId, { plan_code: plan.code, plan_version: plan.version })
  const billing = c.resolve(BILLING_MODULE)
  const [account] = await billing.listBillingAccounts({ tenant_id: tenantId }, { take: 1 })
  if (account && account.plan_code !== plan.code) await billing.updateBillingAccounts({ id: account.id, plan_code: plan.code })
  invalidateModuleGate(tenantId)
  // A plan that includes accounting asks for the business's ledger at once (idempotent, best effort, never fails the plan change).
  await require("./erp/hooks").afterMerchantDetailsChanged(c, tenantId, "plan_changed")
  return plan
}

/**
 * Moves businesses on a plan code to another version of it (default: the latest active). Only businesses explicitly
 * listed, or, without a list, every business on that code whose pinned version is `from_version` (or any other version
 * when none is given). Returns what moved; the caller audits it.
 */
export async function migratePlanVersion(c: C, code: string, b: { to_version?: number; from_version?: number; tenant_ids?: string[]; dry_run?: boolean }) {
  const svc = c.resolve(BUSINESS_MODULE)
  const [target] = await svc.listPlans(b.to_version !== undefined ? { code, version: b.to_version, status: "active" } : { code, status: "active" }, { take: 1, order: { version: "DESC" } })
  if (!target) throw new FouladError("not_found", "Target plan version is not active", { reason: "plan_not_found" })
  const tenants: any[] = await c.resolve(TENANT_MODULE).listTenants(b.tenant_ids?.length ? { id: b.tenant_ids } : {}, { take: 5000, select: ["id", "settings"] })
  const moved: Array<{ tenant_id: string; from_version: number | null }> = []
  const skipped: Array<{ tenant_id: string; reason: string }> = []
  for (const t of tenants) {
    const s = settingsOf(t)
    if (s.plan_code !== code) {
      if (b.tenant_ids?.length) skipped.push({ tenant_id: t.id, reason: "other_plan" })
      continue
    }
    const from = Number.isInteger(s.plan_version) ? s.plan_version : null
    if (from === target.version) continue
    if (b.from_version !== undefined && from !== b.from_version) continue
    if (!b.dry_run) {
      await writeTenantSettingKeys(c, t.id, { plan_code: code, plan_version: target.version })
      invalidateModuleGate(t.id)
      await require("./erp/hooks").afterMerchantDetailsChanged(c, t.id, "plan_changed")
    }
    moved.push({ tenant_id: t.id, from_version: from })
  }
  return { plan_code: code, to_version: target.version, dry_run: !!b.dry_run, moved: moved.length, businesses: moved, skipped }
}
