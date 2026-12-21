import { refsWithUserDecision } from "../workforce/attention-reasons"
import { testActivityHiddenFrom } from "../qa-visibility"
import { z } from "zod"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { hasRole } from "../authz"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { TENANT_MODULE } from "../../../modules/tenant"
import { MEMORY_LIMITS as L, assertWriteBudget, claimVersion, isPerson, logActivity, provenanceOf, screenFields, svc } from "../business-memory"
import { SETTLE_MS, cmpKey, dbNow, decodeCursor, encodeCursor, keyOf, nextCursor, pageAfter } from "../stable-cursor"
import {
  HEARTBEAT_INTERVAL_S, KINDS, LEASE_FACTOR, LIFECYCLE, REPORT_EVENTS, SPECIALISTS, SPECIALIST_KEYS, STATUS_OF, businessTime, conditionOf, eventDetails, executionModeOf,
  heartbeatTimeoutMs, isRunning, isTerminal, leased, lifecycleOf, nextLifecycle, nextOccurrence, officeAssignmentView, officeEvent, specialistForCapability, validCollaborators, validateSchedule, type Lifecycle,
} from "../office"
import { nativeAvailability } from "../native-ai/execute"
import { PgLedgerStore, type LedgerStore } from "../native-ai/ledger"
import { ensureBuildGate } from "../native-ai/admin"
import { MAX_SHARE_OF_CREDITS, buildGateOpen, officeActivated, periodOf, tenantCeiling, tenantWarning, warningLevel } from "../native-ai/control"
import { featureEnabled } from "../feature-flags"
import { SPECIALIST_DEFAULTS, identityOf } from "../specialist-identity"
import { CLAUDE_MODELS } from "../native-ai/providers/claude"
import { worstCase } from "../native-ai/pricing"
import { approvalThreshold } from "../native-ai/control"
import { RUN_CAPABILITY, approvedRunEstimate, estimateRun, providerOf, runRequestFor, startNativeRun, syncRunApprovals } from "../native-ai/run-assignment"

/**
 * Living Office capabilities (docs/living-office-contracts.md). They read and write the same assignment storage as
 * memory.assignments.* and the same continuity log as memory.activity.list, under the same scopes, roles, tenancy,
 * idempotency and audit. Nothing here calls a model: native execution is gated (internal test businesses only) and
 * accounted in the AI usage ledger (native-ai/).
 */
const Id = z.string().min(3).max(64)
const Version = z.number().int().min(1)
const R = { returnsUntrustedContent: true as const, tenantScoped: true as const, feature: "living_office" as const }
const READ = { ...R, action: "read" as const, scope: "memory:read" as const, minRole: "viewer" as const }
const WRITE = { ...R, action: "write" as const, scope: "memory:write" as const, minRole: "operator" as const }
const DAY_MS = 864e5
const Ref = z.object({ type: z.string().trim().min(2).max(40), id: z.string().max(80).optional(), capability: z.string().max(80).optional(), note: z.string().max(200).optional() }).strict()
const Specialist = z.enum(SPECIALIST_KEYS)
const ScheduleIn = z.object({ at: z.string().datetime({ offset: true }).optional(), rrule: z.string().max(200).optional(), timezone: z.string().min(1).max(64) }).strict()

/** Per-business limits until plan entitlements exist (owner decision, contracts doc §8). */
export const OFFICE_LIMITS = { open_native_assignments: 20, recurring_assignments: 10 }
/** Smallest run an assignment needs: default route, ~2k input tokens, 4k output (worst case). */
export const MIN_RUN_USD_E4 = worstCase(CLAUDE_MODELS.default, 2000, 4000)

export const AI_LEDGER_KEY = "sedraAiLedgerStore"
export function ledgerOf(c: any): LedgerStore {
  try {
    const s = c.resolve(AI_LEDGER_KEY)
    if (s) return s
  } catch { /* not registered: Postgres */ }
  return new PgLedgerStore(c)
}

async function one(ctx: any, id: string) {
  const [row] = await svc(ctx).listBusinessAssignments({ id, tenant_id: ctx.tenantId }, { take: 1 })
  if (!row) throw new FouladError("not_found", "Not found")
  return row
}
async function tenantOf(ctx: any) {
  try { return await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId) } catch { return null }
}
/**
 * AI connections (external assistants) that are gone: revoked, disabled or no longer on the business. Positive
 * evidence for the `disconnected` condition; an unknown status is not evidence.
 */
export async function lostConnections(c: any, tenantId: string, ids: string[]): Promise<Set<string>> {
  const want = [...new Set(ids.filter(Boolean))]
  if (!want.length) return new Set()
  try {
    const tm = c.resolve(TENANT_MODULE)
    const [seats, clients] = await Promise.all([
      tm.listTenantMembers({ tenant_id: tenantId, actor_type: "api_client", actor_id: want }, { take: want.length }),
      tm.listApiClients({ id: want }, { take: want.length }),
    ])
    return new Set(want.filter((id) => {
      const cl = clients.find((x: any) => x.id === id)
      return !seats.some((m: any) => m.actor_id === id) || !cl || cl.revoked_at || (cl.status && cl.status !== "active")
    }))
  } catch {
    return new Set()
  }
}
/** Whether the business has at least one active AI connection (the merchant's own assistant). */
async function hasLiveConnection(c: any, tenantId: string) {
  try {
    const tm = c.resolve(TENANT_MODULE)
    const seats = await tm.listTenantMembers({ tenant_id: tenantId, actor_type: "api_client" }, { take: 100 })
    if (!seats.length) return false
    const clients = await tm.listApiClients({ id: seats.map((m: any) => m.actor_id) }, { take: 100 })
    return clients.some((cl: any) => (cl.kind ?? "ai_assistant") === "ai_assistant" && !cl.revoked_at && (!cl.status || cl.status === "active"))
  } catch {
    return false
  }
}
const prov = (p: any) => ({ source_type: p.source_type, source_actor_id: p.source_actor_id, source_label: p.source_label, source_channel: p.source_channel })

