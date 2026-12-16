import type { MedusaContainer } from "@medusajs/framework/types"
import { TENANT_MODULE } from "../modules/tenant"
import { buildProfile } from "../lib/foulad/erp/events"
import { profileInputOf } from "../lib/foulad/erp/master"
import { isTestBusiness } from "../lib/foulad/test-business"
import { writeTenantSettingKeys } from "../lib/foulad/tenant-settings"

/**
 * One-time opt-in of the `qa-shop` fixture to an ERP ledger, for the owner-approved Core–ERP end-to-end check
 * (2026-12-05: issue, cancel and amend an invoice in ERPNext; Core pulls and reconciles). Sets
 * `settings.erp_profile` (auto_provision plus the synthetic registration, address and city the ERP profile needs) so the
 * erp-sweep requests the ledger and the erp-outbox job provisions it. Test registry number 9900001 is synthetic and never
 * verifies a business.
 *
 * Also writes the explicit `test_business: true` the ERP gates require (a `qa-` handle is already a test business).
 * Scope bound: only the business with handle `qa-shop`, and only when it is a test business; any existing
 * `erp_profile` is left as it is. Real merchants are never touched. Logs one line (handle, outcome, missing profile
 * fields if any), never business content. Never fails a deploy.
 */
export const HANDLE = "qa-shop"
export const ERP_PROFILE = { auto_provision: true, cr_number: "9900001", address_line1: "Building 1, Road 1, Block 1 (synthetic)", city: "Manama" }

export async function optInQaShop(c: any) {
  const [t] = await c.resolve(TENANT_MODULE).listTenants({ handle: HANDLE }, { take: 1 })
  if (!t) return { outcome: "absent" as const }
  if (!isTestBusiness(t)) return { outcome: "not_test_business" as const }
  const s = typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings ?? {}
  if (s.erp_profile && typeof s.erp_profile === "object") return { outcome: "already_set" as const }
  // The ERP gates read the explicit flag; a qa- handle is a test business already (isTestBusiness), so this only makes it explicit.
  await writeTenantSettingKeys(c, t.id, { erp_profile: ERP_PROFILE, test_business: true })
  const built = buildProfile(await profileInputOf(c, t.id), 1)
  return { outcome: "opted_in" as const, profile_complete: built.ok, missing: built.ok ? [] : built.missing }
}

export default async function erpE2eQaShopLedger({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    log.info(`[sedra] erp e2e: ${HANDLE} ledger opt-in ${JSON.stringify(await optInQaShop(container))}`)
  } catch (e: any) {
    log.warn(`[sedra] erp e2e: ${HANDLE} ledger opt-in stopped: ${String(e?.code ?? e?.name ?? "Error").slice(0, 40)}`)
  }
}
