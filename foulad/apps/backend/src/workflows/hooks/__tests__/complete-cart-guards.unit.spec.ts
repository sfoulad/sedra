/**
 * Wiring of the checkout authentication policy into cart completion (ADR 0016). The validate hook is the only
 * check on completions without a shopper request: payment webhooks (processPaymentWorkflow →
 * completeCartAfterPaymentStep → completeCartWorkflow) and server-side completions.
 * The handler under test is the one registered on completeCartWorkflow.hooks.validate, not a copy.
 */
const registered: any[] = []
jest.mock("@medusajs/medusa/core-flows", () => ({ completeCartWorkflow: { hooks: { validate: (fn: any) => registered.push(fn) } } }))
const mayComplete = jest.fn(async (..._a: any[]) => undefined)
jest.mock("../../../lib/foulad/address/checkout-guard", () => ({ assertCartMayComplete: (...a: any[]) => mayComplete(...a) }))
// The confirmation re-check (checkout-confirmation.ts) has its own tests; here the hook only has to call it.
const stillConfirmed = jest.fn(async (..._a: any[]) => undefined)
jest.mock("../../../lib/foulad/checkout-confirmation", () => ({ assertStillConfirmed: (...a: any[]) => stillConfirmed(...a) }))
const providers = jest.fn()
const proven = jest.fn(async (..._a: any[]) => true)
jest.mock("../../../lib/foulad/customer-auth", () => ({ customerHasVerifiedContact: (...a: any[]) => proven(...a) }))
jest.mock("../../../lib/foulad/customer-auth-status", () => ({ offeredSignInMethods: () => providers(), customerAuthStatus: () => ({ phone: { status: "off" } }) }))
// A QA identity (Firebase test number, QA sign-in) is confined to test businesses (qa-customer.ts has its own tests).
const qaCheckout = jest.fn(async (..._a: any[]) => undefined)
jest.mock("../../../lib/foulad/qa-customer", () => ({ assertQaCheckoutAllowed: (...a: any[]) => qaCheckout(...a) }))
const tenantsOfCart = jest.fn()
jest.mock("../../../lib/foulad/scope", () => ({ TenantScope: {} }))
const deliveryOptions = jest.fn(async (..._a: any[]) => undefined)
jest.mock("../../../lib/foulad/delivery-option-guard", () => {
  const actual = jest.requireActual("../../../lib/foulad/delivery-option-guard")
  return { ...actual, assertDeliveryOptionsUsable: (...a: any[]) => deliveryOptions(...a) }
})
// completedCartHasOrder is the real definition (order link) against the fake query graph; the cart here has no completed_at, so only the link is read.
jest.mock("../../../lib/foulad/onboarding/commercial-gate", () => ({
  tenantsOfCart: (...a: any[]) => tenantsOfCart(...a),
  completedCartHasOrder: async (c: any, id: string) => {
    const { data } = await c.resolve("query").graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: id } })
    return !!(data as any[])[0]?.order_id
  },
}))

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { DEVICE_MODULE } from "../../../modules/device"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
// Legacy (opt-out) path: sign-in-first is the code default now (owner 2026-12-05), so these tests pin SEDRA_CUSTOMER_AUTH_V2=0.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

const LIVE = { email: true, apple: false, google: false, phone: false }
const NONE = { email: false, apple: false, google: false, phone: false }
const SETTINGS: Record<string, any> = { shop: {}, qashop: { test_business: true }, strict: { checkout: { guest_checkout: false } }, legacy_guest: { checkout: { guest_checkout: true } }, qashop_guest: { test_business: true, checkout: { guest_checkout: true } } }

