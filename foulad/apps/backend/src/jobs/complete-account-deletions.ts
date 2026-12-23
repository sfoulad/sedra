import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { completeAccountDeletions } from "../lib/foulad/complete-account-deletions"

/**
 * Finishes account deletions that started and were interrupted (docs/account-deletion.md "Resumable"). Bounded, idempotent, with
 * per-account back-off. SEDRA_ACCOUNT_DELETION_JOB_ENABLED=0 stops it without a deploy. The run is recorded as failed when an account
 * could not be finished, so jobs.status shows it.
 */
async function run(container: MedusaContainer) {
  await withHeartbeat(container, "complete-account-deletions", async () => {
    const out = await completeAccountDeletions(container)
    if (out.failed > 0 || out.skipped_sole_owner > 0 || out.malformed > 0) throw Object.assign(new Error(`account deletions not finished: failed ${out.failed}, sole owner ${out.skipped_sole_owner}, unreadable ${out.malformed}`), { keep: out })
    return out
  })
}

export default scheduledJob(run)

export const config = { name: "foulad-complete-account-deletions", schedule: "7,37 * * * *" }
