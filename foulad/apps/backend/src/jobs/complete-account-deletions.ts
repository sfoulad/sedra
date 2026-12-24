import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { completeAccountDeletions } from "../lib/foulad/complete-account-deletions"

/**
 * Finishes account deletions that started and were interrupted (docs/account-deletion.md "Resumable"). Bounded, idempotent, with
 * per-account back-off. It is OFF unless SEDRA_ACCOUNT_DELETION_JOB_ENABLED is 1, true, on or yes. The run is recorded as failed when an account
 * could not be finished, so jobs.status shows it.
 */
async function run(container: MedusaContainer) {
  await withHeartbeat(container, "complete-account-deletions", async () => {
    const out = await completeAccountDeletions(container)
    // Anything that needs a person keeps the run FAILED every time it runs (counts only, no personal data): failed attempts, sole owners
    // waiting for an operator, accounts that used all their attempts, unreadable markers or notes.
    const attention = out.failed + out.skipped_sole_owner + out.malformed + (out.exhausted ?? 0) + (out.sole_owner_waiting ?? 0)
    if (attention > 0) throw Object.assign(new Error(`account deletions need attention: failed ${out.failed}, sole owner ${Math.max(out.skipped_sole_owner, out.sole_owner_waiting ?? 0)}, exhausted ${out.exhausted ?? 0}, unreadable ${out.malformed}`), { keep: out })
    return out
  })
}

export default scheduledJob(run)

export const config = { name: "foulad-complete-account-deletions", schedule: "7,37 * * * *" }
