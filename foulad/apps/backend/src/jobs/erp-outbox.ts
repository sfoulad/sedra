import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { deliverDue, erpSyncEnabled } from "../lib/foulad/erp/outbox"
import { provisionPass } from "../lib/foulad/erp/provision"

/**
 * Provisions and delivers the Core to ERP event outbox (ADR 0021). On by default (kill switch SEDRA_DISABLE_ERP_SYNC, feature-flags.ts); without the gateway
 * variables rows simply wait. One pass moves each requested business one provisioning step, then delivers due events of
 * businesses that are ready. The heartbeat (jobs.status, platform admins) carries the pass counts, dead letters included.
 */
async function erpOutbox(container: MedusaContainer) {
  if (!erpSyncEnabled()) return
  await withHeartbeat(container, "sedra-erp-outbox", async () => {
    const provisioning = await provisionPass(container)
    const delivery = await deliverDue(container)
    // One count-only line when a business moved through provisioning or a pass delivered or dead-lettered events.
    if (provisioning.started || provisioning.ready || provisioning.failed || delivery.applied || delivery.dead_lettered) {
      try { (container as any).resolve("logger")?.info?.(`[erp] outbox ${JSON.stringify({ provisioning, delivery })}`) } catch { /* logging never fails the job */ }
    }
    return { provisioning, ...delivery }
  })
}

export default scheduledJob(erpOutbox)

export const config = { name: "sedra-erp-outbox", schedule: "* * * * *" }
