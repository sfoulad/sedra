import crypto from "crypto"
import { tap } from "../gateways/tap"
import { credimax } from "../gateways/credimax"
import { benefit, decryptTrandata, encryptTrandata } from "../gateways/benefit"
import { fixed } from "../gateways/types"

/** Gateway adapters against recorded-shape fake responses (no network, no credentials). */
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
  // Use the real provider hosts in these tests (a local .env may point at a stand-in server).
  delete process.env.TAP_API_URL; delete process.env.CREDIMAX_API_BASE; delete process.env.BENEFIT_SANDBOX_HOST; delete process.env.BENEFIT_LIVE_HOST
})

describe("amounts", () => {
  it("uses 3 decimals for BHD and 2 for USD", () => {
    expect(fixed(12.5, "bhd")).toBe("12.500")
    expect(fixed(12.5, "usd")).toBe("12.50")
  })
})

describe("Tap", () => {
  const creds = { secret_key: "sk_test_abcdefgh123", publishable_key: "pk_test_abcdefgh123" }
  it("creates a hosted charge with the session reference and returns the payment page", async () => {
    fakeFetch(() => ({ body: { id: "chg_TS1", status: "INITIATED", transaction: { url: "https://checkout.payments.tap.company?mode=page&token=x" } } }))
    const r = await tap.createCheckout(creds, "sandbox", { reference: "payses_1", amount: 3, currency: "bhd", return_url: "https://api.sedra.one/sedra/payments/return/payses_1" })
    expect(r).toEqual({ provider_ref: "chg_TS1", redirect_url: "https://checkout.payments.tap.company?mode=page&token=x" })
    const body = JSON.parse(calls[0].init.body)
    expect(calls[0].url).toBe("https://api.tap.company/v2/charges")
    expect(calls[0].init.headers.authorization).toBe("Bearer sk_test_abcdefgh123")
    expect(body).toMatchObject({ amount: 3, currency: "BHD", source: { id: "src_all" }, reference: { transaction: "payses_1" }, redirect: { url: expect.stringContaining("/return/payses_1") } })
  })
  it("maps CAPTURED, refunds and failures from the server-side lookup", async () => {
    fakeFetch(() => ({ body: { id: "chg_TS1", status: "CAPTURED", amount: 3, currency: "BHD", refunds: { amount: 1 } } }))
    expect((await tap.fetchStatus(creds, "sandbox", "chg_TS1", { reference: "payses_1" })).status).toBe("partially_refunded")
    fakeFetch(() => ({ body: { id: "chg_TS1", status: "DECLINED", amount: 3, currency: "BHD" } }))
    expect((await tap.fetchStatus(creds, "sandbox", "chg_TS1", { reference: "payses_1" })).status).toBe("failed")
  })
  it("accepts only webhooks signed with the merchant's secret key", () => {
    const body = { id: "chg_TS1", amount: 3, currency: "BHD", status: "CAPTURED", reference: { gateway: "g1", payment: "p1", transaction: "payses_1" }, transaction: { created: "1700000000000" } }
    const s = `x_idchg_TS1x_amount3.000x_currencyBHDx_gateway_referenceg1x_payment_referencep1x_statusCAPTUREDx_created1700000000000`
    const good = crypto.createHmac("sha256", creds.secret_key).update(s).digest("hex")
    expect(tap.verifyWebhook!(creds, { hashstring: good }, body)).toMatchObject({ provider_ref: "chg_TS1", status: "captured", reference: "payses_1" })
    expect(tap.verifyWebhook!(creds, { hashstring: good.replace(/.$/, "0") }, body)).toBeNull()
    expect(tap.verifyWebhook!(creds, {}, body)).toBeNull()
  })
})

