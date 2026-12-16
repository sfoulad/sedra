import type { MedusaContainer } from "@medusajs/framework/types"
import { BUSINESS_MODULE } from "../modules/business"
import { TENANT_MODULE } from "../modules/tenant"
import { provisionTenant } from "../lib/foulad/provision"
import { writeTenantSettingKeys } from "../lib/foulad/tenant-settings"
import { invalidateModuleGate } from "../lib/foulad/business-modules"
import { isTestBusiness } from "../lib/foulad/test-business"
import { requestLedger } from "../lib/foulad/erp/provision"

/**
 * Three synthetic test businesses for the owner-approved production validation of pooled accounting (2026-12-10): two that opt
 * in to accounting and share a pool, and one Enterprise business that must get its own dedicated database. They exist only to
 * be provisioned and probed (ERP `tests/pooled_probe.py`); they hold no catalogue, customers or money, and real merchant
 * accounting activation is not involved: a test business never needs `SEDRA_ERP_REAL_MERCHANT_ACTIVATION`.
 *
 * Idempotent and scope-bound: it creates or updates only the three handles below, and refuses a handle that exists but is not a
 * test business. Test registry number 9900001 style values are synthetic and never verify a business. It logs only handles and
 * business ids (never settings). Never fails a deploy.
 */
export const SYNTHETIC = [
  { handle: "qa-pool-a", name: "QA pool validation A (synthetic)", cr: "9900011", enterprise: false },
  { handle: "qa-pool-b", name: "QA pool validation B (synthetic)", cr: "9900012", enterprise: false },
  { handle: "qa-enterprise-a", name: "QA enterprise validation (synthetic)", cr: "9900013", enterprise: true },
] as const

export const ENTERPRISE_REFERENCE = "ent-validation-2026-12-10"

export const profileFor = (s: (typeof SYNTHETIC)[number]) => ({
  auto_provision: true, cr_number: s.cr, address_line1: "Building 1, Road 1, Block 1 (synthetic)", city: "Manama",
  ...(s.enterprise ? { dedicated_database_ref: ENTERPRISE_REFERENCE } : {}),
})

export async function ensureSynthetic(c: any, env: NodeJS.ProcessEnv = process.env) {
  const out: Array<{ handle: string; id: string; outcome: string; ledger: string }> = []
  const svc = c.resolve(BUSINESS_MODULE)
  for (const s of SYNTHETIC) {
    const [existing] = await c.resolve(TENANT_MODULE).listTenants({ handle: s.handle }, { take: 1 })
    if (existing && !isTestBusiness(existing)) { out.push({ handle: s.handle, id: existing.id, outcome: "refused_not_test_business", ledger: "not_requested" }); continue }
    const created = existing ? null : await provisionTenant(c, { handle: s.handle, name: s.name, default_locale: "en" } as any)
    const id = existing?.id ?? created!.tenant.id
    await writeTenantSettingKeys(c, id, { test_business: true, qa_created: true, erp_profile: profileFor(s) })
    const has = await svc.listEntitlementOverrides({ tenant_id: id, key: "features.erp_accounting" }, { take: 1 })
    if (!has.length) await svc.createEntitlementOverrides({ tenant_id: id, key: "features.erp_accounting", value: true, reason: "Production pooled accounting validation (synthetic business)", expires_at: null, granted_by: "system:erp-pool-validation" })
    invalidateModuleGate(id)
    // Provisioning is lazy (owner decision 2026-12-06): creating a business, saving its profile or granting the entitlement never
    // requests a ledger, so without this the provisioner has nothing to consider. These three opted-in test businesses ask once,
    // explicitly; an existing row is left alone, and real merchants are not touched (this only ever sees the three handles).
    const ledger = await requestLedger(c, id, "validation", env)
    out.push({ handle: s.handle, id, outcome: existing ? "updated" : "created", ledger: ledger.status === "skipped" ? `skipped:${ledger.reason}` : ledger.status })
  }
  return out
}

export default async function erpPoolValidationBusinesses({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    log.info(`[sedra] erp pool validation businesses ${JSON.stringify(await ensureSynthetic(container))}`)
  } catch (e: any) {
    log.warn(`[sedra] erp pool validation businesses stopped: ${String(e?.code ?? e?.name ?? "Error").slice(0, 40)}`)
  }
}
