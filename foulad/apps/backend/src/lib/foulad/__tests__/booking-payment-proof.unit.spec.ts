import { Modules } from "@medusajs/framework/utils"
import { BOOKING_MODULE } from "../../../modules/booking"
import { confirmHold } from "../booking/engine"

describe("booking deposit: a promise to pay is never proof of payment", () => {
  it.each(["pp_offline_sedra", "pp_system_default"])("%s does not confirm or capture a deposit", async (provider_id) => {
    const authorize = jest.fn().mockResolvedValue({ id: "pay_1" }), capture = jest.fn()
    const booking = { id: "bkg_1", tenant_id: "ten_1", customer_id: "cus_1", status: "hold", payment_mode: "deposit", deposit_amount: 5, currency_code: "bhd", payment_collection_id: "pc_1", policy_snapshot: {}, hold_expires_at: null, metadata: {} }
    const c = { tenantId: "ten_1", container: { resolve: (k: string) => {
      if (k === BOOKING_MODULE) return { listBookings: async () => [booking] }
      if (k === Modules.PAYMENT) return { listPaymentCollections: async () => [{ payment_sessions: [{ id: "ps_1", provider_id }] }], authorizePaymentSession: authorize, capturePayment: capture }
      // The customer block lookup finds nothing for this customer.
      return { graph: async () => ({ data: [] }), listCustomers: async () => [], listTenantCustomers: async () => [], raw: async () => ({ rows: [] }), retrieveTenant: async () => ({ settings: {} }) }
    } } }
    await expect(confirmHold(c as any, "bkg_1", "guest", { acceptPolicy: true })).rejects.toMatchObject({ details: { reason: "payment_required" } })
    expect(authorize).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
  })
})
