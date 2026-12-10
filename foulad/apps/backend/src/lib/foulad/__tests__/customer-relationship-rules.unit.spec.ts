jest.mock("../scope", () => ({ TenantScope: {}, assertScopedOrder: async () => undefined, vendorOrderShares: async () => null, vendorProductIds: async () => [] }))
import { updateRelationship } from "../customers"
import { PERMISSIONS } from "../permissions"

const actor: any = { type: "user", id: "usr_1", scopes: "*", platformAdmin: false, memberships: { ten_1: "manager" } }
const c: any = { resolve: () => ({}) }

describe("staff changes to a customer relationship", () => {
  it("never lets staff give marketing consent", async () => {
    await expect(updateRelationship(c, actor, "ten_1", "cus_1", { marketing_consent: true } as any)).rejects.toMatchObject({ details: { reason: "consent_customer_only" } })
  })
  it("requires a reason to withdraw consent or block", async () => {
    await expect(updateRelationship(c, actor, "ten_1", "cus_1", { marketing_consent: false })).rejects.toMatchObject({ details: { reason: "reason_required" } })
    await expect(updateRelationship(c, actor, "ten_1", "cus_1", { status: "blocked" })).rejects.toMatchObject({ details: { reason: "reason_required" } })
  })
  it("has a customers.manage permission, manager by default", () => {
    expect(PERMISSIONS["customers.manage"].default_min_role).toBe("manager")
  })
})
