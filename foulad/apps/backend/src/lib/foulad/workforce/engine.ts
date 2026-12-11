import crypto from "crypto"
import { ContainerRegistrationKeys, Modules, generateEntityId } from "@medusajs/framework/utils"
import { WORKFORCE_MODULE } from "../../../modules/workforce"
import { TENANT_MODULE } from "../../../modules/tenant"
import { BUSINESS_MEMORY_MODULE } from "../../../modules/business-memory"
import type { Actor, Scope } from "../authz"
import { FouladError } from "../errors"
import { featureEnabled } from "../feature-flags"
import { getCapability } from "../registry"
import { isTestBusiness } from "../test-business"
import { addDays, isValidTimeZone, localDate, zonedToUtc } from "../booking/time"
import { SPECIALIST_DEFAULTS } from "../specialist-identity"
import { resolveParams } from "./params"
import type { Breach, L10n, Notice, Params, Recipients, SkillDef } from "./types"

/**
 * The Living Workforce engine (one engine for every specialist; docs: foulad/docs/living-workforce-engine.md).
 *
 * Server-side only (job + subscriber); nothing depends on a device or on the app being open.
 * - Triggers: schedules and deadlines (`foulad_workforce_skill.next_run_at`, claimed with FOR UPDATE SKIP LOCKED),
 *   Medusa / Sedra events (subscribers/living-workforce.ts, coalesced per business and skill), manual runs.
 * - Runs: one row per execution, unique per (business, skill, dedupe_key): a trigger runs at most once whichever worker
 *   sees it. queued -> running (leased) -> succeeded | failed | skipped. Errors retry with backoff up to max_attempts;
 *   a run whose worker died (expired lease) is re-queued or failed by the next tick.
 * - Monitors: threshold-crossing episodes, one open episode per (business, subject_key) across specialists. An episode
 *   fires once when it opens (notification claim), escalates at most once per level, and resolves when the condition
 *   clears (re-armed for the next crossing). Another skill meeting an open subject links to it instead of re-alerting.
 * - Actions call existing capabilities through the normal pipeline as the specialist's system actor (least privilege:
 *   only the skill's declared capabilities and their scopes, role operator, no people permissions). Sensitive
 *   capabilities become approval requests in the pipeline; skills never declare them.
 * - Budgets: per-business daily notification budget; bounded work per tick; event runs coalesced.
 * - Token accounting on every run: deterministic runs record zero; an optional AI step goes through native-ai
 *   (eligibility, reservation, settlement) and falls back to the deterministic result.
 */
export const ENGINE = {
  LEASE_MS: 5 * 60_000,
  BACKOFF_MS: [60_000, 5 * 60_000, 15 * 60_000],
  MAX_ATTEMPTS: 3,
  DUE_LIMIT: 100,
  RETRY_LIMIT: 100,
  EVENT_COALESCE_MS: 30_000,
  /** Per business, rolling 24 hours, across all specialists (owner rule: no notification floods). */
  NOTIFICATIONS_PER_DAY: 40,
  /** A first run on a business with a backlog opens it all at once, with one grouped notification. */
  MAX_OPEN_PER_RUN: 1000,
  MAX_TASKS_PER_RUN: 10,
}

/* ------------------------------------------------------------------ registry */

const registry = new Map<string, SkillDef>()
export function defineSkill(s: SkillDef) {
  if (registry.has(s.key)) throw new Error(`Duplicate skill ${s.key}`)
  if (s.kind === "monitor" && (!s.evaluate || !s.notice)) throw new Error(`Monitor ${s.key} needs evaluate and notice`)
  if (s.kind === "scheduled" && !s.run) throw new Error(`Scheduled skill ${s.key} needs run`)
  if ("daily_at_param" in s.schedule && s.params[s.schedule.daily_at_param]?.type !== "time_of_day") throw new Error(`Skill ${s.key}: daily_at_param must be a time_of_day parameter`)
  registry.set(s.key, s)
  return s
}
export const getSkill = (key: string) => registry.get(key)
export const listSkills = () => [...registry.values()]

/**
 * Checked once the capability registry is loaded: every declared capability exists, is tenant-scoped, and is neither
 * sensitive, people-only, nor a money action (skills prepare those for people; they never perform them).
 */
export function assertLeastPrivilege(s: SkillDef) {
  for (const name of s.capabilities) {
    const cap = getCapability(name)
    if (!cap) throw new Error(`Skill ${s.key}: unknown capability ${name}`)
    if (!cap.tenantScoped || cap.platformOnly || cap.humanOnly) throw new Error(`Skill ${s.key}: ${name} is not callable by a specialist`)
    if (cap.action === "sensitive" || cap.humanApproval || cap.apiClientApproval) throw new Error(`Skill ${s.key}: ${name} is a sensitive action; propose it to a person instead`)
  }
}

/* ------------------------------------------------------------------ helpers */

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const svc = (c: any) => c.resolve(WORKFORCE_MODULE)
const rows = async (c: any, sql: string, b: any[] = []) => (await pg(c).raw(sql, b)).rows as any[]
const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v))
export const dbNow = async (c: any) => new Date((await rows(c, "select now() as n"))[0].n)
const workerId = () => `wf_${process.pid}_${crypto.randomBytes(4).toString("hex")}`

