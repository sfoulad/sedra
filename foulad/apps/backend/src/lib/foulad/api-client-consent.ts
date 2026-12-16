import { z } from "zod"
import { FouladError } from "./errors"
import { GRANTABLE_SCOPES, READ_ONLY_SCOPES, ROLE_RANK, hasRole, type Actor, type Role, type Scope } from "./authz"
import { generateSecret } from "./keys"
import { resolveTenant } from "./pipeline"
import { merchantOnlyActor } from "./merchant-only"
import { assertCredentialSeats } from "./qa-scope"
import { resolveNotificationActions } from "./notification-meta"
import { TENANT_MODULE } from "../../modules/tenant"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import crypto from "crypto"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"

/**
 * Merchant-owner consent for credentials issued by the platform administration console (ADR 0015).
 *
 * Every console-issued key (sdr_ai_ or sdr_int_, whatever the administrator's memberships) starts PENDING: it has no
 * business memberships and is refused on every path (Agent API, MCP, approvals) until an owner of each requested
 * business, by real membership, approves it in the Sedra app. The owner sees the requested permissions, role,
 * purpose, issuer and expiry, and may approve as requested, approve with fewer permissions or a lower role, or
 * reject. Approval never grants more than was requested. Pending requests expire after PENDING_TTL_DAYS.
 * Later expansions (more scopes, a higher role, another business) go back to the owners; reductions apply at once.
 * Every event is audited (actor, business, key id, scopes; never a secret), and owners are notified of requests.
 *
 * State lives in the credential's existing JSON column (`scopes`), like connect codes: no migration.
 *   scopes.scopes   effective scopes (empty while pending activation)
 *   scopes.console  provenance { purpose, issued_by, issued_at }
 *   scopes.pending  { kind: "activation" | "expansion", purpose, requested_by, requested_at, expires_at,
 *                     scopes (requested full set), tenants { tenant_id: requested role }, approved { tenant_id: { role, scopes } } }
 */
type C = any
export const PENDING_TTL_DAYS = 7
const OPERATOR_SCOPES = GRANTABLE_SCOPES.filter((s) => s !== "payments:sensitive")

export type PendingRequest = {
  kind: "activation" | "expansion"
  purpose: string
  requested_by: string
  requested_at: string
  expires_at: string
  scopes: Scope[]
  tenants: Record<string, Role>
  approved: Record<string, { role: Role; scopes: Scope[] }>
  /** Changes on every write; decisions are applied only if it is unchanged (no double finalization). */
  rev?: string
}
const newRev = () => crypto.randomBytes(8).toString("hex")

/**
 * Compare-and-set of the pending request: writes `next` (the whole JSON column) only if the stored request still has
 * the revision this decision was based on. With Postgres it is one conditional UPDATE, so two owners deciding at the
 * same moment cannot both finalize. Returns false when someone else decided first.
 */
async function casPending(c: C, svc: any, client: any, p: PendingRequest, next: Record<string, unknown>) {
  let pg: any
  try { pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION) } catch { pg = undefined }
  if (pg?.raw) {
    const { rows } = await pg.raw(
      `update "foulad_api_client" set "scopes" = ?::jsonb, "updated_at" = now() where "id" = ? and "deleted_at" is null and "status" = 'active' and coalesce("scopes"->'pending'->>'rev', '') = ? returning "id"`,
      [JSON.stringify(next), client.id, p.rev ?? ""])
    return rows.length === 1
  }
  const [fresh] = await svc.listApiClients({ id: client.id }, { take: 1 })
  if (!fresh || fresh.status !== "active" || (pendingOf(fresh)?.rev ?? "") !== (p.rev ?? "")) return false
  await svc.updateApiClients({ id: client.id, scopes: next })
  return true
}
const decidedElsewhere = () => new FouladError("conflict", "This request was just decided by someone else; reload it", { reason: "decided_concurrently" })

export const pendingOf = (client: any): PendingRequest | null => (client?.scopes?.pending && typeof client.scopes.pending === "object" ? client.scopes.pending : null)
/** A key waiting for its first activation is unusable everywhere. (An expansion request leaves the current grant working.) */
export const awaitingActivation = (client: any) => pendingOf(client)?.kind === "activation"
const expired = (p: PendingRequest) => new Date(p.expires_at).getTime() < Date.now()

