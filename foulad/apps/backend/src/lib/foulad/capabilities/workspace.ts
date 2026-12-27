import { refsWithUserDecision } from "../workforce/attention-reasons"
import { z } from "zod"
import { defineCapability, getCapability, resolveInputAliases } from "../registry"
import { FouladError } from "../errors"
import { RULE_TYPES, checkPolicies, type RuleType } from "../business-policy"
import { lastCompletePeriod, prepareReview } from "../business-review"
import { executionModeOf, lifecycleOf } from "../office"
import {
  MEMORY_LIMITS as L, assertWriteBudget, assignmentView, claimVersion, decisionView, isPerson, logActivity, planView, policyView, provenanceOf,
  recommendationView, reviewView, screenFields, svc, type Provenance,
} from "../business-memory"

/**
 * Business Workspace (AI Business Partner, docs/ai-business-partner.md): policies with enforcement, strategies,
 * plans and campaigns, tasks with dependencies, recommendations and performance reviews. Same rules as memory.ts:
 * assistants draft and propose, people decide (humanApproval: an assistant's call becomes an approval that runs as
 * the approving person), every change is versioned, attributed and logged, and all content is untrusted data.
 */
const Id = z.string().min(3).max(64)
const Title = z.string().trim().min(1).max(L.title)
const Text = z.string().trim().max(L.body)
const Version = z.number().int().min(1)
const When = z.string().datetime({ offset: true })
const R = { returnsUntrustedContent: true as const, tenantScoped: true as const, feature: "business_workspace" as const }
const READ = { ...R, action: "read" as const, scope: "memory:read" as const, minRole: "viewer" as const }
const WRITE = { ...R, action: "write" as const, scope: "memory:write" as const, minRole: "operator" as const }
const DECIDE = { ...WRITE, minRole: "manager" as const, humanApproval: true }
const Ref = z.object({ type: z.string().trim().min(2).max(40), id: z.string().max(80).optional(), capability: z.string().max(80).optional(), note: z.string().max(200).optional() }).strict()

async function one(ctx: any, list: string, id: string) {
  const [row] = await svc(ctx)[list]({ id, tenant_id: ctx.tenantId }, { take: 1 })
  if (!row) throw new FouladError("not_found", "Not found")
  return row
}
const personOnly = (ctx: any, what: string) => {
  if (!isPerson(ctx)) throw new FouladError("forbidden", `Only a person can ${what}`, { reason: "person_required" })
}
const prov = (p: Provenance) => ({ source_type: p.source_type, source_actor_id: p.source_actor_id, source_label: p.source_label, source_channel: p.source_channel })
const dates = (o: Record<string, string | undefined>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, v === null ? null : new Date(v!)]))

/** Records a person's act on another record (plan approved, policy activated, recommendation accepted) as a decision. */
export async function recordDecision(ctx: any, p: Provenance, d: { title: string; statement: string; outcome: "decided" | "rejected"; subject_type: string; subject_id: string; objective_id?: string | null; note?: string | null; reversible?: boolean }) {
  const row = await svc(ctx).createBusinessDecisions({
    tenant_id: ctx.tenantId, title: d.title.slice(0, L.title), statement: d.statement.slice(0, L.body), reversible: d.reversible ?? true, objective_id: d.objective_id ?? null,
    subject_type: d.subject_type, subject_id: d.subject_id, status: d.outcome, proposed_by_type: "person", proposed_by_id: ctx.actor.id, proposed_by_label: null, proposed_channel: ctx.channel,
    decided_by: ctx.actor.id, decided_at: new Date(), decision_note: d.note ?? null,
  })
  await logActivity(ctx, p, { entity_type: "decision", entity_id: row.id, action: d.outcome, summary: `${d.outcome === "decided" ? "Decided" : "Rejected"}: ${row.title}` })
  return row
}

/* ------------------------------------------------------------------ policies */

const RuleType = z.enum(Object.keys(RULE_TYPES) as [RuleType, ...RuleType[]])

defineCapability({
  name: "memory.policies.list",
  title: "Business policies and restrictions",
  description: "The business's policies (for example maximum discount 15%, minimum price) with status. Check a change against the active checkable policies with memory_policies_check before making it; guidelines are advisory. Proposed policies wait for a person.",
  ...READ,
  input: z.object({ status: z.array(z.enum(["proposed", "active", "rejected", "revoked", "superseded"])).max(5).optional(), id: Id.optional().describe("Read one policy by id (any status)"), limit: z.number().int().min(1).max(200).default(50) }).strict(),
  handler: async (ctx, i) => {
    const rows = await svc(ctx).listBusinessPolicies({ tenant_id: ctx.tenantId, ...(i.id ? { id: i.id } : {}), ...(i.status?.length || i.id ? (i.status?.length ? { status: i.status } : {}) : { status: ["active", "proposed"] }) }, { take: i.limit, order: { updated_at: "DESC" } })
    return { count: rows.length, policies: rows.map(policyView), rule_types: Object.entries(RULE_TYPES).map(([k, v]) => ({ rule_type: k, label: v.label, checks: v.checks })) }
  },
})

