import { attentionReasonsOf, isBlockedOnUser } from "../workforce/attention-reasons"
import { z } from "zod"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { BUSINESS_MEMORY_MODULE } from "../../../modules/business-memory"
import { WORKFORCE_MODULE } from "../../../modules/workforce"
import { SPECIALIST_DEFAULTS, SPECIALIST_KEYS, identityOf, officeSettingsOf } from "../specialist-identity"
import { specialistForCapability } from "../office"
import { testActivityHiddenFrom } from "../qa-visibility"
import { assertLeastPrivilege, dbNow, getSkill, listSkills, nextSlot, runNow, settingOf, tenantInfo } from "../workforce"
import { paramsSchema, resolveParams } from "../workforce/params"
import { emptyPerf, evaluateTargets, performanceBetween, targetsOf, trendOf, type PerfTargets } from "../workforce/performance"
import { generateEntityId } from "@medusajs/framework/utils"

/**
 * Living Workforce (lib/foulad/workforce): one set of capabilities for the Sedra app and MCP. Each specialist (role
 * key) has declared responsibilities (skills), execution history (runs), work in progress, what needs a person
 * (open alerts, tasks, approvals routed to it) and measurable outcomes, all from genuine engine records (run
 * started/finished times, episodes, tasks): nothing here is simulated. Release flag SEDRA_LIVING_WORKFORCE.
 */
const R = { tenantScoped: true as const, feature: "living_workforce" as const }
const READ = { ...R, action: "read" as const, scope: "operations:read" as const, minRole: "viewer" as const }
const Specialist = z.enum(SPECIALIST_KEYS)
const SkillKey = z.string().min(3).max(80)
const at = (d: any) => (d ? new Date(d).toISOString() : null)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

let checked = false
function skills() {
  if (!checked) { for (const s of listSkills()) assertLeastPrivilege(s); checked = true }
  return listSkills()
}

export function runView(r: any) {
  return {
    id: r.id, skill_key: r.skill_key, skill_version: r.skill_version, specialist: r.specialist, sender_role: r.specialist,
    trigger: { type: r.trigger_type, ref: r.trigger_ref ?? null }, dry_run: !!r.dry_run, status: r.status,
    attempts: r.attempts, max_attempts: r.max_attempts, next_attempt_at: at(r.next_attempt_at),
    started_at: at(r.started_at), finished_at: at(r.finished_at), duration_ms: r.duration_ms ?? null,
    decision: r.decision ?? null, actions: r.actions ?? [], outcome: r.outcome ?? null, usage: r.usage ?? null, error: r.error ?? null, created_at: at(r.created_at),
  }
}

function skillState(setting: any, last: any, running: boolean) {
  if (!setting?.enabled) return "available"
  if (running) return "executing"
  if (last?.status === "failed") return "failed"
  return "monitoring"
}

defineCapability({
  name: "workforce.skills.list",
  title: "Specialist skills",
  description: "The Living Workforce skills each specialist can run for this business: what it does and when (in English and Arabic), its parameters with their current values, whether it is enabled, its state and its last run. Every skill is deterministic; sensitive actions only ever become tasks or approvals for people.",
  ...READ,
  input: z.object({ specialist: Specialist.optional() }).strict(),
  handler: async (ctx, i) => {
    const c = ctx.container
    const list = skills().filter((s) => !i.specialist || s.specialist === i.specialist)
    const settings = await c.resolve(WORKFORCE_MODULE).listWorkforceSkillSettings({ tenant_id: ctx.tenantId, skill_key: list.map((s) => s.key) }, { take: 100 })
    const last = (await pg(c).raw(`select distinct on (skill_key) skill_key, id, status, finished_at, started_at, dry_run from foulad_workforce_run where tenant_id = ? and dry_run = false and deleted_at is null order by skill_key, created_at desc`, [ctx.tenantId])).rows as any[]
    return {
      skills: list.map((s) => {
        const st = settings.find((x: any) => x.skill_key === s.key) ?? null
        const l = last.find((x) => x.skill_key === s.key) ?? null
        return {
          skill_key: s.key, version: s.version, specialist: s.specialist, kind: s.kind, title: s.title, description: s.description, triggers_text: s.triggers_text, covers: s.covers,
          capabilities: s.capabilities, params_schema: paramsSchema(s), params: resolveParams(s, st?.params), enabled: !!st?.enabled, settings_version: st?.version ?? null,
          state: skillState(st, l, l?.status === "running"), next_run_at: st?.enabled ? at(st.next_run_at) : null,
          last_run: l ? { id: l.id, status: l.status, started_at: at(l.started_at), finished_at: at(l.finished_at) } : null,
        }
      }),
    }
  },
})