export const ConsoleIssueBody = z.object({
  name: z.string().min(1).max(100),
  kind: z.enum(["ai_assistant", "integration"]).default("integration"),
  purpose: z.string().trim().min(3).max(500),
  preset: z.enum(["read_only", "operator", "custom"]).default("read_only"),
  scopes: z.array(z.enum(GRANTABLE_SCOPES as [Scope, ...Scope[]])).optional(),
  tenants: z.array(z.object({ tenant: z.string(), role: z.enum(["viewer", "operator", "manager", "owner"]) })).min(1).max(50),
  expires_in_days: z.number().int().min(1).max(365).default(90),
}).strict()

export const ChangeRequestBody = z.object({
  purpose: z.string().trim().min(3).max(500),
  scopes: z.array(z.enum(GRANTABLE_SCOPES as [Scope, ...Scope[]])).min(1).optional(),
  tenants: z.array(z.object({ tenant: z.string(), role: z.enum(["viewer", "operator", "manager", "owner"]) })).min(1).max(50).optional(),
}).strict()

export const DecisionBody = z.object({
  scopes: z.array(z.enum(GRANTABLE_SCOPES as [Scope, ...Scope[]])).min(1).optional().describe("Approve with these permissions only (a subset of the request)"),
  role: z.enum(["viewer", "operator", "manager", "owner"]).optional().describe("Approve with this role or a lower one"),
}).strict()

async function auditEvent(c: C, actor: { type: string; id: string }, tenantId: string | null, event: string, input: Record<string, unknown>, result: Record<string, unknown>) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: actor.type, actor_id: actor.id, tenant_id: tenantId, capability: event, action_class: "sensitive", status: "success", channel: "app", input_redacted: input, result_summary: result, duration_ms: 0 })
  } catch (e: any) {
    c.resolve("logger")?.error?.(`[sedra] credential consent audit failed: ${e?.message ?? e}`)
  }
}

async function notifyOwners(c: C, tenantIds: string[], name: string, what: string, clientId: string) {
  const svc = c.resolve(TENANT_MODULE)
  const { notifyUsers } = require("./push")
  for (const tid of tenantIds) {
    const owners = await svc.listTenantMembers({ tenant_id: tid, actor_type: "user", role: "owner" }, { take: 20 }).catch(() => [])
    await notifyUsers(c, owners.map((m: any) => m.actor_id), {
      title: "A credential needs your approval",
      body: `A Sedra administrator ${what} "${name}". Nothing can use it for your business until you review and approve it in the Sedra app.`,
      data: { type: "api_client_consent", tenant_id: tid, api_client_id: clientId, route: "business.api_clients" },
    }).catch(() => undefined)
  }
}

const presetScopes = (preset: string, custom?: Scope[]): Scope[] => (preset === "read_only" ? READ_ONLY_SCOPES : preset === "operator" ? OPERATOR_SCOPES : custom ?? [])