defineCapability({
  name: "memory.policies.save",
  title: "Propose or edit a business policy",
  description: "Creates a business policy or restriction. From an assistant it is only a proposal (status proposed) until a person activates it with memory_policies_decide; an AI suggestion never becomes policy by itself. A person's own policy is active at once. Checkable rule types: max_discount_percent { value }, max_discount_amount { value, currency_code }, min_price { value, currency_code }, max_price_decrease_percent { value }; use guideline for advisory text. Only proposals can be edited by assistants; pass id and if_version to edit.",
  ...WRITE,
  input: z.object({
    id: Id.optional(), if_version: Version.optional(), title: Title.optional(), statement: Text.min(1).optional(), rule_type: RuleType.optional(),
    params: z.record(z.string(), z.any()).optional(), enforcement: z.enum(["block", "warn"]).optional(), supersedes_id: Id.optional(),
  }).strict(),
  preview: async (_ctx, i) => ({ will: i.id ? "update" : "create", title: i.title, rule_type: i.rule_type, params: i.params }),
  handler: async (ctx, i) => {
    assertWriteBudget(ctx.tenantId!)
    const s = svc(ctx)
    const p = await provenanceOf(ctx)
    const cur = i.id ? await one(ctx, "listBusinessPolicies", i.id) : null
    const rule = (i.rule_type ?? cur?.rule_type) as RuleType | undefined
    if (!rule) throw new FouladError("invalid_input", "rule_type is required")
    const params = i.params ?? cur?.params ?? {}
    const pv = RULE_TYPES[rule].params.safeParse(params)
    if (!pv.success) throw new FouladError("invalid_input", `params do not match rule_type ${rule}`, { reason: "invalid_params", issues: pv.error.issues.map((x) => x.message) })
    const { fields, redactions } = screenFields({ title: i.title, statement: i.statement })
    if (!cur) {
      if (!i.title || !i.statement) throw new FouladError("invalid_input", "title and statement are required")
      if (i.supersedes_id) await one(ctx, "listBusinessPolicies", i.supersedes_id)
      const person = isPerson(ctx)
      const row = await s.createBusinessPolicies({
        tenant_id: ctx.tenantId, title: fields.title, statement: fields.statement, rule_type: rule, params: pv.data, enforcement: i.enforcement ?? "block",
        status: person ? "active" : "proposed", supersedes_id: i.supersedes_id ?? null, ...prov(p), redactions: redactions.length ? redactions : null,
        ...(person ? { decided_by: ctx.actor.id, decided_at: new Date() } : {}),
      })
      if (person) {
        if (i.supersedes_id) await s.updateBusinessPolicies({ selector: { id: i.supersedes_id, tenant_id: ctx.tenantId, status: "active" }, data: { status: "superseded" } })
        await recordDecision(ctx, p, { title: `Policy: ${row.title}`, statement: row.statement, outcome: "decided", subject_type: "policy", subject_id: row.id })
      } else await logActivity(ctx, p, { entity_type: "policy", entity_id: row.id, action: "proposed", summary: `Proposed policy: ${row.title}` })
      return { policy: policyView(row), ...(person ? {} : { message: "Proposed only. A manager or owner activates it in the Sedra app." }) }
    }
    if (i.if_version === undefined) throw new FouladError("invalid_input", "Pass if_version (the version you read)", { reason: "if_version_required" })
    if (cur.status !== "proposed" && !isPerson(ctx)) throw new FouladError("forbidden", "Only proposals can be edited by an assistant. Propose a new policy that supersedes this one (supersedes_id).", { reason: "person_required" })
    if (!["proposed", "active"].includes(cur.status)) throw new FouladError("conflict", `This policy is ${cur.status}`)
    const version = await claimVersion(ctx, "policy", cur.id, i.if_version)
    const row = await s.updateBusinessPolicies({ id: cur.id, ...(fields.title ? { title: fields.title } : {}), ...(fields.statement ? { statement: fields.statement } : {}), rule_type: rule, params: pv.data, ...(i.enforcement ? { enforcement: i.enforcement } : {}) })
    await logActivity(ctx, p, { entity_type: "policy", entity_id: cur.id, action: "updated", summary: `Updated policy: ${row.title}`, details: { version } })
    return { policy: policyView({ ...row, version }) }
  },
})

defineCapability({
  name: "memory.policies.decide",
  title: "Activate, reject or revoke a policy",
  description: "A person activates or rejects a proposed policy, or revokes an active one; pass if_version (the version you read). The act is recorded as a decision. When an assistant calls it, it only creates an approval request for exactly that version: if the policy is edited afterwards, the approval no longer applies. It is recorded under the approving person's name.",
  ...DECIDE,
  input: z.object({ id: Id, if_version: Version, outcome: z.enum(["activate", "reject", "revoke"]), note: Text.optional() }).strict(),
  preview: async (ctx, i) => ({ policy: policyView(await one(ctx, "listBusinessPolicies", i.id)), version: i.if_version, outcome: i.outcome, note: i.note ?? null }),
  handler: async (ctx, i) => {
    personOnly(ctx, "decide business policies")
    const cur = await one(ctx, "listBusinessPolicies", i.id)
    const from = i.outcome === "revoke" ? ["active"] : ["proposed"]
    const to = { activate: "active", reject: "rejected", revoke: "revoked" }[i.outcome]
    const note = i.note ? screenFields({ n: i.note }).fields.n : null
    // The version the decision was made on (stored in the approval request when an assistant asked): content edited
    // after the request fails with version_mismatch instead of being activated unseen.
    await claimVersion(ctx, "policy", cur.id, i.if_version, { status: from, set: { status: to, decided_by: ctx.actor.id, decision_note: note } })
    const row = await svc(ctx).updateBusinessPolicies({ id: cur.id, decided_at: new Date() })
    if (to === "active" && cur.supersedes_id) await svc(ctx).updateBusinessPolicies({ selector: { id: cur.supersedes_id, tenant_id: ctx.tenantId, status: "active" }, data: { status: "superseded" } })
    const p = await provenanceOf(ctx)
    await recordDecision(ctx, p, { title: `Policy ${to}: ${cur.title}`, statement: cur.statement, outcome: i.outcome === "reject" ? "rejected" : "decided", subject_type: "policy", subject_id: cur.id, note })
    return { policy: policyView(row) }
  },
})

