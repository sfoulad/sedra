import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { acceptInvitation } from "../app-auth"

/** An invitation must not demote a business's last owner (the same rule as every other role change). */
function container(ownerCount: number) {
  const updates: any[] = []
  const members = Array.from({ length: ownerCount }, (_, i) => ({ id: `m${i}`, role: "owner", actor_id: i === 0 ? "u_owner" : `u_o${i}` }))
  const services: Record<string, any> = {
    [TENANT_MODULE]: {
      listTenantMembers: async (f: any) => (f.role === "owner" ? members : members.filter((m) => m.actor_id === f.actor_id)),
      updateTenantMembers: async (u: any) => { updates.push(u) },
    },
    [APP_ACCESS_MODULE]: { updateInvitations: async () => ({}) },
    // The role change runs under the per-business owner lock (an advisory lock on a pg transaction): a stub connection that grants it.
    [ContainerRegistrationKeys.PG_CONNECTION]: { raw: async () => ({ rows: [] }), transaction: async (fn: any) => fn({ raw: async () => ({ rows: [] }) }) },
  }
  return { updates, c: { resolve: (k: string) => services[k] } as any }
}
const inv = (role: string) => ({ id: "inv1", status: "pending", tenant_id: "ten1", role, vendor_id: null, expires_at: new Date(Date.now() + 864e5) })

describe("invitation acceptance and the last owner", () => {
  it("refuses to demote the only owner", async () => {
    const { c, updates } = container(1)
    await expect(acceptInvitation(c, inv("viewer"), "u_owner")).rejects.toMatchObject({ details: { reason: "last_owner" } })
    expect(updates).toHaveLength(0)
  })
  it("demotes an owner when another owner remains", async () => {
    const { c, updates } = container(2)
    await acceptInvitation(c, inv("manager"), "u_owner")
    expect(updates[0]).toMatchObject({ role: "manager" })
  })
  it("keeps an owner invitation for an owner", async () => {
    const { c, updates } = container(1)
    await acceptInvitation(c, inv("owner"), "u_owner")
    expect(updates[0]).toMatchObject({ role: "owner" })
  })
})
