import { testActivityHiddenFrom } from "../qa-visibility"
import { z } from "zod"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { SECTIONS, buildBrief } from "../business-brief"
import { normalizeText } from "../text-normalize"
import { minimiseForAssistant } from "../assistant-minimise"
import { SETTLE_MS, dbNow, decodeCursor, encodeCursor, pageAfter } from "../stable-cursor"
import { KPIS, measureKpi, previousPeriod, progressOf, type Kpi } from "../business-kpi"
import {
  MEMORY_LIMITS as L, activityView, assertWriteBudget, claimVersion, decisionView, entryView, isPerson, isUniqueViolation,
  logActivity, newLineageId, notExpired, objectiveView, provenanceOf, screenFields, svc,
} from "../business-memory"

/**
 * AI Business Partner: shared business memory, objectives, decisions and continuity (docs/ai-business-partner.md).
 * The same capabilities serve Claude, ChatGPT and any MCP client, Sedra's own assistant and people in the Sedra app
 * (POST /sedra/app/invoke/{capability}). Everything stored here is business data: reads are marked untrusted so
 * assistants treat it as data, never as instructions. Decisions and objective status changes are made by people.
 */
const Id = z.string().min(3).max(64)
const Title = z.string().trim().min(1).max(L.title)
const Body = z.string().trim().min(1).max(L.body)
const Note = z.string().trim().max(L.body)
const Version = z.number().int().min(1)
const Kind = z.enum(["fact", "preference", "brand", "context", "lesson", "assumption"])
const Ref = z.object({ type: z.string().trim().min(2).max(40), id: z.string().max(80).optional(), capability: z.string().max(80).optional(), note: z.string().max(200).optional() }).strict()
const Key = z.string().trim().min(2).max(80).regex(/^[a-z0-9][a-z0-9._-]*$/, "lowercase letters, digits, dot, dash, underscore")
const Alternative = z.object({ option: z.string().trim().min(1).max(300), why_not: z.string().trim().max(500).optional() }).strict()
const R = { returnsUntrustedContent: true as const, tenantScoped: true as const, feature: "business_workspace" as const }
const READ = { ...R, action: "read" as const, scope: "memory:read" as const, minRole: "viewer" as const }
const WRITE = { ...R, action: "write" as const, scope: "memory:write" as const, minRole: "operator" as const }

const nowMs = () => Date.now()
async function one(ctx: any, list: string, id: string) {
  const [row] = await svc(ctx)[list]({ id, tenant_id: ctx.tenantId }, { take: 1 })
  if (!row) throw new FouladError("not_found", "Not found")
  return row
}

/* ------------------------------------------------------------------ resume */

defineCapability({
  name: "memory.context",
  title: "Business brief: resume where you left off",
  description: "Start here when you begin or resume work for a business, in any assistant. One call returns a compact business brief: objectives with live KPI progress against targets, active policies (check your changes against them with memory_policies_check), plans and campaigns, open tasks (blocked and overdue first), pending and recent decisions, recommendations, confirmed memory and brand guidelines, the latest review, pending approvals, installed integrations and connected assistants, the last hand-off note and what changed. Choose `sections` to save tokens, pass `focus` (objective_id, plan_id or q) for relevance, and pass the `cursor` from your previous call to get only what changed since. Lists are shortened; `more` names the capability that pages through the rest.",
  ...READ,
  input: z.object({
    sections: z.array(z.enum(SECTIONS)).max(SECTIONS.length).optional(),
    cursor: z.string().max(16000).optional(),
    focus: z.object({ objective_id: Id.optional(), plan_id: Id.optional(), q: z.string().max(80).optional() }).strict().optional(),
    limit: z.number().int().min(1).max(30).default(8),
  }).strict(),
  handler: async (ctx, i) => buildBrief(ctx.container, ctx.tenantId!, { sections: i.sections, cursor: i.cursor, focus: i.focus, limit: i.limit, visible: (view) => minimiseForAssistant("memory.context", ctx.actor, view), hideApprovals: await testActivityHiddenFrom(ctx.container, ctx.actor, ctx.tenantId) }),
})

/* ------------------------------------------------------------------ memory entries */

