import { Modules } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { TENANT_MODULE } from "../../modules/tenant"
import { ROLE_RANK, type Actor, type Role } from "./authz"
import { FouladError } from "./errors"
import { resolveTenant } from "./pipeline"
import { isTestTenantId, seesTestBusinesses } from "./qa-visibility"
import { notifyUsers } from "./push"
import { endOpenActAsGrants } from "./act-as-end"
export { tagActAs, isActingIn } from "./act-as-audit"

/**
 * "Act as Business" (docs/contracts/act-as-business.md, Beta). A platform administrator works inside one business
 * without becoming a member: an explicit, audited, time-limited grant (foulad_act_as_grant). While the grant is
 * presented (X-Sedra-Act-As) the administrator holds the manager role in that one business only, no vendor scope,
 * and every audit row carries the grant id. Admins are never added as members.
 */
type C = any

export const ACT_AS_HEADER = "x-sedra-act-as"
export const ACT_AS_TTL_MS = 30 * 60 * 1000
export const ACT_AS_ROLE: Role = "manager"
export const ACT_AS_REASONS = ["act_as_invalid", "act_as_expired", "act_as_ended", "act_as_not_platform_admin"] as const

/**
 * Act as Business is **off unless `SEDRA_ACT_AS_ENABLED=1`** (owner decision 2026-12-09; also `true`, `on`, `yes`).
 * Setting it to anything else, including `0`, is the emergency kill switch and takes effect on the next request.
 * While off, start, end and list answer 404 `not_found` and the X-Sedra-Act-As header is ignored (a running session
 * stops working at once).
 */
export function actAsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true", "on", "yes"].includes(String(env.SEDRA_ACT_AS_ENABLED ?? "").trim().toLowerCase())
}
const requireEnabled = () => { if (!actAsEnabled()) throw new FouladError("not_found", "Not found") }

export type ActAsState = "active" | "expired" | "ended"

export function grantState(g: { ended_at?: any; expires_at: any }, now = Date.now()): ActAsState {
  if (g.ended_at) return "ended"
  return new Date(g.expires_at).getTime() <= now ? "expired" : "active"
}

const reject = (reason: (typeof ACT_AS_REASONS)[number], message: string) => new FouladError("forbidden", message, { reason })

/**
 * Applies the X-Sedra-Act-As header to a merchant-context actor. No header: the actor is returned unchanged. A header
 * that does not validate is refused (403 forbidden, details.reason act_as_*): it is never ignored silently.
 * A grant is bound to the session it was started from: presented from any other session (or with no session known, or
 * for a grant that has no session on record) it is act_as_invalid, so revoking that session also closes the grant.
 */
export async function applyActAs(container: C, actor: Actor, headers: Record<string, any> = {}, sessionId?: string | null): Promise<Actor> {
  if (!actAsEnabled()) return actor
  const raw = headers[ACT_AS_HEADER]
  const grantId = (Array.isArray(raw) ? raw[0] : raw)
  if (typeof grantId !== "string" || !grantId.trim()) return actor
  if (actor.type !== "user") throw reject("act_as_invalid", "This grant cannot be used here")
  if (actor.platformRole !== true && actor.platformAdmin !== true) throw reject("act_as_not_platform_admin", "Act as Business is for platform administrators")
  const [grant] = await container.resolve(AGENT_GOVERNANCE_MODULE).listActAsGrants({ id: grantId.trim().slice(0, 100) }, { take: 1 })
  // Unknown and someone else's grants answer the same (no oracle).
  if (!grant || grant.user_id !== actor.id) throw reject("act_as_invalid", "Unknown act-as grant")
  if (!grant.session_id || !sessionId || grant.session_id !== sessionId) throw reject("act_as_invalid", "This act-as session belongs to another sign-in")
  const state = grantState(grant)
  if (state === "ended") throw reject("act_as_ended", "This act-as session was ended")
  if (state === "expired") throw reject("act_as_expired", "This act-as session expired")
  const existing = actor.memberships?.[grant.tenant_id]
  const role: Role = existing && ROLE_RANK[existing] >= ROLE_RANK[ACT_AS_ROLE] ? existing : ACT_AS_ROLE
  // Only this business is opened; nothing else changes. Business level access: no vendor scope.
  const vendorScopes = { ...(actor.vendorScopes ?? {}) }
  delete vendorScopes[grant.tenant_id]
  return { ...actor, memberships: { ...actor.memberships, [grant.tenant_id]: role }, vendorScopes, actingAs: { grantId: grant.id, tenantId: grant.tenant_id } }
}


const view = (g: any, businessName: string | null) => ({
  id: g.id, tenant_id: g.tenant_id, business_name: businessName, role: g.role, reason: g.reason, started_at: g.created_at, expires_at: g.expires_at,
})

async function governanceAudit(c: C, actor: Actor, tenantId: string, capability: string, summary: Record<string, unknown>) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: actor.type, actor_id: actor.id, tenant_id: tenantId, capability, action_class: "sensitive", status: "success", channel: "admin",
      input_redacted: null, result_summary: summary, duration_ms: 0,
    })
  } catch (e: any) {
    try { c.resolve("logger")?.error?.(`[sedra] act-as audit write failed: ${e?.message ?? e}`) } catch { /* no logger */ }
  }
}

