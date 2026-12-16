import crypto from "crypto"
import { tap, tapHashString, tapPhone, tapStatus } from "../gateways/tap"
import { credimax, mpgsStatus } from "../gateways/credimax"
import { benefit } from "../gateways/benefit"
import { GatewayError, redact, sanitizeDetail, stableRef } from "../gateways/types"

/**
 * Alignment with the providers' public documentation (Tap API reference + Tap's WooCommerce plugin; Mastercard
 * Gateway API v100) and secret hygiene. Fake fetch only: no network, fictional credentials.
 */
type Call = { url: string; init: any }
let calls: Call[] = []
function fakeFetch(handler: (url: string, init: any) => { status?: number; body: any }) {
  calls = []
  ;(global as any).fetch = async (url: string, init: any = {}) => {
    calls.push({ url, init })
    const r = handler(url, init)
    return { status: r.status ?? 200, ok: (r.status ?? 200) < 300, text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)) } as any
  }
}
beforeAll(() => {
  delete process.env.TAP_API_URL; delete process.env.CREDIMAX_API_BASE
})
const hmac = (key: string, s: string) => crypto.createHmac("sha256", key).update(s).digest("hex")

describe("Tap: charge statuses", () => {
  it("maps every documented charge status; nothing unknown completes or fails a payment", () => {
    const want: Record<string, string> = {
      INITIATED: "pending", ABANDONED: "canceled", CANCELLED: "canceled", FAILED: "failed", DECLINED: "failed", RESTRICTED: "failed",
      CAPTURED: "captured", VOID: "canceled", TIMEDOUT: "failed", UNKNOWN: "pending", AUTHORIZED: "authorized",
    }
    for (const [raw, s] of Object.entries(want)) expect([raw, tapStatus(raw)]).toEqual([raw, s])
    expect(tapStatus("NOT CAPTURED")).toBe("failed") // Tap's BENEFIT test cards
    expect(tapStatus("SOMETHING_NEW")).toBe("pending")
    expect(tapStatus(undefined)).toBe("pending")
  })
})