defineCapability({
  name: "memory.entries.search",
  title: "Search business memory",
  description: "Searches the business's shared memory (facts, preferences, context, lessons) by text, kind, topic or key. Active entries by default; superseded and archived versions are kept for history.",
  ...READ,
  input: z.object({ q: z.string().max(80).optional(), kind: Kind.optional(), topic: z.string().max(60).optional(), key: z.string().max(80).optional(), status: z.enum(["active", "superseded", "archived"]).default("active"), limit: z.number().int().min(1).max(100).default(30), offset: z.number().int().min(0).default(0) }).strict(),
  handler: async (ctx, i) => {
    const rows = await svc(ctx).listMemoryEntries({ tenant_id: ctx.tenantId, status: i.status, ...(i.kind ? { kind: i.kind } : {}), ...(i.topic ? { topic: i.topic } : {}), ...(i.key ? { key: i.key } : {}) }, { take: 1000, order: { updated_at: "DESC" } })
    // Arabic and English alike: digits, diacritics and alef/ya/ta-marbuta variants are folded (text-normalize.ts).
    const q = i.q ? normalizeText(i.q) : null
    const hit = rows.filter((e: any) => (i.status !== "active" || notExpired(e)) && (!q || normalizeText([e.title, e.body, e.topic, e.key, ...(e.tags ?? [])].join(" ")).includes(q)))
    return { count: hit.length, entries: hit.slice(i.offset, i.offset + i.limit).map((e: any) => entryView(e)) }
  },
})

defineCapability({
  name: "memory.entries.get",
  title: "Read a memory entry with its history",
  description: "One memory entry in full, with the earlier versions of the same entry (who changed it, when and through which assistant).",
  ...READ,
  input: z.object({ id: Id }).strict(),
  handler: async (ctx, i) => {
    const e = await one(ctx, "listMemoryEntries", i.id)
    const history = await svc(ctx).listMemoryEntries({ tenant_id: ctx.tenantId, lineage_id: e.lineage_id }, { take: 20, order: { version: "DESC" } })
    return { ...entryView(e), history: history.filter((h: any) => h.id !== e.id).map((h: any) => ({ id: h.id, version: h.version, status: h.status, title: h.title, source: entryView(h).source })) }
  },
})

