import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { Modules } from "@medusajs/framework/utils"
import "../capabilities"
import { getCapability, listCapabilities } from "../registry"
import { invoke } from "../pipeline"
import { READ_ONLY_SCOPES, ROLE_RANK, type Actor, type Role, type Scope } from "../authz"
import { usableBy } from "../merchant-only"
import { generateSecret } from "../keys"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { POST as agentInvoke } from "../../../api/foulad/agent/invoke/[capability]/route"
import { GET as agentCatalog } from "../../../api/foulad/agent/capabilities/route"

/**
 * Regression: a read-only connection must never be able to change business data through ANY capability, whatever the
 * capability declares. Found by the owner's Claude connector acceptance test: nine write capabilities declared only a
 * read scope. Every entry point ends in the same pipeline invoke(); the tests below drive the MCP and REST channels,
 * the agent invoke route (what the MCP gateway and integrations call), the capability catalog (tools/list) and the
 * credential check. "Zero data changed" = no handler ran, no approval request and no idempotency record was created,
 * and the only audit row is the denial.
 */
const NINE = [
  "approvals.revise", "website.preview_link", "campaigns.preview_link", "domains.check",
  "customers.notes.update", "customers.relationship.set", "customers.kind.set", "customers.contact.update", "customers.business.create",
]
const caps = listCapabilities()
const writes = caps.filter((c) => c.action !== "read")
const handlers = new Map(caps.map((c) => [c.name, jest.spyOn(c, "handler").mockResolvedValue({ stubbed: true })]))

let n = 0
const key = () => `idem-key-${++n}-abcdefgh`

function world(opts: { overrides?: Record<string, Record<string, boolean>>; client?: any; members?: any[] } = {}) {
  const audits: any[] = []
  const gov = {
    createAuditLogs: jest.fn(async (r: any) => { audits.push(r); return { id: `aud_${audits.length}`, ...r } }),
    listIdempotencyRecords: jest.fn(async () => []),
    createIdempotencyRecords: jest.fn(async (r: any) => r),
    createApprovalRequests: jest.fn(async (r: any) => ({ id: "apr_1", ...r })),
  }
  const settings = { permission_overrides: opts.overrides ?? {} }
  const tenants = {
    listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings }, { id: "ten_b", handle: "other", status: "active", settings: {} }],
    retrieveTenant: async (id: string) => ({ id, settings }),
    listApiClients: async () => (opts.client ? [opts.client] : []),
    updateApiClients: async () => undefined,
    listTenantMembers: async () => opts.members ?? [],
  }
  const business = { ...NO_PLANS, listPlans: async () => [], listEntitlementOverrides: async () => [] }
  const c = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, foulad_business: business, [Modules.EVENT_BUS]: { emit: async () => undefined }, logger: { error: () => undefined, info: () => undefined } } as any)[k]) }
  return { c, gov, audits }
}

const ai = (scopes: Scope[], role: Role, tenant = "ten_a"): Actor => ({ type: "api_client", id: `apic_${++n}`, scopes, platformAdmin: false, memberships: { [tenant]: role } })
const person = (role: Role): Actor => ({ type: "user", id: `user_${++n}`, scopes: "*", platformAdmin: false, memberships: { ten_a: role } })
const readOnly = () => ai([...READ_ONLY_SCOPES], "owner") // owner seat: only the scope can be what refuses it
const noDataChanged = (w: ReturnType<typeof world>) => {
  expect(w.gov.createApprovalRequests).not.toHaveBeenCalled()
  expect(w.gov.createIdempotencyRecords).not.toHaveBeenCalled()
  expect(w.audits.filter((a) => a.status === "success" || a.status === "pending_approval")).toEqual([])
}
const handlerCalls = () => [...handlers.values()].reduce((s, h) => s + h.mock.calls.length, 0)
beforeEach(() => handlers.forEach((h) => h.mockClear()))

/** A stand-in input: refusals happen before validation, so an empty object is enough for the scope sweeps. */
const call = (c: any, actor: Actor, name: string, extra: Record<string, any> = {}, channel: "mcp" | "rest" | "app" = "mcp") =>
  invoke(c, actor, { capability: name, tenant: "ten_a", input: {}, idempotency_key: key(), ...extra }, { channel })