/**
 * Availability (owner directive 2026-12-05, enable by default): the Living Office serves every business that is not
 * suspended while its release switch is on and the platform build gate passes for the running build (checked
 * automatically, no human step; fails closed). No per-business approval. It is separate from AI spend, which keeps
 * its ceilings, verified credits and cost approvals (native-ai/control.ts eligibility). Lifecycle reporting
 * (office.assignment.report) is not gated: it only writes the shared assignment model.
 */
export async function officeEnabled(ctx: any, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    if (!featureEnabled("living_office", env)) return false
    let control = await ledgerOf(ctx.container).control()
    if (!buildGateOpen(control, env)) control = { ...control, office_build_gate: await ensureBuildGate(ctx.container, control.office_build_gate, { env }) }
    if (!officeActivated(control, ctx.tenantId, env)) return false
    const tenant = await tenantOf(ctx)
    return !!tenant && tenant.status !== "suspended"
  } catch {
    return false
  }
}
/** The businesses the Living Office serves now: every active business while the release switch is on and the platform gate passes. */
export async function servedTenants(container: any, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  if (!featureEnabled("living_office", env)) return []
  let control = await ledgerOf(container).control()
  if (!buildGateOpen(control, env)) control = { ...control, office_build_gate: await ensureBuildGate(container, control.office_build_gate, { env }) }
  if (!officeActivated(control, "", env)) return []
  const tenants: any[] = await container.resolve(TENANT_MODULE).listTenants({}, { take: 10000, select: ["id", "status"] })
  return tenants.filter((t) => t.status !== "suspended").map((t) => t.id)
}
async function assertOfficeEnabled(ctx: any) {
  if (!(await officeEnabled(ctx))) throw new FouladError("forbidden", "The Living Office is not enabled for this business", { reason: "living_office_not_enabled" })
}

/** usd_e4 -> decimal string in US dollars with two decimals, rounded up for spend ("12.40"). */
const usd2 = (e4: number) => (Math.ceil(Math.max(0, e4) / 100) / 100).toFixed(2)

/**
 * Native execution status and the business's AI usage for the current period (usd_e4 amounts), real spend only.
 * `state` follows the Sedra-Apple contract: suspended (platform suspension or the business's cap reached), warning
 * (>= 80% of the business cap, or a platform warning level reached), else active. Simulated (fake provider) activity
 * is reported apart and never counts.
 */
async function aiStatus(ctx: any, nowMs: number) {
  const store = ledgerOf(ctx.container)
  const native = await nativeAvailability(ctx.container, ctx.tenantId, { store })
  const period = periodOf(new Date(nowMs))
  let used = 0, reserved = 0, cap = 0, simulated = 0, simulatedRuns = 0, platformWarning: number | null = null, platformSuspended = false
  try {
    const control = await store.control()
    const u = await store.usage(period, ctx.tenantId)
    used = u.used_usd_e4; reserved = u.reserved_usd_e4; simulated = u.simulated_usd_e4; simulatedRuns = u.simulated_runs; cap = tenantCeiling(control, ctx.tenantId)
    platformSuspended = !!control.suspended_at
    platformWarning = warningLevel(control, (await store.totals(period, ctx.tenantId)).platform_committed_usd_e4)
  } catch { /* ledger unavailable: zeros, and native is unavailable anyway */ }
  const tw = tenantWarning(used + reserved, cap)
  const state = platformSuspended || tw === "cap_reached" ? "suspended" : tw === "approaching_cap" || platformWarning != null ? "warning" : "active"
  const reason = platformSuspended ? "ai_budget_suspended" : tw === "cap_reached" ? "ai_budget_exhausted" : null
  return { native, period, used, reserved, cap, simulated, simulatedRuns, platformSuspended, state: state as "active" | "warning" | "suspended", reason }
}

/* ------------------------------------------------------------------ feed */

