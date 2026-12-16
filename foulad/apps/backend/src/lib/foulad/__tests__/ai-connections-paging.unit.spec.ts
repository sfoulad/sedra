jest.mock("../push", () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined) }))
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { listConnections, revokeConnection } from "../ai-connections"
import { listApiClients } from "../api-clients"
import type { Actor } from "../authz"

/**
 * MCP-S-03: connections are found by business membership, never among the newest N clients platform-wide.
 * The fake honours skip/take/order like the real service, so any truncation shows up here.
 */
function fakeContainer(nOther: number) {
  const clients: any[] = []
  const members: any[] = []
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 60_000)
  // The oldest client on the platform belongs to ten_a; then many newer clients of other businesses.
  clients.push({ id: "apic_0000_old", kind: "ai_assistant", status: "active", name: "Old Claude", created_at: at(0), scopes: { scopes: ["catalog:read"], connected: { method: "oauth_login", access: "read_only" } } })
  members.push({ id: "mem_0000", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_0000_old", role: "viewer" })
  for (let i = 1; i <= nOther; i++) {
    const id = `apic_${String(i).padStart(4, "0")}`
    clients.push({ id, kind: "ai_assistant", status: "active", name: `Other ${i}`, created_at: at(i), scopes: { scopes: [] } })
    members.push({ id: `mem_${String(i).padStart(4, "0")}`, tenant_id: `ten_other_${i % 7}`, actor_type: "api_client", actor_id: id, role: "viewer" })
  }
  // A newer connection of ten_a too, and an integration (not an AI connection).
  clients.push({ id: "apic_9998_new", kind: "ai_assistant", status: "active", name: "New Claude", created_at: at(nOther + 1), scopes: { scopes: [] } })
  members.push({ id: "mem_9998", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_9998_new", role: "manager" })
  // One connection that serves ten_a and ten_b.
  clients.push({ id: "apic_9997_multi", kind: "ai_assistant", status: "active", name: "Shared Claude", created_at: at(nOther + 1), scopes: { scopes: [] } })
  members.push({ id: "mem_9997a", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_9997_multi", role: "viewer" })
  members.push({ id: "mem_9997b", tenant_id: "ten_b", actor_type: "api_client", actor_id: "apic_9997_multi", role: "viewer" })
  clients.push({ id: "apic_9999_int", kind: "integration", status: "active", name: "ERP", created_at: at(nOther + 2), scopes: { scopes: [] } })
  members.push({ id: "mem_9999", tenant_id: "ten_a", actor_type: "api_client", actor_id: "apic_9999_int", role: "viewer" })

  const match = (row: any, f: any) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(row[k]) : row[k] === v))
  const page = (rows: any[], o: any = {}) => {
    const [[field, dir] = ["id", "ASC"]] = Object.entries(o.order ?? {}) as any
    const sorted = [...rows].sort((a, b) => (a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0) * (dir === "DESC" ? -1 : 1))
    const skip = o.skip ?? 0
    return sorted.slice(skip, o.take === undefined ? undefined : skip + o.take)
  }
  const tenants = {
    listTenantMembers: jest.fn(async (f: any, o?: any) => page(members.filter((m) => match(m, f)), o)),
    listApiClients: jest.fn(async (f: any, o?: any) => page(clients.filter((c) => match(c, f)), o)),
    updateApiClients: jest.fn(async (u: any) => Object.assign(clients.find((c) => c.id === u.id)!, u)),
    deleteTenantMembers: jest.fn(async (ids: any) => { for (const id of [].concat(ids)) members.splice(members.findIndex((m) => m.id === id), 1) }),
  }
  const audit = { createAuditLogs: jest.fn().mockResolvedValue({}) }
  const container = { resolve: (k: string) => (k === TENANT_MODULE ? tenants : k === AGENT_GOVERNANCE_MODULE ? audit : null) }
  return { container, tenants, clients, members }
}

const owner: Actor = { type: "user", id: "u_owner", scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } }
const manager: Actor = { type: "user", id: "u_mgr", scopes: "*", platformAdmin: false, memberships: { ten_a: "manager" } }
const otherOwner: Actor = { type: "user", id: "u_b", scopes: "*", platformAdmin: false, memberships: { ten_b: "owner" } }

describe("MCP-S-03: AI connections per business, with more than 500 clients on the platform", () => {
  it("the owner lists every connection of the business, including the oldest one on the platform", async () => {
    const { container } = fakeContainer(1200)
    const list = await listConnections(container, owner, "ten_a")
    expect(list.map((x: any) => x.id)).toEqual(["apic_9998_new", "apic_9997_multi", "apic_0000_old"])
    expect(list[2]).toMatchObject({ name: "Old Claude", status: "active", access: "read_only", role: "viewer", method: "oauth_login", scopes: ["catalog:read"] })
  })

  it("the owner revokes the oldest connection", async () => {
    const { container, clients } = fakeContainer(1200)
    await expect(revokeConnection(container, owner, "ten_a", "apic_0000_old")).resolves.toEqual({ id: "apic_0000_old", status: "revoked" })
    expect(clients.find((c) => c.id === "apic_0000_old").status).toBe("revoked")
    expect((await listConnections(container, owner, "ten_a")).find((x: any) => x.id === "apic_0000_old")?.status).toBe("revoked")
  })

  it("revoke refuses other businesses' connections, integrations and non-owners (not_found)", async () => {
    const { container, clients } = fakeContainer(600)
    await expect(revokeConnection(container, owner, "ten_a", "apic_0001")).rejects.toMatchObject({ code: "not_found" })
    await expect(revokeConnection(container, owner, "ten_a", "apic_9999_int")).rejects.toMatchObject({ code: "not_found" })
    await expect(revokeConnection(container, manager, "ten_a", "apic_0000_old")).rejects.toMatchObject({ code: "not_found" })
    await expect(revokeConnection(container, otherOwner, "ten_a", "apic_0000_old")).rejects.toMatchObject({ code: "not_found" })
    expect(clients.filter((c) => c.status === "revoked")).toEqual([])
  })

  it("a non-owner lists nothing", async () => {
    const { container } = fakeContainer(10)
    expect(await listConnections(container, manager, "ten_a")).toEqual([])
  })

  it("owners' credential lists include the oldest client, per business and across the businesses they own", async () => {
    const { container } = fakeContainer(1200)
    const one = await listApiClients(container, owner, { tenantId: "ten_a" })
    expect(one.map((c: any) => c.id)).toEqual(["apic_9999_int", "apic_9998_new", "apic_9997_multi", "apic_0000_old"])
    expect(one[3].tenants).toEqual([{ tenant_id: "ten_a", role: "viewer" }])
    expect((await listApiClients(container, owner)).map((c: any) => c.id)).toContain("apic_0000_old")
    expect(await listApiClients(container, otherOwner, { tenantId: "ten_a" })).toEqual([])
  })

  it("disconnecting a connection that also serves another business removes only this business's seat", async () => {
    const { container, clients, members } = fakeContainer(600)
    const ownerOfBoth: Actor = { ...owner, memberships: { ten_a: "owner", ten_b: "owner" } }
    await expect(revokeConnection(container, owner, "ten_a", "apic_9997_multi")).resolves.toEqual({ id: "apic_9997_multi", status: "revoked", detached: true })
    expect(clients.find((c) => c.id === "apic_9997_multi")!.status).toBe("active")
    expect(members.filter((m) => m.actor_id === "apic_9997_multi").map((m) => m.tenant_id)).toEqual(["ten_b"])
    expect((await listConnections(container, owner, "ten_a")).map((x: any) => x.id)).not.toContain("apic_9997_multi")
    expect((await listConnections(container, ownerOfBoth, "ten_b")).find((x: any) => x.id === "apic_9997_multi")?.status).toBe("active")
    // The last business disconnecting it revokes it.
    await expect(revokeConnection(container, ownerOfBoth, "ten_b", "apic_9997_multi")).resolves.toEqual({ id: "apic_9997_multi", status: "revoked" })
    expect(clients.find((c) => c.id === "apic_9997_multi")!.status).toBe("revoked")
  })
})
