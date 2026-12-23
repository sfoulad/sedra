import crypto from "crypto"
import { asSedraWebhook } from "../payment-webhook-lock"

/**
 * Payment runtime (Medusa provider) behaviour that must hold for every gateway: refunds are idempotent, webhook
 * redeliveries are handled once, amount mismatches never complete and are recorded, and no credential reaches
 * payment session data (visible to the shopper) or audit events. Runtime glue is mocked; fictional credentials.
 */
const events: any[] = []
const payments: any[] = []
const TAP = { secret_key: "sk_test_FICTIONALKEY01" }
const ACCOUNT = { id: "mpa_1", tenant_id: "ten_1", provider: "tap", mode: "sandbox" }

// Sandbox gateway sessions run for a test business only (a real business is refused: gateway-sandbox-only.unit.spec.ts).
jest.mock("../root-container", () => ({ rootContainer: () => ({ resolve: () => ({ listPayments: async () => payments, retrieveTenant: async (id: string) => ({ id, handle: "qa-shop", settings: {} }) }) }) }))
jest.mock("../gateway-runtime", () => {
  const { sanitizeDetail } = jest.requireActual("../gateways")
  return {
    PUBLIC_API: () => "https://api.sedra.one",
    accountById: async () => ACCOUNT,
    enabledAccount: async () => ACCOUNT,
    credentialsOf: () => TAP,
    assertReturnUrl: async (_c: any, _t: any, u: string) => u,
    tenantOfSession: async () => "ten_1",
    tenantName: async () => "Fictional Shop",
    liveAllowed: () => false,
    lastReturn: async () => undefined,
    sessionOf: async (_c: any, id: string) => ({ id, data: sessionData }),
    sessionEvents: async (_c: any, _t: any, _a: any, sid: string, kinds: string[]) => events.filter((e) => e.detail.session_id === sid && kinds.includes(e.kind)),
    recordEvent: async (_c: any, _a: any, kind: string, detail: any) => { events.push({ kind, detail: sanitizeDetail(detail) }) },
    recordEventOnce: async (_c: any, _a: any, kind: string, detail: any, key: string) => {
      if (events.some((e) => e.kind === kind && e.detail.session_id === detail.session_id && e.detail.dedupe_key === key)) return false
      events.push({ kind, detail: sanitizeDetail({ ...detail, dedupe_key: key }) })
      return true
    },
  }
})

let sessionData: any = {}
let fetchCalls: Array<{ url: string; body: any }> = []
let charge: any = {}
beforeEach(() => {
  events.length = 0
  payments.length = 0
  fetchCalls = []
  delete process.env.TAP_API_URL
  charge = { id: "chg_R1", status: "CAPTURED", amount: 5, currency: "BHD", reference: { transaction: "payses_R1" }, transaction: { url: "https://checkout.tap.company/r1", created: "1700000000000" } }
  sessionData = { gateway: "tap", mode: "sandbox", tenant_id: "ten_1", account_id: "mpa_1", reference: "payses_R1", provider_ref: "chg_R1", amount: 5, currency_code: "bhd" }
  ;(global as any).fetch = async (url: string, init: any = {}) => {
    fetchCalls.push({ url, body: init.body ? JSON.parse(init.body) : null })
    const body = url.endsWith("/v2/refunds") ? { id: `re_${fetchCalls.length}`, status: "REFUNDED" } : charge
    return { status: 200, ok: true, text: async () => JSON.stringify(body) } as any
  }
})

const { TapSandboxProvider } = require("../../../modules/payment-gateways/service")
const provider = () => new (TapSandboxProvider as any)({}, {})
const sign = (b: any) => crypto.createHmac("sha256", TAP.secret_key).update(require("../gateways/tap").tapHashString(b)).digest("hex")

describe("payment session data", () => {
  it("never carries credentials (the shopper can read it)", async () => {
    const out = await provider().initiatePayment({ amount: 5, currency_code: "bhd", data: { return_url: "https://shop.sedra.one/done" }, context: { idempotency_key: "payses_R1" } })
    expect(out.data).toMatchObject({ gateway: "tap", provider_ref: "chg_R1", redirect_url: "https://checkout.tap.company/r1" })
    expect(JSON.stringify(out)).not.toContain(TAP.secret_key)
    expect(JSON.stringify(events)).not.toContain(TAP.secret_key)
    expect(events.map((e) => e.kind)).toEqual(["checkout_created"])
  })
})