defineCapability({
  name: "memory.policies.check",
  title: "Check a change against business policies",
  description: "Before proposing a change, checks a capability call (for example promotions.create with its input) against the business's active policies. Returns violations and the guidelines. Advisory: Sedra reports them; a person decides whether to change the policy or the proposal.",
  ...READ,
  input: z.object({ capability: z.string().min(3).max(80), input: z.record(z.string(), z.any()).default({}) }).strict(),
  handler: async (ctx, i) => {
    const cap = getCapability(i.capability)
    if (!cap) throw new FouladError("not_found", "Unknown capability")
    const parsed = cap.input.safeParse(resolveInputAliases(cap, i.input).input)
    if (!parsed.success) throw new FouladError("invalid_input", "The capability input is not valid", { reason: "invalid_capability_input" })
    const r = await checkPolicies(ctx, cap.name, parsed.data)
    const guidelines = await svc(ctx).listBusinessPolicies({ tenant_id: ctx.tenantId, status: "active", rule_type: "guideline" }, { take: 50 })
    return { capability: cap.name, checked: !!r, within_policies: !(r?.violations ?? []).some((v) => v.enforcement === "block"), violations: r?.violations ?? [], guidelines: guidelines.map(policyView) }
  },
})

/* ------------------------------------------------------------------ plans, strategies, campaigns */

defineCapability({
  name: "memory.plans.list",
  title: "Strategies, plans and campaigns",
  description: "The business's strategies, plans and campaigns with status (draft, proposed, approved, active, completed, abandoned, rejected), optionally for one objective.",
  ...READ,
  input: z.object({ status: z.array(z.enum(["draft", "proposed", "approved", "active", "completed", "abandoned", "rejected"])).max(7).optional(), kind: z.enum(["strategy", "plan", "campaign"]).optional(), objective_id: Id.optional(), limit: z.number().int().min(1).max(100).default(30) }).strict(),
  handler: async (ctx, i) => {
    const rows = await svc(ctx).listBusinessPlans({ tenant_id: ctx.tenantId, ...(i.status?.length ? { status: i.status } : {}), ...(i.kind ? { kind: i.kind } : {}), ...(i.objective_id ? { objective_id: i.objective_id } : {}) }, { take: i.limit, order: { updated_at: "DESC" } })
    return { count: rows.length, plans: rows.map((p: any) => planView(p, { truncate: 500 })) }
  },
})

defineCapability({
  name: "memory.plans.get",
  title: "A plan with its tasks",
  description: "One strategy, plan or campaign in full, with its tasks (dependencies, progress and blockers) and the decisions taken on it.",
  ...READ,
  input: z.object({ id: Id }).strict(),
  handler: async (ctx, i) => {
    const p = await one(ctx, "listBusinessPlans", i.id)
    const [tasks, decisions] = await Promise.all([
      svc(ctx).listBusinessAssignments({ tenant_id: ctx.tenantId, plan_id: p.id }, { take: 500, order: { created_at: "ASC" } }),
      svc(ctx).listBusinessDecisions({ tenant_id: ctx.tenantId, subject_type: "plan", subject_id: p.id }, { take: 50, order: { created_at: "DESC" } }),
    ])
    const done = new Set<string>(tasks.filter((t: any) => t.status === "done").map((t: any) => t.id))
    const live = tasks.filter((t: any) => t.status !== "cancelled")
    return { plan: planView(p), tasks: tasks.map((t: any) => assignmentView(t, done)), progress: { done: done.size, total: live.length, percent: live.length ? Math.round((done.size / live.length) * 100) : 0 }, decisions: decisions.map(decisionView) }
  },
})

defineCapability({
  name: "memory.plans.save",
  title: "Draft or propose a plan, strategy or campaign",
  description: "Creates or edits a strategy, plan or campaign (kind) towards an objective. Assistants create drafts and can mark them proposed; approving, activating, completing or abandoning is done by a person with memory_plans_decide. Approved and active plans can only be edited by a person. Add the steps as tasks with memory_assignments_save (plan_id).",
  ...WRITE,
  input: z.object({
    id: Id.optional(), if_version: Version.optional(), kind: z.enum(["strategy", "plan", "campaign"]).optional(), objective_id: Id.nullable().optional(),
    title: Title.optional(), summary: z.string().trim().max(500).optional(), body: Text.optional(), period_start: When.optional(), period_end: When.optional(),
    status: z.enum(["draft", "proposed"]).optional(),
  }).strict(),
  preview: async (_ctx, i) => ({ will: i.id ? "update" : "create", title: i.title, status: i.status ?? "draft" }),
  handler: async (ctx, i) => {
    assertWriteBudget(ctx.tenantId!)
    const s = svc(ctx)
    const p = await provenanceOf(ctx)
    if (i.objective_id) await one(ctx, "listBusinessObjectives", i.objective_id)
    const { fields, redactions } = screenFields({ title: i.title, summary: i.summary, body: i.body })
    const data: any = { ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)), ...dates({ period_start: i.period_start, period_end: i.period_end }), ...(i.kind ? { kind: i.kind } : {}), ...(i.objective_id !== undefined ? { objective_id: i.objective_id } : {}), ...(i.status ? { status: i.status } : {}), ...(redactions.length ? { redactions } : {}) }
    if (!i.id) {
      if (!i.title) throw new FouladError("invalid_input", "title is required")
      const row = await s.createBusinessPlans({ tenant_id: ctx.tenantId, status: "draft", ...data, ...prov(p) })
      await logActivity(ctx, p, { entity_type: "plan", entity_id: row.id, action: row.status === "proposed" ? "proposed" : "drafted", summary: `${row.kind === "campaign" ? "Campaign" : row.kind === "strategy" ? "Strategy" : "Plan"} ${row.status}: ${row.title}` })
      return { plan: planView(row) }
    }
    if (i.if_version === undefined) throw new FouladError("invalid_input", "Pass if_version (the version you read)", { reason: "if_version_required" })
    const cur = await one(ctx, "listBusinessPlans", i.id)
    if (!["draft", "proposed"].includes(cur.status) && !isPerson(ctx)) throw new FouladError("forbidden", `This plan is ${cur.status}; only a person can change it`, { reason: "person_required" })
    const version = await claimVersion(ctx, "plan", cur.id, i.if_version)
    const row = await s.updateBusinessPlans({ id: cur.id, ...data })
    await logActivity(ctx, p, { entity_type: "plan", entity_id: cur.id, action: "updated", summary: `Updated plan: ${row.title}`, details: { fields: Object.keys(data), version } })
    return { plan: planView({ ...row, version }) }
  },
})

