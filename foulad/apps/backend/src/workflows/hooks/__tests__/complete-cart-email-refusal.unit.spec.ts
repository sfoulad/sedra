/** A completion refused over a phone session's older account email (also at a payment webhook) is logged and audited. */
jest.mock("../../../lib/foulad/tax-point-guard", () => ({ assertTaxPointCurrent: async () => undefined }))
jest.mock("../../../lib/foulad/address/checkout-guard", () => ({ assertCartMayComplete: async () => undefined }))
jest.mock("../../../lib/foulad/checkout-policy", () => ({ cartSignInCheck: async () => ({ ok: true }), signInRefusalMessage: () => "" }))
jest.mock("../../../lib/foulad/delivery-option-guard", () => ({ assertDeliveryOptionsUsable: async () => undefined, isDeliveryOptionRefusal: () => false }))
const mockAllowed = { value: false }
jest.mock("../../../lib/foulad/phone-checkout-email", () => ({
  assertCartEmailAllowed: async () => { if (!mockAllowed.value) throw new Error("Enter the email address for this order. Reason: checkout_email_required") },
}))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { validateCartCompletion } from "../complete-cart-guards"
// Legacy (opt-out) path: sign-in-first is the code default now (owner 2026-12-05), so these tests pin SEDRA_CUSTOMER_AUTH_V2=0.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

function container() {
  const audits: any[] = []
  const warn = jest.fn()
  const c = { resolve: (k: string) => ({
    [ContainerRegistrationKeys.QUERY]: { graph: async () => ({ data: [] }) },
    [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (r: any) => { audits.push(r) } },
    [ContainerRegistrationKeys.LOGGER]: { warn },
  } as any)[k] }
  return { c, audits, warn }
}

describe("completion refused over the account's older email", () => {
  it("is refused, logged and audited (support can explain a webhook refund)", async () => {
    mockAllowed.value = false
    const { c, audits, warn } = container()
    await expect(validateCartCompletion({ input: { id: "cart_1" }, cart: { id: "cart_1" } }, { container: c })).rejects.toThrow(/checkout_email_required/)
    expect(warn.mock.calls[0][0]).toMatch(/Reason: checkout_email_required cart=cart_1/)
    expect(audits).toEqual([expect.objectContaining({ capability: "checkout.complete.email_refused", status: "denied", input_redacted: { cart_id: "cart_1", reason: "checkout_email_required" } })])
  })
  it("other completions write nothing", async () => {
    mockAllowed.value = true
    const { c, audits } = container()
    await expect(validateCartCompletion({ input: { id: "cart_1" }, cart: { id: "cart_1" } }, { container: c })).resolves.toBeUndefined()
    expect(audits).toEqual([])
  })
})