export const workforceEnabled = (env: NodeJS.ProcessEnv = process.env) => featureEnabled("living_workforce", env)

/**
 * The specialist's system actor for one business: only the scopes of the skill's declared capabilities, role
 * operator, no platform powers, no people permissions (hasPermission is false for machines). Its id carries the
 * business, so the pipeline's per-actor rate limits are per business and specialist.
 */
/**
 * The business role a specialist's system actor holds: operator, or the highest role that the skill's declared READ
 * capabilities require (for example the accounting reads need manager). The role never widens what the skill may
 * call: it can call only the capabilities it declares, none of them sensitive, and its scopes come from those.
 */
export function specialistRole(skill: SkillDef): "operator" | "manager" | "owner" {
  const rank: Record<string, number> = { viewer: 0, operator: 1, manager: 2, owner: 3 }
  let role = "operator"
  for (const n of skill.capabilities) {
    const cap = getCapability(n)
    if (cap?.action === "read" && rank[cap.minRole] > rank[role]) role = cap.minRole
  }
  return (role === "owner" ? "manager" : role) as "operator" | "manager"
}

export function specialistActor(tenantId: string, skill: SkillDef): Actor {
  const scopes = [...new Set(skill.capabilities.map((n) => getCapability(n)?.scope).filter(Boolean))] as Scope[]
  const role = SPECIALIST_DEFAULTS.find((d) => d.key === skill.specialist)!.role.en
  return { type: "system", id: `sedra_workforce:${tenantId}:${skill.specialist}`, name: `Sedra workforce: ${role}`, scopes, platformAdmin: false, memberships: { [tenantId]: specialistRole(skill) } }
}

export type TenantInfo = { id: string; name: string; status: string; timezone: string; default_locale: "en" | "ar"; currency: string; is_test: boolean; created_at?: string | null }
export async function tenantInfo(c: any, id: string): Promise<TenantInfo | null> {
  try {
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(id)
    return { id: t.id, name: t.name, status: t.status, timezone: isValidTimeZone(t.timezone) ? t.timezone : "Asia/Bahrain", default_locale: t.default_locale === "ar" ? "ar" : "en", currency: t.default_currency_code ?? "bhd", is_test: isTestBusiness(t), created_at: t.created_at ? new Date(t.created_at).toISOString() : null }
  } catch { return null }
}

/** The next regular slot after `after`: every N minutes, or daily at the skill's time-of-day parameter in business time. */
export function nextSlot(skill: SkillDef, params: Params, timezone: string, after: Date): Date {
  if ("every_minutes" in skill.schedule) return new Date(after.getTime() + skill.schedule.every_minutes * 60_000)
  const hhmm = String(params[skill.schedule.daily_at_param] ?? "08:00")
  let day = localDate(after, timezone)
  for (let i = 0; i < 3; i++, day = addDays(day, 1)) {
    const t = zonedToUtc(day, hhmm, timezone)
    if (t > after) return t
  }
  return new Date(after.getTime() + 864e5)
}

export const backoffMs = (attempt: number) => ENGINE.BACKOFF_MS[Math.min(Math.max(attempt, 1), ENGINE.BACKOFF_MS.length) - 1]

/* ------------------------------------------------------------------ settings */

export async function settingOf(c: any, tenantId: string, skillKey: string) {
  const [s] = await svc(c).listWorkforceSkillSettings({ tenant_id: tenantId, skill_key: skillKey }, { take: 1 })
  return s ?? null
}

/* ------------------------------------------------------------------ runs */

export type Trigger = { type: "schedule" | "deadline" | "event" | "manual" | "retry"; ref?: string | null; dedupe: string }

/** Inserts a run unless one already exists for (business, skill, dedupe key). Returns the run and whether it is new. */
export async function enqueueRun(c: any, tenantId: string, skill: SkillDef, t: Trigger, o: { dryRun?: boolean; requestedBy?: string | null } = {}) {
  const id = generateEntityId(undefined, "wfrun")
  const ins = await rows(c, `insert into foulad_workforce_run (id, tenant_id, skill_key, skill_version, specialist, trigger_type, trigger_ref, dedupe_key, dry_run, status, attempts, max_attempts, requested_by, created_at, updated_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, now(), now())
    on conflict (tenant_id, skill_key, dedupe_key) where deleted_at is null do nothing returning *`,
  [id, tenantId, skill.key, skill.version, skill.specialist, t.type, t.ref ?? null, t.dedupe.slice(0, 200), !!o.dryRun, skill.max_attempts ?? ENGINE.MAX_ATTEMPTS, o.requestedBy ?? null])
  if (ins[0]) return { run: ins[0], created: true }
  const [run] = await rows(c, `select * from foulad_workforce_run where tenant_id = ? and skill_key = ? and dedupe_key = ? and deleted_at is null`, [tenantId, skill.key, t.dedupe.slice(0, 200)])
  return { run, created: false }
}

async function claimRun(c: any, runId: string, worker: string) {
  const [r] = await rows(c, `update foulad_workforce_run set status = 'running', attempts = attempts + 1, lease_owner = ?, lease_until = now() + (? * interval '1 millisecond'),
      started_at = coalesce(started_at, now()), updated_at = now()
    where id = ? and status = 'queued' and deleted_at is null and (next_attempt_at is null or next_attempt_at <= now()) returning *`, [worker, ENGINE.LEASE_MS, runId])
  return r ?? null
}

