jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { hasRole } from "../authz"
import { getCapability } from "../registry"
import { listSkills, specialistActor } from "../workforce"

describe("specialist role is decided per call", () => {
  const roleFor = (skill: any, capability?: string) => specialistActor("ten_1", skill, capability).memberships.ten_1

  it("is manager only for a read that requires it; a manager read never raises the skill's other calls", () => {
    let raisedSkills = 0
    for (const s of listSkills()) {
      expect(roleFor(s)).toBe("operator")
      for (const n of s.capabilities) {
        const cap = getCapability(n)!
        const needsManager = cap.action === "read" && ["manager", "owner"].includes(cap.minRole)
        expect([s.key, n, roleFor(s, n)]).toEqual([s.key, n, needsManager ? "manager" : "operator"])
        // Every declared call, writes included, is still permitted with the role it gets.
        expect([s.key, n, hasRole(specialistActor("ten_1", s, n), "ten_1", cap.minRole)]).toEqual([s.key, n, true])
      }
      if (s.capabilities.some((n) => roleFor(s, n) === "manager") && s.capabilities.some((n) => getCapability(n)!.action !== "read" && roleFor(s, n) === "operator")) raisedSkills++
    }
    expect(raisedSkills).toBeGreaterThan(0)
  })
})
