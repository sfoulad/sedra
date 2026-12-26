import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => [], stockLocationIds: async () => [] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../push", () => ({ notifyUsers: jest.fn(async () => ({ sent: 0 })) }))
jest.mock("../rate-limit", () => ({ rateLimit: () => ({ allowed: true, retryAfterMs: 0 }) }))
import { z } from "zod"
import { listCapabilities } from "../capabilities"
import { invoke, decideApproval } from "../pipeline"
import { ALL_SCOPES, GRANTABLE_SCOPES, READ_ONLY_SCOPES, type Actor, type Role } from "../authz"
import { hasPermission } from "../permissions"
import { minimiseForAssistant } from "../assistant-minimise"
import { usableBy, LISTED_THOUGH_REFUSED, machineRefused } from "../merchant-only"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

/**
 * Registry consistency gate: fails the build when a capability's action type, scope, minimum role, permission or approval
 * requirement disagree with each other or with what the pipeline enforces. Every capability in the registry is covered
 * automatically. Do not add an exception without a security review.
 */

/** A write whose own scope is a read scope. approvals.revise re-runs the original capability, which checks that one's scope. */
const DELEGATING = new Set(["approvals.revise"])

const caps = listCapabilities()
const writes = caps.filter((c) => c.action !== "read")
const forMachines = caps.filter((c) => !c.humanOnly && !c.platformOnly)

describe("registry consistency", () => {
  it("every capability has a known action, scope and minimum role", () => {
    for (const c of caps) {
      expect(["read", "write", "sensitive"]).toContain(c.action)
      expect(ALL_SCOPES as readonly string[]).toContain(c.scope)
      expect(["viewer", "operator", "manager", "owner"]).toContain(c.minRole)
    }
  })
  it("no write or sensitive capability offered to credentials accepts a read scope", () => {
    expect(writes.filter((c) => !c.humanOnly && !c.platformOnly && c.scope.endsWith(":read") && !DELEGATING.has(c.name)).map((c) => c.name)).toEqual([])
  })
  it("no read capability asks for a write scope", () => {
    expect(caps.filter((c) => c.action === "read" && !c.scope.endsWith(":read")).map((c) => c.name)).toEqual([])
  })
  it("a write open to the viewer role is gated for people by a permission", () => {
    expect(writes.filter((c) => c.tenantScoped && !c.humanOnly && c.minRole === "viewer" && !c.permission && !DELEGATING.has(c.name)).map((c) => c.name)).toEqual([])
  })
  it("sensitive capabilities need a manager or owner and show a preview", () => {
    expect(caps.filter((c) => c.action === "sensitive" && (!["manager", "owner"].includes(c.minRole) || !c.preview)).map((c) => c.name)).toEqual([])
  })
  it("approval and machine settings are only set where they mean something", () => {
    expect(caps.filter((c) => (c.humanApproval || c.apiClientApproval) && c.action === "read").map((c) => c.name)).toEqual([])
    expect(caps.filter((c) => c.machineMinRole && !c.machineAccess).map((c) => c.name)).toEqual([])
    expect(writes.filter((c) => !c.tenantScoped).map((c) => c.name)).toEqual([])
  })
  it("a permission that machines can never satisfy is not listed as usable, apart from the baseline exception", () => {
    const listed = forMachines.filter((c) => machineRefused(c) && !LISTED_THOUGH_REFUSED.has(c.name))
    for (const c of listed) expect(usableBy({ type: "api_client", id: "a", scopes: [...ALL_SCOPES], platformAdmin: false, memberships: { ten_a: "owner" } }, c)).toBe(false)
  })
})

/** In-memory container: one business (ten_a, "shop-a") and a second one (ten_b, "shop-b"). */
function container() {
  const tenants: any[] = [
    { id: "ten_a", handle: "shop-a", name: "Shop A", status: "active", settings: {} },
    { id: "ten_b", handle: "shop-b", name: "Shop B", status: "active", settings: {} },
  ]
  const approvals: any[] = []
  const match = (r: any, f: any) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
  const tm = { listTenants: async (f: any) => tenants.filter((t) => match(t, f)), retrieveTenant: async (id: string) => tenants.find((t) => t.id === id), listTenantMembers: async () => [] }
  const gov = {
    createAuditLogs: async () => ({ id: "aud_1" }),
    listIdempotencyRecords: async () => [],
    createIdempotencyRecords: async (d: any) => d,
    createApprovalRequests: async (d: any) => { const r = { id: `apr_${approvals.length + 1}`, status: "pending", ...d }; approvals.push(r); return r },
    listApprovalRequests: async (f: any) => approvals.filter((a) => match(a, f)),
  }
  const c = { resolve: (k: string) => (k === TENANT_MODULE ? tm : k === AGENT_GOVERNANCE_MODULE ? gov : k === "foulad_business" ? NO_PLANS : k === "logger" ? { warn() {}, error() {}, info() {} } : undefined) }
  return { c, approvals }
}

const machine = (scopes: readonly string[], role: Role): Actor => ({ type: "api_client", id: `apic_${role}_${scopes.length}`, scopes: [...scopes] as any, platformAdmin: false, memberships: { ten_a: role } })