const PLAN_MOVES: Record<string, { from: string[]; to: string; verb: string }> = {
  approve: { from: ["draft", "proposed"], to: "approved", verb: "Approved" },
  reject: { from: ["draft", "proposed"], to: "rejected", verb: "Rejected" },
  activate: { from: ["approved"], to: "active", verb: "Started" },
  complete: { from: ["approved", "active"], to: "completed", verb: "Completed" },
  abandon: { from: ["draft", "proposed", "approved", "active"], to: "abandoned", verb: "Abandoned" },
}

defineCapability({
  name: "memory.plans.decide",
  title: "Approve, start, complete or abandon a plan",
  description: "A person approves or rejects a proposed strategy, plan or campaign, starts it, completes it or abandons it. Recorded as a decision. When an assistant calls it, it only creates an approval request; it is recorded under the approving person's name.",
  ...DECIDE,
  input: z.object({ id: Id, outcome: z.enum(["approve", "reject", "activate", "complete", "abandon"]), note: Text.optional() }).strict(),
  approvalBinding: async (ctx, i) => ({ version: (await one(ctx, "listBusinessPlans", i.id)).version }),
  preview: async (ctx, i) => ({ plan: planView(await one(ctx, "listBusinessPlans", i.id), { truncate: 1000 }), outcome: i.outcome, note: i.note ?? null }),
  handler: async (ctx, i) => {
    personOnly(ctx, "decide plans")
    const cur = await one(ctx, "listBusinessPlans", i.id)
    const m = PLAN_MOVES[i.outcome]
    if (!m.from.includes(cur.status)) throw new FouladError("conflict", `A ${cur.status} plan cannot be ${i.outcome}d`, { reason: "invalid_transition", current_status: cur.status })
    await claimVersion(ctx, "plan", cur.id, cur.version, { status: m.from, set: { status: m.to, decided_by: ctx.actor.id } })
    const row = await svc(ctx).updateBusinessPlans({ id: cur.id, decided_at: new Date() })
    const note = i.note ? screenFields({ n: i.note }).fields.n : null
    await recordDecision(ctx, await provenanceOf(ctx), { title: `${m.verb} ${cur.kind}: ${cur.title}`, statement: cur.summary || cur.title, outcome: i.outcome === "reject" ? "rejected" : "decided", subject_type: "plan", subject_id: cur.id, objective_id: cur.objective_id, note })
    return { plan: planView(row) }
  },
})

/* ------------------------------------------------------------------ assignments (tasks) */

const OPEN = ["todo", "in_progress", "blocked"]

/** Rejects unknown dependencies and cycles (A depends on B depends on A). Pure over the business's tasks. */
export function assertDependencies(all: Array<{ id: string; depends_on?: string[] | null }>, selfId: string | null, deps: string[]) {
  const byId = new Map(all.map((a) => [a.id, a]))
  const unknown = deps.filter((d) => !byId.has(d))
  if (unknown.length) throw new FouladError("invalid_input", "Unknown tasks in depends_on", { reason: "unknown_dependency", ids: unknown })
  if (selfId && deps.includes(selfId)) throw new FouladError("invalid_input", "A task cannot depend on itself", { reason: "dependency_cycle" })
  if (!selfId) return
  const seen = new Set<string>()
  const stack = [...deps]
  while (stack.length) {
    const x = stack.pop()!
    if (x === selfId) throw new FouladError("invalid_input", "These dependencies would create a cycle", { reason: "dependency_cycle" })
    if (seen.has(x)) continue
    seen.add(x)
    stack.push(...((byId.get(x)?.depends_on as string[]) ?? []))
  }
}