describe("BENEFIT checkout gates (sandbox open, live closed)", () => {
  it("live is refused before any provider call", async () => {
    const { BenefitProvider } = require("../../../modules/payment-gateways/service")
    await expect(new (BenefitProvider as any)({}, {}).initiatePayment({ amount: 1, currency_code: "bhd", data: { return_url: "https://shop.sedra.one/done" }, context: { idempotency_key: "payses_B1" } })).rejects.toThrow(/benefit_live_not_approved/)
    expect(fetchCalls).toHaveLength(0)
    expect(events).toHaveLength(0)
  })
  it("storefronts are offered BENEFIT sandbox, never BENEFIT live", async () => {
    const { storefrontProviders } = jest.requireActual("../merchant-payments")
    const accounts = [{ provider: "benefit", mode: "sandbox", display_name: null }, { provider: "benefit", mode: "live", display_name: null }, { provider: "tap", mode: "sandbox", display_name: null }]
    const c = { resolve: () => ({ listMerchantPaymentAccounts: async () => accounts, listTenants: async () => [] }) }
    const ids = (await storefrontProviders(c, "ten_1")).map((x: any) => x.id)
    expect(ids).toEqual(["pp_sedra_sandbox", "pp_benefit-sandbox_sedra", "pp_tap-sandbox_sedra"])
  })
})

describe("server-side confirmation", () => {
  it("records each status check once per outcome", async () => {
    const p = provider()
    expect((await p.authorizePayment({ data: sessionData })).status).toBe("captured")
    await p.authorizePayment({ data: sessionData })
    expect(events.filter((e) => e.kind === "payment_checked")).toHaveLength(1)
  })
  it("a captured charge with another amount never completes and is recorded for review", async () => {
    charge.amount = 0.5
    const r = await provider().authorizePayment({ data: sessionData })
    expect(r.status).toBe("error")
    expect(r.data.raw_status).toBe("AMOUNT_MISMATCH")
    expect(events.find((e) => e.kind === "amount_mismatch")?.detail).toMatchObject({ expected: { amount: 5, currency: "bhd" }, provider: { amount: 0.5 } })
  })
  it("fails closed without a finite positive matching amount and currency (B2)", async () => {
    for (const patch of [{ amount: undefined }, { amount: 0 }, { amount: "abc" }, { amount: -5 }, { currency: undefined }, { currency: "USD" }]) {
      charge = { ...charge, amount: 5, currency: "BHD", ...patch }
      const r = await provider().authorizePayment({ data: sessionData })
      expect([JSON.stringify(patch), r.status]).toEqual([JSON.stringify(patch), "error"])
    }
  })
  it("the amount actually captured must equal the session amount (R1)", async () => {
    // Tap reports captured = charge amount; a refunded-down charge still shows the full capture and passes.
    charge = { ...charge, refunds: { amount: 5 } }
    expect((await provider().authorizePayment({ data: sessionData })).status).toBe("captured")
  })
  it("a confirmed capture is final: a later failure report does not downgrade it (B3)", async () => {
    const p = provider()
    const first = await p.authorizePayment({ data: sessionData })
    expect(first.status).toBe("captured")
    charge.status = "DECLINED"
    const later = await p.getPaymentStatus({ data: first.data })
    expect(later.status).toBe("captured")
    expect(events.some((e) => e.kind === "status_regression_ignored")).toBe(true)
  })
})

