jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: jest.fn(async (_c: any, sc: string) => ({ sc_new: "ten_new", sc_qa: "ten_qa", sc_market: "ten_market" } as any)[sc] ?? null) } }))
// The commercial lock and delivery address have their own specs; here only the publication rule (N5) is under test.
jest.mock("../onboarding/commercial-gate", () => ({
  assertCartCommercial: async () => undefined, assertCartSandboxAllowed: async () => undefined, cartPaidBeforeLock: async () => false, isSandboxTestCart: async () => false,
}))
jest.mock("../address/delivery", () => ({ deliveryAddressCheck: async () => ({ ok: true }) }))

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { assertCartMayComplete } from "../address/checkout-guard"
import { WEBSITE_MODULE } from "../../../modules/website"
import { DEVICE_MODULE } from "../../../modules/device"
import { TENANT_MODULE } from "../../../modules/tenant"

/**
 * Evidence for owner condition (PR 365): every channel that completes a Store API cart. completeCartWorkflow's validate hook
 * calls assertCartMayComplete for ALL of them (shopper route, payment webhook completeCartAfterPaymentStep, server-side
 * completion), so this is the one place a never-published storefront is refused, whatever the entry point.
 */
const cart = (id: string, sc: string, status?: string, provider = "pp_tap_sedra") => ({ id, sales_channel_id: sc, completed_at: null, payment_collection: status ? { payment_sessions: [{ status, provider_id: provider }] } : null })
const carts: Record<string, any> = {
  c_public: cart("c_public", "sc_new"),                       // public storefront, never published
  c_webhook: cart("c_webhook", "sc_new", "pending"),          // payment webhook completing an unpaid-authorized cart
  c_paid: cart("c_paid", "sc_new", "captured"),               // paid before: completes, never a charge without an order
  c_vend: cart("c_vend", "sc_new"),                           // vending machine sale (device channel)
  c_qa: cart("c_qa", "sc_qa"),                                // qa- test business, unpublished
  c_market: cart("c_market", "sc_market"),                    // approved marketplace cart, judged by the marketplace storefront
}
const container = {
  resolve: (k: string) => ({
    [WEBSITE_MODULE]: { listWebsites: async (f: any) => (f.tenant_id === "ten_market" ? [{ id: "s", published_version: 1, unpublished_at: null }] : []) },
    [TENANT_MODULE]: { retrieveTenant: async (id: string) => ({ ten_new: { id, handle: "shop" }, ten_qa: { id, handle: "qa-shop" } } as any)[id] },
    [DEVICE_MODULE]: { listVendTransactions: async (f: any) => (f.cart_id === "c_vend" ? [{ id: "v" }] : []) },
    [ContainerRegistrationKeys.QUERY]: { graph: async ({ filters }: any) => ({ data: carts[filters.id] ? [carts[filters.id]] : [] }) },
  } as any)[k],
}

describe("never-published storefront at cart completion (all channels pass the validate hook guard)", () => {
  it("refuses the public storefront and a payment-webhook completion of an unpaid cart, with the generic locked-business text", async () => {
    for (const id of ["c_public", "c_webhook"]) {
      const e: any = await assertCartMayComplete(container, id).catch((x) => x)
      expect(e.message).toBe("This business is not accepting orders, payments or reservations yet.")
      expect(e.message).not.toMatch(/publish|website/i)
    }
  })
  it("exempts a cart already paid, a vending machine sale, a test business and a marketplace cart", async () => {
    for (const id of ["c_paid", "c_vend", "c_qa", "c_market"]) await expect(assertCartMayComplete(container, id)).resolves.toBeUndefined()
  })
  it("negative control: the same public cart completes once its tenant has a published version", async () => {
    const live = { resolve: (k: string) => (k === WEBSITE_MODULE ? { listWebsites: async () => [{ id: "s", published_version: 2, unpublished_at: null }] } : container.resolve(k)) }
    await expect(assertCartMayComplete(live, "c_public")).resolves.toBeUndefined()
  })
})