describe("Tap: charges", () => {
  const creds = { secret_key: "sk_test_fictional0001", publishable_key: "pk_test_fictional0001" }
  const input = { reference: "payses_T1", amount: 12.5, currency: "bhd", return_url: "https://api.sedra.one/sedra/payments/return/payses_T1", webhook_url: "https://api.sedra.one/hooks/payment/tap-sandbox_sedra", customer: { first_name: "Sara", email: "sara@example.com", phone: "+973 3600 0000" } }

  it("creates the hosted charge as documented (idempotent reference, post and redirect URLs, phone parts)", async () => {
    fakeFetch(() => ({ body: { id: "chg_T1", status: "INITIATED", transaction: { url: "https://checkout.tap.company/x" } } }))
    await tap.createCheckout(creds, "sandbox", input)
    const body = JSON.parse(calls[0].init.body)
    expect(calls[0].init.method).toBe("POST")
    expect(calls[0].init.headers.lang_code).toBe("en")
    expect(body).toMatchObject({
      amount: 12.5, currency: "BHD", threeDSecure: true, save_card: false, customer_initiated: true,
      reference: { transaction: "payses_T1", order: "payses_T1", idempotent: "payses_T1" },
      source: { id: "src_all" }, redirect: { url: input.return_url }, post: { url: input.webhook_url },
      customer: { first_name: "Sara", email: "sara@example.com", phone: { country_code: "973", number: "36000000" } },
    })
  })
  it("refuses a key that does not match the account mode, before contacting Tap", async () => {
    fakeFetch(() => ({ body: {} }))
    await expect(tap.createCheckout({ secret_key: "sk_live_fictional0001" }, "sandbox", input)).rejects.toThrow(/sk_test_/)
    await expect(tap.createCheckout(creds, "live", input)).rejects.toThrow(/sk_live_/)
    expect(calls).toHaveLength(0)
    expect(await tap.testConnection({ secret_key: "sk_live_fictional0001" }, "sandbox")).toMatchObject({ ok: false })
    expect(calls).toHaveLength(0)
  })
  it("supports the BENEFIT page through Tap for BHD only", async () => {
    fakeFetch(() => ({ body: { id: "chg_T2", transaction: { url: "https://benefit.example/x" } } }))
    await tap.createCheckout({ ...creds, payment_source: "src_bh.benefit" }, "sandbox", input)
    expect(JSON.parse(calls[0].init.body).source).toEqual({ id: "src_bh.benefit" })
    await expect(tap.createCheckout({ ...creds, payment_source: "src_bh.benefit" }, "sandbox", { ...input, currency: "usd" })).rejects.toThrow(/BHD/)
    await expect(tap.createCheckout({ ...creds, payment_source: "src_evil" }, "sandbox", input)).rejects.toThrow(/source/)
  })
  it("splits phone numbers into country code and number", () => {
    expect(tapPhone("+97336000000")).toEqual({ country_code: "973", number: "36000000" })
    expect(tapPhone("0096636000000")).toEqual({ country_code: "966", number: "36000000" })
    expect(tapPhone("36000000")).toEqual({ country_code: "973", number: "36000000" })
    expect(tapPhone("123")).toBeUndefined()
    expect(tapPhone(undefined)).toBeUndefined()
  })
  it("reads the result server-side and rejects a charge of another session", async () => {
    fakeFetch(() => ({ body: { id: "chg_T1", status: "CAPTURED", amount: 12.5, currency: "BHD", reference: { transaction: "payses_OTHER" } } }))
    expect(await tap.fetchStatus(creds, "sandbox", "chg_T1", { reference: "payses_T1" })).toMatchObject({ status: "failed", raw_status: "REFERENCE_MISMATCH" })
    fakeFetch(() => ({ body: { id: "chg_T1", status: "CAPTURED", amount: 12.5, currency: "BHD", reference: { transaction: "payses_T1" } } }))
    const s = await tap.fetchStatus(creds, "sandbox", "chg_T1", { reference: "payses_T1" })
    expect(s).toMatchObject({ status: "captured", amount: 12.5, captured: 12.5, currency: "bhd" })
    expect(s.refunded).toBeUndefined() // Tap's charge object does not document a refund total
    expect(calls[0].url).toBe("https://api.tap.company/v2/charges/chg_T1")
  })
})

describe("Tap: refunds", () => {
  const creds = { secret_key: "sk_test_fictional0001" }
  it("sends the documented refund body with an idempotent reference", async () => {
    fakeFetch(() => ({ body: { id: "re_1", status: "PENDING" } }))
    const r = await tap.refund(creds, "sandbox", "chg_T1", 1.25, "kwd", { reference: "payses_T1", refund_reference: "rfabc" })
    expect(calls[0].url).toBe("https://api.tap.company/v2/refunds")
    expect(JSON.parse(calls[0].init.body)).toMatchObject({ charge_id: "chg_T1", amount: 1.25, currency: "KWD", reason: "requested_by_customer", reference: { merchant: "rfabc", idempotent: "rfabc" } })
    expect(r).toEqual({ refund_ref: "re_1", status: "pending", raw_status: "PENDING" })
  })
  it("looks a refund up by id", async () => {
    fakeFetch(() => ({ body: { id: "re_1", status: "REFUNDED", amount: 1.25 } }))
    expect(await tap.fetchRefund!(creds, "sandbox", "chg_T1", "re_1")).toMatchObject({ status: "refunded", amount: 1.25 })
    expect(calls[0].url).toBe("https://api.tap.company/v2/refunds/re_1")
  })
})