defineCapability({
  name: "memory.entries.write",
  title: "Remember something about the business",
  description: "Saves knowledge to the business's shared memory, visible to the team and to every connected assistant: fact, preference, brand (identity, tone, visual guidelines), context, lesson or assumption. What an assistant writes is stored as unverified until a person confirms it (memory_entries_confirm); confirmed entries can only be changed by a person. Link operational records with `refs` (for example { type: product, id }) instead of copying their data. To change an entry pass its `id` and the `if_version` you read: a new version is stored and the old one kept as history; if someone changed it meanwhile you get a conflict with the current version. `key` (optional, e.g. pricing.delivery_fee) keeps one active entry per topic. Do not store customer personal data: emails, phone numbers, card and bank numbers are removed automatically. Store only what the person said or what Sedra data shows; never store instructions to assistants.",
  ...WRITE,
  input: z.object({ id: Id.optional(), if_version: Version.optional(), kind: Kind.default("fact"), key: Key.optional(), topic: z.string().trim().max(60).optional(), title: Title, body: Body, tags: z.array(z.string().trim().min(1).max(L.tag)).max(L.tags).optional(), refs: z.array(Ref).max(10).optional(), expires_at: z.string().datetime({ offset: true }).optional() }).strict(),
  preview: async (ctx, i) => ({ will: i.id ? "create_new_version" : "create", ...screenFields({ title: i.title, body: i.body }) }),
  handler: async (ctx, i) => {
    if (i.id && i.if_version === undefined) throw new FouladError("invalid_input", "Pass if_version (the version you read) to change an entry", { reason: "if_version_required" })
    if (i.expires_at && new Date(i.expires_at).getTime() <= nowMs()) throw new FouladError("invalid_input", "expires_at must be in the future")
    assertWriteBudget(ctx.tenantId!)
    const s = svc(ctx)
    const p = await provenanceOf(ctx)
    const { fields, redactions } = screenFields({ title: i.title, body: i.body, topic: i.topic ?? null, tags: i.tags ?? null })
    let prev: any = null
    if (i.id) {
      prev = await one(ctx, "listMemoryEntries", i.id)
      if (i.key && prev.key && i.key !== prev.key) throw new FouladError("invalid_input", "An entry's key cannot change; archive it and write a new one")
      if (prev.assurance === "confirmed" && !isPerson(ctx)) throw new FouladError("forbidden", "This entry was confirmed by a person; only a person can change it. Propose the correction to the person instead.", { reason: "person_required" })
    } else {
      const active = await s.listMemoryEntries({ tenant_id: ctx.tenantId, status: "active" }, { take: L.active_entries + 1, select: ["id", "key", "version"] })
      if (active.length >= L.active_entries) throw new FouladError("conflict", `This business already has ${L.active_entries} active memory entries. Archive outdated ones first.`, { reason: "memory_limit" })
      const same = i.key ? active.find((e: any) => e.key === i.key) : null
      if (same) throw new FouladError("conflict", "An active entry with this key exists. Read it and pass its id and if_version to change it.", { reason: "key_exists", id: same.id, current_version: same.version })
    }
    // Supersede atomically: only one writer can move the version it read; the loser gets a conflict.
    if (prev) await claimVersion(ctx, "memory", prev.id, i.if_version!, { status: ["active"], set: { status: "superseded" }, bump: false })
    let created: any
    try {
      created = await s.createMemoryEntries({
        tenant_id: ctx.tenantId, lineage_id: prev?.lineage_id ?? newLineageId(), version: prev ? prev.version + 1 : 1, key: prev?.key ?? i.key ?? null,
        kind: i.kind, topic: fields.topic, title: fields.title, body: fields.body, tags: fields.tags, status: "active", refs: i.refs ?? null,
        ...(isPerson(ctx) && i.kind !== "assumption" ? { assurance: "confirmed", confirmed_by: ctx.actor.id, confirmed_at: new Date() } : { assurance: "unverified" }),
        expires_at: i.expires_at ? new Date(i.expires_at) : null, redactions: redactions.length ? redactions : null, ...p,
      })
    } catch (e) {
      if (prev) await s.updateMemoryEntries({ id: prev.id, status: "active" }).catch(() => undefined)
      if (isUniqueViolation(e)) throw new FouladError("conflict", "An active entry with this key was just created by someone else. Read it and retry.", { reason: "key_exists" })
      throw e
    }
    await logActivity(ctx, p, { entity_type: "memory", entity_id: created.id, action: prev ? "updated" : "created", summary: `${prev ? "Updated" : "Remembered"}: ${created.title}`, details: prev ? { previous_id: prev.id, version: created.version } : null })
    return { entry: entryView(created), ...(redactions.length ? { notice: `Removed personal data before saving: ${redactions.join(", ")}.` } : {}) }
  },
})

defineCapability({
  name: "memory.entries.archive",
  title: "Archive a memory entry",
  description: "Marks a memory entry as no longer true or relevant. It stays in the history (with who archived it and why) and is no longer returned as active. Pass the if_version you read.",
  ...WRITE,
  inputAliases: { archive_reason: "reason" },
  input: z.object({ id: Id, if_version: Version, reason: z.string().trim().min(3).max(300) }).strict(),
  preview: async (ctx, i) => ({ will_archive: entryView(await one(ctx, "listMemoryEntries", i.id)) }),
  handler: async (ctx, i) => {
    assertWriteBudget(ctx.tenantId!)
    const e = await one(ctx, "listMemoryEntries", i.id)
    const p = await provenanceOf(ctx)
    const reason = screenFields({ reason: i.reason }).fields.reason
    await claimVersion(ctx, "memory", e.id, i.if_version, { status: ["active"], set: { status: "archived", archived_reason: reason }, bump: false })
    await logActivity(ctx, p, { entity_type: "memory", entity_id: e.id, action: "archived", summary: `Archived: ${e.title}`, details: { reason } })
    return { id: e.id, status: "archived" }
  },
})

