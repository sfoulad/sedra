import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { hasRole, vendorScopeIn, type Actor } from "./authz"
import { TENANT_MODULE } from "../../modules/tenant"
import { stableHash } from "./keys"
import { QA_CTES, qaApprovalSql, qaAuditSql } from "./production-metrics"
import { clientNames, personNames } from "./business-activity"
import { redactDeep } from "./redact"

/**
 * Who decided an approval, in what capacity, when and through which channel (docs/contracts/approval-decision-audit.md).
 *
 * WRITE TIME, never inferred at read time: when a person decides (approve, reject, request changes) the pipeline appends one
 * audit row, capability `approvals.decide`, whose result_summary.decision_audit is the snapshot below: the decision-maker's
 * id, actor type and the role they held in that business at that moment, the channel, the requester and the hash of the
 * payload that was approved. Nothing is stored that identifies a person beyond the opaque user id (no name, email, phone,
 * IP or device id). A display label is resolved when a view is built, for the audience that asks for it.
 *
 * HISTORICAL rows have no snapshot. They are shown with `recorded: false` and the explicit marker "not_recorded" in the
 * fields that did not exist then; nothing is backfilled or guessed (the existing decided_by / decided_at columns are
 * shown as they are).
 *
 * Every surface calls decisionBlock(): one allow-list projection from named fields, never a copy of an actor object.
 */
type C = any
export const NOT_RECORDED = "not_recorded"
export const DECISION_CAPABILITY = "approvals.decide"
export const SNAPSHOT_VERSION = 1

export type DecisionActorType = "member" | "owner" | "platform_staff" | "system" | "ai_assistant" | "qa_test"
/** A requester's type. A signed-in person is "person": the role they held when requesting is not recorded. */
export type RequesterType = Exclude<DecisionActorType, "member" | "owner"> | "person" | "unknown"
export type DecisionSource = "app" | "web" | "api"
/**
 * Who is looking. "person": an owner or manager of the business (names of the business's own members). "limited": a viewer, operator
 * or vendor-seat user (decision, time and role label, never a name). "assistant": MCP and API credentials (generic labels).
 * "platform": platform staff (names of everyone). Platform staff names are shown to the "platform" audience only.
 */
export type DecisionAudience = "person" | "limited" | "assistant" | "platform"

/** The audience of a signed-in caller in one business: assistants and API clients are "assistant", staff in platform context "platform", owners and managers (never vendor seats) "person", everyone else "limited". */
export function audienceFor(actor: Actor, tenantId: string): DecisionAudience {
  if (actor.type !== "user") return "assistant"
  if (actor.platformAdmin) return "platform"
  if (vendorScopeIn(actor, tenantId)) return "limited"
  return hasRole(actor, tenantId, "manager") ? "person" : "limited"
}
export type DecisionKind = "approve" | "reject" | "request_changes"

export type DecisionSnapshot = {
  v: number
  approval_id: string
  decision: DecisionKind
  decided_by: { id: string; type: DecisionActorType; role: string }
  decided_at: string
  source: DecisionSource
  requested_by: { id: string; type: RequesterType }
  decided_by_requester: boolean
  payload_hash: string
  revision: number | null
}

/** What the decision-maker was in that business: a member, its owner, platform staff, or a QA identity. */
export function approverActorType(approver: Actor, role: string | null): DecisionActorType {
  if (approver.type === "api_client") return "ai_assistant"
  if (approver.type === "system" || approver.type === "device") return "system"
  if (approver.qaSession || approver.testConfined || approver.devSession) return "qa_test"
  if ((approver.platformAdmin || approver.platformRole) && !role) return "platform_staff"
  return role === "owner" ? "owner" : "member"
}

/** The business role the approver holds from membership (the platform administrator's implicit owner rank is not a role in the business). */
export function membershipRole(approver: Actor, tenantId: string): string | null {
  return approver.memberships?.[tenantId] ?? null
}