describe("Tap: webhook hashstring", () => {
  const creds = { secret_key: "sk_test_fictional0001" }
  const charge = (currency: string, amount: number) => ({ id: "chg_W1", object: "charge", amount, currency, status: "CAPTURED", reference: { gateway: "g1", payment: "p1", transaction: "payses_W1" }, transaction: { created: "1700000000000" } })
  it("signs the documented fields in order, with the currency's decimals", () => {
    expect(tapHashString(charge("BHD", 3))).toBe("x_idchg_W1x_amount3.000x_currencyBHDx_gateway_referenceg1x_payment_referencep1x_statusCAPTUREDx_created1700000000000")
    expect(tapHashString(charge("KWD", 1.5))).toContain("x_amount1.500x_currencyKWD")
    expect(tapHashString(charge("OMR", 2))).toContain("x_amount2.000")
    expect(tapHashString(charge("JOD", 2))).toContain("x_amount2.000")
    expect(tapHashString(charge("USD", 10))).toContain("x_amount10.00x_currencyUSD")
    expect(tapHashString(charge("SAR", 10.5))).toContain("x_amount10.50")
    // Missing gateway reference is an empty value.
    expect(tapHashString({ ...charge("BHD", 1), reference: { payment: "p1" } })).toContain("x_gateway_referencex_payment_referencep1")
  })
  it("provider amounts are independent of the platform precision table (signed strings stay byte-identical)", () => {
    // 2-decimal currency and a 0-decimal currency: Tap formats both with two decimals, as before the shared table existed.
    expect(tapHashString(charge("SAR", 10))).toBe("x_idchg_W1x_amount10.00x_currencySARx_gateway_referenceg1x_payment_referencep1x_statusCAPTUREDx_created1700000000000")
    expect(tapHashString(charge("JPY", 500))).toBe("x_idchg_W1x_amount500.00x_currencyJPYx_gateway_referenceg1x_payment_referencep1x_statusCAPTUREDx_created1700000000000")
    expect(tapHashString(charge("IQD", 2))).toContain("x_amount2.000x_currencyIQD")
  })
  it("accepts a genuine charge notification and rejects tampering", () => {
    const body = charge("BHD", 3)
    const good = hmac(creds.secret_key, tapHashString(body))
    expect(tap.verifyWebhook!(creds, { hashstring: good }, body)).toMatchObject({ kind: "payment", provider_ref: "chg_W1", reference: "payses_W1", status: "captured", event_id: "chg_W1:CAPTURED" })
    expect(tap.verifyWebhook!(creds, { hashstring: good.toUpperCase() }, body)).not.toBeNull()
    expect(tap.verifyWebhook!(creds, { hashstring: good }, { ...body, amount: 30 })).toBeNull()
    expect(tap.verifyWebhook!(creds, { hashstring: good }, { ...body, status: "DECLINED" })).toBeNull()
    expect(tap.verifyWebhook!({ secret_key: "sk_test_someoneelse01" }, { hashstring: good }, body)).toBeNull()
  })
  it("verifies refund notifications with the refund's created time and points at the charge", () => {
    const body = { id: "re_W1", object: "refund", charge_id: "chg_W1", amount: 1, currency: "BHD", status: "REFUNDED", created: "1700000000999", reference: { gateway: "", payment: "p1" }, metadata: { sedra_reference: "payses_W1" } }
    expect(tapHashString(body)).toBe("x_idre_W1x_amount1.000x_currencyBHDx_gateway_referencex_payment_referencep1x_statusREFUNDEDx_created1700000000999")
    const v = tap.verifyWebhook!(creds, { hashstring: hmac(creds.secret_key, tapHashString(body)) }, body)
    expect(v).toMatchObject({ kind: "refund", provider_ref: "chg_W1", refund_ref: "re_W1", status: "refunded" })
  })
})