const auditLogs: any[] = []
const warnings: string[] = []
function container(cart: any, opts: { vends?: any[]; order?: string } = {}) {
  return {
    resolve: (k: string) => {
      if (k === AGENT_GOVERNANCE_MODULE) return { createAuditLogs: async (row: any) => auditLogs.push(row) }
      if (k === ContainerRegistrationKeys.LOGGER) return { warn: (m: string) => warnings.push(m) }
      if (k === TENANT_MODULE) return { retrieveTenant: async (id: string) => ({ id, handle: id, name: id, settings: SETTINGS[id] }) }
      if (k === DEVICE_MODULE) return { listVendTransactions: async (f: any) => (opts.vends ?? []).filter((v) => v.cart_id === f.cart_id) }
      if (k === ContainerRegistrationKeys.QUERY) {
        return {
          graph: async (q: any) => {
            if (q.entity === "order_cart") return { data: opts.order ? [{ order_id: opts.order }] : [] }
            return { data: cart ? [cart] : [] }
          },
        }
      }
      throw new Error(`unexpected ${k}`)
    },
  }
}
// What completeCartAfterPaymentStep passes: input { id } and the cart graph, no auth context at all.
const webhookCompletion = (c: any, cart: any) => registered[0]({ input: { id: cart?.id ?? "cart_1" }, cart }, { container: c, idempotencyKey: "validate-step-key" })

beforeAll(() => {
  require("../complete-cart-guards")
})

beforeEach(() => {
  mayComplete.mockReset().mockResolvedValue(undefined)
  tenantsOfCart.mockReset()
  qaCheckout.mockReset().mockResolvedValue(undefined)
  deliveryOptions.mockReset().mockResolvedValue(undefined)
  providers.mockReturnValue(LIVE)
})

beforeEach(() => { proven.mockReset(); proven.mockResolvedValue(true) })

describe("completeCartWorkflow validate hook (webhook-driven and server-side completion)", () => {
  it("is registered exactly once", () => {
    expect(registered).toHaveLength(1)
  })
  it("new business on the default: a guest cart completes", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    const cart = { id: "cart_1", customer_id: "cus_guest", customer: { has_account: false } }
    await expect(webhookCompletion(container(cart), cart)).resolves.toBeUndefined()
  })
  it("existing explicit guest choice still completes as a guest", async () => {
    tenantsOfCart.mockResolvedValue(["legacy_guest"])
    const cart = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(cart), cart)).resolves.toBeUndefined()
  })
  it("explicit require: a guest cart is refused at webhook completion", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    const cart = { id: "cart_1", customer_id: "cus_guest", customer: { has_account: false } }
    await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/Reason: sign_in_required$/) })
  })
  it("explicit require: a registered owner's cart completes", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    const cart = { id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }
    await expect(webhookCompletion(container(cart), cart)).resolves.toBeUndefined()
  })
  it("owner decision: a registered owner without a proven email is refused at webhook completion (contact_unverified)", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    proven.mockResolvedValueOnce(false)
    const cart = { id: "cart_1", customer_id: "cus_1", customer: { has_account: true, email: "a@x.com" } }
    await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/Reason: contact_unverified$/) })
  })
  it("require + no sign-in method live: a guest cart is refused with sign_in_unavailable (never allowed)", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    providers.mockReturnValue(NONE)
    const cart = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/Reason: sign_in_unavailable$/) })
  })
  it("marketplace with one vendor requiring sign-in: the whole cart requires it", async () => {
    tenantsOfCart.mockResolvedValue(["shop", "legacy_guest", "strict"])
    const cart = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed" })
  })
  it("vending exemption: only a vend transaction for this exact cart; cart metadata never claims it", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    const cart = { id: "cart_1", customer_id: null, metadata: { channel: "vending", foulad_device_id: "dev_1", sedra_vend: true } }
    await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed" })
    await expect(webhookCompletion(container(cart, { vends: [{ id: "v2", cart_id: "cart_other" }] }), cart)).rejects.toMatchObject({ type: "not_allowed" })
    await expect(webhookCompletion(container(cart, { vends: [{ id: "v1", cart_id: "cart_1" }] }), cart)).resolves.toBeUndefined()
  })
  it("a cart that already has its order is not re-checked (webhook redelivery after a policy switch returns the order)", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    const cart = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(cart, { order: "order_1" }), cart)).resolves.toBeUndefined()
    expect(tenantsOfCart).not.toHaveBeenCalled()
    // completed_at alone does not skip the check: only the order link does.
    await expect(webhookCompletion(container({ ...cart, completed_at: new Date() }), { ...cart, completed_at: new Date() })).rejects.toMatchObject({ type: "not_allowed" })
  })
  it("a cart whose delivery option is no longer usable is refused at webhook completion", async () => {
    const { deliveryOptionError } = jest.requireActual("../../../lib/foulad/delivery-option-guard")
    tenantsOfCart.mockResolvedValue(["shop"])
    deliveryOptions.mockRejectedValue(deliveryOptionError("disabled", "so_1", { cart_id: "cart_1", tenant_ids: ["shop"] }))
    auditLogs.length = 0
    warnings.length = 0
    const cart = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/no longer available.*Reason: delivery_option_unavailable$/) })
    expect(deliveryOptions).toHaveBeenCalledWith(expect.anything(), "cart_1")
    // Support can explain the automatic refund: audit row + warning with cart, cause, option and business.
    expect(auditLogs).toEqual([expect.objectContaining({ tenant_id: "shop", capability: "checkout.complete.delivery_option_refused", status: "denied", input_redacted: expect.objectContaining({ cart_id: "cart_1", cause: "disabled", option_id: "so_1" }) })])
    expect(warnings.join("\n")).toMatch(/delivery_option_unavailable cart=cart_1 cause=disabled option=so_1 tenant=shop/)
  })
  it("a replay for a cart that already has its order skips the store-online and commercial checks (suspended or locked business gets the existing order); a cart without an order is still checked", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    mayComplete.mockRejectedValue(new Error("business_suspended"))
    const cart = { id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }
    await expect(webhookCompletion(container(cart, { order: "order_1" }), cart)).resolves.toBeUndefined()
    expect(mayComplete).not.toHaveBeenCalled()
    await expect(webhookCompletion(container(cart), cart)).rejects.toThrow("business_suspended")
    expect(mayComplete).toHaveBeenCalledTimes(1)
  })
  it("the delivery option is not re-checked once the cart has its order", async () => {
    const cart = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(cart, { order: "order_1" }), cart)).resolves.toBeUndefined()
    expect(deliveryOptions).not.toHaveBeenCalled()
  })
})

