import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => [], stockLocationIds: async () => [] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../push", () => ({ notifyUsers: jest.fn(async () => ({ sent: 0 })) }))
jest.mock("../onboarding/policy", () => ({ getPolicy: async () => ({ phone_requirement: "off" }), phoneRequiredToCreate: () => false, phoneRequiredForMerchantAccess: () => false }))
import fs from "fs"
import path from "path"
import { listCapabilities } from "../capabilities"
import { invoke, decideApproval, rebuildRequester } from "../pipeline"
import { actorFromApiKey } from "../actor"
import { generateSecret } from "../keys"
import { issueApiClient, revokeApiClient } from "../api-clients"
import { fakeApprovalPg } from "./fake-approval-pg"
import { approveRequest, pendingRequestsFor, rejectRequest, requestConsoleChange, requestConsoleIssuance, PENDING_TTL_DAYS } from "../api-client-consent"
import { appActor } from "../app-auth"
import { AuthorizeBody, authorizationOptions, authorizeAssistant } from "../ai-authorization"
import { looksLikeApiCredential, merchantOnlyActor, mustBeMerchantOnly, usableBy } from "../merchant-only"
import { appRoute } from "../../../api/foulad/app/_route"
import { GET as catalogRoute } from "../../../api/foulad/agent/capabilities/route"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import type { Actor } from "../authz"

/**
 * ADR 0015 (foulad/docs/adr/0015-mcp-merchant-only.md): Sedra MCP is a merchant-facing capability only.
 * MANDATORY security regression tests: any future MCP change must keep every test in this file passing.
 * Runs the real pipeline, catalog route and app-route wrapper with an in-memory container.
 */
type Row = Record<string, any>
function container() {
  const tenants: Row[] = [
    { id: "ten_a", handle: "shop-a", name: "Shop A", status: "active", settings: {} },
    { id: "ten_b", handle: "shop-b", name: "Shop B", status: "active", settings: {} },
    { id: "ten_c", handle: "shop-c", name: "Shop C", status: "active", settings: {} },
  ]
  const members: Row[] = []
  const clients: Row[] = []
  const audits: Row[] = []
  const approvals: Row[] = []
  const idem: Row[] = []
  const admins = new Set<string>()
  const match = (r: Row, f: Row) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
  let n = 0
  const tm = {
    listTenants: async (f: Row) => tenants.filter((t) => match(t, f)),
    retrieveTenant: async (id: string) => tenants.find((t) => t.id === id),
    listTenantMembers: async (f: Row) => members.filter((m) => match(m, f)),
    createTenantMembers: async (d: Row | Row[]) => { for (const x of [d].flat()) members.push({ id: `mem_${++n}`, ...x }) },
    updateTenantMembers: async (d: Row) => { Object.assign(members.find((m) => m.id === d.id) ?? {}, d) },
    deleteTenantMembers: async (ids: string[]) => { for (const id of ids) members.splice(members.findIndex((m) => m.id === id), 1) },
    listApiClients: async (f: Row) => clients.filter((c) => match(c, f)),
    createApiClients: async (d: Row) => { const r = { id: `apic_${++n}`, status: "active", ...d }; clients.push(r); return r },
    updateApiClients: async (d: Row) => { Object.assign(clients.find((c) => c.id === d.id) ?? {}, d) },
    listPlatformAdmins: async (f: Row) => (admins.has(f.user_id) ? [{ user_id: f.user_id }] : []),
  }
  const gov = {
    createAuditLogs: async (d: Row) => { const r = { id: `aud_${audits.length + 1}`, ...d }; audits.push(r); return r },
    listIdempotencyRecords: async (f: Row) => idem.filter((x) => x.actor_id === f.actor_id && x.key === f.key),
    createIdempotencyRecords: async (d: Row) => { idem.push(d); return d },
    createApprovalRequests: async (d: Row) => { const r = { id: `apr_${approvals.length + 1}`, status: "pending", ...d }; approvals.push(r); return r },
    listApprovalRequests: async (f: Row) => approvals.filter((a) => match(a, f)),
    updateApprovalRequests: async (d: Row) => { Object.assign(approvals.find((a) => a.id === d.id) ?? {}, d) },
    listJobRuns: async () => [{ name: "secret-platform-job" }],
  }
  // Postgres stand-in for the one conditional UPDATE the consent flow uses (atomic: no await inside).
  const pg = {
    raw: async (sql: string, p: any[]) => {
      if (sql.includes("foulad_approval_request")) return fakeApprovalPg(() => approvals).raw(sql, p)
      if (!sql.startsWith(`update "foulad_api_client" set "scopes"`)) throw new Error(`unexpected SQL: ${sql}`)
      const [json, id, rev] = p
      const cl = clients.find((x) => x.id === id && x.status === "active")
      if (!cl || (cl.scopes?.pending?.rev ?? "") !== rev) return { rows: [] }
      cl.scopes = JSON.parse(json)
      return { rows: [{ id }] }
    },
  }
  const users = { listUsers: async (f: Row) => (f.id === "user_admin" ? [{ id: "user_admin", first_name: "Sara", last_name: "Admin", email: "sara.admin@sedra.example" }] : []) }
  const c = {
    resolve: (k: string) => {
      if (k === TENANT_MODULE) return tm
      if (k === "foulad_business") return NO_PLANS
      if (k === AGENT_GOVERNANCE_MODULE) return gov
      if (k === "__pg_connection__") return pg
      if (k === "user") return users
      if (k === "logger") return { warn() {}, error() {}, info() {} }
      return undefined
    },
  }
  return { c, tm, gov, members, clients, audits, approvals, admins }
}