describe("CrediMax (Mastercard Gateway v100)", () => {
  const creds = { merchant_id: "TESTFICTION01", api_password: "fictional-pw" }
  it("initiates checkout with the documented v100 fields", async () => {
    fakeFetch(() => ({ body: { session: { id: "SESSION0000000000000000000000001" }, successIndicator: "0123456789abcdef" } }))
    await credimax.createCheckout(creds, "sandbox", { reference: "payses_" + "X".repeat(50), amount: 7, currency: "usd", return_url: "https://api.sedra.one/r", webhook_url: "https://api.sedra.one/hooks/payment/credimax-sandbox_sedra", merchant_name: "M".repeat(60), description: "D".repeat(200) })
    const b = JSON.parse(calls[0].init.body)
    expect(b.interaction).toMatchObject({ operation: "PURCHASE", returnUrl: "https://api.sedra.one/r", cancelUrl: "https://api.sedra.one/r" })
    expect(b.interaction.merchant.name).toHaveLength(40)
    expect(b.order.id.length).toBeLessThanOrEqual(40)
    expect(b.order.description).toHaveLength(127)
    expect(b.order).toMatchObject({ amount: "7.00", currency: "USD", notificationUrl: "https://api.sedra.one/hooks/payment/credimax-sandbox_sedra" })
  })
  it("maps the Retrieve Order statuses", () => {
    expect(mpgsStatus("CAPTURED")).toBe("captured")
    expect(mpgsStatus("PARTIALLY_REFUNDED")).toBe("captured")
    expect(mpgsStatus("AUTHORIZED")).toBe("authorized")
    for (const s of ["FAILED", "AUTHENTICATION_UNSUCCESSFUL"]) expect(mpgsStatus(s)).toBe("failed")
    expect(mpgsStatus("CANCELLED")).toBe("canceled")
    for (const s of ["INITIATED", "AUTHENTICATION_INITIATED", "AUTHENTICATED", "VERIFIED", "WHATEVER"]) expect(mpgsStatus(s)).toBe("pending")
  })
  it("reports refunds from the order totals and never captures without a captured amount", async () => {
    fakeFetch(() => ({ body: { id: "o1", status: "PARTIALLY_REFUNDED", amount: 7, currency: "BHD", totalCapturedAmount: 7, totalRefundedAmount: 2 } }))
    expect(await credimax.fetchStatus(creds, "sandbox", "o1", { reference: "o1" })).toMatchObject({ status: "partially_refunded", captured: 7, refunded: 2 })
    fakeFetch(() => ({ body: { id: "o1", status: "CAPTURED", amount: 7, currency: "BHD", totalCapturedAmount: 0 } }))
    expect((await credimax.fetchStatus(creds, "sandbox", "o1", { reference: "o1" })).status).toBe("pending")
    fakeFetch(() => ({ body: { id: "other", status: "CAPTURED", amount: 7, currency: "BHD", totalCapturedAmount: 7 } }))
    expect((await credimax.fetchStatus(creds, "sandbox", "o1", { reference: "o1" })).raw_status).toBe("REFERENCE_MISMATCH")
  })
  it("refunds with PUT transaction (apiOperation REFUND) and looks refunds up", async () => {
    fakeFetch(() => ({ status: 201, body: { result: "SUCCESS" } }))
    const r = await credimax.refund(creds, "sandbox", "o1", 2, "bhd", { reference: "o1", refund_reference: "rf0123456789" })
    expect(calls[0].init.method).toBe("PUT")
    expect(calls[0].url).toBe("https://credimax.gateway.mastercard.com/api/rest/version/100/merchant/TESTFICTION01/order/o1/transaction/rf0123456789")
    expect(JSON.parse(calls[0].init.body)).toEqual({ apiOperation: "REFUND", transaction: { amount: "2.000", currency: "BHD" } })
    expect(r.status).toBe("refunded")
    fakeFetch(() => ({ body: { result: "SUCCESS", transaction: { amount: 2 } } }))
    expect(await credimax.fetchRefund!(creds, "sandbox", "o1", "rf0123456789")).toMatchObject({ status: "refunded", amount: 2 })
  })
  it("webhooks need the notification secret and carry the notification id", () => {
    const c = { ...creds, webhook_secret: "F".repeat(32) }
    expect(credimax.verifyWebhook!(c, { "x-notification-secret": "F".repeat(32), "x-notification-id": "n-1" }, { order: { id: "o1", status: "CAPTURED" } })).toMatchObject({ provider_ref: "o1", status: "captured", event_id: "n-1" })
    expect(credimax.verifyWebhook!(creds, { "x-notification-secret": "" }, { order: { id: "o1" } })).toBeNull()
    expect(credimax.verifyWebhook!(c, {}, { order: { id: "o1" } })).toBeNull()
  })
})