describe("refunds", () => {
  it("a retried refund reuses the same provider reference; a recorded one is not sent again", async () => {
    const p = provider()
    const first = await p.refundPayment({ data: sessionData, amount: 2, context: { idempotency_key: "ref_1" } })
    const again = await p.refundPayment({ data: sessionData, amount: 2, context: { idempotency_key: "ref_1" } })
    const refundCalls = fetchCalls.filter((c) => c.url.endsWith("/v2/refunds"))
    expect(refundCalls).toHaveLength(2)
    expect(refundCalls[0].body.reference.idempotent).toBe(refundCalls[1].body.reference.idempotent)
    expect(first.data.refunds[0].key).toBe(refundCalls[0].body.reference.idempotent)
    // Medusa resumes with the payment data it saved: the refund is already there.
    await p.refundPayment({ data: first.data, amount: 2, context: { idempotency_key: "ref_1" } })
    expect(fetchCalls.filter((c) => c.url.endsWith("/v2/refunds"))).toHaveLength(2)
    expect(again.data.refunds).toHaveLength(1)
    const other = await p.refundPayment({ data: first.data, amount: 1, context: { idempotency_key: "ref_2" } })
    expect(other.data.refunds).toHaveLength(2)
    expect(events.filter((e) => e.kind === "refund_requested").every((e) => e.detail.refund_key && !JSON.stringify(e).includes(TAP.secret_key))).toBe(true)
  })
  it("a refund the provider refuses is recorded without credentials", async () => {
    ;(global as any).fetch = async () => ({ status: 400, ok: false, text: async () => JSON.stringify({ errors: [{ description: `bad key ${TAP.secret_key}` }] }) })
    await expect(provider().refundPayment({ data: sessionData, amount: 1, context: { idempotency_key: "ref_3" } })).rejects.toThrow()
    const e = events.find((x) => x.kind === "refund_failed")
    expect(e).toBeTruthy()
    expect(JSON.stringify(e)).not.toContain(TAP.secret_key)
  })
})

describe("webhooks", () => {
  const hook = (b: any, headers: any = { hashstring: sign(b) }) => asSedraWebhook<any>(() => provider().getWebhookActionAndData({ data: b, rawData: "", headers }))
  it("a genuine notification is recorded once; redeliveries are processed until Sedra holds the capture (R3)", async () => {
    expect((await hook(charge)).action).toBe("captured")
    // Medusa has not finished yet (no captured payment): a redelivery may finish the job.
    expect((await hook(charge)).action).toBe("captured")
    payments.push({ id: "pay_1", captured_at: new Date() })
    expect((await hook(charge)).action).toBe("not_supported")
    expect(events.filter((e) => e.kind === "webhook_received")).toHaveLength(1)
  })
  it("outside Sedra's locked subscriber (Medusa's stock one) a valid notification yields no action and records nothing", async () => {
    expect((await provider().getWebhookActionAndData({ data: charge, rawData: "", headers: { hashstring: sign(charge) } })).action).toBe("not_supported")
    expect(events).toHaveLength(0)
  })
  it("nothing happens when the payment is already captured in Sedra", async () => {
    payments.push({ id: "pay_1", captured_at: new Date() })
    expect((await hook(charge)).action).toBe("not_supported")
  })
  it("unsigned or forged notifications are ignored and not recorded", async () => {
    expect((await hook(charge, {})).action).toBe("not_supported")
    expect((await hook({ ...charge, amount: 50 }, { hashstring: sign(charge) })).action).toBe("not_supported")
    expect(events).toHaveLength(0)
  })
  it("a provider outage does not mark the notification as handled (a redelivery can finish the job)", async () => {
    ;(global as any).fetch = async () => ({ status: 503, ok: false, text: async () => "" })
    expect((await hook(charge)).action).toBe("not_supported")
    expect(events.filter((e) => e.kind === "webhook_received")).toHaveLength(0)
  })
  it("refund notifications are recorded, never turned into payment actions", async () => {
    const r = { id: "re_9", object: "refund", charge_id: "chg_R1", amount: 1, currency: "BHD", status: "REFUNDED", created: "1700000000001", reference: { payment: "p" }, metadata: { sedra_reference: "payses_R1" } }
    expect((await hook(r)).action).toBe("not_supported")
    expect(events.find((e) => e.kind === "webhook_received")?.detail).toMatchObject({ kind: "refund", refund_ref: "re_9" })
  })
})

describe("return route helpers", () => {
  const { returnParams, returnKey } = jest.requireActual("../gateway-runtime")
  it("keeps only provider result parameters and keys repeats identically", () => {
    const p = returnParams({ tap_id: "chg_1", card_number: "4111111111111111", password: "x", resultIndicator: 5 })
    expect(p).toEqual({ tap_id: "chg_1" })
    expect(returnKey({ a: "1", b: "2" } as any)).toBe(returnKey({ b: "2", a: "1" } as any))
  })
})