/** A person who is BOTH a platform administrator and a merchant (owner of shop-a only). */
const adminMerchant: Actor = { type: "user", id: "user_admin", scopes: "*", platformAdmin: true, memberships: { ten_a: "owner" } }
/** An MCP connection that (through a bug or a stale record) claims platform powers: must still act as a merchant. */
const conn = (role: string, scopes: string[], extra: Partial<Actor> = {}): Actor => ({ type: "api_client", id: "apic_conn", scopes: scopes as any, platformAdmin: true, memberships: { ten_a: role } as any, ...extra })
const ALL = ["platform:read", "catalog:read", "catalog:write", "inventory:read", "orders:read", "orders:write", "customers:read", "reports:read", "storefront:read", "storefront:write", "operations:read", "bookings:read", "promotions:read"]
const READ = ALL.filter((s) => s.endsWith(":read"))
let k = 0
const call = (c: any, actor: Actor, capability: string, tenant: string | null, input: any = {}, channel: any = "mcp", write = false) =>
  invoke(c, actor, { capability, tenant, input, ...(write ? { idempotency_key: `mo-test-${++k}` } : {}) }, { channel }) as Promise<any>

function res() {
  const r: any = { statusCode: 200, body: undefined, headers: {} as Row }
  r.status = (s: number) => ((r.statusCode = s), r)
  r.json = (b: any) => ((r.body = b), r)
  r.setHeader = (h: string, v: string) => ((r.headers[h] = v), r)
  return r
}