defineCapability({
  name: "workforce.skills.configure",
  title: "Turn a specialist skill on or off",
  description: "A manager or owner enables or disables one specialist skill for this business and sets its parameters (validated against the skill's schema). Pass if_version (settings_version from workforce.skills.list) when changing an existing setting. Disabling resolves the skill's open alerts; history is kept.",
  ...R, action: "write", scope: "memory:write", minRole: "manager", humanOnly: true,
  mcpExempt: "Which specialist skills run, and how, is the merchant's decision in the Sedra app; assistants read them with workforce.skills.list.",
  input: z.object({ skill_key: SkillKey, enabled: z.boolean().optional(), params: z.record(z.string(), z.any()).optional(), if_version: z.number().int().min(1).optional() }).strict(),
  preview: async (_ctx, i) => ({ will: "configure", skill_key: i.skill_key, enabled: i.enabled ?? null }),
  handler: async (ctx, i) => {
    const c = ctx.container
    skills()
    const skill = getSkill(i.skill_key)
    if (!skill) throw new FouladError("not_found", "Unknown skill", { reason: "unknown_skill" })
    const s = c.resolve(WORKFORCE_MODULE)
    const cur = await settingOf(c, ctx.tenantId!, skill.key)
    if (cur && i.if_version !== undefined && i.if_version !== cur.version) throw new FouladError("conflict", "The skill settings changed since you read them", { reason: "version_conflict", current_version: cur.version })
    const params = resolveParams(skill, cur?.params, i.params)
    const enabled = i.enabled ?? !!cur?.enabled
    const t = await tenantInfo(c, ctx.tenantId!)
    const now = await dbNow(c)
    const next = enabled ? ("every_minutes" in skill.schedule ? now : nextSlot(skill, params, t?.timezone ?? "Asia/Bahrain", now)) : null
    let row: any
    if (!cur) {
      try {
        row = await s.createWorkforceSkillSettings({ tenant_id: ctx.tenantId, skill_key: skill.key, enabled, params, version: 1, next_run_at: next, updated_by: ctx.actor.id })
      } catch {
        throw new FouladError("conflict", "The skill settings changed since you read them", { reason: "version_conflict" })
      }
    } else {
      const { rows } = await pg(c).raw(`update foulad_workforce_skill set enabled = ?, params = ?::jsonb, next_run_at = ?, version = version + 1, updated_by = ?, updated_at = now()
        where id = ? and version = ? returning *`, [enabled, JSON.stringify(params), next ? next.toISOString() : null, ctx.actor.id, cur.id, cur.version])
      if (!rows[0]) throw new FouladError("conflict", "The skill settings changed since you read them", { reason: "version_conflict" })
      row = rows[0]
    }
    let resolved = 0
    if (!enabled && cur?.enabled) {
      const { rows } = await pg(c).raw(`update foulad_workforce_episode set state = 'resolved', resolved_at = now(), resolution = 'skill_disabled', updated_at = now() where tenant_id = ? and skill_key = ? and state = 'open' and deleted_at is null returning id`, [ctx.tenantId, skill.key])
      resolved = rows.length
    }
    try {
      await c.resolve(BUSINESS_MEMORY_MODULE).createBusinessActivities({
        tenant_id: ctx.tenantId, entity_type: "settings", entity_id: row.id, action: "workforce_skill_configured", summary: `${skill.title.en}: ${enabled ? "on" : "off"}`,
        details: { specialist: skill.specialist, skill_key: skill.key, before: cur ? { enabled: !!cur.enabled, params: resolveParams(skill, cur.params) } : null, after: { enabled, params }, title: skill.title },
        actor_type: "person", actor_id: ctx.actor.id, actor_label: null, channel: ctx.channel, request_id: ctx.requestId,
      })
    } catch { /* the pipeline audit row is the authoritative record */ }
    return { skill_key: skill.key, specialist: skill.specialist, enabled, params, settings_version: row.version, next_run_at: at(row.next_run_at), alerts_resolved: resolved }
  },
})

