import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { completeAccountDeletions } from "../lib/foulad/complete-account-deletions"

/** Finishes account deletions that started and were interrupted (docs/account-deletion.md "Resumable"). Bounded and idempotent. */
async function run(container: MedusaContainer) {
  await withHeartbeat(container, "complete-account-deletions", () => completeAccountDeletions(container))
}

export default scheduledJob(run)

export const config = { name: "foulad-complete-account-deletions", schedule: "7,37 * * * *" }