async function finishRun(c: any, run: any, worker: string, f: { status: "succeeded" | "failed" | "skipped" | "queued"; decision?: any; actions?: any; outcome?: any; usage?: any; error?: string | null; retryInMs?: number }) {
  const [r] = await rows(c, `update foulad_workforce_run set status = ?, finished_at = case when ? = 'queued' then null else now() end,
      duration_ms = case when ? = 'queued' then null else (extract(epoch from (now() - started_at)) * 1000)::int end,
      next_attempt_at = case when ? = 'queued' then now() + (? * interval '1 millisecond') else null end,
      decision = ?::jsonb, actions = ?::jsonb, outcome = ?::jsonb, usage = ?::jsonb, error = ?, lease_owner = null, lease_until = null, updated_at = now()
    where id = ? and lease_owner = ? returning *`,
  [f.status, f.status, f.status, f.status, f.retryInMs ?? 0, json(f.decision ?? null), json(f.actions ?? null), json(f.outcome ?? null), json(f.usage ?? null), f.error ?? null, run.id, worker])
  return r ?? null
}

/** Runs whose worker died: re-queued with backoff while attempts remain, otherwise failed. */
export async function recoverStale(c: any) {
  const requeued = await rows(c, `update foulad_workforce_run set status = 'queued', next_attempt_at = now(), lease_owner = null, lease_until = null, error = 'lease_expired', updated_at = now()
    where status = 'running' and lease_until < now() and attempts < max_attempts and deleted_at is null returning id`)
  const failed = await rows(c, `update foulad_workforce_run set status = 'failed', finished_at = now(), lease_owner = null, lease_until = null, error = 'lease_expired: attempts exhausted', updated_at = now()
    where status = 'running' and lease_until < now() and attempts >= max_attempts and deleted_at is null returning id, tenant_id, skill_key, specialist`)
  for (const f of failed) await activity(c, f.tenant_id, { action: "workforce_run_failed", entity_id: f.id, specialist: f.specialist, severity: "warning", summary: `A ${f.skill_key} run stopped and was not completed`, title: { en: "A specialist check could not finish", ar: "تعذّر إكمال فحص أحد المختصين" }, skill_key: f.skill_key, run_id: f.id })
  return { requeued: requeued.length, failed: failed.length }
}

/* ------------------------------------------------------------------ continuity log (Living Office feed) */

async function activity(c: any, tenantId: string, a: { action: string; entity_id: string; specialist: string; severity: string; summary: string; title: L10n; skill_key: string; run_id: string; refs?: any[] }) {
  try {
    await c.resolve(BUSINESS_MEMORY_MODULE).createBusinessActivities({
      tenant_id: tenantId, entity_type: "alert", entity_id: a.entity_id, action: a.action, summary: a.summary.slice(0, 300),
      details: { specialist: a.specialist, severity: a.severity, skill_key: a.skill_key, run_id: a.run_id, title: a.title, ...(a.refs ? { refs: a.refs } : {}) },
      actor_type: "system", actor_id: `sedra_workforce:${a.specialist}`, actor_label: "Sedra workforce", channel: "workflow", request_id: a.run_id,
    })
  } catch (e: any) {
    c.resolve("logger")?.warn?.(`[workforce] activity not recorded: ${e?.message ?? e}`)
  }
}

/* ------------------------------------------------------------------ people and notifications */

export async function recipientsOf(c: any, tenantId: string, to: Recipients): Promise<string[]> {
  const tm = c.resolve(TENANT_MODULE)
  const list = async (roles: string[]) => (await tm.listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: roles }, { take: 200 })).filter((m: any) => !m.vendor_id).map((m: any) => m.actor_id as string)
  if (to === "owners") {
    const owners = await list(["owner"])
    if (owners.length) return owners
  }
  return list(["manager", "owner"])
}

async function localesOf(c: any, userIds: string[], fallback: "en" | "ar") {
  const out = new Map<string, "en" | "ar">()
  try {
    const users = await c.resolve(Modules.USER).listUsers({ id: userIds }, { select: ["id", "metadata"], take: userIds.length })
    for (const u of users) out.set(u.id, String((u.metadata as any)?.sedra_profile?.locale ?? "").toLowerCase().startsWith("ar") ? "ar" : String((u.metadata as any)?.sedra_profile?.locale ?? "").toLowerCase().startsWith("en") ? "en" : fallback)
  } catch { /* default language */ }
  for (const id of userIds) if (!out.has(id)) out.set(id, fallback)
  return out
}

/* ------------------------------------------------------------------ execution */

export type RunCtx = ReturnType<typeof makeCtx>