// Customer authentication v2 (D15, ADR 0019): the same hook with SEDRA_CUSTOMER_AUTH_V2=1: sign-in is the default, guest checkout is prohibited (owner 2026-12-04), a stored guest_checkout=true is ignored.
describe("completeCartWorkflow validate hook with customer authentication v2", () => {
  const PHONE = { email: false, apple: false, google: false, phone: true }
  beforeEach(() => { process.env.SEDRA_CUSTOMER_AUTH_V2 = "1"; providers.mockReturnValue(PHONE) })
  afterEach(() => { process.env.SEDRA_CUSTOMER_AUTH_V2 = "0" })
  it("a guest cart is refused by webhook completion on a default business (no setting) and on one that set guest_checkout=false", async () => {
    for (const t of ["shop", "strict"]) {
      tenantsOfCart.mockResolvedValue([t])
      const cart = { id: "cart_1", customer_id: null }
      await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/Reason: sign_in_required$/) })
    }
  })
  it("a stored guest_checkout=true is ignored under v2 (owner 2026-12-04): the guest cart is refused, also with no sign-in method live", async () => {
    tenantsOfCart.mockResolvedValue(["legacy_guest"])
    const cart = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/Reason: sign_in_required$/) })
    providers.mockReturnValue(NONE)
    await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/Reason: sign_in_unavailable$/) })
  })
  it("a marketplace cart requires sign-in whatever any of its businesses stored", async () => {
    tenantsOfCart.mockResolvedValue(["legacy_guest", "shop"])
    const guest = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(guest), guest)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/Reason: sign_in_required$/) })
    const owned = { id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }
    await expect(webhookCompletion(container(owned), owned)).resolves.toBeUndefined()
    tenantsOfCart.mockResolvedValue(["legacy_guest", "legacy_guest"])
    await expect(webhookCompletion(container(guest), guest)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/Reason: sign_in_required$/) })
  })
  it("a guest record with the same email (has_account=false) is refused too", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    const cart = { id: "cart_1", customer_id: "cus_guest", customer: { has_account: false } }
    await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed" })
  })
  it("no sign-in method live: refused with sign_in_unavailable (fails closed, no guest fallback)", async () => {
    providers.mockReturnValue(NONE)
    tenantsOfCart.mockResolvedValue(["shop"])
    const cart = { id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }
    // The owner is a registered customer with a verified contact, so the cart-level rule still holds for them; a guest never completes.
    await expect(webhookCompletion(container(cart), cart)).resolves.toBeUndefined()
    const guest = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(guest), guest)).rejects.toMatchObject({ message: expect.stringMatching(/Reason: sign_in_unavailable$/) })
  })
  it("a cart that belongs to no business is not a loophole", async () => {
    tenantsOfCart.mockResolvedValue([])
    const cart = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(cart), cart)).rejects.toMatchObject({ type: "not_allowed" })
  })
  it("a registered owner with a verified contact, and a device vending cart, still complete", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    const owned = { id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }
    await expect(webhookCompletion(container(owned), owned)).resolves.toBeUndefined()
    expect(stillConfirmed).toHaveBeenCalledWith(expect.anything(), "cart_1", "validate-step-key") // revalidated right before the order, under the completion's cart lock
    stillConfirmed.mockClear()
    const vend = { id: "cart_1", customer_id: null }
    await expect(webhookCompletion(container(vend, { vends: [{ id: "v1", cart_id: "cart_1" }] }), vend)).resolves.toBeUndefined()
  })
})