defineCapability({
  name: "memory.assignments.list",
  title: "Tasks and assignments",
  description: "Tasks with owner (person, assistant or role), executor (team, assistant or scheduled job), priority, status, progress, blockers, dependencies (waiting_on, ready) and due dates. Open tasks by default, blocked and overdue first.",
  ...READ,
  input: z.object({
    status: z.array(z.enum(["todo", "in_progress", "blocked", "done", "cancelled"])).max(5).optional(), plan_id: Id.optional(), objective_id: Id.optional(),
    assignee_id: z.string().max(80).optional(), executor: z.enum(["person", "assistant", "scheduled"]).optional(), limit: z.number().int().min(1).max(200).default(50), offset: z.number().int().min(0).default(0),
  }).strict(),
  handler: async (ctx, i) => {
    const all = await svc(ctx).listBusinessAssignments({ tenant_id: ctx.tenantId }, { take: 2000, order: { updated_at: "DESC" } })
    const done = new Set<string>(all.filter((a: any) => a.status === "done").map((a: any) => a.id))
    const st = i.status?.length ? i.status : OPEN
    const now = Date.now()
    const rows = all.filter((a: any) => st.includes(a.status) && (!i.plan_id || a.plan_id === i.plan_id) && (!i.objective_id || a.objective_id === i.objective_id) && (!i.assignee_id || a.assignee_id === i.assignee_id) && (!i.executor || a.executor === i.executor))
      .sort((a: any, b: any) => (a.status === "blocked" ? 0 : 1) - (b.status === "blocked" ? 0 : 1) || (a.due_at && +new Date(a.due_at) < now ? 0 : 1) - (b.due_at && +new Date(b.due_at) < now ? 0 : 1))
    return { count: rows.length, assignments: rows.slice(i.offset, i.offset + i.limit).map((a: any) => assignmentView(a, done)) }
  },
})