/** Console issuance: always pending, whatever the administrator's own memberships. Audited per business; owners notified. */
export async function requestConsoleIssuance(c: C, admin: Actor, b: z.infer<typeof ConsoleIssueBody>) {
  if (admin.type !== "user" || !admin.platformAdmin) throw new FouladError("forbidden", "Platform administrators only")
  const tenants: Record<string, Role> = {}
  for (const t of b.tenants) {
    const tenant = await resolveTenant(c, t.tenant)
    if (!tenant) throw new FouladError("not_found", `Business ${t.tenant} not found`)
    tenants[tenant.id] = t.role
  }
  const scopes = [...new Set(presetScopes(b.preset, b.scopes as Scope[]))]
  if (!scopes.length) throw new FouladError("invalid_input", "At least one scope is required")
  // QA scope: one credential never spans test and non-test businesses (qa-scope.ts).
  await assertCredentialSeats(c, { actor: admin, tenantIds: Object.keys(tenants), action: "api_clients.console_issue" })
  const now = new Date()
  const pending: PendingRequest = { kind: "activation", purpose: b.purpose, requested_by: admin.id, requested_at: now.toISOString(), expires_at: new Date(now.getTime() + PENDING_TTL_DAYS * 864e5).toISOString(), scopes, tenants, approved: {}, rev: newRev() }
  const secret = generateSecret(b.kind === "integration" ? "int" : "ai")
  const svc = c.resolve(TENANT_MODULE)
  // No memberships until owners approve: the key reaches nothing even before the pending check.
  const client = await svc.createApiClients({
    name: b.name, kind: b.kind, key_prefix: secret.prefix, key_hash: secret.hash, created_by: admin.id,
    scopes: { scopes: [], console: { purpose: b.purpose, issued_by: admin.id, issued_at: now.toISOString() }, pending },
    expires_at: new Date(now.getTime() + b.expires_in_days * 864e5),
  })
  for (const [tid, role] of Object.entries(tenants)) await auditEvent(c, admin, tid, "api_clients.console_issue", { name: b.name, kind: b.kind, purpose: b.purpose, role, scopes }, { api_client_id: client.id, key_prefix: client.key_prefix, status: "pending_activation", expires_at: pending.expires_at })
  await notifyOwners(c, Object.keys(tenants), b.name, "requested access with the credential", client.id)
  return {
    api_client: { id: client.id, name: client.name, kind: client.kind, key_prefix: client.key_prefix, status: "pending_activation" as const, requested: { scopes, tenants: Object.entries(tenants).map(([tenant_id, role]) => ({ tenant_id, role })) }, purpose: b.purpose, activation_expires_at: pending.expires_at, expires_at: client.expires_at },
    token: secret.token,
    warning: "Store this token now. It cannot be shown again. It cannot be used until an owner of each business approves it in the Sedra app.",
  }
}

/** Console change: reductions apply at once; anything wider (scope, role, business) goes back to the owners. */
export async function requestConsoleChange(c: C, admin: Actor, id: string, b: z.infer<typeof ChangeRequestBody>) {
  if (admin.type !== "user" || !admin.platformAdmin) throw new FouladError("forbidden", "Platform administrators only")
  const svc = c.resolve(TENANT_MODULE)
  let [client] = await svc.listApiClients({ id }, { take: 1 })
  if (!client || client.status !== "active") throw new FouladError("not_found", "API client not found")
  const waiting = pendingOf(client)
  if (waiting && expired(waiting)) {
    // An expired request never blocks: expire it (audited), then carry on with this change.
    await expire(c, svc, client, waiting)
    ;[client] = await svc.listApiClients({ id }, { take: 1 })
    if (!client || client.status !== "active") throw new FouladError("conflict", "The credential's activation request expired; it was revoked", { reason: "expired" })
  } else if (waiting) throw new FouladError("conflict", "A request for this credential is already waiting for the owners", { reason: "already_pending" })
  const members = await svc.listTenantMembers({ actor_type: "api_client", actor_id: id }, { take: 100 })
  const current: Record<string, Role> = Object.fromEntries(members.map((m: any) => [m.tenant_id, m.role]))
  const curScopes: Scope[] = client.scopes?.scopes ?? []
  const nextScopes: Scope[] = [...new Set((b.scopes as Scope[]) ?? curScopes)]
  const next: Record<string, Role> = { ...current }
  if (b.tenants) {
    for (const k of Object.keys(next)) delete next[k]
    for (const t of b.tenants) {
      const tenant = await resolveTenant(c, t.tenant)
      if (!tenant) throw new FouladError("not_found", `Business ${t.tenant} not found`)
      next[tenant.id] = t.role
    }
  }
  // QA scope: the wider grant may not span test and non-test businesses, nor take a test credential off the permanent
  // QA businesses (qa-scope.ts). Checked before any change applies.
  await assertCredentialSeats(c, { actor: admin, client, tenantIds: Object.keys(next), action: "api_clients.change" })
  // 1. Every reduction applies at once: removed businesses, lower roles, fewer scopes.
  const reducedScopes = curScopes.filter((s) => nextScopes.includes(s))
  const reducedTenants: string[] = []
  for (const m of members) {
    if (!next[m.tenant_id]) { await svc.deleteTenantMembers([m.id]); reducedTenants.push(m.tenant_id) }
    else if (ROLE_RANK[next[m.tenant_id]] < ROLE_RANK[m.role]) { await svc.updateTenantMembers({ id: m.id, role: next[m.tenant_id] }); reducedTenants.push(m.tenant_id) }
  }
  const scopesReduced = reducedScopes.length !== curScopes.length
  if (scopesReduced) await svc.updateApiClients({ id, scopes: { ...(client.scopes ?? {}), scopes: reducedScopes } })
  for (const tid of scopesReduced ? Object.keys(current) : reducedTenants) {
    await auditEvent(c, admin, tid, "api_clients.reduce", { api_client_id: id, purpose: b.purpose, scopes: reducedScopes, role: next[tid] ?? null, removed: !next[tid] }, { applied: true })
  }
  // 2. Anything wider (a new scope, a higher role, another business) goes to the owners.
  const addsScopes = nextScopes.some((s) => !curScopes.includes(s))
  const widened = Object.entries(next).filter(([tid, role]) => !current[tid] || ROLE_RANK[role] > ROLE_RANK[current[tid]]).map(([tid]) => tid)
  const tenantsNow = Object.entries(next).map(([tenant_id, role]) => ({ tenant_id, role: current[tenant_id] && ROLE_RANK[role] > ROLE_RANK[current[tenant_id]] ? current[tenant_id] : role })).filter((t) => current[t.tenant_id])
  if (!addsScopes && !widened.length) {
    return { id, status: "active" as const, applied: "reduction", scopes: reducedScopes, tenants: tenantsNow }
  }
  const ask = addsScopes ? Object.keys(next) : widened
  const now = new Date()
  const pending: PendingRequest = { kind: "expansion", purpose: b.purpose, requested_by: admin.id, requested_at: now.toISOString(), expires_at: new Date(now.getTime() + PENDING_TTL_DAYS * 864e5).toISOString(), scopes: nextScopes, tenants: Object.fromEntries(ask.map((t) => [t, next[t]])), approved: {}, rev: newRev() }
  await svc.updateApiClients({ id, scopes: { ...(client.scopes ?? {}), scopes: reducedScopes, pending } })
  for (const tid of ask) await auditEvent(c, admin, tid, "api_clients.change_requested", { api_client_id: id, purpose: b.purpose, scopes: nextScopes, role: next[tid] }, { status: "pending_approval", expires_at: pending.expires_at })
  await notifyOwners(c, ask, client.name, "asked for wider access for the credential", id)
  return { id, status: "pending_expansion" as const, ...(reducedTenants.length || scopesReduced ? { applied: "reduction", scopes: reducedScopes, tenants: tenantsNow } : {}), waiting_for: ask, activation_expires_at: pending.expires_at }
}

