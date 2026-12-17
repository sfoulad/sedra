import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../modules/agent-governance"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { resolveNotificationActions } from "../lib/foulad/notification-meta"
import { TEST_TENANTS_SQL } from "../lib/foulad/qa-visibility"

/** A pending approval on a test business older than this is stale QA residue. */
export const TEST_APPROVAL_MAX_AGE_HOURS = 2

/**
 * Defence in depth (QA isolation): expires pending approvals of TEST businesses older than 2 hours, with an audit row
 * each (status expired, never deleted). Real businesses are never touched: the selection joins on the test-business rule
 * (qa- handle or settings.test_business).
 */
export async function expireTestApprovals(container: MedusaContainer, now = new Date()) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const cutoff = new Date(now.getTime() - TEST_APPROVAL_MAX_AGE_HOURS * 3600_000)
  // One conditional update (status = pending guard in SQL): a row claimed meanwhile is never overwritten to expired.
  const { rows } = await pg.raw(
    `update foulad_approval_request set status = 'expired', decided_at = ?, reason = 'expired: stale test-business approval', updated_at = now()
      where status = 'pending' and deleted_at is null
        and id in (select r.id from foulad_approval_request r
                    where r.deleted_at is null and r.status = 'pending' and r.created_at < ? and r.tenant_id in (${TEST_TENANTS_SQL}) limit 1000)
      returning id, tenant_id, capability`,
    [now.toISOString(), cutoff.toISOString()]
  )
  if (!rows.length) return { expired: 0 }
  const gov = container.resolve(AGENT_GOVERNANCE_MODULE) as any
  await gov.createAuditLogs(rows.map((r: any) => ({
    actor_type: "system", actor_id: "expire-test-approvals", tenant_id: r.tenant_id, capability: "approvals.expire_test", action_class: "write", status: "success", channel: "job",
    input_redacted: { approval_id: r.id, capability: r.capability }, result_summary: { approval_id: r.id, status: "expired", max_age_hours: TEST_APPROVAL_MAX_AGE_HOURS }, duration_ms: 0,
  })))
  await resolveNotificationActions(container, rows.map((r: any) => `approval:${r.id}`))
  return { expired: rows.length }
}

async function expireTestApprovalsJob(container: MedusaContainer) {
  await withHeartbeat(container, "expire-test-approvals", () => expireTestApprovals(container))
}

export default scheduledJob(expireTestApprovalsJob)

export const config = { name: "foulad-expire-test-approvals", schedule: "*/30 * * * *" }