describe("sandbox credentials never reach a live merchant (owner rule)", () => {
  const input = { reference: "payses_M1", amount: 1, currency: "bhd", return_url: "https://api.sedra.one/r" }
  const ctx = { reference: "payses_M1" }
  const refundCtx = { reference: "payses_M1", refund_reference: "rf1" }
  it("CrediMax: a sandbox account needs a TEST merchant id on every call, before any request", async () => {
    const live = { merchant_id: "FICTIONLIVE01", api_password: "fictional-pw" }
    fakeFetch(() => ({ body: { session: { id: "SESSION0000000000000000000000009" }, status: "CAPTURED" } }))
    await expect(credimax.createCheckout(live, "sandbox", input)).rejects.toMatchObject({ reason: "invalid_credentials" })
    await expect(credimax.fetchStatus(live, "sandbox", "o1", ctx)).rejects.toMatchObject({ reason: "invalid_credentials" })
    await expect(credimax.refund(live, "sandbox", "o1", 1, "bhd", refundCtx)).rejects.toMatchObject({ reason: "invalid_credentials" })
    await expect(credimax.fetchRefund!(live, "sandbox", "o1", "rf1")).rejects.toMatchObject({ reason: "invalid_credentials" })
    expect(await credimax.testConnection(live, "sandbox")).toMatchObject({ ok: false, message: expect.stringMatching(/TEST merchant id/) })
    expect(calls).toHaveLength(0)
  })
  it("CrediMax: TEST is case-insensitive for sandbox, and a live account refuses a TEST id", async () => {
    fakeFetch(() => ({ status: 404, body: {} }))
    expect(await credimax.testConnection({ merchant_id: "testfiction01", api_password: "x" }, "sandbox")).toEqual({ ok: true })
    calls = []
    await expect(credimax.createCheckout({ merchant_id: "TESTFICTION01", api_password: "x" }, "live", input)).rejects.toThrow(/cannot use a TEST merchant id/)
    await expect(credimax.fetchStatus({ merchant_id: "TestFiction01", api_password: "x" }, "live", "o1", ctx)).rejects.toMatchObject({ reason: "invalid_credentials" })
    expect(calls).toHaveLength(0)
  })
  it("Tap: the key prefix must match the mode on every call that reaches Tap", async () => {
    fakeFetch(() => ({ body: { id: "chg_1", status: "CAPTURED", amount: 1, currency: "BHD" } }))
    const live = { secret_key: "sk_live_fictional0001" }
    await expect(tap.createCheckout(live, "sandbox", input)).rejects.toMatchObject({ reason: "invalid_credentials" })
    await expect(tap.fetchStatus(live, "sandbox", "chg_1", ctx)).rejects.toMatchObject({ reason: "invalid_credentials" })
    await expect(tap.refund(live, "sandbox", "chg_1", 1, "bhd", refundCtx)).rejects.toMatchObject({ reason: "invalid_credentials" })
    await expect(tap.fetchRefund!(live, "sandbox", "chg_1", "re_1")).rejects.toMatchObject({ reason: "invalid_credentials" })
    await expect(tap.fetchStatus({ secret_key: "sk_test_fictional0001" }, "live", "chg_1", ctx)).rejects.toMatchObject({ reason: "invalid_credentials" })
    expect(calls).toHaveLength(0)
  })
  it("BENEFIT: sandbox uses the test host; host overrides are ignored in production", async () => {
    const { buildBenefitCheckout } = require("../gateways/benefit")
    const creds = { tranportal_id: "qatranportal01", tranportal_password: "pw", resource_key: "A".repeat(32) }
    const env = process.env.NODE_ENV
    process.env.BENEFIT_SANDBOX_HOST = "https://www.benefit-gateway.bh" // a misconfigured override pointing at live
    try {
      process.env.NODE_ENV = "production"
      const r = await buildBenefitCheckout(creds, "sandbox", input)
      expect(r.redirect_url.startsWith("https://www.test.benefit-gateway.bh/")).toBe(true)
    } finally {
      process.env.NODE_ENV = env
      delete process.env.BENEFIT_SANDBOX_HOST
    }
  })
})