describe("CrediMax (Mastercard Gateway)", () => {
  const creds = { merchant_id: "TESTFOULAD", api_password: "pw" }
  it("initiates a hosted checkout with basic auth and returns the session for the launcher page", async () => {
    fakeFetch(() => ({ body: { session: { id: "SESSION0002" }, successIndicator: "abc123" } }))
    const r = await credimax.createCheckout(creds, "sandbox", { reference: "payses_2", amount: 7.25, currency: "bhd", return_url: "https://api.sedra.one/r" })
    expect(calls[0].url).toBe("https://credimax.gateway.mastercard.com/api/rest/version/100/merchant/TESTFOULAD/session")
    expect(calls[0].init.headers.authorization).toBe(`Basic ${Buffer.from("merchant.TESTFOULAD:pw").toString("base64")}`)
    expect(JSON.parse(calls[0].init.body)).toMatchObject({ apiOperation: "INITIATE_CHECKOUT", interaction: { operation: "PURCHASE", returnUrl: "https://api.sedra.one/r" }, order: { id: "payses_2", amount: "7.250", currency: "BHD" } })
    // The shopper can read payment session data: only a hash of successIndicator is kept.
    expect(r.extra).toMatchObject({ session_id: "SESSION0002", success_indicator_hash: crypto.createHash("sha256").update("abc123").digest("hex") })
    expect(JSON.stringify(r.extra)).not.toContain("abc123")
  })
  it("the order lookup is authoritative; the result indicator is only a recorded signal", async () => {
    const extra = { success_indicator_hash: crypto.createHash("sha256").update("abc123").digest("hex") }
    fakeFetch(() => ({ body: { id: "payses_2", status: "CAPTURED", amount: 7.25, currency: "BHD", totalCapturedAmount: 7.25, totalRefundedAmount: 0 } }))
    const ok = await credimax.fetchStatus(creds, "sandbox", "payses_2", { reference: "payses_2", returned: { resultIndicator: "abc123" }, extra })
    expect(ok).toMatchObject({ status: "captured", detail: { indicator: "match" } })
    const odd = await credimax.fetchStatus(creds, "sandbox", "payses_2", { reference: "payses_2", returned: { resultIndicator: "zzz999" }, extra })
    expect(odd).toMatchObject({ status: "captured", detail: { indicator: "mismatch" } })
    // Legacy sessions stored the raw indicator: still compared.
    expect((await credimax.fetchStatus(creds, "sandbox", "payses_2", { reference: "payses_2", returned: { resultIndicator: "abc123" }, extra: { success_indicator: "abc123" } })).detail).toMatchObject({ indicator: "match" })
    // A matching indicator never completes an order the gateway does not report as captured.
    fakeFetch(() => ({ body: { id: "payses_2", status: "FAILED", amount: 7.25, currency: "BHD", totalCapturedAmount: 0 } }))
    expect((await credimax.fetchStatus(creds, "sandbox", "payses_2", { reference: "payses_2", returned: { resultIndicator: "abc123" }, extra })).status).toBe("failed")
  })
  it("refuses any gateway host outside the Mastercard Gateway", async () => {
    await expect(credimax.createCheckout({ ...creds, gateway_host: "evil.example.com" }, "sandbox", { reference: "x", amount: 1, currency: "bhd", return_url: "https://a" })).rejects.toThrow(/Mastercard/)
  })
  it("verifies webhooks by the notification secret", () => {
    const c = { ...creds, webhook_secret: "S".repeat(32) }
    expect(credimax.verifyWebhook!(c, { "x-notification-secret": "S".repeat(32) }, { order: { id: "payses_2", status: "CAPTURED", amount: 7.25 } })).toMatchObject({ status: "captured" })
    expect(credimax.verifyWebhook!(c, { "x-notification-secret": "T".repeat(32) }, { order: { id: "payses_2" } })).toBeNull()
  })
})

