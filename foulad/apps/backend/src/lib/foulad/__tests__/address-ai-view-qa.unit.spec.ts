/**
 * QA re-review of Address v2 (A4, defect demonstration, expected to FAIL until fixed).
 * orders.delivery_location.get now gives AI assistants a redacted, rounded view, but orders.get still returns the
 * full delivery name, the building/road/block line, the flat line and the UNMASKED phone to an AI connection with
 * "assistant" access (tenant role manager >= operator), contrary to the orders:read scope promise
 * ("customer contacts are masked") and to the redaction A4 added.
 */
jest.mock("@medusajs/medusa/core-flows", () => ({
  createOrderFulfillmentWorkflow: jest.fn(), refundPaymentWorkflow: jest.fn(),
  getOrdersListWorkflow: () => ({ run: async () => ({ result: [order] }) }),
}))
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => ["sc_1"] }, assertScopedOrder: async () => undefined, vendorOrderShares: async () => null, vendorProductIds: async () => [] }))
jest.mock("../offline-payments", () => ({ OFFLINE_PROVIDER_ID: "pp_offline", balanceOf: async () => ({ records: [] }), balanceView: () => null, orderPaymentSummaries: async () => new Map(), recordsView: () => [] }))
jest.mock("../order-queries", () => ({ orderMeta: async () => new Map(), findOrderIds: async () => ({ ids: [], count: 0 }), orderHistory: async () => [] }))

const order = {
  id: "order_1", display_id: 7, status: "pending", currency_code: "bhd", email: "layla@example.com", items: [], shipping_methods: [], payment_collections: [], fulfillments: [],
  shipping_address: { first_name: "Layla", last_name: "QA", address_1: "Building 9, Road 2832, Block 322", address_2: "Flat 3", city: "Adliya", country_code: "bh", phone: "+97336000002" },
}

describe("QA: AI view of an order's delivery address", () => {
  it("orders.get does not give an AI assistant the full delivery address or the unmasked phone", async () => {
    require("../capabilities/orders")
    const { getCapability } = require("../registry")
    const cap = getCapability("orders.get")
    const ai = { type: "api_client", id: "apic_1", scopes: ["orders:read"], memberships: { ten_1: "manager" }, platformAdmin: false }
    const out = await cap.handler({ container: { resolve: () => ({}) }, tenantId: "ten_1", vendorId: null, actor: ai } as any, { id: "order_1" })
    expect(out.ship_to?.phone ?? null).not.toBe("+97336000002")
    expect(out.ship_to?.address_1 ?? null).toBeNull()
    expect(out.ship_to?.name ?? null).toBeNull()
  })
})