defineCapability({
  name: "memory.assignments.save",
  title: "Create or update a task",
  description: "Creates a task (title, plan or objective, owner, executor, priority, due date, dependencies) or updates one (pass id and if_version): status, progress 0-100, blocker, result note and links to what was done (refs, for example { type: approval, id } or { type: website_draft }). A blocked task makes the specialist ask the person only when awaiting_user is true (the block waits for the person's decision); leave it out for any other block. A task cannot start or finish while a task it depends on is not done. Executor 'assistant' means an assistant does it when the merchant works with one; nothing runs in the background. Reassigning or cancelling a person's task is done by a person.",
  ...WRITE,
  input: z.object({
    id: Id.optional(), if_version: Version.optional(), plan_id: Id.nullable().optional(), objective_id: Id.nullable().optional(),
    title: Title.optional(), detail: Text.optional(), executor: z.enum(["person", "assistant", "scheduled"]).optional(),
    assignee: z.object({ type: z.enum(["person", "assistant", "role", "unassigned"]), id: z.string().max(80).optional() }).strict().optional(),
    priority: z.enum(["low", "normal", "high", "urgent"]).optional(), status: z.enum(["todo", "in_progress", "blocked", "done", "cancelled"]).optional(),
    progress: z.number().int().min(0).max(100).optional(), blocker: z.string().trim().max(500).nullable().optional(), depends_on: z.array(Id).max(20).optional(),
    due_at: When.nullable().optional(), result_note: Text.optional(), refs: z.array(Ref).max(20).optional(), awaiting_user: z.boolean().optional(),
  }).strict(),
  preview: async (_ctx, i) => ({ will: i.id ? "update" : "create", title: i.title, status: i.status }),
  handler: async (ctx, i) => {
    assertWriteBudget(ctx.tenantId!)
    const s = svc(ctx)
    const p = await provenanceOf(ctx)
    if (i.plan_id) await one(ctx, "listBusinessPlans", i.plan_id)
    if (i.objective_id) await one(ctx, "listBusinessObjectives", i.objective_id)
    if (i.assignee?.type === "assistant" && i.assignee.id && i.assignee.id !== ctx.actor.id) {
      const { TENANT_MODULE } = require("../../../modules/tenant")
      const seat = await ctx.container.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: ctx.tenantId, actor_type: "api_client", actor_id: i.assignee.id }, { take: 1 })
      if (!seat.length) throw new FouladError("invalid_input", "That assistant is not connected to this business", { reason: "unknown_assignee" })
    }
    if (i.assignee?.type === "person" && i.assignee.id) {
      const { TENANT_MODULE } = require("../../../modules/tenant")
      const seat = await ctx.container.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: ctx.tenantId, actor_type: "user", actor_id: i.assignee.id }, { take: 1 })
      if (!seat.length) throw new FouladError("invalid_input", "That person is not on this business's team", { reason: "unknown_assignee" })
    }
    const all = await s.listBusinessAssignments({ tenant_id: ctx.tenantId }, { take: 2000, select: ["id", "depends_on", "status"] })
    const cur = i.id ? await one(ctx, "listBusinessAssignments", i.id) : null
    const deps = i.depends_on ?? cur?.depends_on ?? []
    if (i.depends_on) assertDependencies(all, cur?.id ?? null, i.depends_on)
    const status = i.status ?? cur?.status ?? "todo"
    if (["in_progress", "done"].includes(status) && status !== cur?.status) {
      const open = deps.filter((d: string) => all.find((a: any) => a.id === d)?.status !== "done")
      if (open.length) throw new FouladError("conflict", "Tasks this one depends on are not done yet", { reason: "dependencies_open", waiting_on: open })
    }
    if (status === "blocked" && !(i.blocker ?? cur?.blocker)) throw new FouladError("invalid_input", "Say what blocks the task (blocker)")
    // Sedra AI and workflow assignments (Living Office) change only through people-only office actions
    // (office.assignments.create/cancel/retry, office.ai_run.start): an assistant cannot rewrite their instruction,
    // re-queue a stopped one (an AI retry) or cancel one, nor create a scheduled (workflow) task.
    if (!isPerson(ctx) && ((cur && ["sedra_ai", "workflow"].includes(executionModeOf(cur))) || i.executor === "scheduled")) {
      throw new FouladError("forbidden", "Sedra AI and scheduled work is changed by a person in the Sedra app", { reason: "person_required" })
    }
    if (cur && !isPerson(ctx) && cur.assignee_type === "person" && cur.source_type === "person") {
      if ((i.assignee && (i.assignee.type !== cur.assignee_type || i.assignee.id !== cur.assignee_id)) || i.status === "cancelled") {
        throw new FouladError("forbidden", "Reassigning or cancelling a person's task is done by a person", { reason: "person_required" })
      }
    }
    // Who reads a task's words follows its executor and assignee (assistant-minimise.ts): only its author or a person changes them.
    if (cur && !isPerson(ctx) && cur.source_actor_id !== ctx.actor.id) {
      if ((i.executor && i.executor !== cur.executor) || (i.assignee && (i.assignee.type !== cur.assignee_type || (i.assignee.id ?? null) !== (cur.assignee_id ?? null)))) {
        throw new FouladError("forbidden", "Who carries out this task is changed by a person", { reason: "person_required" })
      }
    }
    const { fields, redactions } = screenFields({ title: i.title, detail: i.detail, blocker: i.blocker ?? undefined, result_note: i.result_note })
    const data: any = {
      ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)), ...(i.blocker === null ? { blocker: null } : {}),
      ...(i.plan_id !== undefined ? { plan_id: i.plan_id } : {}), ...(i.objective_id !== undefined ? { objective_id: i.objective_id } : {}),
      ...(i.executor ? { executor: i.executor } : {}), ...(i.assignee ? { assignee_type: i.assignee.type, assignee_id: i.assignee.id ?? null } : {}),
      ...(i.priority ? { priority: i.priority } : {}), ...(i.status ? { status: i.status } : {}), ...(i.progress !== undefined ? { progress: i.progress } : {}),
      ...(i.depends_on ? { depends_on: i.depends_on } : {}), ...(i.due_at !== undefined ? { due_at: i.due_at ? new Date(i.due_at) : null } : {}),
      ...(i.refs ? { refs: [...(cur?.refs ?? []), ...i.refs.filter((r) => r.type !== "user_decision")].slice(-49) } : {}), ...(redactions.length ? { redactions } : {}),
    }
    // A blocked task asks the person only when it is marked as waiting for their decision (awaiting_user); see workforce/attention-reasons.ts.
    if (i.refs || i.status || i.awaiting_user !== undefined) {
      data.refs = refsWithUserDecision(data.refs ?? cur?.refs ?? [], status === "blocked", i.awaiting_user ?? ((i.refs ?? []).some((r) => r.type === "user_decision") ? true : undefined))
    }
    if (status === "done" && cur?.status !== "done") Object.assign(data, { completed_at: new Date(), progress: 100, blocker: null })
    // Living Office: a status change through this capability keeps the detailed lifecycle consistent (office.ts).
    if (cur && i.status && i.status !== cur.status) data.lifecycle = lifecycleOf({ status: i.status })
    if (status !== "blocked" && cur?.status === "blocked" && i.blocker === undefined) data.blocker = null
    if (!cur) {
      if (!i.title) throw new FouladError("invalid_input", "title is required")
      if (all.filter((a: any) => OPEN.includes(a.status)).length >= 500) throw new FouladError("conflict", "At most 500 open tasks per business", { reason: "assignment_limit" })
      const row = await s.createBusinessAssignments({ tenant_id: ctx.tenantId, ...data, ...prov(p) })
      await logActivity(ctx, p, { entity_type: "assignment", entity_id: row.id, action: "created", summary: `Task: ${row.title}`, details: { assignee: { type: row.assignee_type, id: row.assignee_id }, executor: row.executor } })
      return { assignment: assignmentView(row, new Set(all.filter((a: any) => a.status === "done").map((a: any) => a.id))) }
    }
    if (i.if_version === undefined) throw new FouladError("invalid_input", "Pass if_version (the version you read)", { reason: "if_version_required" })
    const version = await claimVersion(ctx, "assignment", cur.id, i.if_version)
    const row = await s.updateBusinessAssignments({ id: cur.id, ...data })
    const action = i.status && i.status !== cur.status ? i.status : "updated"
    await logActivity(ctx, p, { entity_type: "assignment", entity_id: cur.id, action, summary: `${action === "updated" ? "Updated" : `Task ${action.replace("_", " ")}`}: ${row.title}`, details: { fields: Object.keys(data), version, ...(row.blocker ? { blocker: row.blocker } : {}) } })
    return { assignment: assignmentView({ ...row, version }, new Set(all.filter((a: any) => a.status === "done").map((a: any) => a.id))) }
  },
})

/* ------------------------------------------------------------------ recommendations */

const Evidence = z.object({ source: z.string().trim().min(2).max(80), summary: z.string().trim().min(1).max(500), as_of: When.optional() }).strict()

defineCapability({
  name: "memory.recommendations.list",
  title: "AI recommendations",
  description: "Recommendations made by assistants with their evidence and any proposed change, and whether a person accepted or rejected them.",
  ...READ,
  input: z.object({ status: z.array(z.enum(["proposed", "accepted", "rejected", "expired", "implemented"])).max(5).optional(), objective_id: Id.optional(), plan_id: Id.optional(), limit: z.number().int().min(1).max(100).default(30) }).strict(),
  handler: async (ctx, i) => {
    const rows = await svc(ctx).listBusinessRecommendations({ tenant_id: ctx.tenantId, ...(i.status?.length ? { status: i.status } : {}), ...(i.objective_id ? { objective_id: i.objective_id } : {}), ...(i.plan_id ? { plan_id: i.plan_id } : {}) }, { take: i.limit, order: { updated_at: "DESC" } })
    return { count: rows.length, recommendations: rows.map(recommendationView) }
  },
})

