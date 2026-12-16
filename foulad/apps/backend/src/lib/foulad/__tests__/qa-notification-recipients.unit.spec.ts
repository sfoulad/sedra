import { notifyUsers, recipientsFor } from "../push"

const tenants = {
  listPlatformAdmins: async () => [{ user_id: "admin1" }],
  listTenantMembers: async () => [{ actor_id: "owner1", vendor_id: null }],
}
const container = (testTenant: boolean) => ({
  resolve: (k: string) => (k === "__pg_connection__" ? { raw: async () => ({ rows: testTenant ? [{ id: "t1" }] : [] }) } : tenants),
})

describe("recipientsFor and test businesses", () => {
  it("a real business notifies its owners and managers only, never platform administrators for their role (P0)", async () => {
    expect(await recipientsFor(container(false), "t1")).toEqual(["owner1"])
  })
  it("a test business notifies its own members only, never platform administrators", async () => {
    expect(await recipientsFor(container(true), "t1")).toEqual(["owner1"])
  })
})

describe("notifyUsers on a test business", () => {
  it("drops non-QA recipients and logs one counts-only line", async () => {
    const logs: string[] = []
    const created: any[] = []
    const c = {
      resolve: (k: string) => {
        if (k === "logger") return { info: (m: string) => logs.push(m), warn() {}, error() {} }
        if (k === "__pg_connection__") return { raw: async (sql: string) => ({ rows: sql.includes("foulad_tenant") ? [{ id: "t1" }] : [] }) }
        if (k === "foulad_app_access") return { createAppNotifications: async (l: any[]) => created.push(...l), listPushDevices: async () => [] }
        // Both are members of t1, so the central membership check keeps them and the QA rule drops them.
        return { ...tenants, listTenantMembers: async () => [{ actor_id: "owner1" }, { actor_id: "admin1" }] }
      },
    }
    const r = await notifyUsers(c, ["admin1", "owner1"], { title: "t", body: "b", data: { type: "general", tenant_id: "t1" } })
    expect(r.sent).toBe(0)
    expect(created).toHaveLength(0)
    expect(logs).toEqual(["[sedra] qa-isolation notify tenant=t1 type=general kept=0 dropped=2 admins_in_input=1"])
  })
})