function makeCtx(c: any, run: any, skill: SkillDef, tenant: TenantInfo, params: Params, now: Date, env: NodeJS.ProcessEnv) {
  const actor = specialistActor(tenant.id, skill)
  const actions: any[] = []
  const outcome = { opened: 0, resolved: 0, escalated: 0, linked: 0, notifications: 0, suppressed: 0, tasks_created: 0, tasks_closed: 0, recommendations: 0 }
  const usage: any = { mode: "deterministic", input_tokens: 0, output_tokens: 0, cost_usd_e4: 0, ai_run_id: null }
  let sentToday: number | null = null
  const ctx = {
    container: c, run: { id: run.id, dry_run: !!run.dry_run, trigger_type: run.trigger_type, trigger_ref: run.trigger_ref }, skill, tenant, params, now, env, actor, actions, outcome, usage,

    /** When each of this skill's open episodes opened (subject_key -> time): escalation clocks start there. */
    async openedAt(): Promise<Map<string, Date>> {
      return new Map([...(await ctx.openEpisodes()).entries()].map(([k, e]) => [k, new Date(e.opened_at)]))
    },
    /** This skill's open episodes by subject_key (opened_at, data as stored when it opened). */
    async openEpisodes(): Promise<Map<string, any>> {
      const open = await svc(c).listWorkforceEpisodes({ tenant_id: tenant.id, skill_key: skill.key, state: "open" }, { take: 5000, select: ["id", "subject_key", "opened_at", "data", "escalation_level"] })
      return new Map(open.map((e: any) => [e.subject_key as string, e]))
    },

    /** Calls a declared capability through the pipeline as the specialist; records the audit id. Throws on refusal. */
    async call(capability: string, input: Record<string, unknown>, o: { idempotencyKey?: string } = {}) {
      const r = await ctx.tryCall(capability, input, o)
      if (!r.ok) throw new FouladError("conflict", `${capability} refused: ${r.error?.code}`, { reason: "capability_refused", capability, error: r.error })
      return r.data
    },
    async tryCall(capability: string, input: Record<string, unknown>, o: { idempotencyKey?: string } = {}) {
      if (!skill.capabilities.includes(capability)) throw new Error(`Skill ${skill.key} did not declare ${capability}`)
      const cap = getCapability(capability)
      if (ctx.run.dry_run && cap && cap.action !== "read") {
        actions.push({ type: "capability", capability, status: "would_call" })
        return { ok: true, data: null, dry: true } as any
      }
      const { invoke } = require("../pipeline")
      const res = await invoke(c, actor, { capability, tenant: tenant.id, input, ...(o.idempotencyKey ? { idempotency_key: o.idempotencyKey } : {}) }, { channel: "workflow" })
      if (cap?.action !== "read" || !res.ok) actions.push({ type: "capability", capability, status: res.status, audit_id: res.meta?.audit_id ?? null, ...(res.approval_id ? { approval_id: res.approval_id } : {}), ...(res.ok ? {} : { error: res.error?.code }) })
      else actions.push({ type: "read", capability, audit_id: res.meta?.audit_id ?? null })
      return res
    },

    /** Notifies people as this specialist (inbox always, push per preference), in each person's language. */
    async notify(n: Notice, to: Recipients, data: Record<string, unknown> = {}) {
      if (ctx.run.dry_run) { actions.push({ type: "notification", status: "would_send", to, title: n.title.en }); return 0 }
      if (sentToday === null) sentToday = Number((await rows(c, `select coalesce(sum((outcome->>'notifications')::int), 0) as n from foulad_workforce_run where tenant_id = ? and dry_run = false and created_at > now() - interval '24 hours' and deleted_at is null`, [tenant.id]))[0]?.n ?? 0)
      if (sentToday + outcome.notifications >= ENGINE.NOTIFICATIONS_PER_DAY) {
        outcome.suppressed++
        actions.push({ type: "notification", status: "suppressed", reason: "daily_notification_budget", to })
        return 0
      }
      const ids = await recipientsOf(c, tenant.id, to)
      if (!ids.length) { actions.push({ type: "notification", status: "no_recipients", to }); return 0 }
      const langs = await localesOf(c, ids, tenant.default_locale)
      const { notifyUsers } = require("../push")
      // Prepared actions get a server-side record (shared lifecycle): their ids and state travel with the notification.
      const bound = n.data ? await require("./actions").bindPrepared(c, { tenant_id: tenant.id, skill_key: skill.key, specialist: skill.specialist, episode_ids: Array.isArray(data.episode_ids) ? (data.episode_ids as string[]) : undefined, now: ctx.now }, n.data as Record<string, any>) : undefined
      for (const lang of ["en", "ar"] as const) {
        const group = ids.filter((id) => langs.get(id) === lang)
        if (!group.length) continue
        await notifyUsers(c, group, {
          title: n.title[lang], body: n.body[lang], severity: n.severity, ...(n.requires_action !== undefined ? { requires_action: n.requires_action } : {}),
          data: {
            type: "workforce", tenant_id: tenant.id, specialist: skill.specialist, sender_role: skill.specialist, skill_key: skill.key, run_id: run.id,
            i18n: { title: n.title, body: n.body }, deep_link: `sedra://business/${tenant.id}/workforce/${skill.specialist}`, route: "business.workforce.specialist", ...(bound ?? n.data ?? {}), ...data,
          },
        })
      }
      outcome.notifications++
      actions.push({ type: "notification", status: "sent", to, recipients: ids.length, ...(data.kind ? { kind: data.kind } : {}), ...(data.episode_ids ? { episode_ids: data.episode_ids } : {}) })
      return ids.length
    },

    /**
     * Optional AI step (owner order: deterministic first, then on-device, then server AI only where it adds value).
     * Runs only when the skill's `ai_assist` parameter is on AND native AI admits this business (native-ai/control.ts:
     * kill switches, allow-list, per-business cap, platform ceiling), with a worst-case reservation before the call and
     * settlement from the provider's usage after it. Any denial or failure returns the deterministic fallback.
     */
    async ai(o: { purpose: "scheduled_review" | "recommendation"; system: string; input: string; max_output_tokens: number; output_schema?: Record<string, unknown> }, fallback: L10n): Promise<{ text: L10n; ai: boolean }> {
      if (!params.ai_assist) { usage.ai = { used: false, reason: "not_enabled" }; return { text: fallback, ai: false } }
      if (ctx.run.dry_run) { usage.ai = { used: false, reason: "dry_run" }; return { text: fallback, ai: false } }
      try {
        const { executeNative } = require("../native-ai/execute")
        const { providerOf, storeOf } = require("../native-ai/run-assignment")
        const out = await executeNative({ store: storeOf(c), provider: providerOf(c), tenant: { id: tenant.id, is_test_business: tenant.is_test, suspended: tenant.status === "suspended" }, env }, {
          purpose: o.purpose, route: "lightweight", effort: "low", system: o.system, tools: [], messages: [{ role: "user", text: o.input }], max_output_tokens: o.max_output_tokens,
          output_schema: o.output_schema, trigger: { type: "system", id: `workforce:${skill.key}` }, specialist: skill.specialist, request_id: run.id,
        })
        const r = out.run
        if (r) Object.assign(usage, { mode: "ai", ai_run_id: r.id, input_tokens: r.input_tokens ?? 0, output_tokens: r.output_tokens ?? 0, cost_usd_e4: r.actual_usd_e4 ?? 0, simulated: !!r.simulated })
        const s: any = out.status === "completed" ? out.result.structured : null
        if (s && typeof s.en === "string" && typeof s.ar === "string" && s.en.trim() && s.ar.trim()) { usage.ai = { used: true }; return { text: { en: s.en.slice(0, 300), ar: s.ar.slice(0, 300) }, ai: true } }
        usage.ai = { used: false, reason: out.reason ?? out.status }
      } catch (e: any) {
        usage.ai = { used: false, reason: `error: ${String(e?.message ?? e).slice(0, 100)}` }
      }
      return { text: fallback, ai: false }
    },
  }
  return ctx
}

