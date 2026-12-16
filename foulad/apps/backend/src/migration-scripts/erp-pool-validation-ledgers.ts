import type { MedusaContainer } from "@medusajs/framework/types"
import { ensureSynthetic } from "./erp-pool-validation-businesses"

/**
 * Requests the ledgers of the three synthetic pool-validation businesses. The earlier script created the businesses, their
 * profile and their accounting entitlement, but provisioning is lazy (owner decision 2026-12-06): nothing in business creation,
 * profile saves or entitlement grants requests a ledger, so the provisioner found nothing (considered=0, started=0). Migration
 * scripts run once per file, so the request is a script of its own. It reuses ensureSynthetic (idempotent, touches only the three
 * test handles, refuses a handle that is not a test business, never touches a real merchant) and logs handles, ids and outcome
 * only. Real merchant accounting activation is not involved. Never fails a deploy.
 */
export default async function erpPoolValidationLedgers({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    log.info(`[sedra] erp pool validation ledgers ${JSON.stringify(await ensureSynthetic(container))}`)
  } catch (e: any) {
    log.warn(`[sedra] erp pool validation ledgers stopped: ${String(e?.code ?? e?.name ?? "Error").slice(0, 40)}`)
  }
}