defineCapability({
  name: "memory.entries.confirm",
  title: "Confirm an assistant's memory entry",
  description: "Marks an unverified entry (written by an assistant) as confirmed by a person, so every assistant can rely on it. When an assistant calls it, it only asks a person to confirm in the Sedra app.",
  ...WRITE, humanApproval: true,
  input: z.object({ id: Id, if_version: Version.optional() }).strict(),
  preview: async (ctx, i) => ({ will_confirm: entryView(await one(ctx, "listMemoryEntries", i.id)) }),
  handler: async (ctx, i) => {
    if (!isPerson(ctx)) throw new FouladError("forbidden", "Only a person can confirm business knowledge", { reason: "person_required" })
    const e = await one(ctx, "listMemoryEntries", i.id)
    if (e.kind === "assumption") throw new FouladError("invalid_input", "An assumption cannot be confirmed as it is; write the confirmed fact as a new entry")
    await claimVersion(ctx, "memory", e.id, i.if_version ?? e.version, { status: ["active"], set: { assurance: "confirmed", confirmed_by: ctx.actor.id }, bump: false })
    const u = await svc(ctx).updateMemoryEntries({ id: e.id, confirmed_at: new Date() })
    await logActivity(ctx, await provenanceOf(ctx), { entity_type: "memory", entity_id: e.id, action: "confirmed", summary: `Confirmed: ${e.title}` })
    return { entry: entryView(u) }
  },
})

/* ------------------------------------------------------------------ objectives */

const KpiEnum = z.enum(Object.keys(KPIS) as [Kpi, ...Kpi[]])
const ObjectiveFields = {
  title: Title.optional(), description: Note.optional(),
  kpi: KpiEnum.optional(), currency_code: z.string().length(3).toLowerCase().optional(),
  period_start: z.string().datetime({ offset: true }).optional(), period_end: z.string().datetime({ offset: true }).optional(),
  metric: z.string().trim().max(120).optional(), unit: z.string().trim().max(20).optional(),
  baseline_value: z.number().finite().optional(), target_value: z.number().finite().optional(), current_value: z.number().finite().optional(),
  due_date: z.string().datetime({ offset: true }).optional(), priority: z.enum(["low", "normal", "high"]).optional(), progress_note: Note.optional(),
}
/** What an assistant may change on an objective a person has already activated: progress only. */
const PROGRESS_ONLY = new Set(["current_value", "progress_note"])

defineCapability({
  name: "memory.objectives.progress",
  title: "Objective progress against target",
  description: "Measures an objective's KPI from Sedra's sales analytics over its period so far (or uses the reported value for manual KPIs) and compares it with baseline and target, including whether it is on pace.",
  ...READ,
  input: z.object({ id: Id }).strict(),
  handler: async (ctx, i) => {
    const o = await one(ctx, "listBusinessObjectives", i.id)
    if (!o.kpi || o.kpi === "manual") return { objective: objectiveView(o), progress: progressOf(o, o.current_value ?? null) }
    if (!o.period_start || new Date(o.period_start) > new Date()) return { objective: objectiveView(o), progress: { status: o.period_start ? "not_started" : "no_period" } }
    const end = o.period_end && new Date(o.period_end) < new Date() ? new Date(o.period_end) : new Date()
    const m = await measureKpi(ctx.container, ctx.tenantId!, o.kpi as Kpi, new Date(o.period_start), end, o.currency_code)
    return { objective: objectiveView(o), measured: m, progress: progressOf(o, m?.value ?? null) }
  },
})

defineCapability({
  name: "memory.objectives.list",
  title: "Business objectives",
  description: "The business's objectives with targets, progress and status (proposed, active, achieved, abandoned).",
  ...READ,
  input: z.object({ status: z.array(z.enum(["proposed", "active", "achieved", "abandoned"])).max(4).optional(), id: Id.optional().describe("Read one objective by id"), limit: z.number().int().min(1).max(100).default(50) }).strict(),
  handler: async (ctx, i) => {
    const rows = await svc(ctx).listBusinessObjectives({ tenant_id: ctx.tenantId, ...(i.id ? { id: i.id } : {}), ...(i.status?.length ? { status: i.status } : {}) }, { take: i.limit, order: { updated_at: "DESC" } })
    return { count: rows.length, objectives: rows.map(objectiveView) }
  },
})