defineCapability({
  name: "office.feed",
  title: "Living Office feed",
  description: "The Living Office for a business: each specialist with its personalised identity and its real work (open assignments and those completed in the last 24 hours, upcoming scheduled), and the lifecycle and commerce events that happened, oldest first after `cursor` (pass the previous response's next_cursor; \"start\" pages the full history). Without a cursor: events of the last 24 hours, at most 50, newest first. Every event is a recorded change; the feed never invents activity.",
  ...READ,
  input: z.object({ cursor: z.string().max(16000).optional(), limit: z.number().int().min(1).max(100).default(50) }).strict(),
  handler: async (ctx, i) => {
    await assertOfficeEnabled(ctx)
    const s = svc(ctx)
    const db = await dbNow(ctx.container)
    const nowMs = +db
    const horizon = nowMs - SETTLE_MS
    const tenant = await tenantOf(ctx)
    const bt = businessTime(nowMs, tenant?.timezone ?? "Asia/Bahrain")

    let events: any[], next: string, has_more = false
    if (i.cursor) {
      const r = await pageAfter({ list: (f, o) => s.listBusinessActivities(f, o), filter: { tenant_id: ctx.tenantId }, field: "updated_at", cursor: i.cursor === "start" ? null : decodeCursor(i.cursor), limit: i.limit, horizonMs: horizon })
      events = r.items; next = encodeCursor(r.cursor); has_more = r.has_more
    } else {
      // First load: the last 24 hours, at most 50, newest first; the cursor continues after them.
      const recent = await s.listBusinessActivities({ tenant_id: ctx.tenantId, updated_at: { $gte: new Date(nowMs - DAY_MS) } }, { take: Math.min(i.limit, 50), order: { updated_at: "DESC" } })
      const keyed = recent.map((r: any) => ({ r, k: keyOf(r, "updated_at") })).sort((a: any, b: any) => cmpKey(a.k, b.k))
      events = keyed.map((x: any) => x.r).reverse()
      next = encodeCursor(nextCursor(null, keyed.map((x: any) => x.k), horizon, true))
    }

    const [all, settings, approvals, ai] = await Promise.all([
      s.listBusinessAssignments({ tenant_id: ctx.tenantId }, { take: 2000, order: { updated_at: "DESC" } }),
      s.listWorkspaceSettings({ tenant_id: ctx.tenantId }, { take: 1 }).then((x: any[]) => x[0] ?? null),
      testActivityHiddenFrom(ctx.container, ctx.actor, ctx.tenantId).then((hide) => (hide ? [] : ctx.container.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ tenant_id: ctx.tenantId, status: "pending" }, { take: 100 }))).catch(() => []),
      aiStatus(ctx, nowMs),
    ])
    const pendingApprovalIds = new Set<string>(approvals.map((a: any) => a.id))
    const externalConnected = await hasLiveConnection(ctx.container, ctx.tenantId!)
    const lost = await lostConnections(ctx.container, ctx.tenantId!, all.filter((a: any) => executionModeOf(a) === "external_assistant" && isRunning(lifecycleOf(a)) && a.assignee_id).map((a: any) => a.assignee_id))
    const views = all.map((a: any) => officeAssignmentView(a, nowMs, { connectionLost: !!a.assignee_id && lost.has(a.assignee_id) }))
    const isTemplate = (v: any) => v.recurring
    const today = bt.local_date
    const specialists = SPECIALISTS.map((sp) => {
      const mine = views.filter((v: any) => v.specialist === sp.key)
      const work = mine.filter((v: any) => !isTemplate(v))
      const open = work.filter((v: any) => !isTerminal(v.lifecycle))
      const count = (st: string) => open.filter((v: any) => v.state === st).length
      const recentDone = work.filter((v: any) => v.lifecycle === "completed" && v.completed_at && nowMs - +new Date(v.completed_at) <= DAY_MS)
      // Names and looks from the shared specialist identity (PR #48), the single source wherever a name is shown.
      const id = identityOf(ctx.tenantId!, SPECIALIST_DEFAULTS.find((d) => d.key === sp.key)!, settings?.office ?? null)
      return {
        key: sp.key, specialist_id: id.specialist_id, role: sp.role, name: id.display_name, default_name: sp.name, names: { en: id.name.en, ar: id.name.ar }, palette: id.palette, availability: id.availability,
        // Specialist-level connection (empty desk when false), separate from an assignment's `disconnected` state.
        assistant: { connected: ai.native.available || externalConnected, sedra_ai: ai.native.available, external: externalConnected },
        attention_kinds: sp.attention_kinds, notification_types: sp.notification_types,
        counts: {
          queued: count("queued"), active: count("started") + count("in_progress") + count("long_running"), waiting_approval: count("waiting_approval"), blocked: count("blocked"), failed: count("failed"), stalled: count("stalled"), disconnected: count("disconnected"), long_running: count("long_running"),
          completed_today: work.filter((v: any) => v.lifecycle === "completed" && v.completed_at && businessTime(+new Date(v.completed_at), bt.timezone).local_date === today).length,
          upcoming: mine.filter((v: any) => v.next_run_at && !isTerminal(v.lifecycle)).length,
          approvals_pending: approvals.filter((a: any) => specialistForCapability(a.capability) === sp.key).length,
        },
        // All open assignments plus those completed in the last 24 hours.
        assignments: [...open, ...recentDone],
        upcoming: mine.filter((v: any) => v.next_run_at && !isTerminal(v.lifecycle)).sort((a: any, b: any) => a.next_run_at.localeCompare(b.next_run_at)).slice(0, 5).map((v: any) => ({ id: v.id, title: v.title, next_run_at: v.next_run_at, schedule: v.schedule })),
      }
    })
    // Work not yet given to a specialist (written before the Living Office, or by a client that does not set one).
    const unassigned = views.filter((v: any) => !v.specialist && !isTerminal(v.lifecycle)).length
    const linkedApprovals = new Set<string>(views.flatMap((v: any) => (v.refs ?? []).filter((r: any) => r.type === "approval" && r.id).map((r: any) => r.id)))
    const manager = hasRole(ctx.actor, ctx.tenantId!, "manager") && isPerson(ctx)
    return {
      as_of: db.toISOString(), business_time: bt, heartbeat: { interval_seconds: HEARTBEAT_INTERVAL_S, timeout_minutes: heartbeatTimeoutMs() / 60_000, lease_minutes: (LEASE_FACTOR * heartbeatTimeoutMs()) / 60_000 },
      capabilities: { living_office: true, assign_work: manager && ai.native.available, cancel_work: manager, retry_work: manager, personalise: manager, report_progress: true, view_ai_usage: hasRole(ctx.actor, ctx.tenantId!, "manager") },
      ai_execution: { available: ai.native.available, reason: ai.native.reason },
      specialists, unassigned_open_assignments: unassigned,
      approvals: { pending: approvals.length, linked_to_assignments: [...linkedApprovals].filter((id) => pendingApprovalIds.has(id)).length },
      seasonal_decorations: settings?.office?.seasonal_decorations ?? false,
      ai_usage: { period: ai.period, state: ai.state, reason: ai.reason },
      // Only Living Office streams (commerce_event, scheduled_workflow, assistant, sedra_ai); a page can hold fewer
      // events than `limit`: keep paging while has_more is true.
      events: events.map(officeEvent).filter(Boolean), next_cursor: next, has_more,
    }
  },
})