defineCapability({
  name: "workforce.skills.run",
  title: "Run a specialist skill now",
  description: "A manager or owner runs one skill now. mode dry_run evaluates and reports what the skill would do (alerts it would open, resolve or escalate, notifications and tasks) and changes nothing; it works before the skill is enabled. mode execute (enabled skills only) acts exactly as a scheduled run. Returns the recorded run.",
  ...R, action: "write", scope: "memory:write", minRole: "manager", humanOnly: true,
  mcpExempt: "Starting a specialist's run is a manager's or owner's act in the Sedra app; assistants read the results with workforce.runs.list.",
  input: z.object({ skill_key: SkillKey, mode: z.enum(["dry_run", "execute"]).default("execute") }).strict(),
  preview: async (_ctx, i) => ({ will: i.mode, skill_key: i.skill_key }),
  handler: async (ctx, i) => {
    skills()
    if (!getSkill(i.skill_key)) throw new FouladError("not_found", "Unknown skill", { reason: "unknown_skill" })
    if (i.mode === "execute" && !(await settingOf(ctx.container, ctx.tenantId!, i.skill_key))?.enabled) throw new FouladError("conflict", "Enable the skill first (or use mode dry_run)", { reason: "skill_disabled" })
    const run = await runNow(ctx.container, ctx.tenantId!, i.skill_key, { dryRun: i.mode === "dry_run", requestKey: ctx.idempotencyKey ?? ctx.requestId, requestedBy: ctx.actor.id })
    return { run: runView(run) }
  },
})

defineCapability({
  name: "workforce.runs.list",
  returnsUntrustedContent: true,
  title: "Specialist run history",
  description: "The auditable history of the specialists' runs, newest first: trigger, status, timestamps, what was decided, every action (with the audit id of each capability call, notifications and tasks), counts and token usage (deterministic runs use none). Dry runs are marked dry_run and change nothing. Page with before (the last item's id).",
  ...READ,
  input: z.object({
    specialist: Specialist.optional(), skill_key: SkillKey.optional(), status: z.enum(["queued", "running", "succeeded", "failed", "skipped"]).optional(),
    include_dry_runs: z.boolean().default(true), before: z.string().max(64).optional(), limit: z.number().int().min(1).max(100).default(20),
  }).strict(),
  handler: async (ctx, i) => {
    const b: any[] = [ctx.tenantId]
    let where = "tenant_id = ? and deleted_at is null"
    if (i.specialist) { where += " and specialist = ?"; b.push(i.specialist) }
    if (i.skill_key) { where += " and skill_key = ?"; b.push(i.skill_key) }
    if (i.status) { where += " and status = ?"; b.push(i.status) }
    if (!i.include_dry_runs) where += " and dry_run = false"
    if (i.before) { where += " and (created_at, id) < (select created_at, id from foulad_workforce_run where id = ? and tenant_id = ?)"; b.push(i.before, ctx.tenantId) }
    const { rows } = await pg(ctx.container).raw(`select * from foulad_workforce_run where ${where} order by created_at desc, id desc limit ?`, [...b, i.limit + 1])
    return { runs: rows.slice(0, i.limit).map(runView), has_more: rows.length > i.limit, next_before: rows.length > i.limit ? rows[i.limit - 1].id : null }
  },
})