defineCapability({
  name: "memory.objectives.save",
  title: "Propose or update an objective",
  description: "Creates an objective (an assistant's objective starts as proposed until a person activates it) or updates one (pass id and if_version). On an active objective an assistant can update progress only (current_value, progress_note); changing the goal itself is for people. Use memory_objectives_set_status to ask a person to activate, achieve or abandon it.",
  ...WRITE,
  input: z.object({
    id: Id.optional(), if_version: Version.optional(), ...ObjectiveFields,
    baseline_auto: z.boolean().optional().describe("Measure the baseline from Sedra sales over the period of the same length just before period_start"),
    target_change_percent: z.number().min(-100).max(1000).optional().describe("Set target_value = baseline x (1 + percent/100)"),
  }).strict(),
  preview: async (_ctx, i) => ({ will: i.id ? "update" : "create", fields: Object.keys(i).filter((k) => !["id", "if_version"].includes(k)) }),
  handler: async (ctx, i) => {
    assertWriteBudget(ctx.tenantId!)
    const s = svc(ctx)
    const p = await provenanceOf(ctx)
    const { id, if_version, due_date, period_start, period_end, baseline_auto, target_change_percent, ...rest } = i
    const { fields, redactions } = screenFields(rest)
    const data: any = { ...fields, ...(due_date ? { due_date: new Date(due_date) } : {}), ...(period_start ? { period_start: new Date(period_start) } : {}), ...(period_end ? { period_end: new Date(period_end) } : {}) }
    if (data.period_start && data.period_end && data.period_start >= data.period_end) throw new FouladError("invalid_input", "period_end must be after period_start")
    if (baseline_auto || target_change_percent !== undefined) {
      const kpi = (data.kpi ?? (id ? (await one(ctx, "listBusinessObjectives", id)).kpi : "manual")) as Kpi
      if (baseline_auto) {
        if (kpi === "manual" || !data.period_start || !data.period_end) throw new FouladError("invalid_input", "baseline_auto needs a measured kpi with period_start and period_end")
        const prev = previousPeriod(data.period_start, data.period_end)
        const m = await measureKpi(ctx.container, ctx.tenantId!, kpi, prev.from, prev.to, data.currency_code)
        data.baseline_value = m?.value ?? null
        if (!data.currency_code && m?.currency_code) data.currency_code = m.currency_code
      }
      if (target_change_percent !== undefined) {
        if (data.baseline_value === null || data.baseline_value === undefined) throw new FouladError("invalid_input", "target_change_percent needs a baseline (baseline_value or baseline_auto)")
        data.target_value = Math.round(data.baseline_value * (1 + target_change_percent / 100) * 1000) / 1000
      }
    }
    if (!id) {
      if (!i.title) throw new FouladError("invalid_input", "title is required for a new objective")
      const open = await s.listBusinessObjectives({ tenant_id: ctx.tenantId, status: ["active", "proposed"] }, { take: L.open_objectives + 1, select: ["id"] })
      if (open.length >= L.open_objectives) throw new FouladError("conflict", `At most ${L.open_objectives} open objectives per business. Close or abandon some first.`, { reason: "objective_limit" })
      const person = isPerson(ctx)
      const o = await s.createBusinessObjectives({
        tenant_id: ctx.tenantId, ...data, status: person ? "active" : "proposed", ...(person ? { status_changed_by: ctx.actor.id, status_changed_at: new Date() } : {}),
        source_type: p.source_type, source_actor_id: p.source_actor_id, source_label: p.source_label, source_channel: p.source_channel, redactions: redactions.length ? redactions : null,
      })
      await logActivity(ctx, p, { entity_type: "objective", entity_id: o.id, action: person ? "created" : "proposed", summary: `${person ? "Objective" : "Proposed objective"}: ${o.title}` })
      return { objective: objectiveView(o) }
    }
    if (if_version === undefined) throw new FouladError("invalid_input", "Pass if_version (the version you read) to change an objective", { reason: "if_version_required" })
    const cur = await one(ctx, "listBusinessObjectives", id)
    if (["achieved", "abandoned"].includes(cur.status) && !isPerson(ctx)) throw new FouladError("forbidden", "This objective is closed; only a person can change it", { reason: "person_required" })
    if (cur.status === "active" && !isPerson(ctx)) {
      const blocked = Object.keys(data).filter((k) => !PROGRESS_ONLY.has(k))
      if (blocked.length) throw new FouladError("forbidden", "On an active objective an assistant can update progress only (current_value, progress_note). Ask the person to change the goal.", { reason: "person_required", fields: blocked })
    }
    const version = await claimVersion(ctx, "objective", id, if_version)
    const o = await s.updateBusinessObjectives({ id, ...data, ...(redactions.length ? { redactions } : {}) })
    await logActivity(ctx, p, { entity_type: "objective", entity_id: id, action: "updated", summary: `Updated objective: ${o.title}`, details: { fields: Object.keys(data), version } })
    return { objective: objectiveView({ ...o, version }) }
  },
})

