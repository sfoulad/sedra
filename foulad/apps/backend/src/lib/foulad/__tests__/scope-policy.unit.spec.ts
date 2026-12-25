import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { Modules } from "@medusajs/framework/utils"
import "../capabilities"
import { defineCapability, getCapability } from "../registry"
import { z } from "zod"
import { invoke } from "../pipeline"
import { READ_ONLY_SCOPES, type Actor, type Scope } from "../authz"
import { PROPOSE_SCOPE, declarationProblem, holdsScope, scopeClassOf, scopeVerdict } from "../scope-policy"
import { usableBy } from "../merchant-only"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

/** Scope classes: read, write, propose (and approve, which no scope grants). docs/capability-scopes.md. */
let n = 0
const key = () => `idem-key-${++n}-abcdefgh`
function world() {
  const gov = {
    createAuditLogs: jest.fn(async (r: any) => ({ id: "aud_1", ...r })),
    listIdempotencyRecords: jest.fn(async () => []),
    createIdempotencyRecords: jest.fn(async (r: any) => r),
    createApprovalRequests: jest.fn(async (r: any) => ({ id: "apr_1", ...r })),
  }
  const tenants = { listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings: {} }], retrieveTenant: async (id: string) => ({ id, settings: {} }) }
  const business = { ...NO_PLANS, listPlans: async () => [], listEntitlementOverrides: async () => [] }
  const c = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, foulad_business: business, [Modules.EVENT_BUS]: { emit: async () => undefined }, logger: { error: () => undefined, info: () => undefined } } as any)[k]) }
  return { c, gov }
}
const ai = (scopes: Scope[]): Actor => ({ type: "api_client", id: `apic_${++n}`, scopes, platformAdmin: false, memberships: { ten_a: "owner" } })
const proposer = () => ai([...READ_ONLY_SCOPES, PROPOSE_SCOPE])
const zz = { title: "x", description: "x", minRole: "viewer" as const, tenantScoped: true, input: z.object({}).strict(), handler: async () => ({ ran: true }) }
defineCapability({ ...zz, name: "zz.part_gated", action: "write", scope: "catalog:write", apiClientApproval: { reason: "some inputs", when: () => false } })
defineCapability({ ...zz, name: "zz.sensitive", action: "sensitive", scope: "catalog:write" })
defineCapability({ ...zz, name: "zz.people_scoped", action: "write", scope: "platform:write", humanApproval: true, permission: "expenses.record", preview: async () => ({}) })
const accept = (name: string, data: any = {}) => jest.spyOn(getCapability(name)!.input, "safeParse").mockReturnValue({ success: true, data } as any)
const run = (c: any, actor: Actor, name: string, extra: Record<string, any> = {}, opts: any = { channel: "mcp" }) => invoke(c, actor, { capability: name, tenant: "ten_a", input: {}, idempotency_key: key(), ...extra }, opts)

describe("scope classes", () => {
  it("classifies every scope into exactly one class", () => {
    expect(scopeClassOf("catalog:read")).toBe("read")
    expect(scopeClassOf("customers:write")).toBe("write")
    expect(scopeClassOf("proposals:create")).toBe("propose")
    expect(scopeClassOf("payments:sensitive")).toBe("sensitive")
    expect(scopeClassOf("anything:else")).toBeNull()
  })
  it("write holders also hold the propose scope (existing assistants keep proposing); read holders never do; propose never implies write", () => {
    expect(holdsScope(ai(["orders:write"]), PROPOSE_SCOPE)).toBe(true)
    expect(holdsScope(ai([...READ_ONLY_SCOPES]), PROPOSE_SCOPE)).toBe(false)
    expect(holdsScope(ai([PROPOSE_SCOPE]), "orders:write")).toBe(false)
  })
  it("declaration problems name the mismatch", () => {
    expect(declarationProblem({ action: "write", scope: "customers:read" })).toMatch(/write capability declares read-class scope "customers:read"/)
    expect(declarationProblem({ action: "read", scope: "customers:write" })).toMatch(/read capability declares write-class/)
    expect(declarationProblem({ action: "sensitive", scope: "proposals:create" as Scope })).toMatch(/propose-class/)
    expect(declarationProblem({ action: "write", scope: "customers:write" })).toBeNull()
  })
})

