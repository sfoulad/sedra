jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../push", () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { losesAuthorizerRight, revokeConnectionsAuthorizedBy } from "../ai-connections"
import { listCapabilities } from "../capabilities"

/** In-memory tenant module: members and API clients, with the filters the code uses. */
function fakeContainer(seed: { members: any[]; clients: any[] }) {
  const members = seed.members.map((m) => ({ ...m }))
  const clients = seed.clients.map((c) => ({ ...c }))
  const match = (row: any, filter: any) =>
    Object.entries(filter).every(([k, v]) => (Array.isArray(v) ? v.includes(row[k]) : row[k] === v))
  const tenants = {
    listTenantMembers: jest.fn(async (f: any) => members.filter((m) => match(m, f))),
    listApiClients: jest.fn(async (f: any) => clients.filter((c) => match(c, f))),
    deleteTenantMembers: jest.fn(async (ids: any) => {
      for (const id of [].concat(ids)) members.splice(members.findIndex((m) => m.id === id), 1)
    }),
    updateTenantMembers: jest.fn(async (u: any) => Object.assign(members.find((m) => m.id === u.id)!, u)),
    updateApiClients: jest.fn(async (u: any) => Object.assign(clients.find((c) => c.id === u.id)!, u)),
  }
  const audit = { createAuditLogs: jest.fn().mockResolvedValue({}) }
  // team.members.remove and set_role now run under the per-business owner lock (an advisory lock on a pg transaction): a stub connection that grants it.
  const pg = { raw: async () => ({ rows: [] }), transaction: async (fn: any) => fn({ raw: async () => ({ rows: [] }) }) }
  const container = { resolve: (k: string) => (k === TENANT_MODULE ? tenants : k === AGENT_GOVERNANCE_MODULE ? audit : k === ContainerRegistrationKeys.PG_CONNECTION ? pg : null) }
  return { container, tenants, audit, members, clients }
}