/** Runs one capability through the real pipeline with its handler replaced, so a test only observes authorization. */
async function attempt(cap: (typeof caps)[number], actor: Actor, tenant: string) {
  const { c, approvals } = container()
  const saved = { handler: cap.handler, preview: cap.preview, input: cap.input, when: cap.apiClientApproval?.when }
  const handler = jest.fn(async () => ({}))
  Object.assign(cap, { handler, preview: cap.preview ? async () => ({}) : undefined, input: z.any() })
  if (cap.apiClientApproval) cap.apiClientApproval.when = () => true
  try {
    const r = await invoke(c, actor, { capability: cap.name, tenant, input: {}, idempotency_key: "gate-test-key" }, { channel: "mcp" })
    return { r, ran: handler.mock.calls.length > 0, approvals }
  } finally {
    Object.assign(cap, { handler: saved.handler, preview: saved.preview, input: saved.input })
    if (cap.apiClientApproval) cap.apiClientApproval.when = saved.when!
  }
}

describe("server enforcement, every capability", () => {
  it.each(["viewer", "operator", "manager", "owner"] as const)("a read-only credential (role %s) runs no change and creates no proposal", async (role) => {
    const through: string[] = []
    for (const cap of writes) {
      const { r, ran, approvals } = await attempt(cap, machine(READ_ONLY_SCOPES, role), "shop-a")
      if (ran || approvals.length || r.ok) through.push(cap.name)
      expect(usableBy(machine(READ_ONLY_SCOPES, role), cap)).toBe(false)
    }
    expect(through).toEqual([])
  })

  it("a viewer-seated credential runs no change and creates no proposal, whatever its scopes", async () => {
    const through: string[] = []
    for (const cap of writes) {
      const { r, ran, approvals } = await attempt(cap, machine(GRANTABLE_SCOPES, "viewer"), "shop-a")
      if (ran || approvals.length || r.ok) through.push(cap.name)
      expect(usableBy(machine(GRANTABLE_SCOPES, "viewer"), cap)).toBe(false)
    }
    expect(through).toEqual([])
  })

  it("a full credential of one business reaches nothing in another", async () => {
    const through: string[] = []
    for (const cap of caps.filter((c) => c.tenantScoped)) {
      const { r, ran, approvals } = await attempt(cap, machine(GRANTABLE_SCOPES, "owner"), "shop-b")
      if (ran || approvals.length || r.ok) through.push(cap.name)
    }
    expect(through).toEqual([])
  })

  it("people-only and platform-only capabilities refuse every credential", async () => {
    const through: string[] = []
    for (const cap of caps.filter((c) => c.humanOnly || c.platformOnly)) {
      const { r, ran } = await attempt(cap, machine(ALL_SCOPES, "owner"), "shop-a")
      if (ran || r.ok) through.push(cap.name)
    }
    expect(through).toEqual([])
  })

  it("sensitive and approval capabilities never execute for a credential, and no credential can approve", async () => {
    const executed: string[] = []
    let proposed = 0
    for (const cap of forMachines.filter((c) => c.action === "sensitive" || c.humanApproval || c.apiClientApproval)) {
      const { ran, approvals, r } = await attempt(cap, machine(GRANTABLE_SCOPES, "owner"), "shop-a")
      if (ran) executed.push(cap.name)
      if (r.status === "pending_approval") proposed++
      expect(approvals.length).toBe(r.status === "pending_approval" ? 1 : 0)
    }
    expect(executed).toEqual([])
    expect(proposed).toBeGreaterThan(20)
    const { c, approvals } = container()
    approvals.push({ id: "apr_1", tenant_id: "ten_a", status: "pending", capability: "orders.refund", input: {}, requested_by_type: "api_client", requested_by_id: "apic_x", expires_at: new Date(Date.now() + 60_000) })
    await expect(decideApproval(c, machine(GRANTABLE_SCOPES, "owner"), "apr_1", "approve")).rejects.toMatchObject({ code: "forbidden" })
    expect(approvals[0].status).toBe("pending")
  })
})

describe("customer notes", () => {
  const user = (id: string): Actor => ({ type: "user", id, scopes: "*", platformAdmin: false, memberships: { ten_a: "operator" } })
  const tenant = (o: Record<string, Record<string, boolean>>) => ({ id: "ten_a", settings: { permission_overrides: o } })

  it("has its own permission that follows customers.manage until set itself", () => {
    const notes = (o: Record<string, Record<string, boolean>>) => hasPermission(user("u1"), tenant(o), "customers.notes")
    expect(notes({})).toBe(false)
    expect(notes({ "customers.manage": { u1: true } })).toBe(true)
    expect(notes({ "customers.manage": { u1: true }, "customers.notes": { u1: false } })).toBe(false)
    expect(notes({ "customers.notes": { u1: true } })).toBe(true)
    expect(hasPermission(user("u1"), tenant({ "customers.notes": { u1: true } }), "customers.manage")).toBe(false)
  })
  it("note text is withheld from assistants", () => {
    const data = { relationship: { notes: "private remark" } }
    for (const name of ["customers.get", "customers.notes.update", "customers.kind.set", "customers.business.create", "customers.relationship.set"]) {
      expect(JSON.stringify(minimiseForAssistant(name, machine(GRANTABLE_SCOPES, "owner"), data))).not.toContain("private remark")
    }
  })
})