defineCapability({
  name: "memory.recommendations.propose",
  title: "Recommend something to the business",
  description: "Records a recommendation with its evidence (which Sedra tools and figures it is based on, e.g. { source: reports_product_performance, summary }) and, optionally, the concrete change you propose (proposed_action: capability and input, checked against the business's policies). A person accepts or rejects it in the Sedra app; accepting never runs the change by itself: the change is then made through the normal tool and its approvals.",
  ...WRITE,
  input: z.object({
    category: z.enum(["pricing", "merchandising", "marketing", "website", "operations", "customers", "other"]).default("other"), title: Title, body: Text.min(1),
    evidence: z.array(Evidence).min(1).max(10), proposed_action: z.object({ capability: z.string().min(3).max(80), input: z.record(z.string(), z.any()).default({}), note: z.string().max(300).optional() }).strict().optional(),
    objective_id: Id.optional(), plan_id: Id.optional(), expires_at: When.optional(),
  }).strict(),
  preview: async (_ctx, i) => ({ will_propose: i.title, proposed_action: i.proposed_action?.capability ?? null }),
  handler: async (ctx, i) => {
    assertWriteBudget(ctx.tenantId!)
    if (i.objective_id) await one(ctx, "listBusinessObjectives", i.objective_id)
    if (i.plan_id) await one(ctx, "listBusinessPlans", i.plan_id)
    let policy: any = null
    if (i.proposed_action) {
      const cap = getCapability(i.proposed_action.capability)
      if (!cap || !cap.tenantScoped || cap.platformOnly) throw new FouladError("invalid_input", "proposed_action must name a business capability", { reason: "unknown_capability" })
      const parsed = cap.input.safeParse(resolveInputAliases(cap, i.proposed_action.input).input)
      if (!parsed.success) throw new FouladError("invalid_input", "proposed_action.input is not valid for that capability", { reason: "invalid_capability_input" })
      const r = await checkPolicies(ctx, cap.name, parsed.data)
      if (r?.violations.length) policy = r.violations
    }
    const p = await provenanceOf(ctx)
    const { fields, redactions } = screenFields({ title: i.title, body: i.body, evidence: i.evidence })
    const row = await svc(ctx).createBusinessRecommendations({
      tenant_id: ctx.tenantId, category: i.category, title: fields.title, body: fields.body, evidence: fields.evidence, proposed_action: i.proposed_action ?? null,
      objective_id: i.objective_id ?? null, plan_id: i.plan_id ?? null, status: "proposed", expires_at: i.expires_at ? new Date(i.expires_at) : null, ...prov(p), redactions: redactions.length ? redactions : null,
    })
    await logActivity(ctx, p, { entity_type: "recommendation", entity_id: row.id, action: "proposed", summary: `Recommendation: ${row.title}` })
    return { recommendation: recommendationView(row), ...(policy ? { policy_violations: policy, notice: "The proposed change breaks active business policies (advisory). A person decides whether to change the policy or the proposal." } : {}) }
  },
})

defineCapability({
  name: "memory.recommendations.respond",
  title: "Accept or reject a recommendation",
  description: "A person accepts or rejects a recommendation (recorded as a decision). Accepting can also create a task to carry it out. When an assistant calls it, it only creates an approval request.",
  ...DECIDE,
  input: z.object({ id: Id, outcome: z.enum(["accept", "reject"]), note: Text.optional(), create_task: z.boolean().default(false) }).strict(),
  preview: async (ctx, i) => ({ recommendation: recommendationView(await one(ctx, "listBusinessRecommendations", i.id)), outcome: i.outcome }),
  handler: async (ctx, i) => {
    personOnly(ctx, "accept or reject recommendations")
    const cur = await one(ctx, "listBusinessRecommendations", i.id)
    const note = i.note ? screenFields({ n: i.note }).fields.n : null
    const to = i.outcome === "accept" ? "accepted" : "rejected"
    await claimVersion(ctx, "recommendation", cur.id, cur.version, { status: ["proposed"], set: { status: to, decided_by: ctx.actor.id, decision_note: note } })
    const p = await provenanceOf(ctx)
    const d = await recordDecision(ctx, p, { title: `${i.outcome === "accept" ? "Accepted" : "Rejected"} recommendation: ${cur.title}`, statement: cur.body, outcome: i.outcome === "accept" ? "decided" : "rejected", subject_type: "recommendation", subject_id: cur.id, objective_id: cur.objective_id, note })
    const row = await svc(ctx).updateBusinessRecommendations({ id: cur.id, decided_at: new Date(), decision_id: d.id })
    let task: any = null
    if (i.outcome === "accept" && i.create_task) {
      task = await svc(ctx).createBusinessAssignments({
        tenant_id: ctx.tenantId, title: cur.title, detail: cur.proposed_action ? `Carry out ${cur.proposed_action.capability} as recommended.` : cur.body.slice(0, L.body),
        executor: cur.proposed_action ? "assistant" : "person", assignee_type: cur.proposed_action ? "assistant" : "person", assignee_id: cur.proposed_action ? cur.source_actor_id : ctx.actor.id,
        plan_id: cur.plan_id, objective_id: cur.objective_id, refs: [{ type: "recommendation", id: cur.id }], ...prov(p),
      })
      await logActivity(ctx, p, { entity_type: "assignment", entity_id: task.id, action: "created", summary: `Task: ${task.title}` })
    }
    return { recommendation: recommendationView(row), decision: decisionView(d), ...(task ? { task: assignmentView(task) } : {}) }
  },
})