describe("BENEFIT", () => {
  const creds = { tranportal_id: "123456", tranportal_password: "pw", resource_key: "A".repeat(32) }
  it("round-trips trandata with the resource key", () => {
    const enc = encryptTrandata(creds, [{ a: 1, b: "x y" }])
    expect(/^[0-9a-f]+$/.test(enc)).toBe(true)
    expect(decryptTrandata(creds, enc)).toEqual([{ a: 1, b: "x y" }])
  })
  it("posts encrypted trandata and builds the payment page URL", async () => {
    fakeFetch(() => ({ body: [{ status: "1", result: "100202312345:https://test.benefit-gateway.bh/payment/paymentpage.htm" }] }))
    const r = await require("../gateways/benefit").buildBenefitCheckout({ ...creds, protocol: "hosted_json" }, "sandbox", { reference: "payses_3abc", amount: 2, currency: "bhd", return_url: "https://api.sedra.one/r" })
    expect(calls[0].url).toBe("https://www.test.benefit-gateway.bh/payment/API/hosted.htm")
    const sent = JSON.parse(calls[0].init.body)[0]
    expect(decryptTrandata(creds, sent.trandata)[0]).toMatchObject({ amt: "2.000", action: "1", currencycode: "048", udf1: "payses_3abc" })
    expect(r.redirect_url).toBe("https://test.benefit-gateway.bh/payment/paymentpage.htm?PaymentID=100202312345")
  })
  it("never completes from a browser-delivered result, even a genuine one (B1: unauthenticated CBC)", async () => {
    const ok = encryptTrandata(creds, [{ result: "CAPTURED", trackId: "payses3abc", udf1: "payses_3abc", amt: "2.000", paymentId: "1", transId: "9" }])
    const other = encryptTrandata(creds, [{ result: "CAPTURED", trackId: "someoneelse", udf1: "payses_3abc", amt: "2.000" }])
    const answers: any[] = []
    for (const trandata of [ok, other, "zz", "00".repeat(32)]) answers.push(await benefit.fetchStatus(creds, "sandbox", "payses3abc", { reference: "payses_3abc", returned: { trandata } }))
    // Identical answers whether it decrypts, matches or not: no padding or matching oracle.
    for (const a of answers) expect(a).toEqual(answers[0])
    expect(answers[0]).toMatchObject({ status: "pending" })
    expect((await benefit.fetchStatus(creds, "sandbox", "payses3abc", { reference: "payses_3abc" })).status).toBe("pending")
  })
})