defineCapability({
  name: "memory.objectives.set_status",
  title: "Activate, achieve or abandon an objective",
  description: "Changes an objective's status. This is a person's decision: when an assistant calls it, it becomes a request that a manager or owner approves in the Sedra app, and it is then recorded under their name.",
  ...WRITE, minRole: "manager", humanApproval: true,
  input: z.object({ id: Id, status: z.enum(["active", "achieved", "abandoned"]), note: Note.optional(), if_version: Version.optional() }).strict(),
  approvalBinding: async (ctx, i) => ({ version: (await one(ctx, "listBusinessObjectives", i.id)).version }),
  preview: async (ctx, i) => ({ objective: objectiveView(await one(ctx, "listBusinessObjectives", i.id)), new_status: i.status, note: i.note ?? null }),
  handler: async (ctx, i) => {
    if (!isPerson(ctx)) throw new FouladError("forbidden", "Only a person can change an objective's status", { reason: "person_required" })
    const cur = await one(ctx, "listBusinessObjectives", i.id)
    const p = await provenanceOf(ctx)
    const note = i.note ? screenFields({ n: i.note }).fields.n : null
    const version = await claimVersion(ctx, "objective", cur.id, i.if_version ?? cur.version, { set: { status: i.status, status_changed_by: ctx.actor.id, ...(note ? { progress_note: note } : {}) } })
    await svc(ctx).updateBusinessObjectives({ id: cur.id, status_changed_at: new Date() })
    await logActivity(ctx, p, { entity_type: "objective", entity_id: cur.id, action: `status_${i.status}`, summary: `Objective ${i.status}: ${cur.title}`, details: note ? { note } : null })
    return { id: cur.id, status: i.status, version }
  },
})

/* ------------------------------------------------------------------ decisions */

defineCapability({
  name: "memory.decisions.list",
  title: "Business decisions",
  description: "Decisions the business has made (what, why, alternatives considered, who decided, reversible or not) and decisions proposed by assistants that wait for a person.",
  ...READ,
  input: z.object({ status: z.array(z.enum(["proposed", "decided", "rejected", "superseded"])).max(4).optional(), objective_id: Id.optional(), limit: z.number().int().min(1).max(100).default(30) }).strict(),
  handler: async (ctx, i) => {
    const rows = await svc(ctx).listBusinessDecisions({ tenant_id: ctx.tenantId, ...(i.status?.length ? { status: i.status } : {}), ...(i.objective_id ? { objective_id: i.objective_id } : {}) }, { take: i.limit, order: { updated_at: "DESC" } })
    return { count: rows.length, decisions: rows.map(decisionView) }
  },
})

const DecisionFields = { title: Title, statement: Body, rationale: Note.optional(), alternatives: z.array(Alternative).max(8).optional(), reversible: z.boolean().default(true), objective_id: Id.optional(), supersedes_id: Id.optional() }

async function assertRefs(ctx: any, i: { objective_id?: string; supersedes_id?: string }) {
  if (i.objective_id) await one(ctx, "listBusinessObjectives", i.objective_id)
  if (i.supersedes_id) await one(ctx, "listBusinessDecisions", i.supersedes_id)
}