/** The requester as recorded on the approval (requested_by_type is written by the pipeline; see pipeline.ts "requested_by_type"). */
export function requesterActorType(type: unknown, id: unknown): RequesterType {
  const t = String(type ?? "")
  const i = String(id ?? "")
  if (t === "api_client") return "ai_assistant"
  if (t === "user.qa" || t === "user.test") return "qa_test"
  if (t === "user.act_as") return "platform_staff"
  if (t === "system") return i === "sedra_ai" ? "ai_assistant" : "system"
  if (t === "user") return "person"
  return "unknown"
}

/** Builds the snapshot of a decision just claimed. Pure: every field comes from the approval row and the approver. */
export function buildSnapshot(apr: any, approver: Actor, decision: DecisionKind, decidedAt: Date, source: DecisionSource): DecisionSnapshot {
  const role = membershipRole(approver, apr.tenant_id)
  const rev = apr.preview?.revision
  return {
    v: SNAPSHOT_VERSION,
    approval_id: apr.id,
    decision,
    decided_by: { id: approver.id, type: approverActorType(approver, role), role: role ?? (approver.platformAdmin || approver.platformRole ? "platform_admin" : "none") },
    decided_at: decidedAt.toISOString(),
    source,
    requested_by: { id: String(apr.requested_by_id ?? ""), type: requesterActorType(apr.requested_by_type, apr.requested_by_id) },
    decided_by_requester: String(apr.requested_by_type ?? "").startsWith("user") && apr.requested_by_id === approver.id,
    payload_hash: stableHash(apr.input ?? null),
    revision: typeof rev === "number" ? rev : null,
  }
}

/** Appends the decision audit row. Returns the audit id; a failed write is logged and never blocks the decision (as every audit write). */
export async function recordDecision(container: C, apr: any, approver: Actor, decision: DecisionKind, decidedAt: Date, source: DecisionSource): Promise<string | undefined> {
  const snapshot = buildSnapshot(apr, approver, decision, decidedAt, source)
  try {
    const created = await container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: approver.type,
      actor_id: approver.id,
      tenant_id: apr.tenant_id,
      capability: DECISION_CAPABILITY,
      action_class: "sensitive",
      status: "success",
      // The ".qa" suffix is the existing marker the QA reports filter on (pipeline.ts channel, production-metrics.ts qaAuditSql).
      channel: `${source}${approver.qaSession ? ".qa" : ""}`,
      result_summary: redactDeep({ approval_id: apr.id, decision, decision_audit: snapshot }),
      duration_ms: 0,
    })
    return created?.id as string | undefined
  } catch (e) {
    container.resolve("logger")?.error?.(`[foulad] approval decision audit write failed: ${(e as Error).message}`)
    return undefined
  }
}

/** The stored snapshots of these approvals (newest decision wins when a released claim was decided again). */
export async function loadSnapshots(c: C, tenantIds: string[] | null, approvalIds: string[]): Promise<Map<string, DecisionSnapshot>> {
  const out = new Map<string, DecisionSnapshot>()
  const ids = [...new Set(approvalIds.filter(Boolean))]
  if (!ids.length) return out
  try {
    const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const { rows } = await pg.raw(
      `select result_summary from foulad_audit_log
        where capability = ? and deleted_at is null and result_summary->>'approval_id' in (${ids.map(() => "?").join(", ")})
          ${tenantIds ? `and tenant_id in (${tenantIds.map(() => "?").join(", ")})` : ""}
        order by created_at asc`,
      [DECISION_CAPABILITY, ...ids, ...(tenantIds ?? [])]
    )
    for (const r of rows ?? []) {
      const s = r?.result_summary?.decision_audit
      if (s && typeof s === "object" && typeof s.approval_id === "string") out.set(s.approval_id, s as DecisionSnapshot)
    }
  } catch { /* an unreadable snapshot reads as "not recorded", never as a guess */ }
  return out
}

/** Approvals (by id) that are test/QA by the same rule the platform reports use (production-metrics.ts qaApprovalSql). */
export async function qaApprovalIdSet(c: C, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>()
  if (!ids.length) return out
  try {
    const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
      `with ${QA_CTES} select r.id from foulad_approval_request r where r.id in (${ids.map(() => "?").join(", ")}) and (${qaApprovalSql("r")} or r.decided_by in (select id from qa_user))`,
      ids
    )
    for (const r of rows ?? []) if (typeof r?.id === "string") out.add(r.id)
  } catch { /* unknown stays unflagged: the filter then shows it as production, which is the stricter default for QA hiding elsewhere */ }
  return out
}

