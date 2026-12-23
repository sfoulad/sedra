import crypto from "crypto"
import { assertNotPermanentQa, isPermanentQaBusiness, PERMANENT_QA_REASON } from "./onboarding/qa-permanent"
import { qaSessionMayRevoke } from "./onboarding/qa-suite-identity"
import { ContainerRegistrationKeys, generateEntityId } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { FouladError } from "./errors"
import { generateSecret } from "./keys"
import { apiClientsOfTenants, issueApiClient, listAllRows } from "./api-clients"
import { hasRole, type Actor } from "./authz"
import { blockedTenantsForCredential, credentialUseRefused } from "./qa-scope"

/**
 * Connecting an AI assistant (Claude or another MCP client) to ONE business, without anyone handling a token:
 * 1. The owner creates a connection in the Sedra app (AI & Integrations) and chooses the access level.
 *    Sedra creates a scoped AI credential WITHOUT a usable key and a one-time connect code (10 minutes).
 * 2. The owner adds https://mcp.sedra.one in the assistant; the Sedra page that opens asks for the code.
 * 3. The MCP gateway redeems the code: only then is the key minted, and it goes straight into the gateway's
 *    encrypted OAuth grant. Nothing secret is stored or shown; the code itself is kept only as a hash.
 * The connection is an ordinary API client: listed, audited and revocable like any other.
 */
type C = any
/** Canonical MCP URL. https://mcp.sedra.one/mcp remains supported for existing connections. */
export const MCP_URL = "https://mcp.sedra.one"
export const ACCESS = {
  read_only: { label: { en: "Read only: reports, products, orders, website", ar: "قراءة فقط" }, preset: "read_only", role: "viewer" },
  assistant: { label: { en: "Assistant: can prepare drafts and changes; publishing, prices, refunds and payments need your approval", ar: "مساعد: يعدّ المسودات والتغييرات، والنشر والأسعار والمبالغ تحتاج موافقتك" }, preset: "operator", role: "manager" },
} as const
export type Access = keyof typeof ACCESS
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const newCode = () => { const b = crypto.randomBytes(10); return `SDR-${[...b].slice(0, 4).map((x) => ALPHA[x % 32]).join("")}-${[...b].slice(4, 8).map((x) => ALPHA[x % 32]).join("")}` }
export const normalizeCode = (s: string) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^SDR/, "")
const CODE_TTL_MS = 10 * 60_000

export async function createConnection(c: C, actor: Actor, tenantId: string, b: { name?: string; access: Access; expires_in_days?: number }) {
  await require("./business-modules").assertFeature(c, tenantId, "ai_integrations", "External AI and integrations are not included in this business's plan")
  const a = ACCESS[b.access]
  const r = await issueApiClient(c, actor, { name: b.name || "AI assistant", kind: "ai_assistant", preset: a.preset as any, tenants: [{ tenant: tenantId, role: a.role as any }], expires_in_days: b.expires_in_days ?? 90 })
  // The issued key is discarded: the connection has no usable key until the code is redeemed.
  const code = newCode()
  const svc = c.resolve(TENANT_MODULE)
  const [cl] = await svc.listApiClients({ id: r.api_client.id }, { take: 1 })
  const dead = generateSecret("ai")
  await svc.updateApiClients({ id: cl.id, key_prefix: dead.prefix, key_hash: sha(crypto.randomBytes(32).toString("hex")), scopes: { ...(cl.scopes ?? {}), connect: { code_hash: sha(normalizeCode(code)), expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(), access: b.access } } })
  return {
    connection: { id: cl.id, name: cl.name, access: b.access, role: a.role, status: "waiting_for_assistant", expires_at: r.api_client.expires_at },
    connect_code: code, code_expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(), mcp_url: MCP_URL,
    steps: [
      { en: "In Claude, open Settings > Connectors > Add custom connector.", ar: "في Claude افتح الإعدادات > الموصلات > إضافة موصل مخصص." },
      { en: `Name it Sedra and paste ${MCP_URL}`, ar: `سمّه سيدرا والصق ${MCP_URL}` },
      { en: "Choose Connect. On the Sedra page, enter this code.", ar: "اختر اتصال، وفي صفحة سيدرا أدخل هذا الرمز." },
    ],
  }
}