describe("ADR 0015: one Core guard for credentials and the MCP channel", () => {
  it("any machine credential, and any MCP-channel request, is evaluated merchant-only", () => {
    expect(mustBeMerchantOnly({ type: "api_client" }, "rest")).toBe(true)
    expect(mustBeMerchantOnly({ type: "device" }, "device")).toBe(true)
    expect(mustBeMerchantOnly({ type: "user" }, "mcp")).toBe(true)
    expect(mustBeMerchantOnly({ type: "user" }, "mcp.qa")).toBe(true)
    expect(mustBeMerchantOnly({ type: "user" }, "app")).toBe(false)
    const a = merchantOnlyActor({ ...adminMerchant, qaReviewer: true } as any)
    expect(a.platformAdmin).toBe(false)
    expect((a as any).qaReviewer).toBeUndefined()
    expect(a.memberships).toEqual({ ten_a: "owner" })
  })

  it("a connection authorized by a platform administrator authenticates with platformAdmin false and only its own businesses", async () => {
    const { c, clients, members, admins } = container()
    admins.add("user_admin")
    const s = generateSecret("ai")
    clients.push({ id: "apic_x", name: "Claude", key_prefix: s.prefix, key_hash: s.hash, status: "active", scopes: { scopes: ALL }, created_by: "user_admin", last_used_at: new Date() })
    members.push({ id: "m1", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_x", role: "manager" })
    const actor = await actorFromApiKey(c, `Bearer ${s.token}`)
    expect(actor).toMatchObject({ type: "api_client", platformAdmin: false, memberships: { ten_a: "manager" } })
  })

  it("an admin+merchant person's request on the MCP channel has no platform powers", async () => {
    const { c } = container()
    expect((await call(c, adminMerchant, "jobs.status", null)).error.code).toBe("forbidden")
    expect((await call(c, adminMerchant, "tenant.config.get", "shop-b")).error.code).toBe("tenant_forbidden")
    const tl = await call(c, adminMerchant, "tenants.list", null)
    expect(tl.data.map((t: any) => t.handle)).toEqual(["shop-a"])
    // The same person in the Sedra app (not MCP) keeps platform administration.
    expect((await call(c, adminMerchant, "jobs.status", null, {}, "app")).ok).toBe(true)
  })
})

describe("ADR 0015: platform-only capabilities and platform-wide data are never reachable", () => {
  it("platform-only capabilities are refused with 403 even for a connection that claims platformAdmin", async () => {
    const { c } = container()
    for (const ch of ["mcp", "rest"]) {
      const r = await call(c, conn("owner", ALL), "jobs.status", null, {}, ch)
      expect(r.ok).toBe(false)
      expect(r.error.code).toBe("forbidden")
    }
  })

  it("tenants.list, platform.whoami and reports.compare_businesses cover only the connection's businesses", async () => {
    const { c } = container()
    const a = conn("viewer", READ)
    expect((await call(c, a, "tenants.list", null)).data.map((t: any) => t.id)).toEqual(["ten_a"])
    expect((await call(c, a, "platform.whoami", null)).data).toMatchObject({ platform_admin: false, memberships: { ten_a: "viewer" } })
    const cmp = await call(c, a, "reports.compare_businesses", null, {})
    // Either it reports only shop-a, or it fails for lack of sales data in this fake; it never lists shop-b/shop-c.
    expect(JSON.stringify(cmp)).not.toMatch(/shop-b|shop-c/)
  })

  it("the capability catalog never describes a platform-only capability to a credential", async () => {
    const { c, clients, members } = container()
    const s = generateSecret("ai")
    clients.push({ id: "apic_y", name: "Claude", key_prefix: s.prefix, key_hash: s.hash, status: "active", scopes: { scopes: ALL }, last_used_at: new Date() })
    members.push({ id: "m2", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_y", role: "owner" })
    const r = res()
    await catalogRoute({ scope: c, headers: { authorization: `Bearer ${s.token}` } } as any, r)
    expect(r.statusCode).toBe(200)
    const names = r.body.capabilities.map((x: any) => x.name)
    const platformOnly = listCapabilities().filter((x) => x.platformOnly).map((x) => x.name)
    expect(platformOnly.length).toBeGreaterThan(0)
    for (const p of platformOnly) expect(names).not.toContain(p)
    expect(r.body.capabilities.filter((x: any) => x.platform_only)).toEqual([])
    expect(r.body.capabilities.filter((x: any) => x.human_only && x.usable)).toEqual([])
    // platform.capabilities (the same list through the pipeline) agrees.
    const viaCap = await call(c, conn("owner", ALL), "platform.capabilities", null)
    for (const p of platformOnly) expect(viaCap.data.map((x: any) => x.name)).not.toContain(p)
  })

  it("no capability offered to credentials lists businesses, customers or revenue outside the caller's memberships", () => {
    // Every non-business capability a credential may use is on this reviewed list. A new one must be reviewed for
    // platform-wide data (ADR 0015) before it is added here.
    const reviewed = ["platform.capabilities", "platform.whoami", "tenants.list", "reports.compare_businesses", "participation.marketplaces.list", "website.schema",
      // Reviewed 2026-12-01 (D7, docs/contracts/apple-fm.md): static JSON Schemas derived from website.schema; no business data.
      "website.generation_schema"]
    const offered = listCapabilities().filter((x) => !x.tenantScoped && !x.platformOnly && !x.humanOnly).map((x) => x.name).sort()
    expect(offered).toEqual([...reviewed].sort())
  })
})

describe("ADR 0015: roles, business isolation and switching", () => {
  it("a viewer (read-only) connection cannot write, and write tools are not usable for it", async () => {
    const { c } = container()
    const v = conn("viewer", ALL)
    for (const cap of ["website.preview_link", "domains.check", "customers.notes.update"]) {
      const def = listCapabilities().find((x) => x.name === cap)!
      expect(usableBy(merchantOnlyActor(v), def)).toBe(false)
    }
    const r = await call(c, v, "website.preview_link", "shop-a", {}, "mcp", true)
    expect(r.error.code).toBe("tenant_forbidden")
  })

  it("each role reaches exactly its minimum role, never more", async () => {
    const { c } = container()
    const roles = ["viewer", "operator", "manager", "owner"] as const
    const rank = { viewer: 1, operator: 2, manager: 3, owner: 4 }
    // One business capability per minimum role, checked at Core (role is evaluated before the handler runs).
    const sample = { viewer: "tenant.config.get", operator: "catalog.products.create", manager: "website.preview_link", owner: "domains.add" }
    for (const role of roles) {
      for (const [min, cap] of Object.entries(sample)) {
        const def = listCapabilities().find((x) => x.name === cap)!
        expect(def.minRole).toBe(min)
        const usable = usableBy(merchantOnlyActor(conn(role, ALL)), def)
        expect(usable).toBe(rank[role] >= rank[min as keyof typeof rank])
        if (rank[role] < rank[min as keyof typeof rank]) {
          const r = await call(c, conn(role, ALL), cap, "shop-a", {}, "mcp", def.action !== "read")
          expect(r.error.code).toBe("tenant_forbidden")
        }
      }
    }
  })

  it("people-only capabilities (team, credentials, payouts) are refused to every connection role", async () => {
    const { c } = container()
    for (const cap of listCapabilities().filter((x) => x.humanOnly && x.tenantScoped).slice(0, 10)) {
      const r = await call(c, conn("owner", ALL), cap.name, "shop-a", {}, "mcp", cap.action !== "read")
      expect(r.error.code).toBe("forbidden")
    }
  })

  it("select_business (tenant.config.get) cannot reach a business outside the connection's grant; unknown looks the same", async () => {
    const { c } = container()
    const a = conn("owner", ALL)
    expect((await call(c, a, "tenant.config.get", "shop-a")).ok).toBe(true)
    const other = await call(c, a, "tenant.config.get", "shop-b")
    const unknown = await call(c, a, "tenant.config.get", "no-such-shop")
    expect(other.error.code).toBe("tenant_forbidden")
    expect(unknown.error.code).toBe("tenant_forbidden")
    expect(other.tenant_id).toBeNull()
  })
})

describe("ADR 0015: approvals stay at Core", () => {
  it("a sensitive change by a connection only creates a pending approval; nothing runs", async () => {
    const { c, approvals } = container()
    const r = await call(c, conn("manager", ALL), "website.rollback", "shop-a", { version: 1 }, "mcp", true)
    expect(r.status).toBe("pending_approval")
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ requested_by_type: "api_client", status: "pending" })
  })

  it("a connection can never decide an approval, even one claiming platform powers", async () => {
    const { c, approvals } = container()
    approvals.push({ id: "apr_x", tenant_id: "ten_a", capability: "website.rollback", status: "pending", expires_at: new Date(Date.now() + 3600e3) })
    await expect(decideApproval(c, merchantOnlyActor(conn("owner", ALL)), "apr_x", "approve")).rejects.toMatchObject({ code: "forbidden" })
    expect(approvals[0].status).toBe("pending")
  })

  it("no capability lets a credential decide approvals (decided only through the Sedra app or admin routes)", () => {
    // bookings.approve accepts a customer's booking request (a business operation), not a Sedra approval request.
    const dir = path.join(__dirname, "../capabilities")
    for (const f of fs.readdirSync(dir)) expect([f, /decideApproval|updateApprovalRequests/.test(fs.readFileSync(path.join(dir, f), "utf8"))]).toEqual([f, false])
  })
})

describe("ADR 0015: no MCP credential for a business the person does not own by membership", () => {
  it("a platform administrator cannot authorize an assistant for a business they are not a member of (hand-edited consent POST)", async () => {
    const { c, clients } = container()
    for (const tenant of ["shop-b", "ten_b", "shop-c"]) {
      const e: any = await authorizeAssistant(c, adminMerchant, { tenant, access: "assistant", expires_in_days: 1, client: { name: "Claude" } } as any).catch((x) => x)
      expect(["not_a_member", "tenant_forbidden"]).toContain(e?.code)
      expect(e?.status).toBe(403)
    }
    expect(clients).toHaveLength(0)
  })

  it("a platform administrator who really owns a business connects it, with the access level's role and no platform powers", async () => {
    const { c, clients, members, admins } = container()
    admins.add("user_admin")
    const r = await authorizeAssistant(c, adminMerchant, { tenant: "shop-a", access: "assistant", expires_in_days: 1, client: { name: "Claude" } } as any)
    expect(r.connection).toMatchObject({ tenant: { id: "ten_a" }, role: "manager", access: "assistant" })
    expect(clients).toHaveLength(1)
    expect(members.filter((m) => m.actor_type === "api_client")).toEqual([expect.objectContaining({ tenant_id: "ten_a", role: "manager" })])
    expect(clients[0].scopes.connected.authorized_by).toBe("user_admin")
    // The credential it produced is merchant-only: shop-a with the manager role, nothing else.
    const actor = await actorFromApiKey(c, `Bearer ${r.token}`)
    expect(actor).toMatchObject({ platformAdmin: false, memberships: { ten_a: "manager" } })
    // Read-only access gets exactly the viewer role.
    const ro = await authorizeAssistant(c, adminMerchant, { tenant: "shop-a", access: "read_only", expires_in_days: 1, client: { name: "Claude" } } as any)
    expect(ro.connection.role).toBe("viewer")
  })

  it("read-only consent never grants a write permission: the consent page's write scopes are dropped (viewer role)", async () => {
    const { c, clients } = container()
    const owner: Actor = { type: "user", id: "user_o", scopes: "*", platformAdmin: false, memberships: { ten_b: "owner" } }
    // What the MCP gateway's consent form posts under "Read only": the read scopes plus the (greyed-out) write scopes.
    const posted = ["catalog:read", "catalog:write", "orders:read", "orders:write", "storefront:write"]
    const ro = await authorizeAssistant(c, owner, { tenant: "shop-b", access: "read_only", scopes: posted, intersect_scopes: true, expires_in_days: 1, client: { name: "Claude" } } as any)
    expect(ro.connection.scopes).toEqual(["catalog:read", "orders:read"])
    expect(ro.connection.role).toBe("viewer")
    expect(clients.at(-1)!.scopes.scopes).toEqual(["catalog:read", "orders:read"])
    // Only write scopes under read only: nothing is left, nothing is created.
    const before = clients.length
    await expect(authorizeAssistant(c, owner, { tenant: "shop-b", access: "read_only", scopes: ["catalog:write"], intersect_scopes: true, expires_in_days: 1, client: { name: "Claude" } } as any)).rejects.toMatchObject({ code: "invalid_input" })
    // Without intersect_scopes a write scope under read only is an error, never granted.
    await expect(authorizeAssistant(c, owner, { tenant: "shop-b", access: "read_only", scopes: posted, expires_in_days: 1, client: { name: "Claude" } } as any)).rejects.toMatchObject({ code: "invalid_input" })
    expect(clients.length).toBe(before)
  })

  it("no permission chosen on a consent page is refused (no_scopes), never widened to the access level", async () => {
    const { c, clients } = container()
    const owner: Actor = { type: "user", id: "user_o", scopes: "*", platformAdmin: false, memberships: { ten_b: "owner" } }
    const az = (extra: Record<string, unknown>) => authorizeAssistant(c, owner, { tenant: "shop-b", expires_in_days: 1, client: { name: "Claude" }, ...extra } as any)
    for (const access of ["read_only", "assistant"]) {
      // Consent flow (intersect_scopes): missing or empty scopes.
      for (const scopes of [undefined, []]) await expect(az({ access, scopes, intersect_scopes: true })).rejects.toMatchObject({ code: "invalid_input", details: { reason: "no_scopes" } })
      // An explicitly empty list is refused for any caller.
      await expect(az({ access, scopes: [] })).rejects.toMatchObject({ code: "invalid_input", details: { reason: "no_scopes" } })
    }
    expect(clients).toHaveLength(0)
    // The schema lets an empty list through to that check (so the reason is no_scopes, not a generic validation error).
    expect(AuthorizeBody.safeParse({ tenant: "shop-b", access: "assistant", scopes: [], client: { name: "Claude" } }).success).toBe(true)
    // A direct API call that omits scopes (no intersect_scopes) keeps the access level's default.
    const d = await az({ access: "read_only" })
    expect(d.connection.scopes.length).toBeGreaterThan(1)
    expect(d.connection.scopes.every((s: string) => s.endsWith(":read"))).toBe(true)
  })

  it("an owner who is not an administrator is unaffected; a non-owner member is refused", async () => {
    const { c } = container()
    const owner: Actor = { type: "user", id: "user_o", scopes: "*", platformAdmin: false, memberships: { ten_b: "owner" } }
    await expect(authorizeAssistant(c, owner, { tenant: "shop-b", access: "read_only", expires_in_days: 1, client: { name: "Claude" } } as any)).resolves.toHaveProperty("token")
    const mgr: Actor = { type: "user", id: "user_m", scopes: "*", platformAdmin: true, memberships: { ten_b: "manager" } }
    await expect(authorizeAssistant(c, mgr, { tenant: "shop-b", access: "read_only", expires_in_days: 1, client: { name: "Claude" } } as any)).rejects.toMatchObject({ code: "tenant_forbidden" })
  })

  it("a platform administrator cannot issue a merchant credential (sdr_ai_/sdr_int_) outside their memberships", async () => {
    const { c, clients } = container()
    await expect(issueApiClient(c, adminMerchant, { name: "x", kind: "ai_assistant", preset: "read_only", tenants: [{ tenant: "shop-b", role: "viewer" }], expires_in_days: 1 })).rejects.toMatchObject({ code: "tenant_forbidden" })
    expect(clients).toHaveLength(0)
    // Their own business works, as for any owner.
    await expect(issueApiClient(c, adminMerchant, { name: "x", kind: "ai_assistant", preset: "read_only", tenants: [{ tenant: "shop-a", role: "viewer" }], expires_in_days: 1 })).resolves.toHaveProperty("token")
  })

  it("the consent page offers an admin+merchant person exactly their own businesses", async () => {
    const { c } = container()
    const o = await authorizationOptions(c, adminMerchant, { name: "Claude" })
    expect(o.businesses.map((b: any) => b.handle)).toEqual(["shop-a"])
  })

  it("connections get no platform scope: every scope offered to assistants is a merchant scope", () => {
    const { SCOPE_INFO } = require("../ai-authorization")
    // platform:read is the merchant's own "which businesses and features can I use"; there is no platform-admin scope.
    expect(SCOPE_INFO["platform:read"].en).toMatch(/businesses and features you can use/)
    expect(Object.keys(SCOPE_INFO).filter((s) => /admin|super/.test(s))).toEqual([])
  })
})

describe("ADR 0015: the Sedra app API and /sedra/app/admin/* refuse API and connection credentials", () => {
  it("recognizes every credential form", () => {
    for (const t of ["sdr_ai_0123456789ab_x", "Bearer sdr_int_0123456789ab_x", "bearer fos_ai_0123456789ab_x"]) expect(looksLikeApiCredential(t)).toBe(true)
    for (const t of [undefined, "", "Bearer eyJhbGciOi", "sdr_dev_0123456789ab_x"]) expect(looksLikeApiCredential(t)).toBe(false)
  })

  it("appRoute answers 403 before any session lookup or handler", async () => {
    const fn = jest.fn()
    const handler = appRoute({ superAdmin: true }, fn)
    const r = res()
    const s = generateSecret("ai")
    await handler({ scope: { resolve: () => { throw new Error("must not resolve") } }, headers: { authorization: `Bearer ${s.token}` }, path: "/sedra/app/admin/overview", body: {}, query: {}, socket: {} } as any, r)
    expect(r.statusCode).toBe(403)
    expect(r.body.error.details.reason).toBe("api_credential_not_allowed")
    expect(fn).not.toHaveBeenCalled()
  })

  it("every /sedra/app/admin/* route requires a platform administrator session (static check)", () => {
    const root = path.join(__dirname, "../../../api/foulad/app/admin")
    const files: string[] = []
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : e.name === "route.ts" && files.push(path.join(d, e.name)) }
    walk(root)
    expect(files.length).toBeGreaterThan(20)
    // Static metadata (filter and metric definitions, no data) is the only admin route open to any signed-in person.
    const staticOnly = new Set(["finance/filters/route.ts"])
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8")
      const rel = path.relative(root, f)
      expect(src).toMatch(/appRoute\(/)
      if (staticOnly.has(rel)) continue
      const calls = src.match(/appRoute\(\{[^}]*\}/g) ?? []
      for (const call of calls) expect([rel, call.includes("superAdmin: true")]).toEqual([rel, true])
    }
    // Every Sedra path alias points to its implementation.
    const aliasRoot = path.join(__dirname, "../../../api/sedra/app/admin")
    const aliases: string[] = []
    const walk2 = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk2(path.join(d, e.name)) : e.name === "route.ts" && aliases.push(path.join(d, e.name)) }
    walk2(aliasRoot)
    for (const a of aliases) expect(fs.readFileSync(a, "utf8")).toMatch(/export \* from "(\.\.\/)+foulad\/app\/admin\//)
  })
})

describe("ADR 0015: console-issued credentials need explicit merchant-owner consent", () => {
  // shop-b's real owner; the administrator is NOT a member of shop-b (and owns shop-a by membership).
  const ownerB: Actor = { type: "user", id: "user_owner_b", scopes: "*", platformAdmin: false, memberships: { ten_b: "owner" } }
  const managerB: Actor = { type: "user", id: "user_mgr_b", scopes: "*", platformAdmin: false, memberships: { ten_b: "manager" } }
  const SC = ["catalog:read", "orders:read", "orders:write", "payments:sensitive"]
  const issue = (c: any, tenant = "shop-b", role = "owner", scopes = SC) =>
    requestConsoleIssuance(c, adminMerchant, { name: "Onboarding integration", kind: "integration", purpose: "POS sync for onboarding", preset: "custom", scopes: scopes as any, tenants: [{ tenant, role: role as any }], expires_in_days: 30 }) as Promise<any>
  const events = (audits: any[], e: string) => audits.filter((a) => a.capability === e)

  it("every console key starts pending, even for a business the administrator owns, and is refused on every path", async () => {
    const { c, clients, members, audits } = container()
    for (const tenant of ["shop-b", "shop-a"]) {
      const r = await issue(c, tenant)
      expect(r.api_client.status).toBe("pending_activation")
      // Agent API and MCP (the gateway validates every token through the same Core check), REST invoke and approvals.
      await expect(actorFromApiKey(c, `Bearer ${r.token}`)).rejects.toMatchObject({ code: "unauthenticated" })
      const res1 = res()
      await catalogRoute({ scope: c, headers: { authorization: `Bearer ${r.token}` } } as any, res1)
      expect(res1.statusCode).toBe(401)
      const { POST: agentInvoke } = require("../../../api/foulad/agent/invoke/[capability]/route")
      const res2 = res()
      await agentInvoke({ scope: c, headers: { authorization: `Bearer ${r.token}`, "x-foulad-channel": "mcp" }, params: { capability: "tenants.list" }, body: {} } as any, res2)
      expect(res2.statusCode).toBe(401)
      await expect(rebuildRequester(c, { requested_by_type: "api_client", requested_by_id: r.api_client.id, capability: "website.rollback" }, adminMerchant)).rejects.toMatchObject({ code: "forbidden" })
    }
    expect(members.filter((m) => m.actor_type === "api_client")).toEqual([]) // no business access before consent
    expect(clients.every((cl) => cl.scopes.pending.kind === "activation" && cl.scopes.console.purpose === "POS sync for onboarding")).toBe(true)
    expect(events(audits, "api_clients.console_issue")).toHaveLength(2)
    expect(events(audits, "api_clients.console_issue")[0]).toMatchObject({ actor_id: "user_admin", tenant_id: "ten_b", input_redacted: expect.objectContaining({ scopes: SC, role: "owner", purpose: "POS sync for onboarding" }) })
    expect(JSON.stringify(audits)).not.toMatch(/sdr_(ai|int)_[0-9a-f]{12}_/)
  })

  it("the business's owners are notified when a request is created", async () => {
    const { c, members } = container()
    members.push({ id: "mu_ob", tenant_id: "ten_b", actor_type: "user", actor_id: "user_owner_b", role: "owner" })
    const { notifyUsers } = require("../push")
    notifyUsers.mockClear()
    await issue(c)
    expect(notifyUsers).toHaveBeenCalledWith(c, ["user_owner_b"], expect.objectContaining({ data: expect.objectContaining({ type: "api_client_consent", tenant_id: "ten_b" }) }))
  })

  it("a person who is not a platform administrator cannot use the console at all", async () => {
    const { c } = container()
    await expect(requestConsoleIssuance(c, ownerB, { name: "x", kind: "integration", purpose: "x x x", preset: "read_only", tenants: [{ tenant: "shop-b", role: "viewer" }], expires_in_days: 1 } as any)).rejects.toMatchObject({ code: "forbidden" })
  })

  it("the owner sees permissions, role, purpose, issuer and expiry before deciding", async () => {
    const { c } = container()
    const r = await issue(c)
    const [req] = await pendingRequestsFor(c, ownerB, "ten_b")
    expect(req).toMatchObject({ api_client_id: r.api_client.id, request: "activation", purpose: "POS sync for onboarding", issued_by: { id: "user_admin", name: "Sara Admin", email: "sara.admin@sedra.example" }, requested: { role: "owner", scopes: SC } })
    expect(new Date(req.expires_at).getTime() - Date.now()).toBeGreaterThan((PENDING_TTL_DAYS - 1) * 864e5)
    expect(req.credential_expires_at).toBeTruthy()
  })

  it("an administrator cannot activate: not as a non-member, not with a platform-admin session, not as a credential; nor can a manager", async () => {
    const { c, members } = container()
    const r = await issue(c)
    for (const who of [adminMerchant, { ...adminMerchant, memberships: {} }, managerB]) {
      await expect(approveRequest(c, who as Actor, "ten_b", r.api_client.id)).rejects.toMatchObject({ code: "tenant_forbidden" })
      await expect(rejectRequest(c, who as Actor, "ten_b", r.api_client.id)).rejects.toMatchObject({ code: "tenant_forbidden" })
      await expect(pendingRequestsFor(c, who as Actor, "ten_b")).rejects.toMatchObject({ code: "tenant_forbidden" })
    }
    await expect(approveRequest(c, conn("owner", ALL, { memberships: { ten_b: "owner" } as any }), "ten_b", r.api_client.id)).rejects.toMatchObject({ code: "forbidden" })
    // An owner of shop-a cannot approve shop-b's request from shop-a.
    await expect(approveRequest(c, adminMerchant, "ten_a", r.api_client.id)).rejects.toMatchObject({ code: "not_found" })
    expect(members.filter((m) => m.actor_type === "api_client")).toEqual([])
    await expect(actorFromApiKey(c, `Bearer ${r.token}`)).rejects.toMatchObject({ code: "unauthenticated" })
  })

  it("the owner activates as requested; the key then works with exactly that grant and never platform powers", async () => {
    const { c, audits } = container()
    const r = await issue(c, "shop-b", "manager", ["catalog:read", "orders:read"])
    await expect(approveRequest(c, ownerB, "ten_b", r.api_client.id)).resolves.toMatchObject({ status: "active", scopes: ["catalog:read", "orders:read"] })
    const a = await actorFromApiKey(c, `Bearer ${r.token}`)
    expect(a).toMatchObject({ platformAdmin: false, memberships: { ten_b: "manager" }, scopes: ["catalog:read", "orders:read"] })
    expect((await call(c, a, "jobs.status", null)).error.code).toBe("forbidden")
    expect(events(audits, "api_clients.approve")).toEqual([expect.objectContaining({ actor_id: "user_owner_b", tenant_id: "ten_b", result_summary: expect.objectContaining({ reduced: false }) })])
  })

  it("the owner can reduce: fewer permissions and a lower role, never more than requested", async () => {
    const { c } = container()
    const r = await issue(c)
    await expect(approveRequest(c, ownerB, "ten_b", r.api_client.id, { scopes: ["catalog:read", "reports:read"] as any })).rejects.toMatchObject({ code: "invalid_input" })
    const r2 = await issue(c, "shop-b", "manager")
    await expect(approveRequest(c, ownerB, "ten_b", r2.api_client.id, { role: "owner" })).rejects.toMatchObject({ code: "invalid_input" })
    await expect(approveRequest(c, ownerB, "ten_b", r.api_client.id, { scopes: ["catalog:read"] as any, role: "viewer" })).resolves.toMatchObject({ status: "active", scopes: ["catalog:read"] })
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ memberships: { ten_b: "viewer" }, scopes: ["catalog:read"] })
  })

  it("the owner can reject: the key is revoked and never works; audited", async () => {
    const { c, clients, audits } = container()
    const r = await issue(c)
    await expect(rejectRequest(c, ownerB, "ten_b", r.api_client.id)).resolves.toMatchObject({ status: "revoked" })
    expect(clients[0].status).toBe("revoked")
    await expect(actorFromApiKey(c, `Bearer ${r.token}`)).rejects.toMatchObject({ code: "unauthenticated" })
    expect(events(audits, "api_clients.reject")).toEqual([expect.objectContaining({ actor_id: "user_owner_b", tenant_id: "ten_b" })])
  })

  it("an expired request cannot be activated; it is revoked and audited", async () => {
    const { c, clients, audits } = container()
    const r = await issue(c)
    clients[0].scopes.pending.expires_at = new Date(Date.now() - 1000).toISOString()
    await expect(approveRequest(c, ownerB, "ten_b", r.api_client.id)).rejects.toMatchObject({ code: "conflict", details: { reason: "expired" } })
    expect(clients[0].status).toBe("revoked")
    await expect(actorFromApiKey(c, `Bearer ${r.token}`)).rejects.toMatchObject({ code: "unauthenticated" })
    expect(events(audits, "api_clients.request_expired")).toHaveLength(1)
  })

  it("an expansion goes back to the owner; the current grant keeps working and nothing extra applies until approved", async () => {
    const { c, audits } = container()
    const r = await issue(c, "shop-b", "viewer", ["catalog:read"])
    await approveRequest(c, ownerB, "ten_b", r.api_client.id)
    const exp = await requestConsoleChange(c, adminMerchant, r.api_client.id, { purpose: "Add order sync", scopes: ["catalog:read", "orders:read"] as any, tenants: [{ tenant: "shop-b", role: "manager" }] })
    expect(exp).toMatchObject({ status: "pending_expansion", waiting_for: ["ten_b"] })
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ scopes: ["catalog:read"], memberships: { ten_b: "viewer" } })
    // Adding a business is an expansion too.
    expect(events(audits, "api_clients.change_requested")).toHaveLength(1)
    await expect(approveRequest(c, adminMerchant, "ten_b", r.api_client.id)).rejects.toMatchObject({ code: "tenant_forbidden" })
    await approveRequest(c, ownerB, "ten_b", r.api_client.id, { role: "operator" })
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ scopes: ["catalog:read", "orders:read"], memberships: { ten_b: "operator" } })
  })

  it("adding a business is an expansion that business's owner must approve; rejecting keeps the old grant", async () => {
    const { c } = container()
    const r = await issue(c, "shop-b", "viewer", ["catalog:read"])
    await approveRequest(c, ownerB, "ten_b", r.api_client.id)
    const exp = await requestConsoleChange(c, adminMerchant, r.api_client.id, { purpose: "Also shop-c", tenants: [{ tenant: "shop-b", role: "viewer" }, { tenant: "shop-c", role: "viewer" }] })
    expect(exp).toMatchObject({ status: "pending_expansion", waiting_for: ["ten_c"] })
    const ownerC: Actor = { type: "user", id: "user_oc", scopes: "*", platformAdmin: false, memberships: { ten_c: "owner" } }
    await expect(rejectRequest(c, ownerC, "ten_c", r.api_client.id)).resolves.toMatchObject({ expansion: "rejected" })
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ memberships: { ten_b: "viewer" } })
  })

  it("a reduction by the console applies immediately and is audited", async () => {
    const { c, audits } = container()
    const r = await issue(c, "shop-b", "manager", ["catalog:read", "orders:read"])
    await approveRequest(c, ownerB, "ten_b", r.api_client.id)
    await expect(requestConsoleChange(c, adminMerchant, r.api_client.id, { purpose: "Least privilege", scopes: ["catalog:read"] as any, tenants: [{ tenant: "shop-b", role: "viewer" }] })).resolves.toMatchObject({ applied: "reduction" })
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ scopes: ["catalog:read"], memberships: { ten_b: "viewer" } })
    expect(events(audits, "api_clients.reduce")).toHaveLength(1)
  })

  it("the owner revokes immediately: the very next call (Agent API or MCP) is refused; audited", async () => {
    const { c, audits } = container()
    const r = await issue(c, "shop-b", "viewer", ["catalog:read"])
    await approveRequest(c, ownerB, "ten_b", r.api_client.id)
    await actorFromApiKey(c, `Bearer ${r.token}`)
    await revokeApiClient(c, ownerB, r.api_client.id)
    await expect(actorFromApiKey(c, `Bearer ${r.token}`)).rejects.toMatchObject({ code: "unauthenticated" })
    expect(events(audits, "api_clients.revoke")).toEqual([expect.objectContaining({ actor_id: "user_owner_b", tenant_id: "ten_b" })])
  })

  const ownerC: Actor = { type: "user", id: "user_owner_c", scopes: "*", platformAdmin: false, memberships: { ten_c: "owner" } }
  const twoBusinessKey = async (c: any, role = "manager", scopes = ["catalog:read", "orders:read"]) => {
    const r: any = await requestConsoleIssuance(c, adminMerchant, { name: "Two shops", kind: "integration", purpose: "Chain sync", preset: "custom", scopes: scopes as any, tenants: [{ tenant: "shop-b", role: role as any }, { tenant: "shop-c", role: role as any }], expires_in_days: 30 })
    await approveRequest(c, ownerB, "ten_b", r.api_client.id)
    await approveRequest(c, ownerC, "ten_c", r.api_client.id)
    return r
  }

  it("reductions mixed with an expansion apply at once; only the widening waits (B manager->owner, C manager->viewer)", async () => {
    const { c, audits } = container()
    const r = await twoBusinessKey(c)
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ memberships: { ten_b: "manager", ten_c: "manager" } })
    const ch: any = await requestConsoleChange(c, adminMerchant, r.api_client.id, { purpose: "Owner tools for B; C read only", tenants: [{ tenant: "shop-b", role: "owner" }, { tenant: "shop-c", role: "viewer" }] })
    expect(ch).toMatchObject({ status: "pending_expansion", waiting_for: ["ten_b"], applied: "reduction" })
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ memberships: { ten_b: "manager", ten_c: "viewer" } })
    expect(events(audits, "api_clients.reduce")).toEqual([expect.objectContaining({ tenant_id: "ten_c" })])
    await approveRequest(c, ownerB, "ten_b", r.api_client.id)
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ memberships: { ten_b: "owner", ten_c: "viewer" } })
  })

  it("fewer scopes plus another business: the scope cut applies now, the new business waits", async () => {
    const { c } = container()
    const r = await issue(c, "shop-b", "viewer", ["catalog:read", "orders:read"])
    await approveRequest(c, ownerB, "ten_b", r.api_client.id)
    await requestConsoleChange(c, adminMerchant, r.api_client.id, { purpose: "Move to catalog only, add C", scopes: ["catalog:read"] as any, tenants: [{ tenant: "shop-b", role: "viewer" }, { tenant: "shop-c", role: "viewer" }] })
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ scopes: ["catalog:read"], memberships: { ten_b: "viewer" } })
  })

  it("an expired pending expansion never blocks the console: it is expired (audited) and the new change goes ahead", async () => {
    const { c, clients, audits } = container()
    const r = await issue(c, "shop-b", "viewer", ["catalog:read"])
    await approveRequest(c, ownerB, "ten_b", r.api_client.id)
    await requestConsoleChange(c, adminMerchant, r.api_client.id, { purpose: "First", tenants: [{ tenant: "shop-b", role: "manager" }] })
    await expect(requestConsoleChange(c, adminMerchant, r.api_client.id, { purpose: "Blocked while pending", scopes: ["catalog:read", "orders:read"] as any })).rejects.toMatchObject({ details: { reason: "already_pending" } })
    clients[0].scopes.pending.expires_at = new Date(Date.now() - 1000).toISOString()
    await expect(requestConsoleChange(c, adminMerchant, r.api_client.id, { purpose: "Second", scopes: ["catalog:read", "orders:read"] as any })).resolves.toMatchObject({ status: "pending_expansion" })
    expect(events(audits, "api_clients.request_expired")).toHaveLength(1)
    expect(clients[0].status).toBe("active")
  })

  it("an expired expansion cannot be approved; the key keeps its current grant", async () => {
    const { c, clients } = container()
    const r = await issue(c, "shop-b", "viewer", ["catalog:read"])
    await approveRequest(c, ownerB, "ten_b", r.api_client.id)
    await requestConsoleChange(c, adminMerchant, r.api_client.id, { purpose: "Wider", tenants: [{ tenant: "shop-b", role: "manager" }] })
    clients[0].scopes.pending.expires_at = new Date(Date.now() - 1000).toISOString()
    await expect(approveRequest(c, ownerB, "ten_b", r.api_client.id)).rejects.toMatchObject({ details: { reason: "expired" } })
    expect(clients[0].status).toBe("active")
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ memberships: { ten_b: "viewer" } })
  })

  it("two owners deciding at the same moment: exactly one finalizes, one membership row, the other is told to reload", async () => {
    const { c, members } = container()
    const r = await issue(c, "shop-b", "viewer", ["catalog:read"])
    const ownerB2: Actor = { type: "user", id: "user_owner_b2", scopes: "*", platformAdmin: false, memberships: { ten_b: "owner" } }
    const out = await Promise.allSettled([approveRequest(c, ownerB, "ten_b", r.api_client.id), approveRequest(c, ownerB2, "ten_b", r.api_client.id)])
    expect(out.filter((x) => x.status === "fulfilled")).toHaveLength(1)
    expect((out.find((x) => x.status === "rejected") as any)?.reason).toMatchObject({ details: { reason: "decided_concurrently" } })
    expect(members.filter((m) => m.actor_type === "api_client" && m.actor_id === r.api_client.id)).toHaveLength(1)
    // Approve and reject at the same moment: one wins, never both.
    const r2 = await issue(c, "shop-b", "viewer", ["catalog:read"])
    const out2 = await Promise.allSettled([approveRequest(c, ownerB, "ten_b", r2.api_client.id), rejectRequest(c, ownerB2, "ten_b", r2.api_client.id)])
    expect(out2.filter((x) => x.status === "fulfilled")).toHaveLength(1)
    expect(members.filter((m) => m.actor_id === r2.api_client.id).length).toBeLessThanOrEqual(1)
  })

  it("rebuildRequester refuses a pending console key (its proposals can never run)", async () => {
    const { c } = container()
    const r = await issue(c)
    await expect(rebuildRequester(c, { requested_by_type: "api_client", requested_by_id: r.api_client.id, capability: "website.rollback" }, adminMerchant)).rejects.toMatchObject({ code: "forbidden", message: expect.stringMatching(/awaiting activation/) })
  })

  it("a merchant owner issuing for their own business (not the console) is active at once: they are the consenting owner", async () => {
    const { c } = container()
    const r: any = await issueApiClient(c, ownerB, { name: "own", kind: "integration", preset: "read_only", tenants: [{ tenant: "shop-b", role: "viewer" }], expires_in_days: 1 })
    expect(await actorFromApiKey(c, `Bearer ${r.token}`)).toMatchObject({ platformAdmin: false, memberships: { ten_b: "viewer" } })
  })
})