/* ------------------------------------------------------------------ lifecycle reporting */

defineCapability({
  name: "office.assignment.report",
  title: "Report assignment progress",
  description: "The executor of an assignment reports what actually happened: started (with expected_duration_s when known; long_running needs it), heartbeat (every 60 s while working; liveness only, no feed event, no AI), progress (0-100 with a note), waiting_approval (with the approval id), blocked or failed (say why in `note`; set awaiting_user=true when the block waits for the person's decision, which makes the specialist ask for them, and leave it out when it waits for anything else), completed (with a result note and links to what changed in `refs`). Report only work actually done. Assistants may report only on assignments given to them. A running assignment with no heartbeat or report within the heartbeat timeout (default 5 minutes) shows as stalled. Failed is final for the executor: only a person can retry.",
  ...WRITE,
  input: z.object({
    id: Id, if_version: Version.optional(), event: z.enum(REPORT_EVENTS), progress: z.number().int().min(0).max(100).optional(), expected_duration_s: z.number().int().min(1).max(86400).optional(),
    note: z.string().trim().max(L.body).optional(), approval_id: z.string().max(80).optional(), refs: z.array(Ref).max(20).optional(), awaiting_user: z.boolean().optional(), collaborators: z.array(z.string().max(40)).max(10).optional(),
  }).strict(),
  preview: async (_ctx, i) => ({ will: "report", id: i.id, event: i.event }),
  handler: async (ctx, i) => {
    assertWriteBudget(ctx.tenantId!)
    const cur = await one(ctx, i.id)
    if (cur.schedule?.rrule) throw new FouladError("invalid_input", "Report on an occurrence, not on the recurring assignment itself", { reason: "recurring_template" })
    // An assistant reports only its own work; Sedra's native execution only on native assignments.
    if (!isPerson(ctx)) {
      const mode = executionModeOf(cur)
      const mine = ctx.channel === "sedra_ai" ? mode === "sedra_ai" : mode === "external_assistant" && cur.assignee_type === "assistant" && (!cur.assignee_id || cur.assignee_id === ctx.actor.id)
      if (!mine) throw new FouladError("forbidden", "Only the assignment's executor can report on it", { reason: "not_executor" })
    }
    const from = lifecycleOf(cur)
    const to = nextLifecycle(from, i.event)
    if ((i.event === "blocked" || i.event === "failed") && !i.note) throw new FouladError("invalid_input", "Say what blocks the assignment or why it failed (note)", { reason: "note_required" })
    if (i.event === "completed" && !i.note && !i.refs?.length) throw new FouladError("invalid_input", "A completed assignment points to what was done (note or refs)", { reason: "evidence_required" })
    if (i.event === "waiting_approval") {
      if (!i.approval_id) throw new FouladError("invalid_input", "waiting_approval needs the approval id", { reason: "approval_required" })
      const [apr] = await ctx.container.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id: i.approval_id, tenant_id: ctx.tenantId }, { take: 1 })
      if (!apr || apr.status !== "pending") throw new FouladError("invalid_input", "No pending approval with that id in this business", { reason: "unknown_approval" })
    }
    const p = await provenanceOf(ctx)
    const note = i.note ? screenFields({ n: i.note }).fields.n : null
    const reportedAt = await dbNow(ctx.container)
    const refs = refsWithUserDecision([...(cur.refs ?? []), ...(i.refs ?? []).filter((r) => r.type !== "user_decision"), ...(i.approval_id ? [{ type: "approval", id: i.approval_id }] : [])].slice(-49), to === "blocked", i.awaiting_user ?? ((i.refs ?? []).some((r) => r.type === "user_decision") ? true : undefined))
    const version = await claimVersion(ctx, "assignment", cur.id, i.if_version ?? cur.version, { status: [cur.status], bump: i.event !== "heartbeat" })
    const mode = executionModeOf(cur)
    const running = isRunning(to)
    const data: any = {
      id: cur.id, lifecycle: to, status: STATUS_OF[to], last_report_at: reportedAt, condition: null, condition_at: null, refs,
      ...(i.event === "started" ? { started_at: reportedAt, ...(i.expected_duration_s ? { expected_duration_s: i.expected_duration_s } : {}) } : {}),
      // Worker lease (Sedra AI, workflows): held while running, renewed by every report, released otherwise.
      ...(leased(mode) ? (running ? { lease_owner: ctx.actor.id, lease_expires_at: new Date(+reportedAt + LEASE_FACTOR * heartbeatTimeoutMs()) } : { lease_owner: null, lease_expires_at: null }) : {}),
      ...(i.progress !== undefined ? { progress: i.progress } : {}), ...(i.collaborators ? { collaborators: validCollaborators(i.collaborators) } : {}),
      ...(["blocked", "failed", "waiting_approval"].includes(to) ? { blocker: note ?? (to === "waiting_approval" ? "Waiting for your approval" : cur.blocker) } : { blocker: null }),
      ...(to === "completed" ? { completed_at: reportedAt, progress: 100, ...(note ? { result_note: note } : {}) } : {}),
    }
    const row = await svc(ctx).updateBusinessAssignments(data)
    const merged = { ...cur, ...row, ...data, version }
    // Heartbeats are liveness only: no feed event (meaningful-behaviour rule: no filler updates).
    if (i.event === "heartbeat") return { assignment: officeAssignmentView(merged, +reportedAt) }
    const verb: Record<string, string> = { heartbeat: "Heartbeat", started: "Started", progress: "Progress", waiting_approval: "Waiting for approval", blocked: "Blocked", failed: "Failed", completed: "Completed" }
    await logActivity(ctx, p, {
      entity_type: "assignment", entity_id: cur.id, action: i.event,
      summary: `${verb[i.event]}: ${cur.title}${i.event === "progress" && i.progress !== undefined ? ` (${i.progress}%)` : ""}`,
      details: eventDetails(merged, i.event, { ...(note ? { note } : {}), ...(i.refs?.length ? { refs: i.refs } : {}), ...(i.approval_id ? { approval_id: i.approval_id } : {}), ...(cur.condition ? { resumed_after: cur.condition } : {}), version }),
    })
    return { assignment: officeAssignmentView(merged, +reportedAt) }
  },
})

