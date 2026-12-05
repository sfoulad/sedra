import { NO_PLANS } from "./plan-fakes"
jest.mock("../push", () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }))
jest.mock("../tenant-access", () => ({ tenantFor: jest.fn(async () => ({ id: "ten_a", handle: "foulad-store", name: "Foulad Store", status: "active" })), assertStaffPhone: jest.fn(async () => undefined) }))
jest.mock("../api-clients", () => {
  const actual = jest.requireActual("../api-clients")
  return { ...actual, issueApiClient: jest.fn() }
})
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { activateConnection, authorizeAssistant, AuthorizeBody, expirePendingConnections, groupKey, PENDING_TTL_MS, releaseConnection } from "../ai-authorization"
import { notifyUsers } from "../push"
import { POST as releaseRoute } from "../../../api/foulad/agent/connect/release/route"
import { verifiedGatewayRelease } from "../client-ip"
import crypto from "crypto"
import { listConnections } from "../ai-connections"
import { issueApiClient } from "../api-clients"
import { actorFromApiKey } from "../actor"
import { generateSecret } from "../keys"
import type { Actor } from "../authz"

/**
 * Incident 2026-11-30 (two Claude connections in Foulad Store from one tap and one retry): one authorization request
 * creates at most one connection (idempotency key), the connection stays pending (cannot authenticate) until the
 * assistant exchanges the OAuth code, a never-exchanged one expires and is audited, and a new authorization of the
 * same assistant replaces the person's earlier one by default.
 */
function fakeContainer() {
  const clients: any[] = []
  const members: any[] = [{ id: "mem_u", tenant_id: "ten_a", actor_type: "user", actor_id: "u_owner", role: "owner" }]
  let seq = 0
  /** Runs inside activation's compare-and-set, before it is evaluated (a concurrent revoke or rotation). */
  const hooks: { beforeActivate?: () => void } = {}
  const match = (row: any, f: any) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(row[k]) : row[k] === v))
  const page = (rows: any[], o: any = {}) => rows.slice(o.skip ?? 0, o.take === undefined ? undefined : (o.skip ?? 0) + o.take)
  const tenants = {
    listTenantMembers: jest.fn(async (f: any, o?: any) => page(members.filter((m) => match(m, f)), o)),
    retrieveTenant: jest.fn(async (id: string) => ({ id, settings: {} })),
    listApiClients: jest.fn(async (f: any, o?: any) => page(clients.filter((c) => match(c, f)), o)),
    updateApiClients: jest.fn(async (u: any) => Object.assign(clients.find((c) => c.id === u.id)!, u)),
    deleteTenantMembers: jest.fn(async () => undefined),
    listTenants: jest.fn(async () => [{ id: "ten_a", name: "Foulad Store", handle: "foulad-store" }]),
  }
  const audit = { createAuditLogs: jest.fn().mockResolvedValue({}) }
  // The two statements Core runs: the expiry job's select, and activation's compare-and-set (atomic here, as in SQL).
  const pg = { raw: jest.fn(async (sql: string, args: any[] = []) => {
    if (/^\s*update foulad_api_client/.test(sql)) {
      const [at, id, keyHash] = args
      hooks.beforeActivate?.()
      const row = clients.find((c) => c.id === id && c.key_hash === keyHash && c.status === "active" && c.scopes?.connected?.pending)
      if (!row) return { rows: [] }
      row.scopes = { ...row.scopes, connected: { ...row.scopes.connected, pending: null, activated_at: at } }
      return { rows: [{ id }] }
    }
    expect(sql).toMatch(/order by created_at asc/)
    return { rows: clients.filter((c) => c.status === "active" && c.scopes?.connected?.pending).map((c) => ({ id: c.id })) }
  }) }
  ;(issueApiClient as jest.Mock).mockImplementation(async (_c: any, _a: any, b: any) => {
    seq++
    const s = generateSecret("ai")
    const id = `apic_${String(seq).padStart(3, "0")}`
    const expires_at = new Date(Date.now() + b.expires_in_days * 86400_000)
    clients.push({ id, kind: "ai_assistant", status: "active", name: b.name, created_at: new Date(Date.UTC(2026, 10, 30, 16, 44, seq)), key_prefix: s.prefix, key_hash: s.hash, expires_at, scopes: { scopes: b.scopes } })
    members.push({ id: `mem_${id}`, tenant_id: b.tenants[0].tenant, actor_type: "api_client", actor_id: id, role: b.tenants[0].role })
    return { token: s.token, api_client: { id, expires_at } }
  })
  const container = { resolve: (k: string) => (k === TENANT_MODULE ? tenants : k === "foulad_business" ? NO_PLANS : k === AGENT_GOVERNANCE_MODULE ? audit : k === ContainerRegistrationKeys.PG_CONNECTION ? pg : null) }
  return { container, clients, members, audit, hooks }
}