describe("propose-only connection (read scopes + proposals:create)", () => {
  afterEach(() => jest.restoreAllMocks())

  it("creates an approval request for a proposal capability and executes nothing", async () => {
    const { c, gov } = world()
    const cap = getCapability("finance.expenses.create")!
    accept(cap.name)
    const handler = jest.spyOn(cap, "handler")
    const res: any = await run(c, proposer(), cap.name, { reason: "rent" })
    expect(res.status).toBe("pending_approval")
    expect(gov.createApprovalRequests).toHaveBeenCalledTimes(1)
    expect(handler).not.toHaveBeenCalled()
  })

  it("is refused on a direct write, including as a dry run, with the scope the write needs", async () => {
    const cap = getCapability("finance.quotations.save")!
    accept(cap.name)
    const handler = jest.spyOn(cap, "handler")
    for (const extra of [{}, { dry_run: true }]) {
      const { c, gov } = world()
      const res: any = await run(c, proposer(), cap.name, extra)
      expect(res.ok).toBe(false)
      expect(res.error.message).toBe(`Missing scope ${cap.scope}`)
      expect(res.error.details).toMatchObject({ reason: "missing_scope", scope: cap.scope })
      expect(gov.createApprovalRequests).not.toHaveBeenCalled()
    }
    expect(handler).not.toHaveBeenCalled()
  })

  it("a part-gated write proposes only when the gate says so, otherwise it is refused as a direct write", async () => {
    const cap = getCapability("zz.part_gated")!
    accept(cap.name)
    const handler = jest.spyOn(cap, "handler").mockResolvedValue({ ok: true })
    const when = jest.spyOn(cap.apiClientApproval!, "when")
    when.mockResolvedValue(false)
    const w1 = world()
    const direct: any = await run(w1.c, proposer(), cap.name)
    expect(direct.ok).toBe(false)
    expect(direct.error.message).toMatch(/^Missing scope catalog:write/)
    expect(handler).not.toHaveBeenCalled()
    when.mockResolvedValue(true)
    const w2 = world()
    const proposed: any = await run(w2.c, proposer(), cap.name)
    expect(proposed.status).toBe("pending_approval")
    expect(handler).not.toHaveBeenCalled()
  })

  it("never reaches a payments:sensitive or people-only capability, even as a proposal", async () => {
    for (const name of ["orders.refund", "zz.people_scoped"]) {
      const { c, gov } = world()
      accept(name)
      const res: any = await run(c, proposer(), name)
      expect(res.ok).toBe(false)
      expect(res.error.message).toMatch(/^Missing scope /)
      expect(gov.createApprovalRequests).not.toHaveBeenCalled()
    }
  })

  it("lists proposal tools and no direct-write tools in the capability catalog", () => {
    const a = proposer()
    expect(usableBy(a, getCapability("finance.expenses.create")!)).toBe(true)
    expect(usableBy(a, getCapability("finance.quotations.save")!)).toBe(false)
    expect(usableBy(a, getCapability("customers.kind.set")!)).toBe(false)
  })

  it("an approved proposal runs for a requester that holds only the propose scope (the person's approval is the authority)", async () => {
    const { c } = world()
    const cap = getCapability("zz.sensitive")!
    accept(cap.name)
    const handler = jest.spyOn(cap, "handler").mockResolvedValue({ deleted: true })
    const res: any = await invoke(c, proposer(), { capability: cap.name, tenant: "ten_a", input: {} }, { channel: "app", approvedExecution: { approvalId: "apr_9" } })
    expect(res.status).toBe("success")
    expect(handler).toHaveBeenCalledTimes(1)
    // ... but a read-only requester (for example a connection downgraded after it proposed) never runs.
    const denied: any = await invoke(c, ai([...READ_ONLY_SCOPES]), { capability: cap.name, tenant: "ten_a", input: {} }, { channel: "app", approvedExecution: { approvalId: "apr_9" } })
    expect(denied.ok).toBe(false)
    expect(handler).toHaveBeenCalledTimes(1)
  })
})

describe("approvals.revise is propose class", () => {
  it("needs the propose scope or any write scope; a read-only connection is refused", async () => {
    const name = "approvals.revise"
    expect(getCapability(name)!.scope).toBe(PROPOSE_SCOPE)
    accept(name, { approval_id: "apr_1", input: {} })
    expect(scopeVerdict(ai([...READ_ONLY_SCOPES]), getCapability(name)!, "any").ok).toBe(false)
    expect(scopeVerdict(proposer(), getCapability(name)!, "any").ok).toBe(true)
    expect(scopeVerdict(ai(["catalog:write"]), getCapability(name)!, "any").ok).toBe(true)
  })
})

describe("deny by default", () => {
  it("a capability whose declaration disagrees with its action type is refused for every actor, people included", async () => {
    defineCapability({ name: "zz.inconsistent_write", title: "x", description: "x", action: "write", scope: "catalog:read", minRole: "viewer", tenantScoped: true, input: z.object({}).strict(), handler: async () => ({ ran: true }) })
    const handler = jest.spyOn(getCapability("zz.inconsistent_write")!, "handler")
    const person: Actor = { type: "user", id: "user_1", scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } }
    for (const actor of [person, ai(["catalog:read", "catalog:write"])]) {
      const { c } = world()
      const res: any = await run(c, actor, "zz.inconsistent_write", {}, { channel: "app" })
      expect(res.ok).toBe(false)
      expect(res.error.details).toMatchObject({ reason: "scope_declaration_inconsistent" })
      expect(res.error.message).toMatch(/zz\.inconsistent_write.*read-class scope "catalog:read"/)
    }
    expect(handler).not.toHaveBeenCalled()
  })
})