/* ------------------------------------------------------------------ monitors */

async function runMonitor(ctx: RunCtx) {
  const c = ctx.container, s = ctx.skill, t = ctx.tenant
  const ev = await s.evaluate!(ctx)
  const open = await svc(c).listWorkforceEpisodes({ tenant_id: t.id, skill_key: s.key, state: "open" }, { take: 5000 })
  const openKeys = new Set(open.map((e: any) => e.subject_key))
  const breaches = new Map<string, Breach>(ev.breaches.map((b) => [b.subject_key, b]))
  const fresh = ev.breaches.filter((b) => !openKeys.has(b.subject_key))
  const clearing = open.filter((e: any) => !breaches.has(e.subject_key))
  const decision = { ...ev.decision, breaches: ev.breaches.length, open_before: open.length, would_open: fresh.length, would_resolve: clearing.length }
  if (ctx.run.dry_run) {
    const escal = open.filter((e: any) => breaches.has(e.subject_key) && dueLevel(breaches.get(e.subject_key)!, ctx.now) > (e.escalation_level ?? 0)).length
    ctx.actions.push({ type: "dry_run", would_open: fresh.slice(0, 20).map((b) => b.subject_key), would_resolve: clearing.slice(0, 20).map((e: any) => e.id), would_escalate: escal })
    return { decision: { ...decision, would_escalate: escal }, next_check_at: ev.next_check_at ?? null }
  }

  // 1. Open: one insert per new crossing; the partial unique index makes it exactly-once per subject across workers
  //    and specialists. A subject already open under another skill is linked, never re-alerted.
  const opened: any[] = []
  for (const b of fresh.slice(0, ENGINE.MAX_OPEN_PER_RUN)) {
    const [row] = await rows(c, `insert into foulad_workforce_episode (id, tenant_id, skill_key, specialist, subject_key, subject_type, subject_id, state, severity, opened_at, escalation_level, data, run_id, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, 'open', ?, now(), 0, ?::jsonb, ?, now(), now())
      on conflict (tenant_id, subject_key) where deleted_at is null and state = 'open' do nothing returning *`,
    [generateEntityId(undefined, "wfep"), t.id, s.key, s.specialist, b.subject_key, b.subject_type, b.subject_id, b.severity, json(b.data), ctx.run.id])
    if (row) { opened.push(row); continue }
    const [linked] = await rows(c, `update foulad_workforce_episode set links = coalesce(links, '[]'::jsonb) || ?::jsonb, updated_at = now()
      where tenant_id = ? and subject_key = ? and state = 'open' and deleted_at is null and skill_key <> ?
        and not coalesce(links, '[]'::jsonb) @> ?::jsonb returning id, skill_key, specialist`,
    [json([{ skill_key: s.key, specialist: s.specialist, at: ctx.now.toISOString() }]), t.id, b.subject_key, s.key, json([{ skill_key: s.key }])])
    if (linked) { ctx.outcome.linked++; ctx.actions.push({ type: "linked", episode_id: linked.id, owner_skill: linked.skill_key, owner_specialist: linked.specialist }) }
  }
  ctx.outcome.opened = opened.length

  // 2. Resolve what cleared (re-arms the subject for its next crossing).
  const resolved = clearing.length ? await rows(c, `update foulad_workforce_episode set state = 'resolved', resolved_at = now(), resolution = 'cleared', updated_at = now()
    where id = any(?) and state = 'open' and deleted_at is null returning *`, [clearing.map((e: any) => e.id)]) : []
  ctx.outcome.resolved = resolved.length

  // 3. Notify the opened episodes once (claim notified_at), grouped in one notification per run.
  const claimed = opened.length ? await rows(c, `update foulad_workforce_episode set notified_at = now(), updated_at = now() where id = any(?) and notified_at is null returning *`, [opened.map((e) => e.id)]) : []
  if (claimed.length) {
    const n = s.notice!(ctx, "opened", claimed)
    if (n) await ctx.notify(n, s.notify ?? "managers_and_owners", { kind: "opened", episode_ids: claimed.map((e: any) => e.id).slice(0, 50), subject_keys: claimed.map((e: any) => e.subject_key).slice(0, 50) })
    for (const e of claimed) await activity(c, t.id, { action: "workforce_alert_opened", entity_id: e.id, specialist: s.specialist, severity: e.severity, summary: `${s.title.en}: ${e.subject_type} ${String((e.data as any)?.label ?? e.subject_id)}`, title: s.title, skill_key: s.key, run_id: ctx.run.id, refs: [{ type: e.subject_type, id: e.subject_id }] })
  }

  // 4. Tasks for people (through memory.assignments.save; idempotent per episode).
  if (s.task) {
    for (const e of claimed.slice(0, ENGINE.MAX_TASKS_PER_RUN)) {
      const spec = s.task(ctx, e)
      if (!spec) continue
      const lang = t.default_locale
      const r: any = await ctx.tryCall("memory.assignments.save", {
        title: spec.title[lang].slice(0, 200), detail: `${spec.detail[lang]}\n\n${spec.detail[lang === "en" ? "ar" : "en"]}`.slice(0, 4000), executor: "person", assignee: { type: "role", id: "manager" },
        priority: spec.priority, ...(spec.due_at ? { due_at: spec.due_at.toISOString() } : {}), refs: [{ type: "workforce_episode", id: e.id }, { type: e.subject_type, id: String(e.subject_id).slice(0, 80) }],
      }, { idempotencyKey: `wf:${e.id}:task` })
      const taskId = r?.data?.assignment?.id
      if (r.ok && taskId) {
        await rows(c, `update foulad_workforce_episode set task_id = ?, updated_at = now() where id = ? and task_id is null`, [taskId, e.id])
        ctx.outcome.tasks_created++
      }
    }
  }

  // 4b. Recommendations for people (through memory.recommendations.propose; idempotent per episode). A person accepts or declines.
  if (s.recommend) {
    for (const e of claimed.slice(0, ENGINE.MAX_TASKS_PER_RUN)) {
      const spec = s.recommend(ctx, e)
      if (!spec) continue
      const lang = t.default_locale, other = lang === "en" ? "ar" : "en"
      const r: any = await ctx.tryCall("memory.recommendations.propose", {
        category: spec.category, title: spec.title[lang].slice(0, 160), body: `${spec.body[lang]}\n\n${spec.body[other]}`.slice(0, 3900),
        ...(spec.proposed_action ? { proposed_action: spec.proposed_action } : {}),
        evidence: spec.evidence.slice(0, 10).map((x) => ({ source: x.source.slice(0, 80), summary: x.summary.slice(0, 500), as_of: ctx.now.toISOString() })),
        expires_at: new Date(ctx.now.getTime() + 14 * 864e5).toISOString(),
      }, { idempotencyKey: `wf:${e.id}:rec` })
      if (r.ok) ctx.outcome.recommendations++
    }
  }

  // 5. Escalate open episodes whose deadline passed: each level at most once per episode (compare-and-set on level).
  const byGroup = new Map<string, { level: number; to: Recipients; eps: any[] }>()
  for (const e of open) {
    const b = breaches.get(e.subject_key)
    if (!b?.escalations?.length) continue
    const level = dueLevel(b, ctx.now)
    if (level <= (e.escalation_level ?? 0)) continue
    const [won] = await rows(c, `update foulad_workforce_episode set escalation_level = ?, escalated_at = now(), severity = case when severity = 'info' then 'warning' else severity end, updated_at = now()
      where id = ? and state = 'open' and escalation_level < ? returning *`, [level, e.id, level])
    if (!won) continue
    const to = b.escalations.find((x) => x.level === level)!.to
    const k = `${level}:${to}`
    byGroup.set(k, { level, to, eps: [...(byGroup.get(k)?.eps ?? []), won] })
  }
  for (const g of byGroup.values()) {
    ctx.outcome.escalated += g.eps.length
    const n = s.notice!(ctx, "escalated", g.eps, g.level)
    if (n) await ctx.notify(n, g.to, { kind: "escalated", level: g.level, episode_ids: g.eps.map((e) => e.id).slice(0, 50) })
    for (const e of g.eps) await activity(c, t.id, { action: "workforce_alert_escalated", entity_id: e.id, specialist: s.specialist, severity: "warning", summary: `Escalated (level ${g.level}): ${s.title.en}`, title: s.title, skill_key: s.key, run_id: ctx.run.id })
  }

  // 6. Resolution: close the tasks the workforce created (a person's own edits win), tell people when asked.
  for (const e of resolved) {
    await activity(c, t.id, { action: "workforce_alert_resolved", entity_id: e.id, specialist: s.specialist, severity: "info", summary: `Resolved: ${s.title.en}`, title: s.title, skill_key: s.key, run_id: ctx.run.id })
    if (!e.task_id) continue
    const [task] = await c.resolve(BUSINESS_MEMORY_MODULE).listBusinessAssignments({ id: e.task_id, tenant_id: t.id }, { take: 1 })
    if (!task || !["todo", "in_progress", "blocked"].includes(task.status) || task.source_actor_id !== ctx.actor.id) continue
    const r: any = await ctx.tryCall("memory.assignments.save", { id: task.id, if_version: task.version, status: "done", result_note: "Resolved: the condition cleared. / تمت المعالجة: زال السبب." }, { idempotencyKey: `wf:${e.id}:task:done` })
    if (r.ok) ctx.outcome.tasks_closed++
  }
  if (resolved.length && !ctx.run.dry_run) await require("./actions").closeForEpisodes(c, t.id, resolved.map((e: any) => e.id)).catch(() => 0)
  const rn = resolved.length ? s.notice!(ctx, "resolved", resolved) : null
  if (rn) await ctx.notify(rn, s.notify ?? "managers_and_owners", { kind: "resolved", episode_ids: resolved.map((e: any) => e.id).slice(0, 50) })

  return { decision, next_check_at: ev.next_check_at ?? null }
}