describe("ADR 0015: approvals of AI proposals use the approver's merchant permissions", () => {
  it("a platform administrator who is not a member cannot approve an AI proposal; nothing runs", async () => {
    const { c, approvals } = container()
    approvals.push({ id: "apr_ai", tenant_id: "ten_b", capability: "website.rollback", status: "pending", requested_by_type: "api_client", requested_by_id: "apic_z", expires_at: new Date(Date.now() + 3600e3) })
    await expect(decideApproval(c, adminMerchant, "apr_ai", "approve")).rejects.toMatchObject({ code: "forbidden", details: { reason: "merchant_membership_required" } })
    // Someone with no platform role and no membership still gets not_found (no enumeration).
    await expect(decideApproval(c, { type: "user", id: "u_x", scopes: "*", platformAdmin: false, memberships: {} }, "apr_ai", "approve")).rejects.toMatchObject({ code: "not_found" })
    expect(approvals[0].status).toBe("pending")
  })

  it("a real manager or owner by membership still decides AI proposals in the app", async () => {
    const { c, approvals } = container()
    approvals.push({ id: "apr_ok", tenant_id: "ten_b", capability: "website.rollback", status: "pending", requested_by_type: "api_client", requested_by_id: "apic_gone", expires_at: new Date(Date.now() + 3600e3) })
    const mgr: Actor = { type: "user", id: "u_m", scopes: "*", platformAdmin: false, memberships: { ten_b: "manager" } }
    await expect(decideApproval(c, mgr, "apr_ok", "reject")).resolves.toMatchObject({ status: "rejected" })
    // A platform administrator who is ALSO a manager by membership decides with that membership.
    approvals.push({ id: "apr_ok2", tenant_id: "ten_a", capability: "website.rollback", status: "pending", requested_by_type: "api_client", requested_by_id: "apic_gone", expires_at: new Date(Date.now() + 3600e3) })
    await expect(decideApproval(c, adminMerchant, "apr_ok2", "reject")).resolves.toMatchObject({ status: "rejected" })
  })

  it("an approved AI money proposal runs as the approver without platform powers", async () => {
    const { c, approvals } = container()
    approvals.push({ id: "apr_m", tenant_id: "ten_a", capability: "payments.record", status: "pending", requested_by_type: "api_client", requested_by_id: "apic_z", expires_at: new Date(Date.now() + 3600e3) })
    const apr = approvals[0]
    const { merchantOnlyActor: m } = require("../merchant-only")
    const requester = await rebuildRequester(c, apr, m(adminMerchant))
    expect(requester).toMatchObject({ type: "user", platformAdmin: false, memberships: { ten_a: "owner" } })
  })

  it("an expired requesting credential can no longer have its proposal executed", async () => {
    const { c, clients } = container()
    clients.push({ id: "apic_old", status: "active", scopes: { scopes: ALL }, expires_at: new Date(Date.now() - 1000) })
    await expect(rebuildRequester(c, { requested_by_type: "api_client", requested_by_id: "apic_old", capability: "website.rollback" }, adminMerchant)).rejects.toMatchObject({ code: "forbidden" })
  })
})

describe("ADR 0015: every Sedra app route answers 403 to an API credential", () => {
  it("appActor (used by appRoute, app invoke and the payment attachment route) refuses with 403", async () => {
    const s = generateSecret("int")
    const e: any = await appActor({ resolve: () => { throw new Error("must not resolve") } }, `Bearer ${s.token}`).catch((x) => x)
    expect(e.status).toBe(403)
    expect(e.details.reason).toBe("api_credential_not_allowed")
  })
})
