import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { syncTaxDateFlips } from "../lib/foulad/tax-date-sync"

/**
 * Hourly: reconcile each business's VAT decision (tenant timezone) with the last decision synced to the ledger profile and
 * open carts, so a registration that starts or ends is followed and a missed run is recovered. A failure for any business
 * fails the run (heartbeat) after every business was tried, and is logged as `[sedra] tax_date_sync_failed` (alert on it).
 */
async function taxDateSync(container: MedusaContainer) {
  await withHeartbeat(container, "sedra-tax-date-sync", async () => {
    const r = await syncTaxDateFlips(container)
    if (r.failed) throw new Error(`tax_date_sync_failed: ${r.failed} of ${r.businesses}`)
    return r
  })
}

export default scheduledJob(taxDateSync)

export const config = { name: "sedra-tax-date-sync", schedule: "7 * * * *" }