function ownerOnly(actorIn: Actor, tenantId: string) {
  // People only, by real membership: platform administration counts for nothing here.
  if (actorIn.type !== "user") throw new FouladError("forbidden", "Only a person can decide on a credential")
  const owner = { ...merchantOnlyActor(actorIn), context: "merchant" as const }
  if (!hasRole(owner, tenantId, "owner") || owner.vendorScopes?.[tenantId]) throw new FouladError("tenant_forbidden", "Only an owner of this business can decide on its credentials")
  return owner
}

async function loadPending(c: C, tenantId: string, id: string) {
  const svc = c.resolve(TENANT_MODULE)
  const [client] = await svc.listApiClients({ id }, { take: 1 })
  const p = client && client.status === "active" ? pendingOf(client) : null
  if (!client || !p || !p.tenants[tenantId]) throw new FouladError("not_found", "No credential request for this business")
  return { svc, client, p }
}

/** Expired requests: an activation revokes the never-used key; an expansion is dropped (the current grant stays). Audited. */
async function expire(c: C, svc: any, client: any, p: PendingRequest) {
  if (!(await casPending(c, svc, client, p, { ...(client.scopes ?? {}), pending: null }))) return
  if (p.kind === "activation") await svc.updateApiClients({ id: client.id, status: "revoked" })
  for (const tid of Object.keys({ ...p.tenants, ...p.approved })) await auditEvent(c, { type: "system", id: "sedra" }, tid, "api_clients.request_expired", { api_client_id: client.id, kind: p.kind }, { status: p.kind === "activation" ? "revoked" : "dropped" })
  await resolveNotificationActions(c, Object.keys({ ...p.tenants, ...p.approved }).map((tid) => `api_client_consent:${client.id}:${tid}`))
}