const owner: Actor = { type: "user", id: "u_owner", scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } } as any
const CLAUDE = { name: "Claude", client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata", redirect_uri: "https://claude.ai/api/mcp/auth_callback" }
const consent = (extra: any = {}) => AuthorizeBody.parse({ tenant: "ten_a", access: "read_only", scopes: ["catalog:read", "orders:read"], intersect_scopes: true, client: CLAUDE, activate_on_exchange: true, ...extra })
const KEY1 = "a".repeat(64), KEY2 = "b".repeat(64)
const audits = (audit: any, capability: string) => audit.createAuditLogs.mock.calls.map((c: any) => c[0]).filter((x: any) => x.capability === capability)

describe("AI authorization: pending until the code is exchanged", () => {
  it("a consent approval is pending: its credential authenticates nowhere until activation, then works", async () => {
    const { container, clients } = fakeContainer()
    const r = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    expect(r.connection.status).toBe("pending")
    expect(r.connection.group_key).toBe(groupKey(CLAUDE.client_id, "claude.ai"))
    await expect(actorFromApiKey(container, `Bearer ${r.token}`)).rejects.toMatchObject({ code: "unauthenticated" })
    await expect(activateConnection(container, `Bearer ${r.token}`)).resolves.toEqual({ id: r.connection.id, status: "active" })
    expect(clients[0].scopes.connected.pending).toBeNull()
    await expect(actorFromApiKey(container, `Bearer ${r.token}`)).resolves.toMatchObject({ type: "api_client", id: r.connection.id })
    // Idempotent: the token endpoint may retry.
    await expect(activateConnection(container, `Bearer ${r.token}`)).resolves.toEqual({ id: r.connection.id, status: "active" })
  })

  it("two concurrent code exchanges: one activation (one notification, one replace); the other is a no-op", async () => {
    const { container, clients, audit } = fakeContainer()
    const first = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1, connection_mode: "replace" }))
    await activateConnection(container, `Bearer ${first.token}`)
    ;(notifyUsers as jest.Mock).mockClear()
    const second = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY2, connection_mode: "replace" }))
    const both = await Promise.all([activateConnection(container, `Bearer ${second.token}`), activateConnection(container, `Bearer ${second.token}`)])
    expect(both).toEqual([{ id: second.connection.id, status: "active" }, { id: second.connection.id, status: "active" }])
    expect(notifyUsers).toHaveBeenCalledTimes(1)
    expect(audits(audit, "ai.connections.activate")).toHaveLength(2) // first and second connection, once each
    expect(audits(audit, "ai.connections.revoke")).toEqual([expect.objectContaining({ status: "success", input_redacted: expect.objectContaining({ id: first.connection.id }) })])
    expect(clients.find((c) => c.id === first.connection.id).status).toBe("revoked")
  })

  it("losing the compare-and-set to a revoke or a credential rotation is refused (409), never reported active", async () => {
    for (const race of ["revoked", "rotated"]) {
      const { container, clients, hooks } = fakeContainer()
      const r = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
      hooks.beforeActivate = () => { if (race === "revoked") clients[0].status = "revoked"; else clients[0].key_hash = "0".repeat(64) }
      await expect(activateConnection(container, `Bearer ${r.token}`)).rejects.toMatchObject({ code: "conflict", status: 409, details: { reason: "revoked" } })
      expect(clients[0].scopes.connected.pending).toBeTruthy() // never activated
    }
  })

  it("activation needs the pending credential itself", async () => {
    const { container } = fakeContainer()
    await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    await expect(activateConnection(container, undefined)).rejects.toMatchObject({ code: "unauthenticated" })
    await expect(activateConnection(container, `Bearer ${generateSecret("ai").token}`)).rejects.toMatchObject({ code: "unauthenticated" })
  })

  it("a code never exchanged: activation after the deadline is refused, and the expiry job disconnects and audits it", async () => {
    const { container, clients, audit } = fakeContainer()
    const r = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    clients[0].scopes.connected.pending.expires_at = new Date(Date.now() - 1000).toISOString()
    await expect(activateConnection(container, `Bearer ${r.token}`)).rejects.toMatchObject({ code: "conflict" })
    expect(clients[0].status).toBe("revoked")
    expect(audits(audit, "ai.connections.pending_expired")).toHaveLength(1)

    const r2 = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY2 }))
    expect(await expirePendingConnections(container, Date.now() + PENDING_TTL_MS + 1000)).toEqual({ expired: 1 })
    expect(clients.find((c) => c.id === r2.connection.id).status).toBe("revoked")
    expect(audits(audit, "ai.connections.pending_expired")).toHaveLength(2)
    // A pending one still inside its window is left alone.
    await authorizeAssistant(container, owner, consent({ idempotency_key: "c".repeat(64) }))
    expect(await expirePendingConnections(container)).toEqual({ expired: 0 })
  })
})