/* ------------------------------------------------------------------ merchant actions */

defineCapability({
  name: "office.assignments.create",
  title: "Assign work to a specialist",
  description: "A person (manager or owner) gives a specialist an instruction to be carried out by Sedra's own AI, now or on a schedule ({ at } once, or { rrule } recurring, in a timezone). Available only where native AI execution is enabled for the business (initially internal test businesses); limited by the business's AI budget and plan.",
  ...WRITE,
  minRole: "manager",
  humanOnly: true,
  input: z.object({
    specialist: Specialist, instruction: z.string().trim().min(1).max(L.body), title: z.string().trim().min(1).max(L.title).optional(),
    kind: z.enum(KINDS).optional(), schedule: ScheduleIn.optional(), priority: z.enum(["low", "normal", "high", "urgent"]).optional(), due_at: z.string().datetime({ offset: true }).optional(),
  }).strict(),
  preview: async (_ctx, i) => ({ will: "create", specialist: i.specialist, recurring: !!i.schedule?.rrule }),
  handler: async (ctx, i) => {
    await assertOfficeEnabled(ctx)
    assertWriteBudget(ctx.tenantId!)
    const db = await dbNow(ctx.container)
    const ai = await aiStatus(ctx, +db)
    if (ai.native.reason === "suspended") throw new FouladError("conflict", "Sedra's AI is paused: the monthly AI budget ceiling was reached", { reason: "ai_budget_suspended" })
    if (!ai.native.available) throw new FouladError("forbidden", "Sedra's AI is not available for this business", { reason: "native_ai_unavailable", detail: ai.native.reason })
    if (ai.cap - ai.used - ai.reserved < MIN_RUN_USD_E4) throw new FouladError("conflict", "This business's AI budget for the period is used up", { reason: "ai_budget_exhausted", period: ai.period })
    if (i.schedule) validateSchedule(i.schedule)
    const s = svc(ctx)
    const all = await s.listBusinessAssignments({ tenant_id: ctx.tenantId, execution_mode: "sedra_ai" }, { take: 2000 })
    const open = all.filter((a: any) => !isTerminal(lifecycleOf(a)))
    if (open.filter((a: any) => !a.schedule?.rrule).length >= OFFICE_LIMITS.open_native_assignments || (i.schedule?.rrule && open.filter((a: any) => a.schedule?.rrule).length >= OFFICE_LIMITS.recurring_assignments)) {
      throw new FouladError("conflict", "The plan's limit for assignments to Sedra's AI is reached", { reason: "plan_limit_reached", limits: OFFICE_LIMITS })
    }
    const { fields, redactions } = screenFields({ instruction: i.instruction, title: i.title ?? i.instruction.split(/[.\n]/)[0].slice(0, L.title) })
    const p = await provenanceOf(ctx)
    const recurring = !!i.schedule?.rrule
    const next = i.schedule ? nextOccurrence(i.schedule, db, db) : null
    if (i.schedule && !next) throw new FouladError("invalid_input", "The schedule has no future occurrence", { reason: "invalid_schedule" })
    const row = await s.createBusinessAssignments({
      tenant_id: ctx.tenantId, title: fields.title, detail: fields.instruction, specialist: i.specialist, kind: i.kind ?? "general",
      executor: recurring ? "scheduled" : "assistant", execution_mode: "sedra_ai", assignee_type: "assistant", assignee_id: null,
      priority: i.priority ?? "normal", status: "todo", lifecycle: "queued", due_at: i.due_at ? new Date(i.due_at) : null,
      schedule: i.schedule ?? null, next_run_at: next, ...(redactions.length ? { redactions } : {}), ...prov(p),
    })
    await logActivity(ctx, p, { entity_type: "assignment", entity_id: row.id, action: recurring ? "scheduled" : "queued", summary: `${recurring ? "Recurring assignment" : "Assignment"} for ${i.specialist}: ${row.title}`, details: eventDetails(row, recurring ? "scheduled" : "queued", { ...(next ? { next_run_at: next.toISOString() } : {}) }) })
    return { assignment: officeAssignmentView(row, +db) }
  },
})

