import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { resumeAccountDeletions } from "../lib/foulad/profile"

/**
 * Completes account deletions that started and did not finish (a failed step or a restart). The person's sessions may
 * already be revoked, so this does not depend on them.
 */
async function accountDeletionResume(container: MedusaContainer) {
  await withHeartbeat(container, "account-deletion-resume", async () => resumeAccountDeletions(container))
}

export default scheduledJob(accountDeletionResume)

export const config = { name: "sedra-account-deletion-resume", schedule: "*/5 * * * *" }
