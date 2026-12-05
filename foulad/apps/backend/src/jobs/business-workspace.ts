import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { BUSINESS_MEMORY_MODULE } from "../modules/business-memory"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { lastCompletePeriod, prepareReview } from "../lib/foulad/business-review"
import { notifyUsers } from "../lib/foulad/push"
import { TENANT_MODULE } from "../modules/tenant"
import { featureEnabled } from "../lib/foulad/feature-flags"

/**
 * Business Workspace housekeeping (deterministic; no AI runs here):
 * 1. Prepares the weekly (Mondays) or monthly (1st) performance review pack for each business that uses the
 *    workspace, from Sedra data only, and notifies its managers. Idempotent per business and period.
 * 2. Applies retention: deletes superseded/archived memory, closed tasks and activity older than the business's
 *    retention_days (only when the business set one), and expires lapsed recommendations.
 */
export async function runBusinessWorkspace(container: any, now = new Date(), env: NodeJS.ProcessEnv = process.env) {
  // Release flag SEDRA_BUSINESS_WORKSPACE (unset = off): no reviews, pushes or retention deletes for any business.
  if (!featureEnabled("business_workspace", env)) return { skipped: "business_workspace_disabled" as const }
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const s = container.resolve(BUSINESS_MEMORY_MODULE)
  const { rows } = await pg.raw(`select distinct tenant_id from (
    select tenant_id from foulad_business_objective where deleted_at is null and status = 'active'
    union select tenant_id from foulad_business_assignment where deleted_at is null and status in ('todo','in_progress','blocked')
    union select tenant_id from foulad_business_plan where deleted_at is null and status in ('approved','active')) t`)
  const out = { businesses: rows.length, reviews_prepared: 0, notified: 0, purged: 0, recommendations_expired: 0 }
  const settings = new Map<string, any>((await s.listWorkspaceSettings({}, { take: 10000 })).map((x: any) => [x.tenant_id, x]))
  const system = { source_type: "system" as const, source_actor_id: "sedra", source_label: "Sedra", source_channel: "job", source_request_id: null }
  for (const { tenant_id } of rows) {
    const cadence = settings.get(tenant_id)?.review_cadence ?? "weekly"
    const due = (cadence === "weekly" && now.getUTCDay() === 1) || (cadence === "monthly" && now.getUTCDate() === 1)
    if (!due) continue
    try {
      const p = lastCompletePeriod(cadence, now)
      const r = await prepareReview(container, tenant_id, cadence, p.from, p.to, system)
      if (!r.created) continue
      out.reviews_prepared++
      // The business's own managers and owners (not platform staff); vendor seats excluded.
      const members = await container.resolve(TENANT_MODULE).listTenantMembers({ tenant_id, actor_type: "user", role: ["manager", "owner"] }, { take: 50 })
      const to = members.filter((m: any) => !m.vendor_id).map((m: any) => m.actor_id)
      if (to.length) {
        await notifyUsers(container, to, { title: "Business review ready", body: r.review.pack?.headline ?? "Your performance review is ready.", data: { type: "business_review", tenant_id, review_id: r.review.id, deep_link: `sedra://business/${tenant_id}/workspace/reviews/${r.review.id}`, route: "business.workspace.review" } }).catch(() => undefined)
        out.notified++
      }
    } catch (e: any) {
      container.resolve("logger")?.warn?.(`[business-workspace] review for ${tenant_id} failed: ${e?.message ?? e}`)
    }
  }
  for (const st of settings.values()) {
    if (!st.retention_days) continue
    const cutoff = new Date(now.getTime() - st.retention_days * 864e5)
    const t = st.tenant_id
    const [mem, tasks, acts] = await Promise.all([
      s.listMemoryEntries({ tenant_id: t, status: ["superseded", "archived"], updated_at: { $lt: cutoff } }, { take: 5000, select: ["id"] }),
      s.listBusinessAssignments({ tenant_id: t, status: ["done", "cancelled"], updated_at: { $lt: cutoff } }, { take: 5000, select: ["id"] }),
      s.listBusinessActivities({ tenant_id: t, created_at: { $lt: cutoff } }, { take: 5000, select: ["id"] }),
    ])
    if (mem.length) await s.deleteMemoryEntries(mem.map((x: any) => x.id))
    if (tasks.length) await s.deleteBusinessAssignments(tasks.map((x: any) => x.id))
    if (acts.length) await s.deleteBusinessActivities(acts.map((x: any) => x.id))
    out.purged += mem.length + tasks.length + acts.length
  }
  const lapsed = await s.listBusinessRecommendations({ status: "proposed", expires_at: { $lt: now } }, { take: 1000, select: ["id"] })
  if (lapsed.length) await s.updateBusinessRecommendations(lapsed.map((x: any) => ({ id: x.id, status: "expired" })))
  out.recommendations_expired = lapsed.length
  return out
}

async function businessWorkspace(container: MedusaContainer, _ctx?: { scheduledFor?: Date }, env: NodeJS.ProcessEnv = process.env) {
  // Medusa calls a job as handler(container, { scheduledFor }); the environment is only a third, test-only argument.
  // Release flag off: no job-health row either (no writes at all on the schedule).
  if (!featureEnabled("business_workspace", env)) return
  await withHeartbeat(container, "business-workspace", () => runBusinessWorkspace(container, _ctx?.scheduledFor ?? new Date(), env))
}

export default scheduledJob(businessWorkspace)

export const config = { name: "sedra-business-workspace", schedule: "30 4 * * *" }