defineCapability({
  name: "workforce.specialists.status",
  title: "What each specialist is doing",
  description: "Per specialist (role key, with the merchant's name for it): its responsibilities (skills and whether each is on), what it is doing now (runs in progress or queued, from real start times), what it finished recently, what needs a person (open alerts with their tasks, open tasks, approvals routed to it; the state is attention only for an open alert, an approval waiting for the person or a task blocked on the person's decision, never for ordinary or internally blocked tasks, and then activity.attention_reasons gives the stable reason codes, counts, bilingual wording and where to act) and measured outcomes for the period (alerts raised and resolved, median time to resolve, escalations, tasks created and completed, runs, notifications, AI usage). Nothing is simulated: idle means no run is in progress.",
  ...READ,
  input: z.object({ specialist: Specialist.optional(), period_days: z.number().int().min(1).max(90).default(7) }).strict(),
  handler: async (ctx, i) => {
    const c = ctx.container
    const t = ctx.tenantId!
    const q = async (sql: string, b: any[]) => (await pg(c).raw(sql, b)).rows as any[]
    const keys = i.specialist ? [i.specialist] : (SPECIALIST_KEYS as string[])
    const since = `now() - (? * interval '1 day')`
    // A test business's approvals are for QA actors only (qa-visibility.ts): hide pending approvals and approval alerts from everyone else.
    const hideApprovals = await testActivityHiddenFrom(c, ctx.actor, t)
    const [settings, office, running, recent, open, outcomes, runs, approvals, tasks] = await Promise.all([
      c.resolve(WORKFORCE_MODULE).listWorkforceSkillSettings({ tenant_id: t }, { take: 100 }),
      officeSettingsOf(c, t).then((r) => r.office, () => null),
      q(`select id, skill_key, specialist, status, trigger_type, started_at, created_at, next_attempt_at from foulad_workforce_run where tenant_id = ? and status in ('running', 'queued') and deleted_at is null order by created_at`, [t]),
      q(`select * from (select id, skill_key, specialist, status, trigger_type, started_at, finished_at, outcome, dry_run, row_number() over (partition by specialist order by finished_at desc) rn
          from foulad_workforce_run where tenant_id = ? and status in ('succeeded', 'failed') and dry_run = false and deleted_at is null and finished_at > ${since}) x where rn <= 5`, [t, i.period_days]),
      q(`select id, skill_key, specialist, subject_key, subject_type, subject_id, severity, opened_at, escalation_level, task_id, data->>'label' as label, links from foulad_workforce_episode where tenant_id = ? and state = 'open' and deleted_at is null order by opened_at desc limit 500`, [t]),
      q(`select specialist, count(*)::int as raised, count(*) filter (where state = 'resolved')::int as resolved, count(*) filter (where escalation_level > 0)::int as escalated,
          count(task_id)::int as tasks_created, percentile_cont(0.5) within group (order by extract(epoch from (resolved_at - opened_at)) / 60) filter (where state = 'resolved' and resolution = 'cleared') as median_minutes
          from foulad_workforce_episode where tenant_id = ? and deleted_at is null and opened_at > ${since} group by specialist`, [t, i.period_days]),
      q(`select specialist, count(*) filter (where status = 'succeeded')::int as succeeded, count(*) filter (where status = 'failed')::int as failed,
          coalesce(sum((outcome->>'notifications')::int), 0)::int as notifications, count(*) filter (where usage->>'mode' = 'ai')::int as ai_runs,
          coalesce(sum((usage->>'input_tokens')::int), 0)::int as input_tokens, coalesce(sum((usage->>'output_tokens')::int), 0)::int as output_tokens, coalesce(sum((usage->>'cost_usd_e4')::int), 0)::int as cost_usd_e4
          from foulad_workforce_run where tenant_id = ? and dry_run = false and deleted_at is null and created_at > ${since} group by specialist`, [t, i.period_days]),
      hideApprovals ? Promise.resolve([] as any[]) : c.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ tenant_id: t, status: "pending" }, { take: 200, select: ["id", "capability"] }).catch(() => []),
      c.resolve(BUSINESS_MEMORY_MODULE).listBusinessAssignments({ tenant_id: t, source_actor_id: keys.map((k) => `sedra_workforce:${t}:${k}`) }, { take: 2000, select: ["id", "status", "refs", "source_actor_id", "completed_at", "created_at"] }).catch(() => []),
    ])
    const periodStart = Date.now() - i.period_days * 864e5
    return {
      period_days: i.period_days, as_of: new Date().toISOString(),
      specialists: SPECIALIST_DEFAULTS.filter((d) => keys.includes(d.key)).map((d) => {
        const id = identityOf(t, d, office)
        const mine = skills().filter((s) => s.specialist === d.key)
        const run = running.filter((r) => r.specialist === d.key)
        const working = run.filter((r) => r.status === "running")
        const eps = open.filter((e) => e.specialist === d.key && !(hideApprovals && e.subject_type === "approval"))
        const o = outcomes.find((x) => x.specialist === d.key)
        const rr = runs.find((x) => x.specialist === d.key)
        const myTasks = tasks.filter((x: any) => x.source_actor_id === `sedra_workforce:${t}:${d.key}`)
        const nextRuns = settings.filter((s: any) => s.enabled && mine.some((m) => m.key === s.skill_key) && s.next_run_at).map((s: any) => +new Date(s.next_run_at))
        const done = recent.filter((r) => r.specialist === d.key).sort((a, b) => +new Date(b.finished_at) - +new Date(a.finished_at))
        const pendingApprovals = approvals.filter((a: any) => specialistForCapability(a.capability) === d.key).length
        const openTasks = myTasks.filter((x: any) => ["todo", "in_progress", "blocked"].includes(x.status)).length
        // Only a task blocked on a decision of the person raises the hand; ordinary and internally blocked tasks do not.
        const userTasks = myTasks.filter(isBlockedOnUser).length
        const state = working.length ? "working" : run.length ? "queued" : eps.length || pendingApprovals || userTasks ? "attention" : "idle"
        const attentionReasons = attentionReasonsOf(state, { alerts: eps.length, approvals: pendingApprovals, tasks: userTasks })
        return {
          key: d.key, sender_role: d.key, specialist_id: id.specialist_id, name: id.name, role: d.role, availability: id.availability,
          responsibilities: mine.map((s) => ({ skill_key: s.key, title: s.title, enabled: !!settings.find((x: any) => x.skill_key === s.key && x.enabled) })),
          activity: {
            state, since: working.length ? at(working[0].started_at) : null,
            in_progress: working.map((r) => ({ run_id: r.id, skill_key: r.skill_key, trigger: r.trigger_type, started_at: at(r.started_at) })),
            queued: run.filter((r) => r.status === "queued").map((r) => ({ run_id: r.id, skill_key: r.skill_key, next_attempt_at: at(r.next_attempt_at) })),
            next_run_at: nextRuns.length ? new Date(Math.min(...nextRuns)).toISOString() : null,
            attention_reasons: attentionReasons,
            last_finished: done[0] ? { run_id: done[0].id, skill_key: done[0].skill_key, status: done[0].status, finished_at: at(done[0].finished_at) } : null,
          },
          completed: done.map((r) => ({ run_id: r.id, skill_key: r.skill_key, status: r.status, trigger: r.trigger_type, started_at: at(r.started_at), finished_at: at(r.finished_at), outcome: r.outcome })),
          needs_attention: {
            open_alerts: eps.slice(0, 50).map((e) => ({ episode_id: e.id, skill_key: e.skill_key, subject_key: e.subject_key, subject: { type: e.subject_type, id: e.subject_id, label: e.label ?? null }, severity: e.severity, opened_at: at(e.opened_at), escalation_level: e.escalation_level, task_id: e.task_id ?? null, linked_specialists: (e.links ?? []).map((l: any) => l.specialist) })),
            open_alerts_count: eps.length, open_tasks: openTasks, tasks_needing_you: userTasks, pending_approvals: pendingApprovals,
          },
          outcomes: {
            alerts_raised: o?.raised ?? 0, alerts_resolved: o?.resolved ?? 0, escalations: o?.escalated ?? 0,
            median_minutes_to_resolve: o?.median_minutes != null ? Math.round(Number(o.median_minutes)) : null,
            tasks_created: o?.tasks_created ?? 0, tasks_completed: myTasks.filter((x: any) => x.status === "done" && x.completed_at && +new Date(x.completed_at) >= periodStart).length,
            runs_succeeded: rr?.succeeded ?? 0, runs_failed: rr?.failed ?? 0, notifications_sent: rr?.notifications ?? 0,
            ai: { runs: rr?.ai_runs ?? 0, input_tokens: rr?.input_tokens ?? 0, output_tokens: rr?.output_tokens ?? 0, cost_usd: ((rr?.cost_usd_e4 ?? 0) / 10000).toFixed(4) },
          },
        }
      }),
    }
  },
})

