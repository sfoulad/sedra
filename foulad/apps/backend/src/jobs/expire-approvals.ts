import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { resolveNotificationActions } from "../lib/foulad/notification-meta"
import { sweepInterruptedApprovals, sweepLapsedRevisions } from "../lib/foulad/pipeline"

/** Expires stale approval requests so old agent proposals can never be approved late. */
async function expireApprovals(container: MedusaContainer) {
  await withHeartbeat(container, "expire-approvals", async () => {
    // One conditional update: only rows that are still pending are expired, so a row claimed in the meantime is never overwritten.
    const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
    const { rows: stale } = await pg.raw(
      `update foulad_approval_request set status = 'expired', updated_at = now()
        where status = 'pending' and deleted_at is null and expires_at < now()
          and id in (select id from foulad_approval_request where status = 'pending' and deleted_at is null and expires_at < now() limit 500)
        returning id`
    )
    if (stale.length) await resolveNotificationActions(container, stale.map((a: any) => `approval:${a.id}`))
    // Interrupted decisions: never started -> back to pending; started without an outcome -> uncertain (never repeated).
    const recovery = await sweepInterruptedApprovals(container)
    const lapsed = await sweepLapsedRevisions(container)
    return { expired: stale.length, ...recovery, ...lapsed }
  })
}

export default scheduledJob(expireApprovals)

export const config = { name: "foulad-expire-approvals", schedule: "*/15 * * * *" }