/** The highest escalation level whose time has come. */
export function dueLevel(b: Breach, now: Date) {
  let lvl = 0
  for (const e of b.escalations ?? []) if (e.at <= now) lvl = Math.max(lvl, e.level)
  return lvl
}

/**
 * Executes one queued run: claim (lease) -> gates -> skill -> finish. Errors retry with backoff while attempts
 * remain (episodes, notification claims and idempotency keys make a retry safe); then the run fails, visibly.
 */
export async function executeRun(c: any, runId: string, o: { env?: NodeJS.ProcessEnv; worker?: string } = {}) {
  const env = o.env ?? process.env
  const worker = o.worker ?? workerId()
  const run = await claimRun(c, runId, worker)
  if (!run) return null
  const skill = getSkill(run.skill_key)
  const skip = (why: string) => finishRun(c, run, worker, { status: "skipped", decision: { skipped: why }, usage: { mode: "deterministic", input_tokens: 0, output_tokens: 0, cost_usd_e4: 0 } })
  if (!skill) return skip("unknown_skill")
  if (!workforceEnabled(env)) return skip("living_workforce_disabled")
  const setting = await settingOf(c, run.tenant_id, skill.key)
  // A dry run may preview a skill before it is enabled; anything that acts needs it enabled.
  if (!run.dry_run && !setting?.enabled) return skip("skill_disabled")
  const tenant = await tenantInfo(c, run.tenant_id)
  if (!tenant) return skip("business_not_found")
  if (tenant.status !== "active") return skip("business_not_active")
  const params = resolveParams(skill, setting?.params)
  const ctx = makeCtx(c, run, skill, tenant, params, await dbNow(c), env)
  try {
    let decision: any, nextCheck: Date | null = null
    if (skill.kind === "monitor") { const r = await runMonitor(ctx); decision = r.decision; nextCheck = r.next_check_at }
    else decision = (await skill.run!(ctx)).decision
    if (setting && !run.dry_run && nextCheck && nextCheck > ctx.now) {
      // Deadline trigger: evaluate again when the next known deadline passes, if that is before the regular slot.
      await rows(c, `update foulad_workforce_skill set next_run_at = least(coalesce(next_run_at, ?::timestamptz), ?::timestamptz), updated_at = now() where id = ? and enabled`, [nextCheck.toISOString(), nextCheck.toISOString(), setting.id])
    }
    return await finishRun(c, run, worker, { status: "succeeded", decision, actions: ctx.actions, outcome: ctx.outcome, usage: ctx.usage })
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500)
    c.resolve("logger")?.warn?.(`[workforce] ${skill.key} run ${run.id} attempt ${run.attempts} failed: ${msg}`)
    if (run.attempts < run.max_attempts) return await finishRun(c, run, worker, { status: "queued", actions: ctx.actions, outcome: ctx.outcome, usage: ctx.usage, error: msg, retryInMs: backoffMs(run.attempts) })
    const done = await finishRun(c, run, worker, { status: "failed", actions: ctx.actions, outcome: ctx.outcome, usage: ctx.usage, error: msg })
    if (!run.dry_run) await activity(c, run.tenant_id, { action: "workforce_run_failed", entity_id: run.id, specialist: skill.specialist, severity: "warning", summary: `${skill.title.en} could not finish: ${msg.slice(0, 120)}`, title: { en: "A specialist check could not finish", ar: "تعذّر إكمال فحص أحد المختصين" }, skill_key: skill.key, run_id: run.id })
    return done
  }
}