describe("AI authorization: one authorization request, one connection (idempotency key)", () => {
  it("the same key returns the same connection with a fresh credential while pending; never a second connection", async () => {
    const { container, clients } = fakeContainer()
    const a = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    const b = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    expect(b.connection.id).toBe(a.connection.id)
    expect(clients).toHaveLength(1)
    // Only the latest answer can be in the OAuth grant: the earlier credential no longer matches.
    await expect(activateConnection(container, `Bearer ${a.token}`)).rejects.toMatchObject({ code: "unauthenticated" })
    await expect(activateConnection(container, `Bearer ${b.token}`)).resolves.toMatchObject({ status: "active" })
  })

  it("a repeat with different choices withdraws the unused pending connection and creates one with the new choices", async () => {
    const { container, clients, audit } = fakeContainer()
    const a = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    const b = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1, access: "assistant", scopes: ["catalog:read", "catalog:write"] }))
    expect(b.connection.id).not.toBe(a.connection.id)
    expect(b.connection).toMatchObject({ access: "assistant", scopes: ["catalog:read", "catalog:write"], status: "pending" })
    expect(clients.find((c) => c.id === a.connection.id).status).toBe("revoked")
    expect(clients.filter((c) => c.status === "active")).toHaveLength(1)
    expect(audits(audit, "ai.connections.revoke")[0]).toMatchObject({ input_redacted: { id: a.connection.id, reason: "choices_changed_before_use" } })
    // The same choices again: the same (new) connection.
    const c = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1, access: "assistant", scopes: ["catalog:write", "catalog:read"] }))
    expect(c.connection.id).toBe(b.connection.id)
  })

  it("after activation the same key is refused (already_authorized); still one connection", async () => {
    const { container, clients } = fakeContainer()
    const a = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    await activateConnection(container, `Bearer ${a.token}`)
    await expect(authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))).rejects.toMatchObject({ code: "conflict", details: { reason: "already_authorized" } })
    expect(clients.filter((c) => c.status === "active")).toHaveLength(1)
  })

  it("rejects malformed keys", () => {
    expect(AuthorizeBody.safeParse({ tenant: "ten_a", access: "read_only", client: {}, idempotency_key: "short" }).success).toBe(false)
    expect(AuthorizeBody.safeParse({ tenant: "ten_a", access: "read_only", client: {}, connection_mode: "both" }).success).toBe(false)
  })
})