/** Audit rows (by id) that are test/QA by the report rule (production-metrics.ts qaAuditSql). */
export async function qaAuditIdSet(c: C, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>()
  if (!ids.length) return out
  try {
    const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
      `with ${QA_CTES} select a.id from foulad_audit_log a where a.id in (${ids.map(() => "?").join(", ")}) and ${qaAuditSql("a")}`,
      ids
    )
    for (const r of rows ?? []) if (typeof r?.id === "string") out.add(r.id)
  } catch { /* see qaApprovalIdSet */ }
  return out
}

const GENERIC_LABEL: Record<string, string> = {
  owner: "Business owner", member: "Team member", person: "Team member", platform_staff: "Sedra support", qa_test: "Test identity", system: "Sedra", ai_assistant: "AI assistant", unknown: "Unknown",
}
const genericLabel = (type: string, role?: string) => (type === "member" && role === "manager" ? "Manager" : GENERIC_LABEL[type] ?? "Team member")

/**
 * Display labels for the people in these blocks. Names only for the platform view and for a business's own members seen by its
 * owners and managers; viewers, vendor seats and assistants get no person's name (see decisionBlock).
 */
export async function labelsFor(c: C, audience: DecisionAudience, userIds: string[], clientIds: string[], tenantIds: string[] = []) {
  const members = new Set<string>()
  if (audience === "assistant" || audience === "limited") return { people: new Map<string, string>(), clients: audience === "limited" ? await clientNames(c, [...new Set(clientIds)]) : new Map<string, string>(), members }
  const users = [...new Set(userIds)]
  if (audience === "person" && users.length && tenantIds.length) {
    try {
      const rows = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: tenantIds, actor_type: "user", actor_id: users }, { take: users.length * tenantIds.length + 10, select: ["tenant_id", "actor_id"] })
      for (const m of rows ?? []) members.add(`${m.tenant_id}:${m.actor_id}`)
    } catch { /* no membership proof, no name */ }
  }
  return { people: await personNames(c, users), clients: await clientNames(c, [...new Set(clientIds)]), members }
}

export type Labels = { people: Map<string, string>; clients: Map<string, string>; members?: Set<string> }

/** Ids that need a label for these approval rows and snapshots (user ids of deciders and requesters, client ids of requesters). */
export function labelIds(rows: any[], snaps: Map<string, DecisionSnapshot>) {
  const users: string[] = []
  const clients: string[] = []
  for (const r of rows) {
    const s = snaps.get(r.id)
    const by = s?.decided_by?.id ?? r.decided_by
    if (by && typeof by === "string" && (s ? s.decided_by.type !== "system" : true)) users.push(by)
    if (r.requested_by_type === "api_client") clients.push(r.requested_by_id)
    else if (String(r.requested_by_type ?? "").startsWith("user")) users.push(r.requested_by_id)
  }
  return { users, clients }
}

const iso = (v: unknown) => (v ? new Date(v as any).toISOString() : null)

/**
 * The decision block of one approval: an allow-list projection, identical on every surface.
 * `row` is the approval row; `snap` its stored snapshot (undefined for rows decided before this was recorded).
 */