describe("BENEFIT reconciliation", () => {
  it("does not claim a refund total it cannot see", async () => {
    const s = await benefit.fetchStatus({ tranportal_id: "x", tranportal_password: "y", resource_key: "A".repeat(32) }, "sandbox", "t", { reference: "r" })
    expect(s.refunded).toBeUndefined()
  })
})

describe("secrets never leak", () => {
  it("redacts credential-looking text", () => {
    const t = redact("bad key sk_test_abc123DEF and sk_live_zzz; Authorization: Basic bWVyY2hhbnQuWDpZ; password=hunter2&id=1; merchant.TEST1:pw9 api_password: 'q1'")
    expect(t).not.toMatch(/sk_test_abc|sk_live_zzz|bWVyY2hhbnQuWDpZ|hunter2|pw9|q1'/)
    expect(t).toContain("id=1")
  })
  it("provider error messages are redacted", () => {
    expect(new GatewayError("Invalid key sk_live_ABCDEFGH1234", "provider_error").message).not.toContain("sk_live_ABCDEFGH1234")
  })
  it("sanitizes event details deeply", () => {
    const d = sanitizeDetail({ session_id: "s", params: { tap_id: "chg_1", api_password: "x" }, success_indicator: "si", nested: [{ secret_key: "sk_test_1", note: "sk_test_abcdef" }] }) as any
    expect(d).toEqual({ session_id: "s", params: { tap_id: "chg_1" }, nested: [{ note: "[redacted]" }] })
  })
  it("refund references are stable per idempotency key", () => {
    expect(stableRef("rf", "s:k1")).toBe(stableRef("rf", "s:k1"))
    expect(stableRef("rf", "s:k1")).not.toBe(stableRef("rf", "s:k2"))
    expect(stableRef("rf", "s:k1")).toMatch(/^rf[0-9a-f]{24}$/)
  })
  it("adapter results never contain the credentials they were given", async () => {
    const tapCreds = { secret_key: "sk_test_SECRETVALUE01" }
    fakeFetch(() => ({ body: { id: "chg_S", status: "CAPTURED", amount: 1, currency: "BHD", transaction: { url: "https://checkout.tap.company/s" } } }))
    const out = [await tap.createCheckout(tapCreds, "sandbox", { reference: "p", amount: 1, currency: "bhd", return_url: "https://a/b" }), await tap.fetchStatus(tapCreds, "sandbox", "chg_S", { reference: "p" })]
    const mc = { merchant_id: "TESTFICTION01", api_password: "SECRETPASSWORD01", webhook_secret: "W".repeat(32) }
    fakeFetch(() => ({ body: { id: "p", session: { id: "SESSION0000000000000000000000002" }, successIndicator: "SUCCESSINDICATOR", status: "CAPTURED", amount: 1, currency: "BHD", totalCapturedAmount: 1 } }))
    out.push(await credimax.createCheckout(mc, "sandbox", { reference: "p", amount: 1, currency: "bhd", return_url: "https://a/b" }), await credimax.fetchStatus(mc, "sandbox", "p", { reference: "p" }))
    const text = JSON.stringify(out)
    for (const s of ["SECRETVALUE01", "SECRETPASSWORD01", "W".repeat(32), "SUCCESSINDICATOR"]) expect(text).not.toContain(s)
  })
})
