jest.mock("../scope", () => ({ TenantScope: { publishableKeyIds: async () => ["apk_1"] } }))
jest.mock("../tenant-access", () => ({
  tenantFor: async (_c: any, actor: any, ref: string, min: string) => {
    if (min !== "owner" || actor.memberships[ref] !== "owner") throw new Error("tenant_forbidden")
    return { id: ref, handle: ref }
  },
}))
import { Modules } from "@medusajs/framework/utils"
import { storefrontKey } from "../storefront-key"

describe("storefront key for owners", () => {
  const c = { resolve: (k: string) => (k === Modules.API_KEY ? { listApiKeys: async () => [{ token: "pk_test_x" }] } : {}) }
  it("returns the key to an owner", async () => {
    expect(await storefrontKey(c, { memberships: { t1: "owner" } } as any, "t1")).toEqual({ tenant_id: "t1", handle: "t1", publishable_key: "pk_test_x" })
  })
  it("refuses other roles and vendor seats", async () => {
    await expect(storefrontKey(c, { memberships: { t1: "manager" } } as any, "t1")).rejects.toThrow()
    await expect(storefrontKey(c, { memberships: { t1: "owner" }, vendorScopes: { t1: "v1" } } as any, "t1")).rejects.toThrow(/vendor seats/)
  })
})