/** The administrator behind a request, as the owner must see them: name and email, not only an id. */
async function issuerOf(c: C, userId: string) {
  let u: any = null
  try { [u] = (await c.resolve(Modules.USER)?.listUsers({ id: userId }, { take: 1 })) ?? [] } catch { u = null }
  const name = u ? [u.first_name, u.last_name].filter(Boolean).join(" ") || null : null
  return { id: userId, name, email: u?.email ?? null, role: "Sedra platform administrator" }
}

/** What an owner sees before deciding: permissions, role, purpose, issuer and expiry. */
export async function pendingRequestsFor(c: C, actorIn: Actor, tenantId: string) {
  ownerOnly(actorIn, tenantId)
  const svc = c.resolve(TENANT_MODULE)
  const rows = await svc.listApiClients({ status: "active" }, { take: 2000 })
  const out: any[] = []
  for (const cl of rows) {
    const p = pendingOf(cl)
    if (!p || !p.tenants[tenantId]) continue
    if (expired(p)) { await expire(c, svc, cl, p); continue }
    const current = p.kind === "expansion" ? (await svc.listTenantMembers({ actor_type: "api_client", actor_id: cl.id, tenant_id: tenantId }, { take: 1 }))[0]?.role ?? null : null
    out.push({
      api_client_id: cl.id, name: cl.name, kind: cl.kind, key_prefix: cl.key_prefix, request: p.kind,
      purpose: p.purpose, issued_by: await issuerOf(c, p.requested_by), requested_at: p.requested_at, expires_at: p.expires_at, credential_expires_at: cl.expires_at,
      requested: { role: p.tenants[tenantId], scopes: p.scopes }, current: p.kind === "expansion" ? { role: current, scopes: cl.scopes?.scopes ?? [] } : null,
    })
  }
  return out
}

/** Owner approves for their business, as requested or reduced (never more). The key works once every business decided. */
export async function approveRequest(c: C, actorIn: Actor, tenantId: string, id: string, d: z.infer<typeof DecisionBody> = {}) {
  ownerOnly(actorIn, tenantId)
  const { svc, client, p } = await loadPending(c, tenantId, id)
  if (expired(p)) { await expire(c, svc, client, p); throw new FouladError("conflict", "This request expired", { reason: "expired" }) }
  // QA scope: a QA owner approves seats on permanent QA businesses only, and the approved seats (with the current ones)
  // never span test and non-test businesses. Root cause of QA credentials seated on noqat and arab-backup.
  const seated = (await svc.listTenantMembers({ actor_type: "api_client", actor_id: client.id }, { take: 100 })).map((m: any) => m.tenant_id)
  await assertCredentialSeats(c, { actor: actorIn, client, tenantIds: [...new Set([...seated, ...Object.keys(p.approved ?? {}), tenantId])], action: "api_clients.approve" })
  const requestedRole = p.tenants[tenantId]
  const role = (d.role ?? requestedRole) as Role
  const scopes = [...new Set((d.scopes as Scope[]) ?? p.scopes)]
  const extra = scopes.filter((s) => !p.scopes.includes(s))
  if (extra.length || ROLE_RANK[role] > ROLE_RANK[requestedRole]) throw new FouladError("invalid_input", "You can approve the request or less, never more", { reason: "exceeds_request", scopes: extra })
  const tenants = { ...p.tenants }
  delete tenants[tenantId]
  const approved = { ...p.approved, [tenantId]: { role, scopes } }
  // This business's decision is made: its owners' consent notifications stop requiring action (CORE-105).
  const auditApprove = async () => {
    await auditEvent(c, actorIn, tenantId, "api_clients.approve", { api_client_id: id, kind: p.kind, requested: { role: requestedRole, scopes: p.scopes } }, { granted: { role, scopes }, reduced: role !== requestedRole || scopes.length !== p.scopes.length })
    await resolveNotificationActions(c, [`api_client_consent:${id}:${tenantId}`])
  }
  if (Object.keys(tenants).length) {
    if (!(await casPending(c, svc, client, p, { ...(client.scopes ?? {}), pending: { ...p, tenants, approved, rev: newRev() } }))) throw decidedElsewhere()
    await auditApprove()
    return { id, status: p.kind === "activation" ? ("pending_activation" as const) : ("pending_expansion" as const), waiting_for: Object.keys(tenants) }
  }
  // The last decision claims the request first: only one finalization can ever happen.
  if (!(await casPending(c, svc, client, p, { ...(client.scopes ?? {}), pending: null }))) throw decidedElsewhere()
  await auditApprove()
  return finalize(c, svc, client, p, approved)
}