describe("AI authorization: replace by default, add only by choice", () => {
  it("16:45 regression: a second authorization of the same assistant with the consent page's default (replace) replaces the first, when it activates", async () => {
    const { container, clients, audit } = fakeContainer()
    const first = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1, connection_mode: "replace" }))
    await activateConnection(container, `Bearer ${first.token}`)
    // The gateway now always sends the page's choice; Replace is pre-selected.
    const second = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY2, connection_mode: "replace" }))
    expect(clients.find((c) => c.id === first.connection.id).status).toBe("active") // not before the new one works
    await activateConnection(container, `Bearer ${second.token}`)
    expect(clients.find((c) => c.id === first.connection.id).status).toBe("revoked")
    expect(clients.find((c) => c.id === second.connection.id).status).toBe("active")
    expect(audits(audit, "ai.connections.revoke")[0]).toMatchObject({ status: "success", input_redacted: { id: first.connection.id, reason: "replaced", replaced_by: second.connection.id } })
  })

  it("without connection_mode (an older gateway) nothing is replaced: deploying Core first changes nothing", async () => {
    const { container, clients } = fakeContainer()
    const first = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    await activateConnection(container, `Bearer ${first.token}`)
    const second = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY2 }))
    await activateConnection(container, `Bearer ${second.token}`)
    expect(clients.filter((c) => c.status === "active")).toHaveLength(2)
  })

  it("add keeps the earlier connection", async () => {
    const { container, clients } = fakeContainer()
    const first = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    await activateConnection(container, `Bearer ${first.token}`)
    const second = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY2, connection_mode: "add" }))
    await activateConnection(container, `Bearer ${second.token}`)
    expect(clients.filter((c) => c.status === "active").map((c) => c.id)).toEqual([first.connection.id, second.connection.id])
  })

  it("replace touches only the same assistant (client_id and redirect host), never another app", async () => {
    const { container, clients } = fakeContainer()
    const other = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1, client: { name: "Claude", client_id: "dcr_random_client", redirect_uri: "https://claude.ai/api/mcp/auth_callback" } }))
    await activateConnection(container, `Bearer ${other.token}`)
    const claude = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY2, connection_mode: "replace" }))
    await activateConnection(container, `Bearer ${claude.token}`)
    expect(clients.find((c) => c.id === other.connection.id).status).toBe("active")
  })

  it("a direct call without activate_on_exchange is active at once (connect flows that do not use the OAuth code)", async () => {
    const { container } = fakeContainer()
    const r = await authorizeAssistant(container, owner, AuthorizeBody.parse({ tenant: "ten_a", access: "read_only", client: { name: "QA assistant" } }))
    expect(r.connection.status).toBe("active")
    await expect(actorFromApiKey(container, `Bearer ${r.token}`)).resolves.toMatchObject({ id: r.connection.id })
  })
})