describe('completeCartWorkflow validate hook with customer authentication v2 in "qa" mode', () => {
  beforeEach(() => { process.env.SEDRA_CUSTOMER_AUTH_V2 = "qa"; providers.mockReturnValue(NONE) })
  afterEach(() => { process.env.SEDRA_CUSTOMER_AUTH_V2 = "0" })
  it("a real business's guest cart completes exactly as with the switch off (flag off keeps today's behaviour, ADR 0016 rollback); a test business's guest cart is refused even if it stored guest_checkout=true", async () => {
    const guest = { id: "cart_1", customer_id: null }
    for (const t of ["shop", "legacy_guest"]) { tenantsOfCart.mockResolvedValue([t]); await expect(webhookCompletion(container(guest), guest)).resolves.toBeUndefined() }
    expect(stillConfirmed).not.toHaveBeenCalled()
    for (const t of ["qashop", "qashop_guest"]) {
      tenantsOfCart.mockResolvedValue([t])
      await expect(webhookCompletion(container(guest), guest)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/Reason: sign_in_(unavailable|required)$/) })
    }
  })
  it("a mixed cart (test and real) is not D15, and a cart of no business is as before", async () => {
    const guest = { id: "cart_1", customer_id: null }
    tenantsOfCart.mockResolvedValue(["qashop", "shop"]); await expect(webhookCompletion(container(guest), guest)).resolves.toBeUndefined()
    tenantsOfCart.mockResolvedValue([]); await expect(webhookCompletion(container(guest), guest)).resolves.toBeUndefined()
  })
  it("a test cart is revalidated right before the order; a real cart is not", async () => {
    const owned = { id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }
    tenantsOfCart.mockResolvedValue(["shop"]); await webhookCompletion(container(owned), owned); expect(stillConfirmed).not.toHaveBeenCalled()
    tenantsOfCart.mockResolvedValue(["qashop"]); await webhookCompletion(container(owned), owned); expect(stillConfirmed).toHaveBeenCalledWith(expect.anything(), "cart_1", "validate-step-key")
  })
  it.each(["1", "qa", undefined])("a QA identity's cart is refused when the QA guard refuses it (switch %s)", async (mode) => {
    if (mode === undefined) delete process.env.SEDRA_CUSTOMER_AUTH_V2; else process.env.SEDRA_CUSTOMER_AUTH_V2 = mode
    providers.mockReturnValue({ email: true, apple: true, google: true, phone: true })
    tenantsOfCart.mockResolvedValue(["shop"])
    qaCheckout.mockRejectedValue(Object.assign(new Error("Test accounts can only buy or book at test businesses"), { details: { reason: "qa_identity_test_businesses_only" } }))
    const owned = { id: "cart_1", customer_id: "cus_qa", customer: { has_account: true } }
    await expect(webhookCompletion(container(owned), owned)).rejects.toMatchObject({ type: "not_allowed", message: expect.stringMatching(/qa_identity_test_businesses_only/) })
  })
})