export function decisionBlock(row: any, snapIn: DecisionSnapshot | undefined, labels: Labels, audience: DecisionAudience, isTest: boolean) {
  // A snapshot describes one claim. It is used only while it still matches the approval row (same person, same instant): a claim that was
  // released (reject hook or requester rebuild failed) and decided again, or a row changed since, is shown as not recorded, never as a guess.
  const snap = snapIn && row.decided_by && snapIn.decided_by.id === row.decided_by && row.decided_at && Math.abs(new Date(snapIn.decided_at).getTime() - new Date(row.decided_at).getTime()) < 1000 ? snapIn : undefined
  // Names: platform staff see everyone's. An owner or manager sees the name of a current member of this business only. A viewer or a vendor
  // seat sees a role label ("owner", "manager"...) instead, and nobody outside the platform team ever sees a platform staff name.
  const mayName = (type: string, id: string | null) => {
    if (type === "platform_staff") return audience === "platform"
    if (audience === "platform") return true
    return audience === "person" && !!id && !!labels.members?.has(`${row.tenant_id}:${id}`)
  }
  const label = (type: string, id: string | null, role?: string) => {
    if (type === "ai_assistant") return audience === "assistant" ? genericLabel(type) : labels.clients.get(id ?? "") ?? genericLabel(type)
    if (type === "platform_staff" && audience !== "platform") return "Sedra support"
    if (mayName(type, id)) return labels.people.get(id ?? "") ?? genericLabel(type, role)
    if (audience === "limited" && (type === "owner" || type === "member") && role && role !== NOT_RECORDED && role !== "none") return role
    return genericLabel(type, role)
  }
  // The opaque id of platform staff is not shown to merchants and vendors either.
  const idFor = (type: string, id: string | null) => (type === "platform_staff" && audience !== "platform" ? null : id)
  const reqType = requesterActorType(row.requested_by_type, row.requested_by_id)
  const requested_by = { id: idFor(reqType, row.requested_by_id ?? null), label: label(reqType, row.requested_by_id ?? null), type: reqType }
  const decided = row.status !== "pending" && row.status !== "expired" && row.decided_by !== null && row.decided_by !== undefined
  // Outcomes only the system produces: expiry, and a revision withdrawn because another revision took its place.
  const systemOutcome = row.status === "expired" ? { decision: "expired", label: "Expired automatically" }
    : row.status === "rejected" && !row.decided_by && row.result?.decision === "superseded_revision" ? { decision: "superseded_revision", label: "Withdrawn automatically" }
    : null
  let decided_by: Record<string, unknown> | null = null
  let decidedAt = iso(row.decided_at)
  if (systemOutcome) {
    decided_by = { id: null, label: systemOutcome.label, type: "system", role: "system" }
  } else if (decided && snap) {
    decided_by = { id: idFor(snap.decided_by.type, snap.decided_by.id), label: label(snap.decided_by.type, snap.decided_by.id, snap.decided_by.role), type: snap.decided_by.type, role: snap.decided_by.role }
    decidedAt = snap.decided_at
  } else if (decided) {
    // Decided before the snapshot existed (or not matching it): the id and time columns are facts; type and role were not recorded.
    decided_by = { id: row.decided_by, label: audience === "platform" || mayName("unknown", row.decided_by) ? labels.people.get(row.decided_by) ?? "Decision-maker" : "Decision-maker", type: NOT_RECORDED, role: NOT_RECORDED }
  }
  const finished = row.status === "executed" || row.status === "failed"
  const executedAt = row.result?.executed_at
  return {
    recorded: !!snap,
    decision: snap?.decision ?? (systemOutcome ? systemOutcome.decision : decided ? NOT_RECORDED : null),
    decided_by,
    decided_at: decidedAt,
    executed_at: typeof executedAt === "string" ? executedAt : finished && row.result?.execution === "completed" ? NOT_RECORDED : null,
    requested_at: iso(row.created_at),
    requested_by,
    decided_by_requester: snap ? snap.decided_by_requester : decided ? NOT_RECORDED : null,
    source: snap?.source ?? (decided ? NOT_RECORDED : null),
    // An unsalted hash of the input would let an assistant test guesses at fields minimised elsewhere: assistants learn only that the decision is bound to one.
    payload_hash: audience === "assistant" ? null : snap?.payload_hash ?? (decided ? NOT_RECORDED : null),
    has_payload_hash: !!snap?.payload_hash,
    revision: snap ? snap.revision : typeof row.preview?.revision === "number" ? row.preview.revision : null,
    is_test: isTest || snap?.decided_by.type === "qa_test",
  }
}

