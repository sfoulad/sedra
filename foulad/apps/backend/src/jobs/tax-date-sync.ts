import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { syncTaxDateFlips } from "../lib/foulad/tax-date-sync"

/** Daily at 00:05 Asia/Bahrain (21:05 UTC): follow VAT registrations that start or end today (ledger profile, open carts). */
async function taxDateSync(container: MedusaContainer) {
  await withHeartbeat(container, "sedra-tax-date-sync", async () => syncTaxDateFlips(container))
}

export default scheduledJob(taxDateSync)

export const config = { name: "sedra-tax-date-sync", schedule: "5 21 * * *" }