defineCapability({
  name: "workforce.performance.get",
  returnsUntrustedContent: true,
  title: "How each specialist performed",
  description: "Per specialist (role key, with the merchant's name for it): measures over the last period_days (1 to 365, default 30) and for the period before it of the same length, with the change between them. Runs (total, succeeded, failed, success rate, average duration), alerts (raised, resolved, resolution rate, escalated, median minutes to resolve), tasks (created, completed) and AI runs with cost. Real runs only (dry runs are excluded); a rate is null when there is nothing to divide by. Read-only, from the engine's own records.",
  ...READ,
  input: z.object({ specialist: Specialist.optional(), period_days: z.number().int().min(1).max(365).default(30) }).strict(),
  handler: async (ctx, i) => {
    const c = ctx.container
    const t = ctx.tenantId!
    const keys = i.specialist ? [i.specialist] : (SPECIALIST_KEYS as string[])
    const now = new Date()
    const curFrom = new Date(now.getTime() - i.period_days * 864e5)
    const prevFrom = new Date(curFrom.getTime() - i.period_days * 864e5)
    const tasks = await c.resolve(BUSINESS_MEMORY_MODULE).listBusinessAssignments({ tenant_id: t, source_actor_id: keys.map((k) => `sedra_workforce:${t}:${k}`) }, { take: 5000, select: ["id", "source_actor_id", "completed_at", "created_at", "status"] }).catch(() => [])
    const stats = (from: Date, to: Date) => {
      const m = new Map<string, { created: number; completed: number }>()
      for (const x of tasks as any[]) {
        const k = String(x.source_actor_id).split(":").pop() as string
        const e = m.get(k) ?? { created: 0, completed: 0 }
        if (+new Date(x.created_at) >= +from && +new Date(x.created_at) < +to) e.created++
        if (x.status === "done" && x.completed_at && +new Date(x.completed_at) >= +from && +new Date(x.completed_at) < +to) e.completed++
        m.set(k, e)
      }
      return m
    }
    const [cur, prev, office] = await Promise.all([
      performanceBetween(c, t, curFrom, now, stats(curFrom, now)),
      performanceBetween(c, t, prevFrom, curFrom, stats(prevFrom, curFrom)),
      officeSettingsOf(c, t).then((r) => r.office, () => null),
    ])
    return {
      period_days: i.period_days, from: curFrom.toISOString(), to: now.toISOString(), previous_from: prevFrom.toISOString(),
      specialists: SPECIALIST_DEFAULTS.filter((d) => keys.includes(d.key)).map((d) => {
        const id = identityOf(t, d, office)
        const a = cur.get(d.key) ?? emptyPerf(), b = prev.get(d.key) ?? emptyPerf()
        const targets = targetsOf(office)[d.key] ?? null
        return { key: d.key, sender_role: d.key, specialist_id: id.specialist_id, name: id.name, role: d.role, current: a, previous: b, change: trendOf(a, b), targets, vs_target: evaluateTargets(targets, a) }
      }),
    }
  },
})