defineCapability({
  name: "office.assignments.cancel",
  title: "Cancel an assignment",
  description: "A person (manager or owner) cancels an assignment that is not finished, or stops a recurring assignment.",
  ...WRITE,
  minRole: "manager",
  humanOnly: true,
  input: z.object({ id: Id, if_version: Version.optional(), reason: z.string().trim().max(500).optional() }).strict(),
  preview: async (_ctx, i) => ({ will: "cancel", id: i.id }),
  handler: async (ctx, i) => {
    await assertOfficeEnabled(ctx)
    assertWriteBudget(ctx.tenantId!)
    const cur = await one(ctx, i.id)
    const l = lifecycleOf(cur)
    if (isTerminal(l)) throw new FouladError("conflict", `This assignment is already ${l}`, { reason: "invalid_transition", current_lifecycle: l })
    const p = await provenanceOf(ctx)
    const db = await dbNow(ctx.container)
    const version = await claimVersion(ctx, "assignment", cur.id, i.if_version ?? cur.version, { status: [cur.status] })
    const reason = i.reason ? screenFields({ r: i.reason }).fields.r : null
    const data = { id: cur.id, lifecycle: "cancelled" as Lifecycle, status: "cancelled", next_run_at: null, blocker: null, lease_owner: null, lease_expires_at: null, condition: null, condition_at: null, ...(reason ? { result_note: reason } : {}) }
    const row = await svc(ctx).updateBusinessAssignments(data)
    const merged = { ...cur, ...row, ...data, version }
    await logActivity(ctx, p, { entity_type: "assignment", entity_id: cur.id, action: "cancelled", summary: `Cancelled: ${cur.title}`, details: eventDetails(merged, "cancelled", { ...(reason ? { note: reason } : {}), version }) })
    return { assignment: officeAssignmentView(merged, +db) }
  },
})

defineCapability({
  name: "office.assignments.retry",
  title: "Retry an assignment",
  description: "A person (manager or owner) puts a failed, stalled or disconnected assignment back in the queue, with a reason. Anything else is refused (409 retry_not_allowed). Sedra never retries expensive or non-idempotent work by itself; each retry is a person's decision and is recorded.",
  ...WRITE,
  minRole: "manager",
  humanOnly: true,
  input: z.object({ id: Id, if_version: Version.optional(), reason: z.string().trim().min(1).max(500) }).strict(),
  preview: async (_ctx, i) => ({ will: "retry", id: i.id }),
  handler: async (ctx, i) => {
    await assertOfficeEnabled(ctx)
    assertWriteBudget(ctx.tenantId!)
    const cur = await one(ctx, i.id)
    const l = lifecycleOf(cur)
    const db = await dbNow(ctx.container)
    const lost = executionModeOf(cur) === "external_assistant" && cur.assignee_id ? (await lostConnections(ctx.container, ctx.tenantId!, [cur.assignee_id])).has(cur.assignee_id) : false
    const c = conditionOf(cur, +db, { connectionLost: lost }).condition
    const state = c ?? l
    if (!["failed", "stalled", "disconnected"].includes(state)) {
      throw new FouladError("conflict", "Only failed, stalled or disconnected assignments can be retried", { reason: "retry_not_allowed", state })
    }
    if (executionModeOf(cur) === "sedra_ai") {
      const ai = await aiStatus(ctx, +db)
      if (ai.native.reason === "suspended") throw new FouladError("conflict", "Sedra's AI is paused: the monthly AI budget ceiling was reached", { reason: "ai_budget_suspended" })
      if (!ai.native.available) throw new FouladError("forbidden", "Sedra's AI is not available for this business", { reason: "native_ai_unavailable", detail: ai.native.reason })
    }
    const p = await provenanceOf(ctx)
    const version = await claimVersion(ctx, "assignment", cur.id, i.if_version ?? cur.version, { status: [cur.status] })
    const note = screenFields({ n: i.reason }).fields.n
    const data = { id: cur.id, lifecycle: "queued" as Lifecycle, status: "todo", blocker: null, progress: 0, started_at: null, last_report_at: null, lease_owner: null, lease_expires_at: null, condition: null, condition_at: null, retry_count: (cur.retry_count ?? 0) + 1 }
    const row = await svc(ctx).updateBusinessAssignments(data)
    const merged = { ...cur, ...row, ...data, version }
    await logActivity(ctx, p, { entity_type: "assignment", entity_id: cur.id, action: "retry_requested", summary: `Retry requested: ${cur.title}`, details: eventDetails(merged, "retry_requested", { previous_state: state, retry_count: data.retry_count, note, version }) })
    return { assignment: officeAssignmentView(merged, +db) }
  },
})

