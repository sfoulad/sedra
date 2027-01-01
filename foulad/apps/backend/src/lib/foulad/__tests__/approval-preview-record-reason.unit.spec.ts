jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => ["sc_1"] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(async () => undefined), vendorOrderShares: jest.fn(async () => null), vendorProductIds: jest.fn() }))
jest.mock("../booking/engine", () => ({ ...jest.requireActual("../booking/engine"), cancellationTerms: () => ({ refund: "full" }) }))
jest.mock("../customer-requests", () => ({
  ...jest.requireActual("../customer-requests"),
  ordersWithRequests: async () => [{ order: { id: "order_12345678", display_id: 7, status: "pending" }, requests: [{ id: "creq_ab12cd", kind: "cancel", status: "open" }] }],
}))
jest.mock("../campaigns", () => ({ ...jest.requireActual("../campaigns"), campaignOf: async () => ({ id: "cmp_12345678", title: "Spring", state: "scheduled" }) }))
import "../capabilities"
import { getCapability } from "../registry"
import { BOOKING_MODULE } from "../../../modules/booking"
import { MARKETPLACE_MODULE } from "../../../modules/marketplace"
import { TENANT_MODULE } from "../../../modules/tenant"

/**
 * What a person sees when deciding a proposal includes the reason kept with the record, so the approval card shows both the
 * request reason and the record reason.
 */
const REASON = "Reason kept with the record"
const ULID = "01HZX3N5Q8R2T4V6W8Y0A2C4E6"
const container = {
  resolve: (k: string) =>
    k === BOOKING_MODULE ? { listBookings: async () => [{ id: `bkg_${ULID}`, reference: "BK-1", starts_at: new Date(), status: "confirmed" }] }
    : k === MARKETPLACE_MODULE ? { listVendors: async () => [{ id: "ven_1", name: "Vendor One", status: "active" }] }
    : k === TENANT_MODULE ? { retrieveTenant: async () => ({ id: "ten_a", mode: "marketplace" }) }
    : undefined,
} as any
const ctx = { container, tenantId: "ten_a", vendorId: null, actor: { type: "api_client", id: "apic_1" } } as any
const previewOf = (name: string, input: unknown) => (getCapability(name) as any).preview(ctx, input)

describe("approval previews show the record's reason", () => {
  it("bookings.cancel_request", async () => {
    expect((await previewOf("bookings.cancel_request", { id: `bkg_${ULID}`, reason: REASON })).reason).toBe(REASON)
  })

  it("orders.customer_requests.decide", async () => {
    expect((await previewOf("orders.customer_requests.decide", { order_id: "order_12345678", request_id: "creq_ab12cd", decision: "decline", reason: REASON })).reason).toBe(REASON)
  })

  it("campaigns.cancel", async () => {
    expect((await previewOf("campaigns.cancel", { id: "cmp_12345678", reason: REASON })).reason).toBe(REASON)
  })

  it("marketplace.vendors.set_status has a preview with the vendor, the change and the reason", async () => {
    expect(await previewOf("marketplace.vendors.set_status", { vendor_id: "ven_1", status: "suspended", reason: REASON })).toEqual({ vendor_id: "ven_1", name: "Vendor One", from: "active", to: "suspended", reason: REASON })
    expect(await previewOf("marketplace.vendors.set_status", { vendor_id: "ven_1", status: "active" })).not.toHaveProperty("reason")
  })
})