/** Called by the MCP gateway only. Mints the key once; the code cannot be used again. */
export async function redeemConnectCode(c: C, code: string, clientName?: string) {
  const norm = normalizeCode(code)
  if (norm.length !== 8) throw new FouladError("unauthenticated", "Invalid connect code")
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select id from foulad_api_client where deleted_at is null and status = 'active' and scopes->'connect'->>'code_hash' = ? limit 1`, [sha(norm)])
  if (!rows.length) throw new FouladError("unauthenticated", "This connect code is not valid or was already used")
  const svc = c.resolve(TENANT_MODULE)
  const [cl] = await svc.listApiClients({ id: rows[0].id }, { take: 1 })
  const conn = cl.scopes?.connect
  if (!conn || new Date(conn.expires_at).getTime() < Date.now()) throw new FouladError("unauthenticated", "This connect code expired. Create a new one in the Sedra app.", { reason: "expired" })
  // QA scope (qa-scope.ts): a test credential's code is never redeemed for a business outside the permanent QA list.
  const seatIds = (await svc.listTenantMembers({ actor_type: "api_client", actor_id: cl.id }, { take: 100 })).map((m: any) => m.tenant_id)
  const blocked = await blockedTenantsForCredential(c, cl, seatIds)
  if (blocked.length) throw await credentialUseRefused(c, { type: "api_client", id: cl.id }, blocked[0], "connect_code.redeem", { blocked: blocked.length })
  const secret = generateSecret("ai")
  const { connect: _c, ...rest } = cl.scopes ?? {}
  // connect: null explicitly (JSON updates merge keys), so the code can never be used again.
  await svc.updateApiClients({ id: cl.id, key_prefix: secret.prefix, key_hash: secret.hash, scopes: { ...rest, connect: null, connected: { at: new Date().toISOString(), client: require("./ai-authorization").cleanClientName(clientName), access: conn.access, method: "connect_code", identity: "unverified" } } })
  const [m] = await svc.listTenantMembers({ actor_type: "api_client", actor_id: cl.id }, { take: 1 })
  const t = m ? await svc.retrieveTenant(m.tenant_id) : null
  return { token: secret.token, api_client_id: cl.id, tenant: t ? { handle: t.handle, name: t.name } : null }
}

/**
 * The AI connections of one business, newest first: every one of them, however many clients exist platform-wide.
 * Compatibility (Sedra for iOS, builds 12 and 13): every earlier key keeps its type; `access` stays the access key
 * string; `status` keeps its values. An OAuth approval whose code was not exchanged yet is left out (see below).
 * Richer data lives under additive keys: `lifecycle`,
 * `access_detail`, `permissions`, `group_key`, `authorized_by_me`, `metadata_host`.
 */
export async function listConnections(c: C, actor: Actor, tenantId: string) {
  if (!hasRole(actor, tenantId, "owner")) return []
  const { SCOPE_INFO, groupKey, isPendingConnection } = require("./ai-authorization")
  const { clients, members } = await apiClientsOfTenants(c, [tenantId], { kind: "ai_assistant" })
  const iso = (d: any) => (d ? new Date(d).toISOString() : null)
  // An OAuth approval that was never activated is not a connection: still waiting for the code exchange (the apps'
  // only waiting state reads "Waiting for sign-in", a connect code; APL-182), withdrawn because the choices changed,
  // or expired. Such rows are left out, so abandoned flows add no visible "revoked" rows; the audit log keeps them.
  return clients.filter((raw: any) => !isPendingConnection(raw)).map((raw: any) => {
    const pending = raw.scopes?.connect
    const connected = raw.scopes?.connected
    const expired = !!raw.expires_at && new Date(raw.expires_at).getTime() < Date.now()
    const status = raw.status === "revoked" ? "revoked"
      : pending ? (new Date(pending.expires_at).getTime() < Date.now() ? "code_expired" : "waiting_for_assistant")
      : expired ? "expired" : "active"
    const lifecycle = status === "waiting_for_assistant" ? "pending" : status === "code_expired" ? "expired" : status
    const accessKey: Access | null = connected?.access ?? pending?.access ?? null
    const scopes: string[] = raw.scopes?.scopes ?? []
    return {
      id: raw.id, name: raw.name ?? null, client_name: connected?.client ?? null, kind: connected || pending ? "oauth" : "api_key",
      access: accessKey, role: members.find((m: any) => m.actor_id === raw.id && m.tenant_id === tenantId)?.role ?? null, scopes,
      status,
      connected_at: connected?.at ?? null, last_used_at: iso(raw.last_used_at), expires_at: iso(raw.expires_at), created_at: iso(raw.created_at),
      // Additive (OAuth login & consent): how it was authorized, by whom, and the assistant's platform.
      method: connected?.method ?? (connected ? "connect_code" : pending ? "connect_code" : "api_key"),
      // Records from before identity verification derived the platform from the redirect host alone: not shown.
      platform: connected?.identity === "verified_domain" ? connected.verified_platform ?? null : null, redirect_host: connected?.redirect_host ?? null,
      // Additive: verified only for Client ID Metadata Document clients; older records count as unverified.
      identity: connected?.identity ?? "unverified", verified_domain: connected?.verified_domain ?? null, metadata_host: connected?.metadata_host ?? null,
      authorized_by: connected?.authorized_by ?? null,
      // Additive (connection management): normalized state, the access level and permissions in words, and the
      // assistant group (client_id + redirect host) so apps can show "connected N times" and spot duplicates.
      lifecycle,
      access_detail: accessKey && ACCESS[accessKey] ? { key: accessKey, role: ACCESS[accessKey].role, label: ACCESS[accessKey].label } : null,
      permissions: scopes.filter((x) => SCOPE_INFO[x]).map((x) => ({ scope: x, en: SCOPE_INFO[x].en, ar: SCOPE_INFO[x].ar, group: SCOPE_INFO[x].group })),
      group_key: groupKey(connected?.client_id ?? null, connected?.redirect_host ?? null),
      authorized_by_me: !!connected?.authorized_by && connected.authorized_by === actor.id,
    }
  })
}

/**
 * Disconnects one AI connection from this business: checked by its seat in the business and the caller's owner role.
 * When the connection also serves other businesses, only this business's seat is removed (`detached: true`).
 */
export async function revokeConnection(c: C, actor: Actor, tenantId: string, id: string) {
  if (!hasRole(actor, tenantId, "owner")) throw new FouladError("not_found", "Connection not found")
  const svc = c.resolve(TENANT_MODULE)
  const [seat] = await svc.listTenantMembers({ actor_type: "api_client", actor_id: id, tenant_id: tenantId }, { take: 1 })
  const [cl] = seat ? await svc.listApiClients({ id, kind: "ai_assistant" }, { take: 1 }) : []
  if (!cl) throw new FouladError("not_found", "Connection not found")
  // A QA session (QA secret) cannot disconnect a permanent QA business's connection, except one issued by a QA suite
  // identity (qa-sedra-suite-*) or by this same QA session (as revokeApiClient). Normal owners and platform admins can.
  if (actor.qaSession && !actor.platformAdmin && !(await qaSessionMayRevoke(c, actor, cl))) {
    const [t] = await svc.listTenants({ id: tenantId }, { take: 1 })
    await assertNotPermanentQa(c, t ?? { id: tenantId }, "api_client.revoke", `user.qa:${actor.id}`)
  }
  // A connection that also serves other businesses loses only this business (as in revokeConnectionsAuthorizedBy):
  // one business's owner cannot disconnect another business's assistant.
  const seats = await listAllRows((f, o) => svc.listTenantMembers(f, o), { actor_type: "api_client", actor_id: cl.id })
  if (cl.status !== "revoked" && seats.some((m: any) => m.tenant_id !== tenantId)) {
    await svc.deleteTenantMembers(seats.filter((m: any) => m.tenant_id === tenantId).map((m: any) => m.id))
    return { id: cl.id, status: "revoked" as const, detached: true }
  }
  if (cl.status !== "revoked") await svc.updateApiClients({ id: cl.id, status: "revoked" })
  return { id: cl.id, status: "revoked" as const }
}

export type AuthorizerChange = "member_removed" | "owner_role_removed" | "account_deleted"

/** Whether a membership change takes away the right to have authorized AI connections (owner only). */
export function losesAuthorizerRight(previousRole: string | null | undefined, next: { removed?: boolean; role?: string | null }) {
  if (next.removed) return true
  return previousRole === "owner" && next.role !== "owner"
}

/**
 * When a person leaves a business, or stops being its owner, the AI connections they authorized for that business
 * stop at once: connecting an assistant is an owner's decision, and it no longer has an owner behind it.
 * "Authorized by" is the OAuth consent's authorized_by, or the person who created the connection (connect code).
 * A connection that serves only this business is revoked; one that also serves other businesses loses only this
 * business. Audited and the remaining owners are notified. Never throws into the caller's change.
 */
export async function revokeConnectionsAuthorizedBy(c: C, tenantId: string, userId: string, reason: AuthorizerChange, actor?: Actor, opts: { strict?: boolean } = {}) {
  const out: { revoked: string[]; detached: string[]; skipped?: string[] } = { revoked: [], detached: [] }
  try {
    const svc = c.resolve(TENANT_MODULE)
    const { clients } = await apiClientsOfTenants(c, [tenantId], { kind: "ai_assistant", status: "active" })
    let theirs = clients.filter((cl: any) => cl.scopes?.connected?.authorized_by === userId || cl.created_by === userId)
    // A QA session changing a permanent QA business's team (member removal, role change) does not stop connections
    // others rely on: only clients issued by a QA suite identity or by this same QA session are revoked; the rest stay
    // active and are audited.
    // Real owners and platform admins keep the normal behaviour.
    if (theirs.length && actor?.qaSession && !actor.platformAdmin) {
      const [t] = await svc.listTenants({ id: tenantId }, { take: 1 })
      if (isPermanentQaBusiness(t ?? { id: tenantId })) {
        const keep: any[] = []
        const allowed: any[] = []
        for (const cl of theirs) ((await qaSessionMayRevoke(c, actor, cl)) ? allowed : keep).push(cl)
        if (keep.length) {
          out.skipped = keep.map((cl: any) => cl.id)
          await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "system", actor_id: `user.qa:${actor.id}`, tenant_id: tenantId, capability: "qa.permanent_business.revocation_skipped", action_class: "sensitive", status: "denied", channel: "app.qa", input_redacted: { user_id: userId, reason, handle: t?.handle ?? null, kept_active: out.skipped, why: PERMANENT_QA_REASON }, result_summary: null, duration_ms: 0 }).catch(() => undefined)
        }
        theirs = allowed
      }
    }
    const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const plan: { cl: any; here: any[]; detach: boolean }[] = []
    for (const cl of theirs) {
      const seats = await listAllRows((f, o) => svc.listTenantMembers(f, o), { actor_type: "api_client", actor_id: cl.id })
      const here = seats.filter((m: any) => m.tenant_id === tenantId)
      plan.push({ cl, here, detach: seats.length > here.length })
      ;(seats.length > here.length ? out.detached : out.revoked).push(cl.id)
    }
    const apply = async () => {
      for (const { cl, here, detach } of plan) {
        if (detach) { if (here.length) await svc.deleteTenantMembers(here.map((m: any) => m.id)) }
        else await svc.updateApiClients({ id: cl.id, status: "revoked" })
      }
    }
    if (!theirs.length) return out
    const strict = opts.strict === true
    // Strict (account deletion): the audit row is written BEFORE the revocation (a failed revocation can never lose it), once per
    // business and deletion (a retry or a racing finisher does not write it again), and the owner notice is sent AFTER the revocation without waiting for
    // it: a slow push can never delay the revocation or the deletion. The default order (revoke, then record) is unchanged.
    if (!strict) await apply()
    // One writer per (business, person): a person's account is deleted once, so one audit row and one owner notice per business and
    // deletion, whatever the plan of each finisher (racing finishers see different plans as the first one revokes). The check and the insert run in one transaction under an advisory lock, so two finishers
    // racing on the same connections write one audit row and send one notice. Each claim is an audit row (the notice claim records that the notice was sent).
    const claim = async (capability: string, summary: any) => pg.transaction(async (trx: any) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:ai-revoke:${capability}:${tenantId}:${userId}`])
      const seen = (await trx.raw(`select 1 from foulad_audit_log where capability = ? and tenant_id = ? and input_redacted->>'user_id' = ? and input_redacted->>'reason' = ? limit 1`, [capability, tenantId, userId, reason])).rows.length > 0
      if (seen) return false
      await trx.raw(
        `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, duration_ms, created_at, updated_at) values (?, 'system', 'sedra', ?, ?, 'sensitive', 'success', 'system', ?::jsonb, ?::jsonb, 0, now(), now())`,
        [generateEntityId(undefined, "aud"), tenantId, capability, JSON.stringify({ user_id: userId, reason }), JSON.stringify(summary)])
      return true
    })
    if (strict) await claim("ai.connections.revoke_on_access_change", out)
    else await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "system", actor_id: "sedra", tenant_id: tenantId, capability: "ai.connections.revoke_on_access_change", action_class: "sensitive", status: "success", channel: "system", input_redacted: { user_id: userId, reason }, result_summary: out, duration_ms: 0 }).catch(() => undefined)
    if (strict) await apply()
    // Sent once per business and deletion, after the revocation, without waiting for the push (strict); the default path keeps its order and waits.
    if (!strict || await claim("ai.connections.revoke_notice", out).catch(() => false)) {
      const owners = await svc.listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: "owner" }, { take: 20 })
      const { notifyUsers } = require("./push")
      const notice = notifyUsers(c, owners.map((o: any) => o.actor_id).filter((id: string) => id !== userId), {
        title: "AI connections disconnected",
        body: `${theirs.length} AI connection${theirs.length > 1 ? "s" : ""} authorized by a person who no longer ${reason === "owner_role_removed" ? "owns" : "belongs to"} this business ${theirs.length > 1 ? "were" : "was"} disconnected.`,
        data: { type: "ai_connection", tenant_id: tenantId, deep_link: `sedra://business/${tenantId}/ai`, route: "business.ai" },
      }).catch(() => undefined)
      if (!strict) await notice
    }
  } catch (e: any) {
    // The membership change itself must not fail; the revocation failure is logged for operators (strict callers get the error).
    if (opts.strict) throw e
    console.error(`[ai-connections] revoke on access change failed for tenant ${tenantId}: ${e?.message ?? e}`)
  }
  return out
}