/* ------------------------------------------------------------------ entry points */

/** The job's tick: recover dead runs, start due schedules and deadlines, retry runs whose backoff passed. Bounded. */
export async function tick(c: any, o: { env?: NodeJS.ProcessEnv } = {}) {
  const env = o.env ?? process.env
  if (!workforceEnabled(env)) return { skipped: "living_workforce_disabled" as const }
  const recovered = await recoverStale(c)
  // Due skills, claimed with SKIP LOCKED; next_run_at moves to a provisional slot first, so a worker that dies here
  // leaves the skill to be picked up again in 10 minutes rather than never.
  const due = await rows(c, `with due as (
      select id, next_run_at as slot from foulad_workforce_skill where enabled and deleted_at is null and next_run_at <= now() order by next_run_at limit ? for update skip locked)
    update foulad_workforce_skill s set next_run_at = now() + interval '10 minutes', last_run_at = now(), updated_at = now() from due where s.id = due.id
    returning s.*, due.slot`, [ENGINE.DUE_LIMIT])
  let started = 0
  for (const d of due) {
    const skill = getSkill(d.skill_key)
    if (!skill) continue
    const tenant = await tenantInfo(c, d.tenant_id)
    const params = resolveParams(skill, d.params)
    const now = await dbNow(c)
    await rows(c, `update foulad_workforce_skill set next_run_at = ?, updated_at = now() where id = ?`, [nextSlot(skill, params, tenant?.timezone ?? "Asia/Bahrain", now), d.id])
    const slot = new Date(d.slot).toISOString()
    const { run, created } = await enqueueRun(c, d.tenant_id, skill, { type: "schedule", ref: slot, dedupe: `sched:${slot}` })
    if (created) { await executeRun(c, run.id, { env }); started++ }
  }
  const retry = await rows(c, `select id from foulad_workforce_run where status = 'queued' and deleted_at is null and coalesce(next_attempt_at, created_at) <= now() order by coalesce(next_attempt_at, created_at) limit ?`, [ENGINE.RETRY_LIMIT])
  let retried = 0
  for (const r of retry) if (await executeRun(c, r.id, { env })) retried++
  // Enabled skills that lost their slot (should not happen) get one now.
  await rows(c, `update foulad_workforce_skill set next_run_at = now(), updated_at = now() where enabled and next_run_at is null and deleted_at is null`)
  return { ...recovered, due: due.length, started, retried }
}

