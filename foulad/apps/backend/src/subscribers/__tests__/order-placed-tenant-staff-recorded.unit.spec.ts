/**
 * Guardian B1 (2026-12-04): a staff-recorded offline order carries no customer_id, so order-placed-tenant creates no business-customer
 * link; and the relationship backfill only looks at orders with a customer_id.
 */
const mockHas = jest.fn(), mockSc = jest.fn()
jest.mock("../../lib/foulad/scope", () => ({ TenantScope: { hasCustomer: (...a: any[]) => mockHas(...a), tenantOfSalesChannel: (...a: any[]) => mockSc(...a) } }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import orderPlacedTenant from "../order-placed-tenant"

const harness = (order: any) => {
  const create = jest.fn()
  const container = { resolve: (k: string) => {
    if (k === ContainerRegistrationKeys.QUERY) return { graph: async () => ({ data: [order] }) }
    if (k === ContainerRegistrationKeys.LINK) return { create }
    if (k === "logger") return { info: jest.fn() }
    throw new Error(k)
  } }
  return { container, create }
}
beforeEach(() => { mockHas.mockReset(); mockSc.mockReset(); mockSc.mockResolvedValue("t1"); mockHas.mockResolvedValue(false) })

describe("order-placed-tenant and staff-recorded orders", () => {
  it("an order with no customer_id (staff_recorded) creates no link, whatever contact it holds", async () => {
    const h = harness({ id: "o1", customer_id: null, sales_channel_id: "sc1", email: "sara@gmail.com" })
    await orderPlacedTenant({ event: { data: { id: "o1" } }, container: h.container } as any)
    expect(h.create).not.toHaveBeenCalled()
    expect(mockHas).not.toHaveBeenCalled()
  })
  it("an order that does carry a customer_id (a customer of the business, or an online order) still links as before", async () => {
    const h = harness({ id: "o2", customer_id: "cus_1", sales_channel_id: "sc1" })
    await orderPlacedTenant({ event: { data: { id: "o2" } }, container: h.container } as any)
    expect(h.create).toHaveBeenCalledTimes(1)
  })
})
