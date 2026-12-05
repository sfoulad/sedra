import type { MedusaContainer } from "@medusajs/framework/types"
import { AGENT_GOVERNANCE_MODULE } from "../modules/agent-governance"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"

/** Keeps the database small (cost): removes idempotency records older than 7 days. Audit logs are retained. */
async function retention(container: MedusaContainer) {
  await withHeartbeat(container, "retention", async () => {
    const gov = container.resolve(AGENT_GOVERNANCE_MODULE) as any
    const old = await gov.listIdempotencyRecords({ created_at: { $lt: new Date(Date.now() - 7 * 864e5) } }, { take: 5000, select: ["id"] })
    if (old.length) await gov.deleteIdempotencyRecords(old.map((r: any) => r.id))
    return { idempotency_records_deleted: old.length }
  })
}

export default scheduledJob(retention)

export const config = { name: "foulad-retention", schedule: "17 3 * * *" }