/**
 * An event for a business: every enabled skill that listens to it evaluates now. Runs are coalesced per business and
 * skill in EVENT_COALESCE_MS windows; an event inside a window that already ran pulls the next evaluation forward.
 */
export async function wake(c: any, tenantId: string, event: string, ref: string | null, o: { env?: NodeJS.ProcessEnv } = {}) {
  const env = o.env ?? process.env
  if (!workforceEnabled(env)) return { woken: 0 }
  const skills = listSkills().filter((s) => s.events.includes(event))
  if (!skills.length) return { woken: 0 }
  const settings = await svc(c).listWorkforceSkillSettings({ tenant_id: tenantId, skill_key: skills.map((s) => s.key), enabled: true }, { take: 50 })
  let woken = 0
  for (const st of settings) {
    const skill = getSkill(st.skill_key)!
    const bucket = Math.floor(Date.now() / ENGINE.EVENT_COALESCE_MS)
    const { run, created } = await enqueueRun(c, tenantId, skill, { type: "event", ref: `${event}:${ref ?? ""}`.slice(0, 200), dedupe: `evt:${bucket}` })
    if (created) { await executeRun(c, run.id, { env }); woken++; continue }
    // Coalesced: one trailing run when this window closes sees every change made inside it. It is queued in the
    // database (the tick runs it if this process stops) and started in-process at the window's end.
    const nextBucket = bucket + 1
    const trailing = await enqueueRun(c, tenantId, skill, { type: "event", ref: `${event}:${ref ?? ""}`.slice(0, 200), dedupe: `evt:${nextBucket}` })
    if (trailing.created) {
      const at = new Date(nextBucket * ENGINE.EVENT_COALESCE_MS)
      await rows(c, `update foulad_workforce_run set next_attempt_at = ? where id = ? and status = 'queued'`, [at.toISOString(), trailing.run.id])
      const timer = setTimeout(() => { executeRun(c, trailing.run.id, { env }).catch(() => undefined) }, Math.max(0, at.getTime() - Date.now()) + 250)
      ;(timer as any).unref?.()
    }
  }
  return { woken }
}

/** A person's "run now" (or a dry run): one run per request key, executed at once. */
export async function runNow(c: any, tenantId: string, skillKey: string, o: { dryRun: boolean; requestKey: string; requestedBy: string; env?: NodeJS.ProcessEnv }) {
  const skill = getSkill(skillKey)
  if (!skill) throw new FouladError("not_found", "Unknown skill")
  const { run, created } = await enqueueRun(c, tenantId, skill, { type: "manual", ref: o.requestedBy, dedupe: `manual:${o.dryRun ? "dry" : "run"}:${o.requestKey}` }, { dryRun: o.dryRun, requestedBy: o.requestedBy })
  if (created) return (await executeRun(c, run.id, { env: o.env })) ?? run
  return run
}