describe("a read-only connection calling the nine capabilities that declared only a read scope", () => {
  it.each(NINE)("%s: refused with the standard missing-scope error on the MCP and REST channels, nothing runs", async (name) => {
    expect(getCapability(name)).toBeDefined()
    for (const channel of ["mcp", "rest"] as const) {
      const w = world()
      const res: any = await call(w.c, readOnly(), name, {}, channel)
      expect(res.ok).toBe(false)
      expect(res.error.code).toBe("forbidden")
      expect(res.error.message).toMatch(/^Missing scope [a-z]+:(write|create)/)
      expect(handlers.get(name)).not.toHaveBeenCalled()
      noDataChanged(w)
    }
  })

  it.each(NINE)("%s: also refused as a dry run, and is not offered to the connection (tools/list)", async (name) => {
    const w = world()
    const res: any = await call(w.c, readOnly(), name, { dry_run: true })
    expect(res.ok).toBe(false)
    expect(res.status).not.toBe("dry_run")
    expect(usableBy(readOnly(), getCapability(name)!)).toBe(false)
  })

  it.each(NINE)("%s: refused through the agent invoke route used by the MCP gateway (a real credential, HTTP 403)", async (name) => {
    const { token, prefix, hash } = generateSecret("ai")
    const client = { id: "apic_route", key_prefix: prefix, key_hash: hash, status: "active", scopes: { scopes: READ_ONLY_SCOPES }, expires_at: null }
    const w = world({ client, members: [{ tenant_id: "ten_a", role: "owner" }] })
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    await agentInvoke({ scope: w.c, headers: { authorization: `Bearer ${token}`, "x-foulad-channel": "mcp" }, params: { capability: name }, body: { tenant: "shop", input: {}, idempotency_key: key() } } as any, res)
    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json.mock.calls[0][0].error.message).toMatch(/^Missing scope /)
    expect(handlers.get(name)).not.toHaveBeenCalled()
    noDataChanged(w)
  })
})

describe("a read-only connection calling EVERY write capability in the registry", () => {
  it(`registry sanity: there are write capabilities to sweep (${writes.length})`, () => expect(writes.length).toBeGreaterThan(150))

  it("each one is refused with the scope error (people-only and platform-only ones with their own refusal), zero data changed", async () => {
    const unexpected: string[] = []
    for (const cap of writes) {
      const w = world()
      const res: any = await call(w.c, readOnly(), cap.name)
      const expected = cap.humanOnly ? /reserved for signed-in humans/ : cap.platformOnly ? /Platform administrators only/ : /^Missing scope /
      if (res.ok || res.error?.code !== "forbidden" || !expected.test(res.error?.message ?? "")) unexpected.push(`${cap.name}: ${res.ok ? `ran (${res.status})` : `${res.error?.code}: ${res.error?.message}`}`)
      if (w.gov.createApprovalRequests.mock.calls.length || w.gov.createIdempotencyRecords.mock.calls.length) unexpected.push(`${cap.name}: created a record`)
    }
    expect(unexpected.join("\n")).toBe("")
    expect(handlerCalls()).toBe(0)
  })

  it("the capability catalog (tools/list) marks no write capability usable for a read-only connection", () => {
    expect(writes.filter((c) => usableBy(readOnly(), c)).map((c) => c.name)).toEqual([])
  })

  it("the catalog route returns usable=false for every non-read capability to a read-only credential", async () => {
    const { token, prefix, hash } = generateSecret("ai")
    const client = { id: "apic_cat", key_prefix: prefix, key_hash: hash, status: "active", scopes: { scopes: READ_ONLY_SCOPES }, expires_at: null }
    const w = world({ client, members: [{ tenant_id: "ten_a", role: "viewer" }] })
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    await agentCatalog({ scope: w.c, headers: { authorization: `Bearer ${token}` } } as any, res)
    const body = res.json.mock.calls[0][0]
    expect(body.capabilities.filter((c: any) => c.action !== "read" && c.usable).map((c: any) => c.name)).toEqual([])
    expect(body.capabilities.some((c: any) => c.action === "read" && c.usable)).toBe(true)
  })
})