async function finalize(c: C, svc: any, client: any, p: PendingRequest, approved: PendingRequest["approved"]) {
  const tids = Object.keys(approved)
  // Scopes are per credential: it gets only what EVERY approving business allowed.
  let scopes: Scope[] = [...p.scopes]
  for (const t of tids) scopes = scopes.filter((s) => approved[t].scopes.includes(s))
  if (p.kind === "expansion") {
    // Businesses not asked keep their grant; scopes beyond what was already granted need every business's approval.
    const cur: Scope[] = client.scopes?.scopes ?? []
    const members = await svc.listTenantMembers({ actor_type: "api_client", actor_id: client.id }, { take: 100 })
    const askedAll = members.every((m: any) => approved[m.tenant_id])
    if (!askedAll) scopes = scopes.filter((s) => cur.includes(s))
    for (const t of tids) {
      const m = members.find((x: any) => x.tenant_id === t)
      if (m) await svc.updateTenantMembers({ id: m.id, role: approved[t].role })
      else await svc.createTenantMembers({ tenant_id: t, actor_type: "api_client", actor_id: client.id, role: approved[t].role })
    }
  } else {
    // Never a second membership row for the same business.
    const existing = await svc.listTenantMembers({ actor_type: "api_client", actor_id: client.id }, { take: 100 })
    for (const t of tids) {
      const m = existing.find((x: any) => x.tenant_id === t)
      if (m) await svc.updateTenantMembers({ id: m.id, role: approved[t].role })
      else await svc.createTenantMembers({ tenant_id: t, actor_type: "api_client", actor_id: client.id, role: approved[t].role })
    }
  }
  if (!tids.length || !scopes.length) {
    if (p.kind === "activation") {
      await svc.updateApiClients({ id: client.id, status: "revoked", scopes: { ...(client.scopes ?? {}), pending: null } })
      return { id: client.id, status: "revoked" as const }
    }
    await svc.updateApiClients({ id: client.id, scopes: { ...(client.scopes ?? {}), pending: null } })
    return { id: client.id, status: "active" as const, scopes: client.scopes?.scopes ?? [] }
  }
  await svc.updateApiClients({ id: client.id, scopes: { ...(client.scopes ?? {}), scopes, pending: null } })
  return { id: client.id, status: "active" as const, scopes, tenants: tids.map((t) => ({ tenant_id: t, role: approved[t].role })) }
}

/** Owner rejects for their business. An activation is finalized without that business (revoked if none approve); an expansion is dropped. */
export async function rejectRequest(c: C, actorIn: Actor, tenantId: string, id: string) {
  ownerOnly(actorIn, tenantId)
  const { svc, client, p } = await loadPending(c, tenantId, id)
  const auditReject = async () => {
    await auditEvent(c, actorIn, tenantId, "api_clients.reject", { api_client_id: id, kind: p.kind, requested: { role: p.tenants[tenantId], scopes: p.scopes } }, { rejected: true })
    // An expansion rejected by one business is dropped for all of them; otherwise only this business decided.
    await resolveNotificationActions(c, (p.kind === "expansion" ? Object.keys({ ...p.tenants, ...p.approved }) : [tenantId]).map((t) => `api_client_consent:${id}:${t}`))
  }
  if (p.kind === "expansion") {
    if (!(await casPending(c, svc, client, p, { ...(client.scopes ?? {}), pending: null }))) throw decidedElsewhere()
    await auditReject()
    return { id, status: "active" as const, expansion: "rejected" }
  }
  const tenants = { ...p.tenants }
  delete tenants[tenantId]
  if (Object.keys(tenants).length) {
    if (!(await casPending(c, svc, client, p, { ...(client.scopes ?? {}), pending: { ...p, tenants, rev: newRev() } }))) throw decidedElsewhere()
    await auditReject()
    return { id, status: "pending_activation" as const, waiting_for: Object.keys(tenants) }
  }
  if (!(await casPending(c, svc, client, p, { ...(client.scopes ?? {}), pending: null }))) throw decidedElsewhere()
  await auditReject()
  return finalize(c, svc, client, p, p.approved)
}