/** Starts (or returns the active) act-as grant of this administrator on one business. Platform context required. */
export async function startActAs(c: C, actor: Actor, input: { tenant_id: string; reason: string; session_id: string | null }) {
  requireEnabled()
  if (!input.session_id) throw new FouladError("forbidden", "A signed-in session is required", { reason: "act_as_invalid" })
  if (actor.type !== "user" || actor.platformAdmin !== true || actor.context !== "platform") throw new FouladError("forbidden", "Platform administrators only")
  const t = await resolveTenant(c, input.tenant_id)
  if (!t) throw new FouladError("not_found", "Business not found")
  // Test businesses are for QA actors only (qa-visibility.ts); QA / test-confined sessions may act on test businesses only.
  const isTest = await isTestTenantId(c, t.id)
  const qa = await seesTestBusinesses(c, actor)
  if (isTest && !qa) throw new FouladError("not_found", "Business not found")
  if (!isTest && (actor.qaSession === true || actor.testConfined === true)) throw new FouladError("forbidden", "This session may act on test businesses only", { reason: "test_session_confined" })
  const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
  const mine = await gov.listActAsGrants({ user_id: actor.id, tenant_id: t.id, ended_at: null }, { take: 20, order: { created_at: "DESC" } })
  const active = mine.find((g: any) => grantState(g) === "active")
  if (active && active.session_id === input.session_id) return { grant: view(active, t.name), already: true }
  // An open grant bound to another session is ended (it could not be used from this one); a fresh grant starts here.
  if (active) await endOpenActAsGrants(c, { ids: [active.id] }, actor.id, "ended")
  const grant = await gov.createActAsGrants({ user_id: actor.id, tenant_id: t.id, session_id: input.session_id, reason: input.reason, role: ACT_AS_ROLE, expires_at: new Date(Date.now() + ACT_AS_TTL_MS) })
  await governanceAudit(c, actor, t.id, "platform.act_as.start", { grant_id: grant.id })
  // The business's owners are told (push title carries no reason text; the reason is visible in the sessions list).
  try {
    const owners = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: t.id, actor_type: "user", role: "owner" }, { take: 50 })
    await notifyUsers(c, owners.map((m: any) => m.actor_id), {
      title: "Sedra team access started",
      body: `A Sedra administrator started a time-limited working session in ${t.name}. You can review it in your business settings.`,
      data: { type: "act_as", kind: "act_as.started", tenant_id: t.id, grant_id: grant.id, expires_at: new Date(grant.expires_at).toISOString(), specialist: "general" },
    })
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] act-as owner notification failed: ${e?.message ?? e}`) } catch { /* no logger */ }
  }
  return { grant: view(grant, t.name), already: false }
}

/** The administrator's own active grants. */
export async function myActiveGrants(c: C, actor: Actor) {
  requireEnabled()
  const rows = await c.resolve(AGENT_GOVERNANCE_MODULE).listActAsGrants({ user_id: actor.id, ended_at: null }, { take: 100, order: { created_at: "DESC" } })
  const live = rows.filter((g: any) => grantState(g) === "active")
  const names = await businessNames(c, live.map((g: any) => g.tenant_id))
  return live.map((g: any) => view(g, names.get(g.tenant_id) ?? null))
}

async function businessNames(c: C, ids: string[]) {
  const out = new Map<string, string>()
  const unique = [...new Set(ids)]
  if (!unique.length) return out
  for (const t of await c.resolve(TENANT_MODULE).listTenants({ id: unique }, { take: unique.length })) out.set(t.id, t.name)
  return out
}

/** Ends one of the administrator's own grants. Idempotent: an already ended or expired grant is returned as it is. */
export async function endActAs(c: C, actor: Actor, id: string) {
  requireEnabled()
  const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
  const [g] = await gov.listActAsGrants({ id }, { take: 1 })
  if (!g || g.user_id !== actor.id) throw new FouladError("not_found", "Act-as grant not found")
  // One conditional update (ended_at is null): a repeat or a concurrent end changes and audits nothing.
  const ended = (await endOpenActAsGrants(c, { ids: [g.id], userId: actor.id }, actor.id, "ended", { strict: true })).length > 0
  const [row] = ended ? await gov.listActAsGrants({ id: g.id }, { take: 1 }) : [g]
  const names = await businessNames(c, [g.tenant_id])
  return { grant: { ...view(row, names.get(g.tenant_id) ?? null), state: grantState(row), ended_at: row.ended_at ?? null }, ended }
}

/** Act-as sessions on one business, newest first (owners only: the route checks the role). */
export async function listTenantActAsSessions(c: C, tenantId: string, limit = 20) {
  requireEnabled()
  const take = Math.min(100, Math.max(1, Math.floor(limit) || 20))
  const rows = await c.resolve(AGENT_GOVERNANCE_MODULE).listActAsGrants({ tenant_id: tenantId }, { take, order: { created_at: "DESC" } })
  const users = new Map<string, string>()
  const ids = [...new Set<string>(rows.map((g: any) => g.user_id))]
  if (ids.length) {
    for (const u of await c.resolve(Modules.USER).listUsers({ id: ids }, { select: ["id", "first_name", "last_name", "metadata"], take: ids.length })) {
      const dn = (u.metadata as any)?.sedra_profile?.display_name
      users.set(u.id, (typeof dn === "string" && dn.trim()) || [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || "Sedra administrator")
    }
  }
  return rows.map((g: any) => ({
    id: g.id, admin: { id: g.user_id, name: users.get(g.user_id) ?? "Sedra administrator" }, reason: g.reason,
    started_at: g.created_at, expires_at: g.expires_at, ended_at: g.ended_at ?? null, state: grantState(g),
  }))
}