/** Convenience for list surfaces: loads snapshots, labels and test flags for `rows` and returns a block per approval id. */
export async function decisionBlocks(c: C, rows: any[], audience: DecisionAudience) {
  const tenants = [...new Set(rows.map((r) => r.tenant_id).filter(Boolean))] as string[]
  const snaps = await loadSnapshots(c, tenants.length ? tenants : null, rows.map((r) => r.id))
  const ids = labelIds(rows, snaps)
  const labels = await labelsFor(c, audience, ids.users, ids.clients, tenants)
  const qa = await qaApprovalIdSet(c, rows.map((r) => r.id))
  return new Map<string, ReturnType<typeof decisionBlock>>(rows.map((r) => [r.id, decisionBlock(r, snaps.get(r.id), labels, audience, qa.has(r.id))]))
}

/**
 * Rapid-approval review (read-only, for owners): approvals one decision-maker decided within `seconds` of their creation,
 * flagged when `min` or more of them fall in one hour. A pure computation over the timestamps of the rows already fetched.
 */
export function rapidDecisionFlags(rows: any[], o: { seconds?: number; min?: number } = {}): Map<string, { rapid: boolean; rapid_in_hour: number }> {
  const seconds = o.seconds ?? 30
  const min = o.min ?? 5
  const rapid = rows.filter((r) => r.decided_by && r.decided_at && r.created_at && new Date(r.decided_at).getTime() - new Date(r.created_at).getTime() <= seconds * 1000)
  const out = new Map<string, { rapid: boolean; rapid_in_hour: number }>()
  for (const r of rows) {
    if (!rapid.includes(r)) { out.set(r.id, { rapid: false, rapid_in_hour: 0 }); continue }
    const t = new Date(r.decided_at).getTime()
    const near = rapid.filter((x) => x.decided_by === r.decided_by && Math.abs(new Date(x.decided_at).getTime() - t) <= 3600_000).length
    out.set(r.id, { rapid: near >= min, rapid_in_hour: near })
  }
  return out
}

/**
 * Audit rows with their approval decision attached: `approval` is the decision block of the approval a row belongs to
 * (result_summary.approval_id), `is_test` the report marker (qaAuditSql). Rows of no approval get approval: null.
 */
export async function auditDecorations(c: C, rows: any[], audience: DecisionAudience) {
  const qa = await qaAuditIdSet(c, rows.map((r) => r.id))
  const approvalIds = [...new Set(rows.map((r) => r.result_summary?.approval_id).filter((x): x is string => typeof x === "string"))]
  const tenants = [...new Set(rows.map((r) => r.tenant_id).filter(Boolean))] as string[]
  let blocks = new Map<string, ReturnType<typeof decisionBlock>>()
  if (approvalIds.length) {
    const found: any[] = await c.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id: approvalIds, ...(tenants.length ? { tenant_id: tenants } : {}) }, { take: approvalIds.length })
    blocks = await decisionBlocks(c, found, audience)
  }
  return rows.map((r) => ({ is_test: qa.has(r.id), approval: blocks.get(r.result_summary?.approval_id) ?? null }))
}

/**
 * Ids of audit rows matching the usual filters AND the test marker, newest first. The is_test filter of the audit views:
 * `isTest: true` keeps only QA/test rows, `false` only production rows; callers that omit it never come here.
 */
export async function auditIdsByTest(c: C, o: { isTest: boolean; tenantId?: string; actorId?: string; status?: string[]; capability?: string; actorType?: string; channel?: string; before?: Date; limit: number }): Promise<string[]> {
  const where = ["a.deleted_at is null", `${o.isTest ? "" : "not "}${qaAuditSql("a")}`]
  const b: any[] = []
  const add = (sql: string, ...v: any[]) => (where.push(sql), b.push(...v))
  if (o.tenantId) add("a.tenant_id = ?", o.tenantId)
  if (o.actorId) add("a.actor_id = ?", o.actorId)
  if (o.status?.length) add(`a.status in (${o.status.map(() => "?").join(", ")})`, ...o.status)
  if (o.capability) add("a.capability = ?", o.capability)
  if (o.actorType) add("a.actor_type = ?", o.actorType)
  if (o.channel) add("a.channel = ?", o.channel)
  if (o.before) add("a.created_at < ?", o.before)
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `with ${QA_CTES} select a.id from foulad_audit_log a where ${where.join(" and ")} order by a.created_at desc, a.id desc limit ?`,
    [...b, o.limit]
  )
  return (rows ?? []).map((r: any) => r.id as string)
}
