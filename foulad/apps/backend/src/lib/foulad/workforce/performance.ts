import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * Per-specialist performance over a window, with the same measures for the preceding window of equal length and the change between
 * them. Read-only aggregates of genuine engine records (runs, episodes, tasks): no simulated figures, no customer data. Real runs only
 * (dry runs are excluded). Rates are null when the denominator is zero (never a fabricated 0 or 100).
 */
export type Perf = {
  runs: { total: number; succeeded: number; failed: number; success_rate: number | null; avg_duration_ms: number | null }
  alerts: { raised: number; resolved: number; resolution_rate: number | null; escalated: number; median_minutes_to_resolve: number | null }
  tasks: { created: number; completed: number }
  ai: { runs: number; cost_usd: string }
}

export const rate = (num: number, den: number): number | null => (den > 0 ? Math.round((num / den) * 1000) / 1000 : null)

/** next minus previous, or null when either side is null. */
export const delta = (next: number | null, prev: number | null): number | null => (next === null || prev === null ? null : Math.round((next - prev) * 1000) / 1000)

export function trendOf(cur: Perf, prev: Perf) {
  return {
    runs_total: cur.runs.total - prev.runs.total,
    success_rate: delta(cur.runs.success_rate, prev.runs.success_rate),
    alerts_raised: cur.alerts.raised - prev.alerts.raised,
    resolution_rate: delta(cur.alerts.resolution_rate, prev.alerts.resolution_rate),
    median_minutes_to_resolve: delta(cur.alerts.median_minutes_to_resolve, prev.alerts.median_minutes_to_resolve),
    tasks_completed: cur.tasks.completed - prev.tasks.completed,
  }
}

const q = async (c: any, sql: string, b: any[]) => (await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(sql, b)).rows as any[]

/** Metrics per specialist key for [from, to), tenant-scoped. `taskStats` is passed in (assignments live in another module). */
export async function performanceBetween(c: any, tenantId: string, from: Date, to: Date, taskStats: Map<string, { created: number; completed: number }>): Promise<Map<string, Perf>> {
  const [runs, eps] = await Promise.all([
    q(c, `select specialist, count(*)::int as total, count(*) filter (where status = 'succeeded')::int as succeeded, count(*) filter (where status = 'failed')::int as failed,
          avg(duration_ms) filter (where status in ('succeeded','failed'))::float as avg_ms, count(*) filter (where usage->>'mode' = 'ai')::int as ai_runs,
          coalesce(sum((usage->>'cost_usd_e4')::int), 0)::int as cost_e4
          from foulad_workforce_run where tenant_id = ? and dry_run = false and deleted_at is null and created_at >= ? and created_at < ? group by specialist`, [tenantId, from, to]),
    q(c, `select specialist, count(*)::int as raised, count(*) filter (where state = 'resolved')::int as resolved, count(*) filter (where escalation_level > 0)::int as escalated,
          percentile_cont(0.5) within group (order by extract(epoch from (resolved_at - opened_at)) / 60) filter (where state = 'resolved' and resolution = 'cleared') as median_minutes
          from foulad_workforce_episode where tenant_id = ? and deleted_at is null and opened_at >= ? and opened_at < ? group by specialist`, [tenantId, from, to]),
  ])
  const out = new Map<string, Perf>()
  const keys = new Set<string>([...runs.map((r) => r.specialist), ...eps.map((e) => e.specialist), ...taskStats.keys()])
  for (const k of keys) {
    const r = runs.find((x) => x.specialist === k), e = eps.find((x) => x.specialist === k), t = taskStats.get(k)
    out.set(k, {
      runs: { total: r?.total ?? 0, succeeded: r?.succeeded ?? 0, failed: r?.failed ?? 0, success_rate: rate(r?.succeeded ?? 0, (r?.succeeded ?? 0) + (r?.failed ?? 0)), avg_duration_ms: r?.avg_ms != null ? Math.round(Number(r.avg_ms)) : null },
      alerts: { raised: e?.raised ?? 0, resolved: e?.resolved ?? 0, resolution_rate: rate(e?.resolved ?? 0, e?.raised ?? 0), escalated: e?.escalated ?? 0, median_minutes_to_resolve: e?.median_minutes != null ? Math.round(Number(e.median_minutes)) : null },
      tasks: { created: t?.created ?? 0, completed: t?.completed ?? 0 },
      ai: { runs: r?.ai_runs ?? 0, cost_usd: ((r?.cost_e4 ?? 0) / 10000).toFixed(4) },
    })
  }
  return out
}

export const emptyPerf = (): Perf => ({
  runs: { total: 0, succeeded: 0, failed: 0, success_rate: null, avg_duration_ms: null },
  alerts: { raised: 0, resolved: 0, resolution_rate: null, escalated: 0, median_minutes_to_resolve: null },
  tasks: { created: 0, completed: 0 },
  ai: { runs: 0, cost_usd: "0.0000" },
})

/** What a manager expects of one specialist over a period. Every field is optional; absent means no target. */
export type PerfTargets = { success_rate_min?: number; resolution_rate_min?: number; tasks_completed_min?: number; ai_cost_usd_max?: string }

/** Each set target against the measured figure: `met` is null when the measure is not known yet (no runs or alerts). Pure. */
export function evaluateTargets(targets: PerfTargets | null | undefined, p: Perf) {
  const t = targets ?? {}
  const out: Record<string, { target: number | string; actual: number | string | null; met: boolean | null }> = {}
  if (t.success_rate_min !== undefined) out.success_rate = { target: t.success_rate_min, actual: p.runs.success_rate, met: p.runs.success_rate === null ? null : p.runs.success_rate >= t.success_rate_min }
  if (t.resolution_rate_min !== undefined) out.resolution_rate = { target: t.resolution_rate_min, actual: p.alerts.resolution_rate, met: p.alerts.resolution_rate === null ? null : p.alerts.resolution_rate >= t.resolution_rate_min }
  if (t.tasks_completed_min !== undefined) out.tasks_completed = { target: t.tasks_completed_min, actual: p.tasks.completed, met: p.tasks.completed >= t.tasks_completed_min }
  if (t.ai_cost_usd_max !== undefined) out.ai_cost_usd = { target: t.ai_cost_usd_max, actual: p.ai.cost_usd, met: Number(p.ai.cost_usd) <= Number(t.ai_cost_usd_max) }
  return out
}

/** The targets stored for a business (`office.performance_targets`, by specialist key); invalid entries are ignored. */
export function targetsOf(office: any): Record<string, PerfTargets> {
  const raw = office?.performance_targets
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, PerfTargets>) : {}
}
