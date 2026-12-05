import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { recordLifecycleRun, runCustomerLifecycle } from "../lib/foulad/customer-lifecycle"

/** D15: inactive-account notice and closure, and the 12 month purge of sign-in security records. Inert unless SEDRA_CUSTOMER_AUTH_V2=1. */
async function customerLifecycle(container: MedusaContainer) {
  await withHeartbeat(container, "customer-lifecycle", async () => {
    const r = await runCustomerLifecycle(container)
    if (!r.skipped) await recordLifecycleRun(container, r)
    return r
  })
}

export default scheduledJob(customerLifecycle)

export const config = { name: "sedra-customer-lifecycle", schedule: "43 2 * * *" }