describe("connections list: Sedra for iOS (builds 12, 13) compatibility", () => {
  const OPTIONAL_STRINGS = ["name", "client_name", "kind", "access", "role", "connected_at", "last_used_at", "expires_at", "created_at", "platform", "identity", "verified_domain", "metadata_host"]
  /** The strict shape the app decodes: id/status required strings; the listed optionals string or null. */
  const decode = (x: any) => {
    if (typeof x.id !== "string" || typeof x.status !== "string") throw new Error(`id/status: ${JSON.stringify(x)}`)
    for (const k of OPTIONAL_STRINGS) if (x[k] !== undefined && x[k] !== null && typeof x[k] !== "string") throw new Error(`${k} is ${typeof x[k]}`)
    for (const d of ["connected_at", "last_used_at", "expires_at", "created_at"]) if (typeof x[d] === "string" && Number.isNaN(Date.parse(x[d]))) throw new Error(`${d} is not ISO`)
    return x
  }

  it("approvals that never activated (withdrawn or expired) are left out of the list; the audit keeps them", async () => {
    const { container, clients, audit } = fakeContainer()
    await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    const b = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1, access: "assistant", scopes: ["catalog:write"] })) // withdraws the first
    clients.find((c) => c.id === b.connection.id).scopes.connected.pending.expires_at = new Date(Date.now() - 1000).toISOString()
    await expirePendingConnections(container)
    expect(clients.map((c) => c.status)).toEqual(["revoked", "revoked"])
    expect(await listConnections(container, owner, "ten_a")).toEqual([])
    expect(audits(audit, "ai.connections.revoke").map((a: any) => a.input_redacted.reason)).toEqual(["choices_changed_before_use"])
    expect(audits(audit, "ai.connections.pending_expired")).toHaveLength(1)
  })

  it("decodes strictly; a pending OAuth approval is left out (the app would show it as a connect code); richer data only under new keys", async () => {
    const { container } = fakeContainer()
    const active = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    await activateConnection(container, `Bearer ${active.token}`)
    await authorizeAssistant(container, owner, consent({ idempotency_key: KEY2, connection_mode: "add" }))
    const list = JSON.parse(JSON.stringify({ connections: await listConnections(container, owner, "ten_a") })).connections
    list.forEach(decode)
    const byStatus = Object.fromEntries(list.map((x: any) => [x.status, x]))
    expect(Object.keys(byStatus)).toEqual(["active"])
    expect(byStatus.active).toMatchObject({
      lifecycle: "active", access: "read_only", kind: "oauth", method: "oauth_login", authorized_by: "u_owner", authorized_by_me: true,
      group_key: groupKey(CLAUDE.client_id, "claude.ai"),
      access_detail: { key: "read_only", role: "viewer", label: { en: expect.any(String), ar: expect.any(String) } },
    })
    expect(byStatus.active.permissions).toEqual([
      { scope: "catalog:read", en: expect.any(String), ar: expect.any(String), group: "catalog" },
      { scope: "orders:read", en: expect.any(String), ar: expect.any(String), group: "orders" },
    ])
  })
})

describe("orphaned credentials: the gateway lost the OAuth grant", () => {
  const SECRET = "g".repeat(40)
  const sign = (id: string, ts: string) => crypto.createHmac("sha256", SECRET).update(`release:${id}.${ts}`).digest("base64url")

  it("releaseConnection disconnects an OAuth connection and audits it; idempotent; never other credentials", async () => {
    const { container, clients, audit } = fakeContainer()
    const a = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    await activateConnection(container, `Bearer ${a.token}`)
    await expect(releaseConnection(container, a.connection.id)).resolves.toEqual({ id: a.connection.id, status: "revoked" })
    expect(clients[0].status).toBe("revoked")
    expect(audits(audit, "ai.connections.revoke").at(-1)).toMatchObject({ actor_id: "sedra-mcp-gateway", input_redacted: { reason: "oauth_grant_revoked" } })
    await expect(releaseConnection(container, a.connection.id)).resolves.toEqual({ id: a.connection.id, status: "revoked" })
    clients.push({ id: "apic_dev", kind: "ai_assistant", status: "active", scopes: { scopes: [] } }) // a developer key: no connected record
    await expect(releaseConnection(container, "apic_dev")).rejects.toMatchObject({ code: "not_found" })
  })

  it("the release call must carry the gateway's fresh signature for that id", () => {
    const now = Date.now(), ts = String(Math.floor(now / 1000))
    const h = (id: string, t = ts) => ({ "x-sedra-release-ts": t, "x-sedra-release-sig": sign(id, t) }) as any
    expect(verifiedGatewayRelease(h("apic_1"), "apic_1", SECRET, now)).toBe(true)
    expect(verifiedGatewayRelease(h("apic_1"), "apic_2", SECRET, now)).toBe(false)
    expect(verifiedGatewayRelease(h("apic_1", String(Math.floor(now / 1000) - 120)), "apic_1", SECRET, now)).toBe(false)
    expect(verifiedGatewayRelease(h("apic_1"), "apic_1", "short", now)).toBe(false)
    expect(verifiedGatewayRelease({} as any, "apic_1", SECRET, now)).toBe(false)
  })
})

