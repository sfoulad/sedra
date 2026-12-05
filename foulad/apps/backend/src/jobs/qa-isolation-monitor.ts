import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { QA_ISOLATION_JOB, runQaIsolationMonitor } from "../lib/foulad/qa-isolation-monitor"

/**
 * Daily read-only QA isolation check of the designated QA/test businesses at 02:17 UTC (05:17 Asia/Bahrain, off-peak).
 * Compares with the previous snapshot (stored on this job's heartbeat row) and raises a platform-admin
 * "qa_monitoring" notification when QA status or isolation changes. See lib/foulad/qa-isolation-monitor.ts.
 */
async function qaIsolationMonitor(container: MedusaContainer) {
  await withHeartbeat(container, QA_ISOLATION_JOB, () => runQaIsolationMonitor(container))
}

export default scheduledJob(qaIsolationMonitor)

export const config = { name: "sedra-qa-isolation-monitor", schedule: "17 2 * * *" }