describe("other ways in", () => {
  it("a write token still works for the nine (the fix refuses scope classes, not the capabilities): they reach their handler or an approval", async () => {
    const scopeOf = (name: string) => getCapability(name)!.scope
    for (const name of NINE.filter((x) => !getCapability(x)!.humanOnly && !/relationship|contact|notes/.test(x))) {
      const w = world()
      const res: any = await call(w.c, ai([scopeOf(name) as Scope], "owner"), name, { dry_run: true })
      expect(res.error?.message ?? "").not.toMatch(/^Missing scope/)
    }
  })

  it("a write token without the person's permission is refused for every capability that needs one (people and assistants)", async () => {
    const withPerm = writes.filter((c) => c.permission && c.tenantScoped && !c.humanOnly && !c.platformOnly && c.minRole !== "owner")
    expect(withPerm.length).toBeGreaterThan(20)
    const bad: string[] = []
    for (const cap of withPerm) {
      const p = person("manager")
      const w = world({ overrides: { [cap.permission!]: { [p.id]: false } } })
      const res: any = await call(w.c, p, cap.name, {}, "app")
      if (res.ok || res.error?.details?.reason !== "missing_permission") bad.push(`${cap.name}: person ${res.ok ? "ran" : `${res.error?.code}/${res.error?.details?.reason}`}`)
      if (!cap.machineAccess && !cap.humanApproval) {
        const w2 = world()
        const r2: any = await call(w2.c, ai([cap.scope as Scope], "owner"), cap.name)
        if (r2.ok || r2.error?.details?.reason !== "missing_permission") bad.push(`${cap.name}: assistant ${r2.ok ? "ran" : `${r2.error?.code}/${r2.error?.details?.reason}`}`)
      }
    }
    expect(bad.join("\n")).toBe("")
    expect(handlerCalls()).toBe(0)
  })

  it("a restricted role (below the capability's minimum) is refused for every business write even with the right scope", async () => {
    const bad: string[] = []
    for (const cap of writes.filter((c) => c.tenantScoped && !c.humanOnly && !c.platformOnly && c.minRole !== "viewer")) {
      const lower = (["viewer", "operator", "manager"] as Role[]).filter((r) => ROLE_RANK[r] < ROLE_RANK[cap.machineMinRole && cap.machineAccess ? cap.machineMinRole : cap.minRole]).pop()
      if (!lower) continue
      const w = world()
      const res: any = await call(w.c, ai([cap.scope as Scope], lower), cap.name)
      if (res.ok || res.error?.code !== "tenant_forbidden") bad.push(`${cap.name}: ${lower} -> ${res.ok ? "ran" : res.error?.code}`)
    }
    expect(bad.join("\n")).toBe("")
    expect(handlerCalls()).toBe(0)
  })

  it("cross-tenant: a write credential seated in another business is refused on every business write", async () => {
    const bad: string[] = []
    for (const cap of writes.filter((c) => c.tenantScoped && !c.humanOnly && !c.platformOnly)) {
      const w = world()
      const res: any = await call(w.c, ai([cap.scope as Scope], "owner", "ten_b"), cap.name)
      if (res.ok || res.error?.code !== "tenant_forbidden") bad.push(`${cap.name}: ${res.ok ? "ran" : res.error?.code}`)
      noDataChanged(w)
    }
    expect(bad.join("\n")).toBe("")
    expect(handlerCalls()).toBe(0)
  })

  it("a revoked connection is refused at once on the agent invoke route: no stale access, nothing runs", async () => {
    const { token, prefix, hash } = generateSecret("ai")
    const client: any = { id: "apic_rev", key_prefix: prefix, key_hash: hash, status: "active", scopes: { scopes: ["customers:write", "customers:read"] }, expires_at: null }
    const w = world({ client, members: [{ tenant_id: "ten_a", role: "owner" }] })
    const send = async () => {
      const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
      await agentInvoke({ scope: w.c, headers: { authorization: `Bearer ${token}`, "x-foulad-channel": "mcp" }, params: { capability: "customers.kind.set" }, body: { tenant: "shop", input: { customer_id: "cus_12345", kind: "business" }, dry_run: true } } as any, res)
      return res
    }
    expect((await send()).status).not.toHaveBeenCalledWith(401)
    client.status = "revoked"
    const after = await send()
    expect(after.status).toHaveBeenCalledWith(401)
    expect(after.json.mock.calls[0][0].error.message).toMatch(/revoked/i)
    expect(handlerCalls()).toBe(0)
  })
})
