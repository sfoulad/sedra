import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { measureKpi, progressOf, type Kpi } from "./business-kpi"
import { assignmentView, decisionView, logActivity, objectiveView, recommendationView, svc, type Provenance } from "./business-memory"
import { isUniqueViolation } from "./business-memory"

/**
 * Performance review packs. Deterministic: built only from Sedra records (sales analytics, tasks, decisions,
 * recommendations, approvals and policy denials in the audit log). Prepared by the scheduled job
 * (jobs/business-workspace.ts) or on demand; reviewed and annotated by a person. No assistant runs in the background.
 */
const DAY = 864e5

/** Monday 00:00 UTC of the week that contains `d`. */
export function weekStart(d: Date) {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const dow = (x.getUTCDay() + 6) % 7
  return new Date(x.getTime() - dow * DAY)
}
export const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1))

/** The last complete period for a cadence, as of `now`. */
export function lastCompletePeriod(cadence: "weekly" | "monthly", now: Date) {
  if (cadence === "weekly") { const to = weekStart(now); return { from: new Date(to.getTime() - 7 * DAY), to } }
  const to = monthStart(now)
  return { from: new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() - 1, 1)), to }
}

const inPeriod = (d: any, from: Date, to: Date) => !!d && new Date(d) >= from && new Date(d) < to

export async function buildReviewPack(c: any, tenantId: string, from: Date, to: Date, now = new Date()) {
  const s = svc({ container: c })
  const t = { tenant_id: tenantId }
  const [objectives, assignments, decisions, recs] = await Promise.all([
    s.listBusinessObjectives({ ...t, status: ["active", "achieved"] }, { take: 100 }),
    s.listBusinessAssignments(t, { take: 2000 }),
    s.listBusinessDecisions(t, { take: 500, order: { decided_at: "DESC" } }),
    s.listBusinessRecommendations({ ...t, status: "proposed" }, { take: 100 }),
  ])
  const kpis: any[] = []
  for (const o of objectives.filter((x: any) => x.status === "active").slice(0, 10)) {
    let period: any = null, toDate: any = null, progress: any = null
    if (o.kpi && o.kpi !== "manual") {
      try {
        period = await measureKpi(c, tenantId, o.kpi as Kpi, from, to, o.currency_code)
        if (o.period_start && new Date(o.period_start) < to) {
          toDate = await measureKpi(c, tenantId, o.kpi as Kpi, new Date(o.period_start), o.period_end && new Date(o.period_end) < to ? new Date(o.period_end) : to, o.currency_code)
          progress = progressOf(o, toDate?.value ?? null, to.getTime())
        }
      } catch {
        progress = { status: "unavailable" }
      }
    } else progress = progressOf(o, o.current_value ?? null, to.getTime())
    kpis.push({ objective: objectiveView(o), review_period_value: period, objective_to_date: toDate, progress })
  }
  const done = new Set<string>(assignments.filter((a: any) => a.status === "done").map((a: any) => a.id))
  const open = assignments.filter((a: any) => !["done", "cancelled"].includes(a.status))
  const tasks = {
    completed: assignments.filter((a: any) => a.status === "done" && inPeriod(a.completed_at, from, to)).map((a: any) => assignmentView(a, done)),
    blocked: open.filter((a: any) => a.status === "blocked").map((a: any) => assignmentView(a, done)),
    overdue: open.filter((a: any) => a.due_at && new Date(a.due_at) < to).map((a: any) => assignmentView(a, done)),
    open_count: open.length,
  }
  let pendingApprovals = 0
  try {
    const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
    pendingApprovals = (await gov.listApprovalRequests({ tenant_id: tenantId, status: "pending" }, { take: 200, select: ["id"] })).length
  } catch { /* optional */ }
  const behind = kpis.filter((k) => k.progress?.status === "behind").length
  const pack = {
    version: 1, period: { from: from.toISOString(), to: to.toISOString() }, generated_at: now.toISOString(),
    headline: `${kpis.length} objective${kpis.length === 1 ? "" : "s"} (${behind} behind), ${tasks.completed.length} task${tasks.completed.length === 1 ? "" : "s"} done, ${tasks.blocked.length} blocked, ${tasks.overdue.length} overdue, ${pendingApprovals} approval${pendingApprovals === 1 ? "" : "s"} waiting`,
    kpis, tasks,
    decisions: decisions.filter((d: any) => inPeriod(d.decided_at, from, to)).map(decisionView),
    pending: { decisions: decisions.filter((d: any) => d.status === "proposed").length, recommendations: recs.map(recommendationView).slice(0, 10), approvals: pendingApprovals },
    definitions: "KPI values come from Sedra sales analytics (production orders and reservations, per currency). Progress pace assumes a linear target over the objective's period.",
  }
  return pack
}

/** Prepares (or returns the existing) review for a period. Idempotent per business, cadence and period. */
export async function prepareReview(c: any, tenantId: string, cadence: "weekly" | "monthly" | "on_demand", from: Date, to: Date, by: Provenance) {
  const s = svc({ container: c })
  if (cadence !== "on_demand") {
    const [existing] = await s.listBusinessReviews({ tenant_id: tenantId, cadence, period_start: from }, { take: 1 })
    if (existing) return { review: existing, created: false }
  }
  const pack = await buildReviewPack(c, tenantId, from, to)
  for (const k of pack.kpis) if (k.objective_to_date?.value !== undefined && k.objective_to_date?.value !== null) {
    await s.updateBusinessObjectives({ id: k.objective.id, last_measured_value: k.objective_to_date.value, last_measured_at: new Date() }).catch(() => undefined)
  }
  try {
    const review = await s.createBusinessReviews({ tenant_id: tenantId, cadence, period_start: from, period_end: to, status: "prepared", pack, prepared_by_type: by.source_type, prepared_by_id: by.source_actor_id })
    await logActivity({ container: c, tenantId } as any, by, { entity_type: "review", entity_id: review.id, action: "prepared", summary: `Review ready: ${pack.headline}` })
    return { review, created: true }
  } catch (e) {
    if (!isUniqueViolation(e)) throw e
    const [existing] = await s.listBusinessReviews({ tenant_id: tenantId, cadence, period_start: from }, { take: 1 })
    return { review: existing, created: false }
  }
}
