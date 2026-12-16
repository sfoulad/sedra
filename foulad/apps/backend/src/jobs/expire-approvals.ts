import type { MedusaContainer } from "@medusajs/framework/types"
import { AGENT_GOVERNANCE_MODULE } from "../modules/agent-governance"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { resolveNotificationActions } from "../lib/foulad/notification-meta"
import { sweepInterruptedApprovals } from "../lib/foulad/pipeline"

/** Expires stale approval requests so old agent proposals can never be approved late. */
async function expireApprovals(container: MedusaContainer) {
  await withHeartbeat(container, "expire-approvals", async () => {
    const gov = container.resolve(AGENT_GOVERNANCE_MODULE) as any
    const stale = await gov.listApprovalRequests({ status: "pending", expires_at: { $lt: new Date() } }, { take: 500 })
    if (stale.length) {
      await gov.updateApprovalRequests(stale.map((a: any) => ({ id: a.id, status: "expired" })))
      await resolveNotificationActions(container, stale.map((a: any) => `approval:${a.id}`))
    }
    // Interrupted decisions: never started -> back to pending; started without an outcome -> uncertain (never repeated).
    const recovery = await sweepInterruptedApprovals(container)
    return { expired: stale.length, ...recovery }
  })
}

export default scheduledJob(expireApprovals)

export const config = { name: "foulad-expire-approvals", schedule: "*/15 * * * *" }
