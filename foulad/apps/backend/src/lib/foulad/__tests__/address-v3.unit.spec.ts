/** Address v2 re-review: address book serializer, people's view of orders.get, payment-session delivery guard. */
const check = jest.fn()
jest.mock("../address/delivery", () => ({ deliveryAddressCheck: (...a: any[]) => check(...a) }))
jest.mock("../onboarding/commercial-gate", () => ({ assertCartCommercial: jest.fn(), assertCartSandboxAllowed: jest.fn(async () => undefined), isSandboxTestCart: jest.fn(async () => false), cartOfPaymentCollection: jest.fn(async () => "cart_1"), tenantsOfCart: jest.fn(async () => []) }))
jest.mock("@medusajs/medusa/core-flows", () => ({
  createOrderFulfillmentWorkflow: jest.fn(), refundPaymentWorkflow: jest.fn(), updateCartWorkflow: jest.fn(),
  getOrdersListWorkflow: () => ({ run: async () => ({ result: [order] }) }),
}))
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => ["sc_1"] }, assertScopedOrder: async () => undefined, vendorOrderShares: async () => null, vendorProductIds: async () => [] }))
jest.mock("../offline-payments", () => ({ OFFLINE_PROVIDER_ID: "pp_offline", balanceOf: async () => ({ records: [] }), balanceView: () => null, orderPaymentSummaries: async () => new Map(), recordsView: () => [], OFFLINE_METHODS: [], checkoutOfflineMethods: async () => [] }))
jest.mock("../order-queries", () => ({ orderMeta: async () => new Map(), findOrderIds: async () => ({ ids: [], count: 0 }), orderHistory: async () => [] }))
import { Modules } from "@medusajs/framework/utils"

const order = {
  id: "order_1", display_id: 7, status: "pending", currency_code: "bhd", email: "layla@example.com", items: [], shipping_methods: [], payment_collections: [], fulfillments: [],
  shipping_address: { first_name: "Layla", last_name: "QA", address_1: "Building 9, Road 2832, Block 322", address_2: "Flat 3", city: "Adliya", country_code: "bh", phone: "+97336000002", postal_code: "322" },
}

describe("address book serializer", () => {
  it("returns missing_for_delivery next to ready_for_delivery", async () => {
    const { listAddresses } = require("../account-center")
    const row = { id: "cuaddr_1", country_code: "bh", city: "Manama", metadata: { sedra_address_complete: false, sedra_address_missing: [{ field: "building", reason: "required" }] } }
    const c = { resolve: (k: string) => (k === Modules.CUSTOMER ? { listCustomerAddresses: async () => [row] } : {}) }
    const [a] = await listAddresses(c, "cus_1")
    expect(a).toMatchObject({ ready_for_delivery: false, missing_for_delivery: [{ field: "building", reason: "required" }] })
  })
})

describe("orders.get delivery address", () => {
  const run = async (actor: any) => {
    require("../capabilities/orders")
    const { getCapability } = require("../registry")
    return getCapability("orders.get").handler({ container: { resolve: () => ({}) }, tenantId: "ten_1", vendorId: null, actor } as any, { id: "order_1" })
  }
  it("people in the Sedra app keep the full address (contract unchanged)", async () => {
    const out = await run({ type: "user", id: "user_1", scopes: "*", memberships: { ten_1: "manager" }, platformAdmin: false })
    expect(out.ship_to).toEqual({ name: "Layla QA", company: null, address_1: "Building 9, Road 2832, Block 322", address_2: "Flat 3", city: "Adliya", province: null, postal_code: "322", country_code: "bh", phone: "+97336000002" })
  })
  it("AI connections get the redacted view with the same keys", async () => {
    const out = await run({ type: "api_client", id: "apic_1", scopes: ["orders:read"], memberships: { ten_1: "manager" }, platformAdmin: false })
    expect(out.ship_to).toEqual({ name: null, company: null, address_1: null, address_2: null, city: "Adliya", province: null, postal_code: null, country_code: "bh", phone: null, has_phone: true, redacted: true })
    expect(out.customer_email).toBeNull()
    expect(out.has_customer_email).toBe(true)
    expect(JSON.stringify(out)).not.toMatch(/Layla|0002|layla@|\*\*/)
  })
})

describe("payment-session delivery guard", () => {
  const guard = () => {
    const cfg = require("../../../api/middlewares").default
    const route = cfg.routes.find((r: any) => r.matcher === "/store/payment-collections/:id/payment-sessions")
    return route.middlewares.find((m: any) => m.name === "deliveryAddressGuard")
  }
  const call = async () => {
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
    const next = jest.fn()
    await guard()({ path: "/store/payment-collections/pc_1/payment-sessions", params: { id: "pc_1" }, scope: {} }, res, next)
    return { res, next }
  }
  it("refuses a payment session for an incomplete delivery address under enforce", async () => {
    check.mockResolvedValue({ ok: false, reason: "delivery_address_unsigned", enforcement: "enforce" })
    const { res, next } = await call()
    expect(check).toHaveBeenCalledWith({}, "cart_1")
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(400)
  })
  it("is a no-op under warn", async () => {
    check.mockResolvedValue({ ok: false, reason: "delivery_address_incomplete", enforcement: "warn" })
    const { res, next } = await call()
    expect(next).toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
  })
})