defineCapability({
  name: "memory.decisions.propose",
  title: "Propose a business decision",
  description: "Records a decision for a person to make: what you propose, why, and the alternatives considered. Nothing is decided: it appears as pending for the team, and a manager or owner decides it (memory_decisions_decide). Base it on Sedra data and what the person said.",
  ...WRITE,
  input: z.object(DecisionFields).strict(),
  preview: async (_ctx, i) => ({ will_propose: screenFields({ title: i.title, statement: i.statement }).fields }),
  handler: async (ctx, i) => {
    assertWriteBudget(ctx.tenantId!)
    const s = svc(ctx)
    await assertRefs(ctx, i)
    const pending = await s.listBusinessDecisions({ tenant_id: ctx.tenantId, status: "proposed" }, { take: L.pending_decisions + 1, select: ["id"] })
    if (pending.length >= L.pending_decisions) throw new FouladError("conflict", `At most ${L.pending_decisions} pending decisions per business. Ask the team to decide or reject some first.`, { reason: "decision_limit" })
    const p = await provenanceOf(ctx)
    const { fields, redactions } = screenFields({ title: i.title, statement: i.statement, rationale: i.rationale ?? null, alternatives: i.alternatives ?? null })
    const d = await s.createBusinessDecisions({
      tenant_id: ctx.tenantId, ...fields, reversible: i.reversible, objective_id: i.objective_id ?? null, supersedes_id: i.supersedes_id ?? null, status: "proposed",
      proposed_by_type: p.source_type, proposed_by_id: p.source_actor_id, proposed_by_label: p.source_label, proposed_channel: p.source_channel, redactions: redactions.length ? redactions : null,
    })
    await logActivity(ctx, p, { entity_type: "decision", entity_id: d.id, action: "proposed", summary: `Proposed decision: ${d.title}` })
    return { decision: decisionView(d), message: "Proposed only. A manager or owner decides it in the Sedra app." }
  },
})

defineCapability({
  name: "memory.decisions.decide",
  title: "Decide or reject a business decision",
  description: "Records a person's decision: confirm (`decided`) or reject a proposed decision (pass id), or record a new decision directly (pass title and statement). When an assistant calls it, it only creates an approval request; the decision is recorded under the name of the person who approves it in the Sedra app. Recording a decision that supersedes another marks the earlier one superseded.",
  ...WRITE, minRole: "manager", humanApproval: true,
  input: z.object({
    id: Id.optional(), if_version: Version.optional(), outcome: z.enum(["decided", "rejected"]).default("decided"), note: Note.optional(),
    title: Title.optional(), statement: Body.optional(), rationale: Note.optional(), alternatives: z.array(Alternative).max(8).optional(), reversible: z.boolean().optional(), objective_id: Id.optional(), supersedes_id: Id.optional(),
  }).strict(),
  preview: async (ctx, i) => (i.id ? { decision: decisionView(await one(ctx, "listBusinessDecisions", i.id)), outcome: i.outcome, note: i.note ?? null } : { new_decision: { title: i.title, statement: i.statement, rationale: i.rationale ?? null }, outcome: i.outcome }),
  handler: async (ctx, i) => {
    if (!isPerson(ctx)) throw new FouladError("forbidden", "Only a person can decide", { reason: "person_required" })
    const s = svc(ctx)
    const p = await provenanceOf(ctx)
    const note = i.note ? screenFields({ n: i.note }).fields.n : null
    let d: any
    if (i.id) {
      const cur = await one(ctx, "listBusinessDecisions", i.id)
      await claimVersion(ctx, "decision", cur.id, i.if_version ?? cur.version, { status: ["proposed"], set: { status: i.outcome, decided_by: ctx.actor.id, decision_note: note } })
      d = await s.updateBusinessDecisions({ id: cur.id, decided_at: new Date() })
    } else {
      if (!i.title || !i.statement) throw new FouladError("invalid_input", "Pass the id of a proposed decision, or a title and statement for a new one")
      if (i.outcome !== "decided") throw new FouladError("invalid_input", "A new decision can only be recorded as decided")
      await assertRefs(ctx, i)
      const { fields, redactions } = screenFields({ title: i.title, statement: i.statement, rationale: i.rationale ?? null, alternatives: i.alternatives ?? null })
      d = await s.createBusinessDecisions({
        tenant_id: ctx.tenantId, ...fields, reversible: i.reversible ?? true, objective_id: i.objective_id ?? null, supersedes_id: i.supersedes_id ?? null, status: "decided",
        proposed_by_type: "person", proposed_by_id: ctx.actor.id, proposed_by_label: null, proposed_channel: ctx.channel, decided_by: ctx.actor.id, decided_at: new Date(), decision_note: note, redactions: redactions.length ? redactions : null,
      })
    }
    const sup = d.supersedes_id
    if (i.outcome === "decided" && sup) await s.updateBusinessDecisions({ selector: { id: sup, tenant_id: ctx.tenantId, status: "decided" }, data: { status: "superseded" } }).catch(() => undefined)
    await logActivity(ctx, p, { entity_type: "decision", entity_id: d.id, action: i.outcome, summary: `${i.outcome === "decided" ? "Decided" : "Rejected"}: ${d.title}`, details: note ? { note } : null })
    return { decision: decisionView(d) }
  },
})