const seed = () => ({
  members: [
    { id: "m_owner", tenant_id: "ten_a", actor_type: "user", actor_id: "u_leaver", role: "owner" },
    { id: "m_owner2", tenant_id: "ten_a", actor_type: "user", actor_id: "u_stays", role: "owner" },
    { id: "m_ai1", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_oauth", role: "manager" },
    { id: "m_ai2", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_code", role: "viewer" },
    { id: "m_ai3", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_other_owner", role: "viewer" },
    { id: "m_ai4a", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_multi", role: "viewer" },
    { id: "m_ai4b", tenant_id: "ten_b", actor_type: "api_client", actor_id: "apic_multi", role: "viewer" },
    { id: "m_int", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_integration", role: "manager" },
  ],
  clients: [
    // OAuth consent: authorized_by is the person who approved.
    { id: "apic_oauth", kind: "ai_assistant", status: "active", created_by: "u_leaver", scopes: { scopes: ["catalog:read"], connected: { method: "oauth_login", authorized_by: "u_leaver" } } },
    // Connect code: created by the owner in the Sedra app.
    { id: "apic_code", kind: "ai_assistant", status: "active", created_by: "u_leaver", scopes: { scopes: ["catalog:read"], connected: { method: "connect_code" } } },
    { id: "apic_other_owner", kind: "ai_assistant", status: "active", created_by: "u_stays", scopes: { connected: { authorized_by: "u_stays" } } },
    { id: "apic_multi", kind: "ai_assistant", status: "active", created_by: "u_leaver", scopes: {} },
    { id: "apic_integration", kind: "integration", status: "active", created_by: "u_leaver", scopes: {} },
  ],
})

describe("AI connections follow the authorizing person's access", () => {
  it("only removal or losing the owner role takes away the right", () => {
    expect(losesAuthorizerRight("owner", { removed: true })).toBe(true)
    expect(losesAuthorizerRight("viewer", { removed: true })).toBe(true)
    expect(losesAuthorizerRight("owner", { role: "manager" })).toBe(true)
    expect(losesAuthorizerRight("owner", { role: "owner" })).toBe(false)
    expect(losesAuthorizerRight("manager", { role: "viewer" })).toBe(false)
    expect(losesAuthorizerRight("viewer", { role: "owner" })).toBe(false)
  })

  it("revokes the connections the person authorized for this business, and only those", async () => {
    const f = fakeContainer(seed())
    const r = await revokeConnectionsAuthorizedBy(f.container, "ten_a", "u_leaver", "member_removed")
    expect(r.revoked.sort()).toEqual(["apic_code", "apic_oauth"])
    const status = Object.fromEntries(f.clients.map((c) => [c.id, c.status]))
    expect(status.apic_oauth).toBe("revoked")
    expect(status.apic_code).toBe("revoked")
    expect(status.apic_other_owner).toBe("active")
    expect(status.apic_integration).toBe("active") // developer credentials are not AI connections
    expect(f.audit.createAuditLogs).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: "ten_a", capability: "ai.connections.revoke_on_access_change", input_redacted: { user_id: "u_leaver", reason: "member_removed" } }))
  })

  it("a connection that also serves another business only loses this business", async () => {
    const f = fakeContainer(seed())
    const r = await revokeConnectionsAuthorizedBy(f.container, "ten_a", "u_leaver", "owner_role_removed")
    expect(r.detached).toEqual(["apic_multi"])
    expect(f.clients.find((c) => c.id === "apic_multi")!.status).toBe("active")
    expect(f.members.filter((m) => m.actor_id === "apic_multi").map((m) => m.tenant_id)).toEqual(["ten_b"])
  })

  it("is a no-op for people who authorized nothing and never throws into the membership change", async () => {
    const f = fakeContainer(seed())
    expect(await revokeConnectionsAuthorizedBy(f.container, "ten_a", "u_nobody", "member_removed")).toEqual({ revoked: [], detached: [] })
    const broken = { resolve: () => ({ listTenantMembers: () => Promise.reject(new Error("db down")) }) }
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined)
    await expect(revokeConnectionsAuthorizedBy(broken, "ten_a", "u_leaver", "member_removed")).resolves.toEqual({ revoked: [], detached: [] })
    spy.mockRestore()
  })

  const cap = (name: string) => listCapabilities().find((c) => c.name === name)!
  const ctxFor = (f: ReturnType<typeof fakeContainer>, actorId: string) => ({ container: f.container, tenantId: "ten_a", actor: { type: "user", id: actorId }, vendorId: null }) as any

  it("team.members.remove disconnects the removed person's AI connections", async () => {
    const f = fakeContainer(seed())
    const out: any = await cap("team.members.remove").handler(ctxFor(f, "u_stays"), { member_id: "m_owner" })
    expect(out.ai_connections_disconnected).toBe(3)
    expect(f.clients.find((c) => c.id === "apic_oauth")!.status).toBe("revoked")
    expect(f.clients.find((c) => c.id === "apic_other_owner")!.status).toBe("active")
  })

  it("team.members.set_role disconnects them when an owner is demoted, not otherwise", async () => {
    const f = fakeContainer(seed())
    const out: any = await cap("team.members.set_role").handler(ctxFor(f, "u_stays"), { member_id: "m_owner", role: "manager" })
    expect(out.ai_connections_disconnected).toBe(3)
    expect(f.clients.find((c) => c.id === "apic_code")!.status).toBe("revoked")

    const g = fakeContainer(seed())
    g.members.find((m) => m.id === "m_owner")!.role = "manager"
    const up: any = await cap("team.members.set_role").handler(ctxFor(g, "u_stays"), { member_id: "m_owner", role: "viewer" })
    expect(up.ai_connections_disconnected).toBe(0)
    expect(g.clients.every((c) => c.status === "active")).toBe(true)
  })
})