describe("BENEFIT classic tranportal (payment_init)", () => {
  const { benefit, readResponse, paramString } = require("../gateways/benefit")
  const crypto = require("crypto")
  const creds = { tranportal_id: "qatranportal01", tranportal_password: "pw", resource_key: "A".repeat(32) }
  const enc = (text: string) => { const c = crypto.createCipheriv("aes-256-cbc", Buffer.from(creds.resource_key), Buffer.from("PGKEYENCDECIVSPC")); return Buffer.concat([c.update(text, "utf8"), c.final()]).toString("hex") }
  const dec = (hex: string) => { const d = crypto.createDecipheriv("aes-256-cbc", Buffer.from(creds.resource_key), Buffer.from("PGKEYENCDECIVSPC")); return Buffer.concat([d.update(Buffer.from(hex, "hex")), d.final()]).toString("utf8") }

  it("redirects to paymentInit with encrypted parameter-string trandata on the www.test host", async () => {
    const r = await require("../gateways/benefit").buildBenefitCheckout(creds, "sandbox", { reference: "payses_01ABC", amount: 12.5, currency: "bhd", return_url: "https://api.sedra.one/sedra/payments/return/payses_01ABC" })
    expect(r.redirect_url.startsWith("https://www.test.benefit-gateway.bh/payment/PaymentHTTP.htm?param=paymentInit&trandata=")).toBe(true)
    const hex = new URL(r.redirect_url).searchParams.get("trandata")!
    const plain = new URLSearchParams(dec(hex))
    expect(plain.get("amt")).toBe("12.500"); expect(plain.get("action")).toBe("1"); expect(plain.get("currencycode")).toBe("048")
    expect(plain.get("trackid")).toBe(r.provider_ref); expect(plain.get("udf1")).toBe("payses_01ABC"); expect(plain.get("id")).toBe("qatranportal01")
    expect(r.redirect_url).not.toContain("password=pw")
  })
  it("captured, declined, cancelled, error text, forged and missing browser responses change nothing: only the server inquiry decides", async () => {
    const r = (result: string) => enc(paramString([["paymentid", "1"], ["result", result], ["tranid", "T1"], ["trackid", "payses01ABC"], ["amt", "12.500"], ["udf1", "payses_01ABC"]]))
    const bodies: string[] = []
    ;(global as any).fetch = async (_u: string, init: any) => { bodies.push(init.body); return { status: 200, ok: true, text: async () => "<error_code_tag>IPAY0100263</error_code_tag><error_text>Transaction not found</error_text>" } }
    const extra = { amount: 12.5, currency_code: "bhd" }
    const seen = new Set<string>()
    for (const returned of [{ trandata: r("CAPTURED") }, { trandata: r("NOT CAPTURED") }, { trandata: r("CANCELED") }, { ErrorText: "IPAY0100114-Duplicate Record" }, { trandata: "00".repeat(32) }, {}]) {
      const s = await benefit.fetchStatus(creds, "sandbox", "payses01ABC", { reference: "payses_01ABC", returned, extra })
      seen.add(JSON.stringify(s))
    }
    expect(seen.size).toBe(1)
    expect(JSON.parse([...seen][0])).toMatchObject({ status: "pending", raw_status: "INQUIRY_NOT_FOUND" })
    // The inquiry request never carries anything the browser sent.
    expect(new Set(bodies).size).toBe(1)
    expect(bodies[0]).not.toMatch(/CAPTURED|IPAY0100114/)
  })
  it("refuses refunds without a server-confirmed transaction (B5)", async () => {
    await expect(benefit.refund(creds, "sandbox", "payses01ABC", 1, "bhd", { reference: "payses_01ABC", refund_reference: "rf1" })).rejects.toThrow(/server-confirmed/)
  })
  it("checkout gates: sandbox open on the test host, live refused before contacting BENEFIT", async () => {
    let fetched = false
    ;(global as any).fetch = async () => { fetched = true; return { status: 200, ok: true, text: async () => "[]" } }
    const input = { reference: "payses_01ABC", amount: 1, currency: "bhd", return_url: "https://api.sedra.one/r" }
    await expect(benefit.createCheckout({ ...creds, protocol: "hosted_json" }, "live", input)).rejects.toMatchObject({ reason: "benefit_live_not_approved" })
    expect(fetched).toBe(false)
    const s = await benefit.createCheckout(creds, "sandbox", input)
    expect(s.redirect_url.startsWith("https://www.test.benefit-gateway.bh/payment/PaymentHTTP.htm?param=paymentInit")).toBe(true)
  })
  it("ignores host overrides in production (B4)", async () => {
    const env = process.env.NODE_ENV
    process.env.BENEFIT_SANDBOX_HOST = "https://evil.example"
    try {
      process.env.NODE_ENV = "production"
      const prod = await require("../gateways/benefit").buildBenefitCheckout(creds, "sandbox", { reference: "payses_01ABC", amount: 1, currency: "bhd", return_url: "https://api.sedra.one/r" })
      expect(prod.redirect_url.startsWith("https://www.test.benefit-gateway.bh/")).toBe(true)
      process.env.NODE_ENV = "test"
      // Locally only a loopback stand-in is honoured: a third-party host is ignored too.
      const local = await require("../gateways/benefit").buildBenefitCheckout(creds, "sandbox", { reference: "payses_01ABC", amount: 1, currency: "bhd", return_url: "https://api.sedra.one/r" })
      expect(local.redirect_url.startsWith("https://www.test.benefit-gateway.bh/")).toBe(true)
    } finally {
      process.env.NODE_ENV = env
      delete process.env.BENEFIT_SANDBOX_HOST
    }
  })
  it("reads the hosted JSON response format too", () => {
    const hex = enc(encodeURIComponent(JSON.stringify([{ result: "CAPTURED", trackId: "t1", udf1: "ref", amt: "1.000" }])))
    expect(readResponse(creds, hex)).toMatchObject({ result: "CAPTURED", trackid: "t1", udf1: "ref" })
  })
  it("refuses currencies other than BHD", async () => {
    await expect(require("../gateways/benefit").buildBenefitCheckout(creds, "sandbox", { reference: "r", amount: 1, currency: "usd", return_url: "https://x/y" })).rejects.toThrow(/BHD/)
  })
})