/** What connected AI assistants did in this business (newest first). */
export async function aiActivity(c: C, tenantId: string, limit = 50) {
  const rows = await c.resolve(AGENT_GOVERNANCE_MODULE).listAuditLogs({ tenant_id: tenantId, actor_type: "api_client" }, { take: Math.min(limit, 200), order: { created_at: "DESC" } })
  return rows.map((r: any) => ({ id: r.id, at: r.created_at, actor_id: r.actor_id, capability: r.capability, action_class: r.action_class, status: r.status, channel: r.channel, summary: r.result_summary ?? null }))
}

/**
 * Account deletion: stops EVERY AI connection this person authorized or created, in any business, found from the connection records
 * (not from the person's memberships, which are already gone on a retry). Strict: a failure throws, so the deletion answers a
 * retryable error and the retry runs this again; the audit row and owner notice are written before each revocation.
 */
export async function revokeConnectionsOfDeletedUser(c: C, userId: string, actor?: Actor) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const svc = c.resolve(TENANT_MODULE)
  const query = () => pg.raw(`select id from foulad_api_client where deleted_at is null and kind = 'ai_assistant' and status = 'active' and (created_by = ? or scopes->'connected'->>'authorized_by' = ?)`, [userId, userId]).then((r: any) => r.rows.map((x: any) => x.id as string))
  const ids: string[] = await query()
  const tenantIds = new Set<string>()
  const seatless: string[] = []
  for (const id of ids) {
    const seats = await listAllRows((f, o) => svc.listTenantMembers(f, o), { actor_type: "api_client", actor_id: id })
    if (!seats.length) seatless.push(id)
    for (const m of seats) tenantIds.add(m.tenant_id)
  }
  for (const t of [...tenantIds].sort()) await revokeConnectionsAuthorizedBy(c, t, userId, "account_deleted", actor, { strict: true })
  // A connection with no seat in any business is not reachable from a business: revoke it directly.
  if (seatless.length) await svc.updateApiClients(seatless.map((id) => ({ id, status: "revoked" })))
  return { connections: ids.length, businesses: tenantIds.size }
}