/* ------------------------------------------------------------------ reviews */

defineCapability({
  name: "memory.reviews.list",
  title: "Performance reviews",
  description: "Weekly and monthly performance reviews prepared by Sedra from business data (KPIs against targets, tasks, decisions, approvals), with the person's review notes.",
  ...READ,
  input: z.object({ limit: z.number().int().min(1).max(52).default(10) }).strict(),
  handler: async (ctx, i) => {
    const rows = await svc(ctx).listBusinessReviews({ tenant_id: ctx.tenantId }, { take: i.limit, order: { period_end: "DESC" } })
    return { count: rows.length, reviews: rows.map((r: any) => reviewView(r)) }
  },
})

defineCapability({
  name: "memory.reviews.get",
  title: "Review pack",
  description: "One performance review with its full pack: KPI values for the period and to date against targets and pace, completed, blocked and overdue tasks, decisions, pending proposals and approvals, and policy denials.",
  ...READ,
  input: z.object({ id: Id }).strict(),
  handler: async (ctx, i) => reviewView(await one(ctx, "listBusinessReviews", i.id), { full: true }),
})

defineCapability({
  name: "memory.reviews.prepare",
  title: "Prepare a review pack now",
  description: "Prepares a performance review pack from Sedra data for a period (default: the last 7 days). Weekly and monthly packs are also prepared automatically by a scheduled Sedra job; this is for an on-demand review.",
  ...WRITE,
  input: z.object({ from: When.optional(), to: When.optional(), cadence: z.enum(["on_demand", "weekly", "monthly"]).default("on_demand") }).strict(),
  preview: async (_ctx, i) => ({ will_prepare: i }),
  handler: async (ctx, i) => {
    assertWriteBudget(ctx.tenantId!)
    let from: Date, to: Date
    if (i.cadence !== "on_demand") ({ from, to } = lastCompletePeriod(i.cadence, new Date()))
    else { to = i.to ? new Date(i.to) : new Date(); from = i.from ? new Date(i.from) : new Date(to.getTime() - 7 * 864e5) }
    if (from >= to || to.getTime() - from.getTime() > 366 * 864e5) throw new FouladError("invalid_input", "from must be before to, and the period at most a year")
    const r = await prepareReview(ctx.container, ctx.tenantId!, i.cadence, from, to, await provenanceOf(ctx))
    return { review: reviewView(r.review, { full: true }), created: r.created }
  },
})

defineCapability({
  name: "memory.reviews.complete",
  title: "Record review notes",
  description: "A person marks a review as reviewed with notes (for example what to change next). When an assistant calls it, the notes become an approval request for a person.",
  ...DECIDE,
  input: z.object({ id: Id, notes: Text.min(1) }).strict(),
  preview: async (ctx, i) => ({ review: reviewView(await one(ctx, "listBusinessReviews", i.id)), notes: i.notes }),
  handler: async (ctx, i) => {
    personOnly(ctx, "complete reviews")
    const cur = await one(ctx, "listBusinessReviews", i.id)
    const notes = screenFields({ n: i.notes }).fields.n
    const row = await svc(ctx).updateBusinessReviews({ id: cur.id, status: "reviewed", reviewed_by: ctx.actor.id, reviewed_at: new Date(), notes })
    await logActivity(ctx, await provenanceOf(ctx), { entity_type: "review", entity_id: cur.id, action: "reviewed", summary: "Review completed" })
    return { review: reviewView(row) }
  },
})

/* ------------------------------------------------------------------ settings */

const settingsView = (s: any) => ({ review_cadence: s?.review_cadence ?? "weekly", retention_days: s?.retention_days ?? null, updated_by: s?.updated_by ?? null })

defineCapability({
  name: "memory.settings.get",
  title: "Workspace settings",
  description: "How often Sedra prepares performance reviews (weekly, monthly or off) and how long superseded history is kept.",
  ...READ,
  input: z.object({}).strict(),
  handler: async (ctx) => settingsView((await svc(ctx).listWorkspaceSettings({ tenant_id: ctx.tenantId }, { take: 1 }))[0]),
})

defineCapability({
  name: "memory.settings.set",
  title: "Change workspace settings",
  description: "Sets the review cadence (weekly, monthly, off) and retention (days to keep superseded and archived memory, closed tasks and old activity; null keeps them). A person's setting; an assistant's call becomes an approval request.",
  ...DECIDE,
  input: z.object({ review_cadence: z.enum(["weekly", "monthly", "off"]).optional(), retention_days: z.number().int().min(30).max(3650).nullable().optional() }).strict(),
  preview: async (_ctx, i) => ({ will_set: i }),
  handler: async (ctx, i) => {
    personOnly(ctx, "change workspace settings")
    const s = svc(ctx)
    const [cur] = await s.listWorkspaceSettings({ tenant_id: ctx.tenantId }, { take: 1 })
    const data: any = { ...(i.review_cadence ? { review_cadence: i.review_cadence } : {}), ...(i.retention_days !== undefined ? { retention_days: i.retention_days } : {}), updated_by: ctx.actor.id }
    const row = cur ? await s.updateWorkspaceSettings({ id: cur.id, ...data }) : await s.createWorkspaceSettings({ tenant_id: ctx.tenantId, ...data })
    await logActivity(ctx, await provenanceOf(ctx), { entity_type: "settings", entity_id: row.id, action: "updated", summary: "Workspace settings changed", details: i })
    return settingsView(row)
  },
})