defineCapability({
  name: "workforce.performance.targets.set",
  title: "Set what you expect of a specialist",
  description: "A manager or owner sets or clears performance targets for a specialist: success_rate_min and resolution_rate_min (0 to 1), tasks_completed_min (per period) and ai_cost_usd_max (decimal string). Pass null for a specialist or a target to clear it. workforce.performance.get then reports each target as met or not, or unknown while there is no data. Targets are guidance for the merchant; they never change what a specialist is allowed to do.",
  ...R, action: "write", scope: "memory:write", minRole: "manager", humanOnly: true,
  mcpExempt: "Targets are the merchant's own management decision in the Sedra app; assistants read them with workforce.performance.get.",
  input: z.object({
    specialists: z.partialRecord(Specialist, z.object({
      success_rate_min: z.number().min(0).max(1).nullable().optional(),
      resolution_rate_min: z.number().min(0).max(1).nullable().optional(),
      tasks_completed_min: z.number().int().min(0).max(100000).nullable().optional(),
      ai_cost_usd_max: z.string().regex(/^\d{1,7}(\.\d{1,4})?$/, "Use a decimal such as 25.00").nullable().optional(),
    }).strict().nullable()),
  }).strict(),
  preview: async (_ctx, i) => ({ will: "set_performance_targets", specialists: Object.keys(i.specialists) }),
  handler: async (ctx, i) => {
    const c = ctx.container
    const t = ctx.tenantId!
    const { row, office } = await officeSettingsOf(c, t)
    const next: Record<string, PerfTargets> = { ...targetsOf(office) }
    for (const [k, v] of Object.entries(i.specialists)) {
      if (v === null) { delete next[k]; continue }
      const cur: any = { ...(next[k] ?? {}) }
      for (const [f, val] of Object.entries(v as Record<string, unknown>)) { if (val === null) delete cur[f]; else if (val !== undefined) cur[f] = val }
      if (Object.keys(cur).length) next[k] = cur; else delete next[k]
    }
    const pgc = pg(c)
    if (row) {
      await pgc.raw(`update "foulad_business_workspace_settings" set office = jsonb_set(coalesce(office, '{}'::jsonb), '{performance_targets}', ?::jsonb, true), updated_by = ?, updated_at = now() where id = ? and tenant_id = ? and deleted_at is null`, [JSON.stringify(next), ctx.actor.id, row.id, t])
    } else {
      await pgc.raw(`insert into "foulad_business_workspace_settings" (id, tenant_id, office, updated_by) values (?, ?, ?::jsonb, ?) on conflict (tenant_id) where deleted_at is null do update set office = jsonb_set(coalesce("foulad_business_workspace_settings".office, '{}'::jsonb), '{performance_targets}', excluded.office->'performance_targets', true), updated_by = excluded.updated_by, updated_at = now()`, [generateEntityId(undefined, "bws"), t, JSON.stringify({ performance_targets: next }), ctx.actor.id])
    }
    try {
      await c.resolve(BUSINESS_MEMORY_MODULE).createBusinessActivities({
        tenant_id: t, entity_type: "settings", entity_id: row?.id ?? t, action: "workforce_targets_set", summary: "Specialist targets updated",
        details: { specialists: Object.keys(i.specialists) }, actor_type: "person", actor_id: ctx.actor.id, actor_label: null, channel: ctx.channel, request_id: ctx.requestId,
      })
    } catch { /* the pipeline audit row is the authoritative record */ }
    return { targets: next }
  },
})

