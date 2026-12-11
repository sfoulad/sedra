jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: async () => [] }))
import { conversionRefusal } from "../demo-purge"

describe("destructive demo conversion guard", () => {
  it("allows a demo business without a ledger", () => {
    expect(conversionRefusal({ settings: {} }, null)).toBeNull()
    expect(conversionRefusal({ settings: { demo_data: true } }, null)).toBeNull()
  })
  it("refuses a business that is already a real merchant", () => {
    expect(conversionRefusal({ settings: { demo_data: false } }, null)).toBe("already_a_merchant")
  })
  it("refuses a business that has an accounting ledger", () => {
    expect(conversionRefusal({ settings: {} }, { erp_business_id: "sb1" })).toBe("has_accounting_ledger")
  })
})