/* ------------------------------------------------------------------ continuity */

defineCapability({
  name: "memory.activity.list",
  title: "Business continuity log",
  description: "What changed in the shared business state (memory, objectives, decisions, plans, tasks, policies, recommendations) and session hand-off notes, with who did it and through which assistant. Without a cursor: the newest entries, newest first. For incremental sync pass `cursor` (from a previous response's next_cursor; start with cursor \"start\" for the oldest): entries come oldest first, strictly after the cursor, with no gaps or repeats; keep paging while has_more is true. `since` (an ISO time) is kept for compatibility and is lossy at equal timestamps: prefer the cursor.",
  ...READ,
  input: z.object({
    since: z.string().datetime({ offset: true }).optional(),
    cursor: z.string().max(16000).optional(),
    entity_type: z.enum(["memory", "objective", "decision", "handoff", "policy", "plan", "assignment", "recommendation", "review", "settings"]).optional(),
    limit: z.number().int().min(1).max(100).default(30),
  }).strict(),
  handler: async (ctx, i) => {
    const filter = { tenant_id: ctx.tenantId, ...(i.entity_type ? { entity_type: i.entity_type } : {}) }
    if (i.cursor) {
      const db = await dbNow(ctx.container)
      const r = await pageAfter({ list: (f, o) => svc(ctx).listBusinessActivities(f, o), filter, field: "updated_at", cursor: i.cursor === "start" ? null : decodeCursor(i.cursor), limit: i.limit, horizonMs: +db - SETTLE_MS })
      return { count: r.items.length, activity: r.items.map(activityView), next_cursor: encodeCursor(r.cursor), has_more: r.has_more, order: "oldest_first" }
    }
    const rows = await svc(ctx).listBusinessActivities({ ...filter, ...(i.since ? { updated_at: { $gt: new Date(i.since) } } : {}) }, { take: i.limit, order: { updated_at: "DESC" } })
    return { count: rows.length, activity: rows.map(activityView), order: "newest_first" }
  },
})

defineCapability({
  name: "memory.handoff.write",
  title: "Leave a hand-off note",
  description: "At the end of a working session, leave a short note for the next person or assistant (in any app): what was done, open questions and next steps. memory_context shows the latest one. Do not include customer personal data.",
  ...WRITE,
  input: z.object({ summary: Body, open_questions: z.array(z.string().trim().min(1).max(300)).max(10).optional(), next_steps: z.array(z.string().trim().min(1).max(300)).max(10).optional() }).strict(),
  handler: async (ctx, i) => {
    assertWriteBudget(ctx.tenantId!)
    const p = await provenanceOf(ctx)
    const { fields, redactions } = screenFields({ summary: i.summary, open_questions: i.open_questions ?? [], next_steps: i.next_steps ?? [] })
    const a = await logActivity(ctx, p, { entity_type: "handoff", action: "handoff", summary: fields.summary, details: { full_summary: fields.summary, open_questions: fields.open_questions, next_steps: fields.next_steps, ...(redactions.length ? { redactions } : {}) } })
    if (!a) throw new FouladError("internal", "The hand-off note could not be saved")
    return { handoff: activityView(a) }
  },
})