describe("POST /sedra/agent/connect/release (gateway-signed)", () => {
  const SECRET = "g".repeat(40)
  const sign = (id: string, ts: string, secret = SECRET) => crypto.createHmac("sha256", secret).update(`release:${id}.${ts}`).digest("base64url")
  const nowTs = () => String(Math.floor(Date.now() / 1000))
  const call = async (container: any, id: string, headers: Record<string, string>) => {
    const res: any = { statusCode: 200, setHeader() {}, status(c: number) { this.statusCode = c; return this }, json(b: any) { this.body = b; return this } }
    await releaseRoute({ body: { id }, headers, scope: container } as any, res)
    return res
  }
  const signed = (id: string, ts = nowTs()) => ({ "x-sedra-release-ts": ts, "x-sedra-release-sig": sign(id, ts) })
  let saved: string | undefined
  beforeAll(() => { saved = process.env.MCP_GATEWAY_SHARED_SECRET; process.env.MCP_GATEWAY_SHARED_SECRET = SECRET })
  afterAll(() => { if (saved === undefined) delete process.env.MCP_GATEWAY_SHARED_SECRET; else process.env.MCP_GATEWAY_SHARED_SECRET = saved })

  it("refuses a missing, bad, truncated, other-key or stale signature (401) and changes nothing", async () => {
    const { container, clients } = fakeContainer()
    const a = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    await activateConnection(container, `Bearer ${a.token}`)
    const id = a.connection.id, ts = nowTs()
    for (const headers of [
      {},
      { "x-sedra-release-ts": ts, "x-sedra-release-sig": "bad" },
      { "x-sedra-release-ts": ts, "x-sedra-release-sig": sign(id, ts).slice(0, 20) },
      { "x-sedra-release-ts": ts, "x-sedra-release-sig": sign(id, ts, "h".repeat(40)) },
      { "x-sedra-release-ts": ts, "x-sedra-release-sig": sign("apic_other", ts) },
      signed(id, String(Math.floor(Date.now() / 1000) - 120)),
      { "x-sedra-release-ts": "abc", "x-sedra-release-sig": sign(id, "abc") },
    ]) expect((await call(container, id, headers)).statusCode).toBe(401)
    expect(clients[0].status).toBe("active")
  })

  it("a short shared secret is never accepted", () => {
    const ts = nowTs()
    expect(verifiedGatewayRelease({ "x-sedra-release-ts": ts, "x-sedra-release-sig": sign("apic_1", ts, "short") } as any, "apic_1", "short")).toBe(false)
  })

  it("unknown id and other kinds of credential: 404, nothing changes", async () => {
    const { container, clients } = fakeContainer()
    clients.push({ id: "apic_int", kind: "integration", status: "active", scopes: { scopes: [], connected: { method: "oauth_login" } } })
    expect((await call(container, "apic_missing", signed("apic_missing"))).statusCode).toBe(404)
    expect((await call(container, "apic_int", signed("apic_int"))).statusCode).toBe(404)
    expect(clients[0].status).toBe("active")
  })

  it("happy path: 200, disconnected, one audit row; idempotent", async () => {
    const { container, clients, audit } = fakeContainer()
    const a = await authorizeAssistant(container, owner, consent({ idempotency_key: KEY1 }))
    await activateConnection(container, `Bearer ${a.token}`)
    const id = a.connection.id
    const res = await call(container, id, signed(id))
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ id, status: "revoked" })
    expect(clients[0].status).toBe("revoked")
    const rows = audits(audit, "ai.connections.revoke")
    expect(rows).toEqual([expect.objectContaining({ actor_type: "system", actor_id: "sedra-mcp-gateway", tenant_id: "ten_a", status: "success", channel: "oauth", input_redacted: { id, reason: "oauth_grant_revoked" } })])
    expect((await call(container, id, signed(id))).body).toEqual({ id, status: "revoked" })
    expect(audits(audit, "ai.connections.revoke")).toHaveLength(1)
  })
})