const ActionId = z.string().min(8).max(60)

defineCapability({
  name: "workforce.actions.get",
  returnsUntrustedContent: true,
  title: "State of prepared actions",
  description: "The authoritative state of actions a specialist prepared (ids come with the notification): prepared, executing, awaiting_approval, executed, failed, declined or expired, with who ran it and when, the approval id when one is needed, the result or the failure reason and when it expires. Reconciles expiry and the outcome of an approval before answering. The apps call it when a notification opens, so a completed action stays completed on every device.",
  ...READ,
  input: z.object({ ids: z.array(ActionId).min(1).max(30) }).strict(),
  handler: async (ctx, i) => {
    const { reconcile, actionView } = require("../workforce/actions")
    const rows = await reconcile(ctx.container, ctx.tenantId!, [...new Set(i.ids as string[])])
    return { actions: rows.map(actionView), unknown_ids: (i.ids as string[]).filter((id) => !rows.some((r: any) => r.id === id)) }
  },
})

defineCapability({
  name: "workforce.actions.run",
  title: "Run a prepared action",
  description: "A person runs an action a specialist prepared, with one confirmation. Core runs the stored capability and input exactly as prepared, as that person, through the normal path: their role and scopes apply, and an action that needs approval becomes the usual approval request (status awaiting_approval with approval_id) decided in Approvals. Safe to repeat from any device: an action that already ran returns its original outcome (already_executed true) and one that is waiting returns its approval; a second run at the same moment answers 409 action_in_progress, an expired one 409 action_expired, a declined one 409 action_declined. A failure leaves it retryable until it expires. Actions that carry text for a customer or a task list that text as editable; pass edits {field: text} to send the person's own wording (only those fields, within their lengths: 400 invalid_input with reason edit_not_allowed, edit_too_long, edit_too_short or edit_invalid otherwise).",
  ...R, action: "write", scope: "memory:write", minRole: "manager", humanOnly: true,
  mcpExempt: "Running a prepared action is a person's decision in the Sedra app; assistants read the state with workforce.actions.get and can only propose the same capability themselves.",
  input: z.object({ action_id: ActionId, edits: z.record(z.string().min(1).max(40), z.string().max(4000)).optional().describe("Optional rewritten text for the fields the action lists as editable (for example the message of a customer reminder). Other fields cannot be changed.") }).strict(),
  preview: async (ctx, i) => {
    const { reconcile, actionView } = require("../workforce/actions")
    const [r] = await reconcile(ctx.container, ctx.tenantId!, [i.action_id])
    return r ? { will_run: r.capability, preview: r.preview, requires_approval: !!r.requires_approval, state: actionView(r).state } : { will_run: null }
  },
  handler: async (ctx, i) => {
    const { executeAction } = require("../workforce/actions")
    const { invoke } = require("../pipeline")
    return executeAction(ctx.container, ctx.actor, ctx.tenantId!, i.action_id, (req: any) => invoke(ctx.container, ctx.actor, req, { channel: ctx.channel }), new Date(), i.edits)
  },
})