defineCapability({
  name: RUN_CAPABILITY,
  title: "Start a Sedra AI run",
  description: "Starts the run of a queued Sedra AI assignment. Runs whose estimated cost is above the business's approval threshold wait for a manager's or owner's approval (an approval request routed to the finance specialist); the estimate is recomputed when the run starts. A run starts at most once.",
  ...WRITE,
  minRole: "manager",
  humanApproval: true,
  // People only: never offered to assistants or MCP; an approval for it is created by Sedra itself (run-assignment.ts).
  humanOnly: true,
  input: z.object({ assignment_id: Id }).strict(),
  preview: async (ctx, i) => {
    const [a] = await svc(ctx).listBusinessAssignments({ id: i.assignment_id, tenant_id: ctx.tenantId }, { take: 1 })
    if (!a) return { assignment: null }
    const control = await ledgerOf(ctx.container).control()
    return { assignment: a.title, specialist: "finance", estimated_cost_usd: (estimateRun(providerOf(ctx.container), runRequestFor(a), control.model_prices) / 10000).toFixed(4), approval_threshold_usd: (approvalThreshold(control) / 10000).toFixed(2) }
  },
  handler: async (ctx, i) => {
    await assertOfficeEnabled(ctx)
    // Runs as the approving person after approval (the pipeline sets ctx.approvedExecution; the idempotency key is never
    // trusted for this), or directly when a manager starts it. The approved estimate comes from the stored approval.
    const approved = ctx.approvedExecution ? await approvedRunEstimate(ctx.container, ctx.tenantId!, ctx.approvedExecution.approvalId, i.assignment_id) : null
    return await startNativeRun(ctx.container, ctx.tenantId!, i.assignment_id, approved ?? {})
  },
})

defineCapability({
  name: "office.ai_usage",
  title: "AI usage and budget",
  description: "This business's use of Sedra's own AI in the current period against its cap ({ period, used, cap, unit: usd, state: active | warning | suspended }), with a breakdown of actual (settled) cost, open reservations and simulated (fake, never real) activity. Amounts are decimal strings in US dollars; `used` includes runs in progress.",
  ...READ,
  minRole: "manager",
  input: z.object({}).strict(),
  handler: async (ctx) => {
    await assertOfficeEnabled(ctx)
    const db = await dbNow(ctx.container)
    const ai = await aiStatus(ctx, +db)
    const control = await ledgerOf(ctx.container).control().catch(() => null)
    return {
      // Stable app contract: used = settled actual cost + open reservations (real spend only), decimal strings in USD.
      period: ai.period, used: usd2(ai.used + ai.reserved), cap: usd2(ai.cap), unit: "usd", state: ai.state, ...(ai.reason ? { reason: ai.reason } : {}),
      // Additive breakdown (optional fields).
      breakdown: {
        actual: usd2(ai.used), // settled from the provider's usage fields
        reserved: usd2(ai.reserved), // pre-flight worst-case reservations of runs not yet settled
        remaining: usd2(Math.max(0, ai.cap - ai.used - ai.reserved)),
        simulated: { amount: usd2(ai.simulated), runs: ai.simulatedRuns, fake: true }, // fake-provider activity: never real spend
      },
      credit_pool: { ceiling_share: MAX_SHARE_OF_CREDITS, reserve_share: Math.round((1 - MAX_SHARE_OF_CREDITS) * 100) / 100, suspended: ai.platformSuspended },
      approval_threshold: control ? usd2(approvalThreshold(control)) : null,
      native_ai: { available: ai.native.available, reason: ai.native.reason }, as_of: db.toISOString(),
    }
  },
})

/* ------------------------------------------------------------------ personalisation */

// Specialist names and looks: office.personalisation.get / .set live in capabilities/specialist-identity.ts (PR #48,
// released standalone, not AI, no activation gate). The Living Office reads the same storage; it never redefines them.

/* ------------------------------------------------------------------ Core-side lifecycle work (jobs) */

const SYSTEM = { source_type: "system" as const, source_actor_id: "sedra", source_label: "Sedra", source_channel: "job", source_request_id: null }
const sysCtx = (container: any, tenantId: string) => ({ container, tenantId, actor: { type: "system", id: "sedra" }, channel: "rest", requestId: "job" }) as any

/**
 * Records execution conditions of running assignments (stalled, disconnected, long_running; office.ts conditionOf),
 * once per episode, as feed events with origin system. The stored lifecycle is unchanged: the executor's next report
 * clears the condition, and only a person retries (office.assignments.retry). Nothing is retried automatically.
 */
export const SWEEP_LIMIT = 2000
export async function sweepConditions(container: any, o: { now?: Date; tenants?: string[] } = {}) {
  const s = container.resolve("foulad_business_memory")
  if (o.tenants && !o.tenants.length) return { stalled: 0, disconnected: 0, long_running: 0 }
  const nowMs = +(o.now ?? (await dbNow(container)))
  // Bounded to running assignments only (index on lifecycle, last_report_at); idle and finished work is never read.
  const rows = (await s.listBusinessAssignments({ lifecycle: ["started", "in_progress"], status: "in_progress", ...(o.tenants ? { tenant_id: o.tenants } : {}) }, { take: SWEEP_LIMIT, order: { last_report_at: "ASC" } })).filter((a: any) => executionModeOf(a) !== "person")
  const byTenant = new Map<string, any[]>()
  for (const a of rows) byTenant.set(a.tenant_id, [...(byTenant.get(a.tenant_id) ?? []), a])
  const out = { stalled: 0, disconnected: 0, long_running: 0 }
  for (const [tenantId, list] of byTenant) {
    const lost = await lostConnections(container, tenantId, list.filter((a) => executionModeOf(a) === "external_assistant").map((a) => a.assignee_id))
    for (const a of list) {
      const c = conditionOf(a, nowMs, { connectionLost: !!a.assignee_id && lost.has(a.assignee_id) })
      if (!c.condition || c.condition === a.condition) continue
      await s.updateBusinessAssignments({ id: a.id, condition: c.condition, condition_at: new Date(nowMs) })
      const what = { stalled: `No heartbeat from ${a.specialist ?? "the executor"}`, disconnected: `${a.specialist ?? "The executor"} lost its connection`, long_running: `Taking longer than expected` }[c.condition]
      await logActivity(sysCtx(container, tenantId), SYSTEM, { entity_type: "assignment", entity_id: a.id, action: c.condition, summary: `${what}: ${a.title}`, details: eventDetails(a, c.condition, { condition_since: c.since, severity: c.condition === "long_running" ? "info" : "warning" }) })
      out[c.condition]++
    }
  }
  return out
}

/**
 * Creates the occurrences of recurring and scheduled assignments that are due, as queued native assignments, and
 * advances the schedule. Idempotent: the schedule is advanced with a compare-and-set on the version first. When
 * native AI is unavailable (or its budget suspended or exhausted) a Sedra AI occurrence is skipped and an alert
 * records why; workflow and assistant schedules are never affected by the AI budget.
 */
export async function materializeDue(container: any, o: { now?: Date; tenants?: string[]; available?: (tenantId: string) => Promise<{ available: boolean; reason: string | null }> } = {}) {
  const s = container.resolve("foulad_business_memory")
  if (o.tenants && !o.tenants.length) return { created: 0, skipped: 0 }
  const now = o.now ?? (await dbNow(container))
  const avail = o.available ?? ((t: string) => nativeAvailability(container, t))
  const due = await s.listBusinessAssignments({ next_run_at: { $lte: now }, status: "todo", ...(o.tenants ? { tenant_id: o.tenants } : {}) }, { take: 500 })
  const out = { created: 0, skipped: 0 }
  for (const t of due) {
    const ctx = sysCtx(container, t.tenant_id)
    const recurring = !!t.schedule?.rrule
    const next = recurring ? nextOccurrence(t.schedule, now, new Date(t.created_at)) : null
    try {
      await claimVersion(ctx, "assignment", t.id, t.version, { status: ["todo"] })
    } catch {
      continue // another worker took it
    }
    // Only Sedra-AI-funded work depends on native availability and the AI budget; workflows and assistants never do.
    const a = executionModeOf(t) === "sedra_ai" ? await avail(t.tenant_id) : { available: true, reason: null }
    if (!recurring) {
      // A one-off scheduled assignment becomes due itself.
      await s.updateBusinessAssignments({ id: t.id, next_run_at: null })
      if (!a.available) {
        await s.updateBusinessAssignments({ id: t.id, lifecycle: "blocked", status: "blocked", blocker: `Sedra's AI is not available (${a.reason})` })
        await logActivity(ctx, SYSTEM, { entity_type: "assignment", entity_id: t.id, action: "blocked", summary: `Could not start: ${t.title}`, details: eventDetails({ ...t, lifecycle: "blocked", status: "blocked" }, "blocked", { note: `native_ai_unavailable: ${a.reason}`, severity: "warning" }) })
        out.skipped++
      } else {
        await logActivity(ctx, SYSTEM, { entity_type: "assignment", entity_id: t.id, action: "due", summary: `Due now: ${t.title}`, details: eventDetails(t, "due") })
        out.created++
      }
      continue
    }
    await s.updateBusinessAssignments({ id: t.id, next_run_at: next })
    if (!a.available) {
      await logActivity(ctx, SYSTEM, { entity_type: "alert", entity_id: t.id, action: "occurrence_skipped", summary: `Skipped a scheduled run of "${t.title}": Sedra's AI is not available`, details: { specialist: t.specialist ?? null, severity: "warning", note: `native_ai_unavailable: ${a.reason}` } })
      out.skipped++
      continue
    }
    const occ = await s.createBusinessAssignments({
      tenant_id: t.tenant_id, title: t.title, detail: t.detail, specialist: t.specialist, kind: t.kind, executor: executionModeOf(t) === "workflow" ? "scheduled" : "assistant", execution_mode: executionModeOf(t) === "workflow" ? "workflow" : t.execution_mode ?? "sedra_ai",
      assignee_type: t.assignee_type, assignee_id: t.assignee_id, priority: t.priority, status: "todo", lifecycle: "queued", recurrence_of: t.id, collaborators: validCollaborators(t.collaborators),
      // The occurrence carries its template's source: a person's own recurring instruction stays a person's
      // instruction (run-assignment.ts instructionFor), and an assistant's stays quoted untrusted data.
      source_type: t.source_type ?? "system", source_actor_id: t.source_actor_id ?? "sedra", source_label: t.source_type ? t.source_label ?? null : "Sedra", source_channel: "job",
    })
    await logActivity(ctx, SYSTEM, { entity_type: "assignment", entity_id: occ.id, action: "queued", summary: `Scheduled: ${t.title}`, details: eventDetails(occ, "queued", { recurrence_of: t.id }) })
    out.created++
  }
  return out
}

export { LIFECYCLE }
