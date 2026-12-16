import crypto from "crypto"
import { FouladError } from "../../errors"
import { tapHashString } from "../../gateways/tap"
import { SUBSCRIPTION_CHARGING_LIVE } from "../charging-guard"
import { prorate } from "../proration"
import {
  TAP_BILLING_FEE_RATE, TAP_RETRY_DAYS, assertTapUsable, chargeSavedMethod, createHostedCharge, createTapRefund, probeChargeIdempotency, probeRefundIdempotency, isAllowedReturnUrl, isChargeId, refundCharge, retrieveCharge, savedMethodOf, tapUsableNow, setTapBillingTransport, TapTransportError, tapBillingConfig, tapSandboxReady, tapWebhookHashValid, verifyCharge,
} from "../tap-billing"

const KEY = "sk_test_" + "k".repeat(20)
const SANDBOX = { SEDRA_BILLING_TAP_MODE: "sandbox", SEDRA_BILLING_TAP_SECRET_KEY: KEY }
const inv = { id: "binv_1", number: "SDR-1", tenant_id: "ten_1", account_id: "bacc_1", total: "9.900", currency_code: "bhd" }
const charge = (o: any = {}) => ({ id: "chg_1", status: "CAPTURED", amount: 9.9, currency: "BHD", metadata: { invoice_id: "binv_1", tenant_id: "ten_1", billing_account_id: "bacc_1" }, ...o })
const reason = (fn: () => unknown) => { try { fn() } catch (e: any) { return e instanceof FouladError ? (e.details as any)?.reason : String(e) } }

describe("charging guard", () => {
  it("is a constant that stays false", () => expect(SUBSCRIPTION_CHARGING_LIVE).toBe(false))
})

describe("tap billing configuration", () => {
  it("reads only the two documented variable names", () => {
    expect(tapBillingConfig({})).toEqual({ mode: null, secret_key: null })
    expect(tapBillingConfig({ ...SANDBOX })).toEqual({ mode: "sandbox", secret_key: KEY })
    expect(tapBillingConfig({ SEDRA_BILLING_TAP_MODE: "LIVE", SEDRA_BILLING_TAP_SECRET_KEY: "x" }).mode).toBe("live")
    expect(tapBillingConfig({ SEDRA_BILLING_TAP_MODE: "prod" }).mode).toBeNull()
  })
  it("is ready only in sandbox mode with an sk_test key", () => {
    expect(tapSandboxReady({})).toBe(false)
    expect(tapSandboxReady(SANDBOX)).toBe(true)
    expect(tapSandboxReady({ ...SANDBOX, SEDRA_BILLING_TAP_SECRET_KEY: "sk_live_" + "k".repeat(20) })).toBe(false)
    expect(tapSandboxReady({ SEDRA_BILLING_TAP_MODE: "live", SEDRA_BILLING_TAP_SECRET_KEY: "sk_live_" + "k".repeat(20) })).toBe(false)
  })
  it("refuses live and unset modes through the charging guard, and a key of the wrong mode", () => {
    expect(reason(() => assertTapUsable({ SEDRA_BILLING_TAP_MODE: "live", SEDRA_BILLING_TAP_SECRET_KEY: "sk_live_" + "k".repeat(20) }))).toBe("subscription_charging_not_enabled")
    expect(reason(() => assertTapUsable({}))).toBe("subscription_charging_not_enabled")
    expect(reason(() => assertTapUsable({ SEDRA_BILLING_TAP_MODE: "sandbox" }))).toBe("tap_billing_not_configured")
    expect(reason(() => assertTapUsable({ ...SANDBOX, SEDRA_BILLING_TAP_SECRET_KEY: "sk_live_" + "k".repeat(20) }))).toBe("tap_billing_misconfigured")
    expect(assertTapUsable(SANDBOX)).toEqual({ mode: "sandbox", secret_key: KEY })
  })
  it("the fee estimate rate and retry days are the owner's numbers", () => {
    expect(TAP_BILLING_FEE_RATE).toBe("0.05")
    expect([...TAP_RETRY_DAYS]).toEqual([1, 3, 6])
  })
})

describe("verifyCharge", () => {
  it("accepts only a captured charge with the invoice's amount, currency and ids", () => {
    expect(verifyCharge(charge(), inv)).toEqual({ ok: true, charge_id: "chg_1" })
    expect(verifyCharge(charge({ status: "INITIATED" }), inv)).toMatchObject({ ok: false, state: "pending" })
    expect(verifyCharge(charge({ status: "DECLINED" }), inv)).toMatchObject({ ok: false, state: "failed" })
    expect(verifyCharge(charge({ amount: 9.901 }), inv)).toMatchObject({ ok: false, reason: "amount_mismatch" })
    expect(verifyCharge(charge({ currency: "SAR" }), inv)).toMatchObject({ ok: false, reason: "currency_mismatch" })
    expect(verifyCharge(charge({ metadata: { invoice_id: "binv_2", tenant_id: "ten_1", billing_account_id: "bacc_1" } }), inv)).toMatchObject({ ok: false, reason: "metadata_mismatch" })
    expect(verifyCharge(charge({ metadata: { invoice_id: "binv_1", tenant_id: "ten_2", billing_account_id: "bacc_1" } }), inv)).toMatchObject({ ok: false, reason: "metadata_mismatch" })
    expect(verifyCharge(charge({ metadata: { invoice_id: "binv_1", tenant_id: "ten_1" } }), inv)).toMatchObject({ ok: false, reason: "metadata_mismatch" })
    expect(verifyCharge(undefined, inv)).toMatchObject({ ok: false })
  })
})

describe("savedMethodOf: auto_renew_supported and evidence", () => {
  const full = { customer: { id: "cus_1" }, card: { id: "card_1", brand: "VISA", last_four: "4242" }, payment_agreement: { id: "agr_1" } }
  it("a card is reusable only with customer, card and agreement", () => {
    expect(savedMethodOf({ ...full, source: { payment_method: "VISA" } })).toMatchObject({ kind: "card", auto_renew_supported: true, evidence: { agreement_id: true, card_id: true }, tap_agreement_id: "agr_1", brand: "VISA", last4: "4242" })
    expect(savedMethodOf({ ...full, payment_agreement: undefined, source: { payment_method: "VISA" } })).toBeNull()
    expect(savedMethodOf({ ...full, card: undefined, source: { payment_method: "VISA" } })).toBeNull()
    expect(savedMethodOf({ ...full, customer: undefined, source: { payment_method: "VISA" } })).toBeNull()
  })
  it("Apple Pay is unverified (null) unless Tap returned both ids, and BENEFIT never renews", () => {
    expect(savedMethodOf({ customer: { id: "cus_1" }, source: { payment_method: "APPLE_PAY" } })).toBeNull()
    expect(savedMethodOf({ ...full, source: { payment_method: "APPLE_PAY" } })).toMatchObject({ kind: "apple_pay", auto_renew_supported: true, evidence: { agreement_id: true, card_id: true } })
    expect(savedMethodOf({ ...full, source: { payment_method: "BENEFIT" } })).toEqual({ kind: "benefit", auto_renew_supported: false })
  })
})

describe("webhook hashstring", () => {
  const body = { id: "chg_1", amount: 9.9, currency: "BHD", status: "CAPTURED", reference: { gateway: "g", payment: "p" }, transaction: { created: "1765357200000" } }
  const hash = (b: any, k = KEY) => crypto.createHmac("sha256", k).update(tapHashString(b)).digest("hex")
  it("verifies the HMAC and rejects anything else", () => {
    expect(tapWebhookHashValid(body, hash(body), KEY)).toBe(true)
    expect(tapWebhookHashValid(body, hash(body).toUpperCase(), KEY)).toBe(true)
    expect(tapWebhookHashValid({ ...body, amount: 1 }, hash(body), KEY)).toBe(false)
    expect(tapWebhookHashValid(body, hash(body, "sk_test_other"), KEY)).toBe(false)
    expect(tapWebhookHashValid(body, undefined, KEY)).toBe(false)
    expect(tapWebhookHashValid({ ...body, id: "" }, hash(body), KEY)).toBe(false)
  })
})

describe("requests built for Tap (fake transport, no network)", () => {
  const OLD = { ...process.env }
  const sent: any[] = []
  beforeEach(() => {
    Object.assign(process.env, SANDBOX)
    sent.length = 0
    setTapBillingTransport(async (r) => {
      sent.push(r)
      if (r.path === "/v2/tokens") return { status: 200, ok: true, json: { id: "tok_1" } }
      return { status: 200, ok: true, json: { id: "chg_9", transaction: { url: "https://tap.test/p" } } }
    })
  })
  afterEach(() => { process.env = { ...OLD }; setTapBillingTransport() })

  it("the first charge is customer-initiated, 3DS, saves the card and carries the ids Tap must echo back", async () => {
    const r = await createHostedCharge(inv, { return_url: "https://x/r", webhook_url: "https://x/w", payer: "card", customer: { first_name: "Shop" } })
    expect(r).toEqual({ charge_id: "chg_9", url: "https://tap.test/p" })
    expect(sent[0].body).toMatchObject({ amount: 9.9, currency: "BHD", customer_initiated: true, threeDSecure: true, save_card: true, metadata: { tenant_id: "ten_1", billing_account_id: "bacc_1", invoice_id: "binv_1" }, post: { url: "https://x/w" } })
  })
  it("BENEFIT saves nothing and is BHD only", async () => {
    await createHostedCharge(inv, { return_url: "r", webhook_url: "w", payer: "benefit", customer: {} })
    expect(sent[0].body).toMatchObject({ save_card: false, source: { id: "src_bh.benefit" } })
    await expect(createHostedCharge({ ...inv, currency_code: "sar" }, { return_url: "r", webhook_url: "w", payer: "benefit", customer: {} })).rejects.toMatchObject({ details: { reason: "unsupported_currency" } })
  })
  it("a renewal first creates a single-use token from the saved card, then charges merchant-initiated under the agreement", async () => {
    await chargeSavedMethod(inv, { kind: "card", auto_renew_supported: true, tap_customer_id: "cus_1", tap_card_id: "card_1", tap_agreement_id: "agr_1" }, 2, { webhook_url: "w" })
    expect(sent.map((x) => x.path)).toEqual(["/v2/tokens", "/v2/charges"])
    expect(sent[0].body).toEqual({ saved_card: { card_id: "card_1", customer_id: "cus_1" } })
    expect(sent[1].body).toMatchObject({ customer_initiated: false, threeDSecure: false, save_card: false, source: { id: "tok_1" }, payment_agreement: { id: "agr_1" }, customer: { id: "cus_1" }, reference: { idempotent: "sub_binv_1_2" } })
  })
  it("no saved method means no request at all", async () => {
    await expect(chargeSavedMethod(inv, { kind: "card", auto_renew_supported: false }, 1, { webhook_url: "w" })).rejects.toMatchObject({ details: { reason: "no_saved_payment_method" } })
    expect(sent).toHaveLength(0)
  })
  it("live mode never reaches the transport", async () => {
    process.env.SEDRA_BILLING_TAP_MODE = "live"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = "sk_live_" + "k".repeat(20)
    await expect(createHostedCharge(inv, { return_url: "r", webhook_url: "w", payer: "card", customer: {} })).rejects.toMatchObject({ details: { reason: "subscription_charging_not_enabled" } })
    expect(sent).toHaveLength(0)
  })
})

describe("charge ids (O1)", () => {
  it("accepts only chg_ followed by letters, digits and underscores", () => {
    for (const ok of ["chg_TS01A1234", "chg_a_b_9"]) expect(isChargeId(ok)).toBe(true)
    for (const bad of ["", "chg_", "re_123", "chg_1/../x", "chg_1?x=1", "chg_1 2", "CHG_1", "chg_é", "chg_" + "a".repeat(100), 5, null, undefined, "chg_1\n"]) expect(isChargeId(bad as any)).toBe(false)
  })
  it("a malformed id never reaches the transport, for reads or refunds", async () => {
    const sent: any[] = []
    Object.assign(process.env, SANDBOX)
    setTapBillingTransport(async (r) => { sent.push(r); return { status: 200, ok: true, json: {} } })
    try {
      await expect(retrieveCharge("chg_1/../../v2/refunds")).rejects.toMatchObject({ details: { reason: "invalid_charge_id" } })
      await expect(refundCharge("../x", 1, "bhd", "r")).rejects.toMatchObject({ details: { reason: "invalid_charge_id" } })
      expect(sent).toHaveLength(0)
    } finally { setTapBillingTransport(); delete process.env.SEDRA_BILLING_TAP_MODE; delete process.env.SEDRA_BILLING_TAP_SECRET_KEY }
  })
})

describe("refundCharge", () => {
  afterEach(() => { setTapBillingTransport(); delete process.env.SEDRA_BILLING_TAP_MODE; delete process.env.SEDRA_BILLING_TAP_SECRET_KEY })
  it("sends one idempotent whole-charge refund in sandbox", async () => {
    const sent: any[] = []
    Object.assign(process.env, SANDBOX)
    setTapBillingTransport(async (r) => { sent.push(r); return { status: 200, ok: true, json: { id: "re_1", status: "PENDING" } } })
    expect(await refundCharge("chg_9", 9.9, "bhd", "duplicate_payment")).toEqual({ refund_id: "re_1", status: "PENDING" })
    expect(sent[0]).toMatchObject({ method: "POST", path: "/v2/refunds", body: { charge_id: "chg_9", amount: 9.9, currency: "BHD", reference: { idempotent: "sub_refund_chg_9", merchant: "sub_refund_chg_9" } } })
  })
  it("is refused by the charging guard in live mode before any request", async () => {
    const sent: any[] = []
    process.env.SEDRA_BILLING_TAP_MODE = "live"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = "sk_live_" + "k".repeat(20)
    setTapBillingTransport(async (r) => { sent.push(r); return { status: 200, ok: true, json: { id: "re_1" } } })
    await expect(refundCharge("chg_9", 9.9, "bhd", "x")).rejects.toMatchObject({ details: { reason: "subscription_charging_not_enabled" } })
    expect(sent).toHaveLength(0)
  })
})

describe("return_url (O2)", () => {
  const env = { SEDRA_PUBLIC_API_URL: "https://api.sedra.example", SEDRA_ACCOUNT_URL: "https://app.sedra.example/x" }
  it("allows https on sedra.one, its subdomains and the configured Sedra hosts only", () => {
    for (const ok of ["https://sedra.one/billing", "https://app.sedra.one/a?b=1", "https://a.b.sedra.one/", "https://SEDRA.ONE/x", "https://api.sedra.example/done", "https://app.sedra.example/y"]) expect(isAllowedReturnUrl(ok, env)).toBe(true)
  })
  it("refuses everything else", () => {
    for (const bad of ["http://sedra.one/x", "https://evil.example/", "https://sedra.one.evil.example/", "https://evilsedra.one/", "https://sedra.one@evil.example/", "https://user:pw@sedra.one/", "javascript:alert(1)", "//sedra.one/x", "/billing", "not a url", "https://other.sedra.example/"]) expect(isAllowedReturnUrl(bad, env)).toBe(false)
    expect(isAllowedReturnUrl("https://api.sedra.example/", {})).toBe(false)
  })
})

describe("tapUsableNow", () => {
  it("follows the guard: sandbox with a test key yes; live or unset no while charging is off", () => {
    expect(tapUsableNow(SANDBOX)).toBe(true)
    expect(tapUsableNow({})).toBe(false)
    expect(tapUsableNow({ SEDRA_BILLING_TAP_MODE: "live", SEDRA_BILLING_TAP_SECRET_KEY: "sk_live_" + "k".repeat(20) })).toBe(false)
  })
})

describe("proration", () => {
  const base = { period_start: new Date("2026-12-01T00:00:00Z"), period_end: new Date("2026-12-31T00:00:00Z"), currency: "bhd" }
  it("same cycle: the price difference times the days left over the days in the period", () => {
    const p = prorate({ ...base, old_price: "9.900", new_price: "24.900", old_cycle: "monthly", new_cycle: "monthly", now: new Date("2026-12-11T00:00:00Z") })
    expect(p).toMatchObject({ mode: "same_cycle", period_days: 30, remaining_days: 20, amount: "10.000" }) // 15.000 x 20 / 30
  })
  it("a started day counts, the last instant costs nothing, and a price drop is never a charge", () => {
    expect(prorate({ ...base, old_price: "9.900", new_price: "24.900", old_cycle: "monthly", new_cycle: "monthly", now: new Date("2026-12-10T12:00:00Z") }).remaining_days).toBe(21)
    expect(prorate({ ...base, old_price: "9.900", new_price: "24.900", old_cycle: "monthly", new_cycle: "monthly", now: base.period_end }).amount).toBe("0.000")
    expect(prorate({ ...base, old_price: "24.900", new_price: "9.900", old_cycle: "monthly", new_cycle: "monthly", now: base.period_start }).amount).toBe("0.000")
  })
  it("a different cycle starts a new period at the full new price less the unused credit", () => {
    const p = prorate({ ...base, old_price: "9.900", new_price: "249.000", old_cycle: "monthly", new_cycle: "yearly", now: new Date("2026-12-16T00:00:00Z") })
    expect(p).toMatchObject({ mode: "new_period", remaining_days: 15, credit: "4.950", amount: "244.050" })
  })
  it("rounds half up to the currency precision, with no float drift", () => {
    const p = prorate({ ...base, old_price: "0.000", new_price: "0.100", old_cycle: "monthly", new_cycle: "monthly", now: new Date("2026-12-02T00:00:00Z") })
    expect(p.amount).toBe("0.097") // 0.1 x 29 / 30 = 0.09666...
  })
})

describe("tap refunds and reversals", () => {
  const { tapRefundState, isReversedCharge, reportedFeeRefund, createTapRefund, retrieveTapRefund, TAP_CHARGE_REVERSAL_STATUSES } = require("../tap-billing")
  afterEach(() => { setTapBillingTransport(); delete process.env.SEDRA_BILLING_TAP_MODE; delete process.env.SEDRA_BILLING_TAP_SECRET_KEY })

  it("maps Tap's refund status words; an unknown word stays pending", () => {
    expect(tapRefundState("REFUNDED")).toBe("succeeded")
    expect(tapRefundState("succeeded")).toBe("succeeded")
    for (const s of ["FAILED", "DECLINED", "CANCELLED", "REJECTED"]) expect(tapRefundState(s)).toBe("failed")
    for (const s of ["PENDING", "INITIATED", "SOMETHING_NEW", undefined]) expect(tapRefundState(s)).toBe("pending")
  })
  it("Tap documents no chargeback charge status: nothing is a reversal, and every documented status is known", () => {
    // https://developers.tap.company/reference/charges lists INITIATED, ABANDONED, CANCELLED, FAILED, DECLINED, RESTRICTED, CAPTURED, VOID, TIMEDOUT, UNKNOWN.
    expect(TAP_CHARGE_REVERSAL_STATUSES).toEqual([])
    for (const s of ["INITIATED", "ABANDONED", "CANCELLED", "FAILED", "DECLINED", "RESTRICTED", "CAPTURED", "VOID", "TIMEDOUT", "UNKNOWN", "REVERSED", "DISPUTED", undefined]) expect(isReversedCharge({ status: s })).toBe(false)
    const { isNotCapturedCharge } = require("../tap-billing")
    for (const s of ["voided", "CAPTURED", "INITIATED", "UNKNOWN", undefined]) expect(isNotCapturedCharge({ status: s })).toBe(false)
    for (const s of ["VOID", "declined", "FAILED", "CANCELLED", "TIMEDOUT"]) expect(isNotCapturedCharge({ status: s })).toBe(true)
  })
  it("sends only a documented refund reason and keeps our free text in metadata", async () => {
    process.env.SEDRA_BILLING_TAP_MODE = "sandbox"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = KEY
    const calls: any[] = []
    setTapBillingTransport((async (r: any) => { calls.push(r); return { status: 200, ok: true, json: { id: "re_1" } } }) as any)
    await createTapRefund({ charge_id: "chg_1", amount: "1.000", currency_code: "bhd", reason: "customer asked nicely", refund_id: "bref_1", tenant_id: "t", invoice_id: "i", webhook_url: "u" })
    expect(calls[0].body.reason).toBe("requested_by_customer")
    expect(calls[0].body.metadata.sedra_reason).toBe("customer asked nicely")
    expect(calls[0].body.reference).toEqual({ merchant: "bref_1", idempotent: "bref_1" })
    await refundCharge("chg_2", 2, "bhd", "duplicate_payment")
    expect(calls[1].body.reason).toBe("duplicate")
    await refundCharge("chg_3", 2, "bhd", "plan_not_applied_start")
    expect(calls[2].body.reason).toBe("requested_by_customer")
  })
  it("the default transport turns a timeout, an abort, a network failure and a 5xx into TapTransportError (outcome unknown), and a 4xx into a decline", async () => {
    process.env.SEDRA_BILLING_TAP_MODE = "sandbox"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = KEY
    setTapBillingTransport() // the real default transport; global fetch is replaced, so nothing leaves the process
    const real = globalThis.fetch
    const args = { charge_id: "chg_1", amount: "1.000", currency_code: "bhd", reason: "r r r", refund_id: "bref_1", tenant_id: "t", invoice_id: "i", webhook_url: "u" }
    try {
      for (const err of [Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }), Object.assign(new Error("aborted"), { name: "AbortError" }), new TypeError("fetch failed")]) {
        globalThis.fetch = (async () => { throw err }) as any
        await expect(createTapRefund(args)).rejects.toBeInstanceOf(TapTransportError)
      }
      globalThis.fetch = (async () => new Response("{}", { status: 503 })) as any
      await expect(createTapRefund(args)).rejects.toBeInstanceOf(TapTransportError)
      globalThis.fetch = (async () => new Response(JSON.stringify({ errors: [{ description: "bad" }] }), { status: 400, headers: { "content-type": "application/json" } })) as any
      await expect(createTapRefund(args)).rejects.toMatchObject({ details: { reason: "tap_declined" } })
    } finally { globalThis.fetch = real }
  })
  it("reads a fee refund only when Tap reports one", () => {
    expect(reportedFeeRefund({ fee_refunded_amount: "0.250" })).toBe("0.250")
    expect(reportedFeeRefund({ fee_refunded_amount: "-1" })).toBeNull()
    expect(reportedFeeRefund({})).toBeNull()
  })
  it("POST /v2/refunds carries charge_id, amount, currency and reason through the injectable transport; the live path is refused first", async () => {
    process.env.SEDRA_BILLING_TAP_MODE = "sandbox"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = KEY
    const calls: any[] = []
    setTapBillingTransport((async (r: any) => { calls.push(r); return r.method === "POST" ? { status: 200, ok: true, json: { id: "re_1" } } : { status: 200, ok: true, json: { id: "re_1", status: "REFUNDED" } } }) as any)
    const out = await createTapRefund({ charge_id: "chg_1", amount: "4.500", currency_code: "bhd", reason: "requested_by_customer", refund_id: "bref_1", tenant_id: "ten_1", invoice_id: "binv_1", webhook_url: "https://api.test/hook" })
    expect(out).toEqual({ refund_id: "re_1" })
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v2/refunds", body: { charge_id: "chg_1", amount: 4.5, currency: "BHD", reason: "requested_by_customer", reference: { merchant: "bref_1" } } })
    expect((await retrieveTapRefund("re_1")).status).toBe("REFUNDED")
    expect(calls[1]).toMatchObject({ method: "GET", path: "/v2/refunds/re_1" })
    // A different id than asked for is refused.
    setTapBillingTransport((async () => ({ status: 200, ok: true, json: { id: "re_other" } })) as any)
    await expect(retrieveTapRefund("re_1")).rejects.toMatchObject({ details: { reason: "refund_mismatch" } })
    // Live mode never reaches the transport.
    process.env.SEDRA_BILLING_TAP_MODE = "live"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = "sk_live_" + "k".repeat(20)
    const before = calls.length
    await expect(createTapRefund({ charge_id: "chg_1", amount: "1.000", currency_code: "bhd", reason: "x", refund_id: "b", tenant_id: "t", invoice_id: "i", webhook_url: "u" })).rejects.toMatchObject({ details: { reason: "subscription_charging_not_enabled" } })
    expect(calls.length).toBe(before)
  })
})

/** A stand-in for Tap's documented idempotency (https://developers.tap.company/reference/create-a-charge and create-a-refund: the same reference.idempotent returns the first response, no new object). */
function idempotentTap(honour: boolean) {
  const seen = new Map<string, any>()
  const sent: any[] = []
  let seq = 0
  const transport = async (r: any) => {
    sent.push(r)
    if (r.method !== "POST") return { status: 404, ok: false, json: {} }
    const key = `${r.path}:${r.body?.reference?.idempotent}`
    if (honour && seen.has(key)) return { status: 200, ok: true, json: seen.get(key) }
    const json = r.path === "/v2/refunds" ? { id: `re_${++seq}`, status: "REFUNDED" } : { id: `chg_${++seq}`, transaction: { url: "https://tap.test/p" } }
    seen.set(key, json)
    return { status: 200, ok: true, json }
  }
  return { transport, sent }
}

describe("idempotency references on every Tap money request (QA evidence)", () => {
  beforeEach(() => { Object.assign(process.env, SANDBOX) })
  afterEach(() => { setTapBillingTransport(); delete process.env.SEDRA_BILLING_TAP_MODE; delete process.env.SEDRA_BILLING_TAP_SECRET_KEY })
  const o = { return_url: "https://sedra.one/r", webhook_url: "https://sedra.one/w", payer: "card" as const, customer: {} }
  const pm = { kind: "card" as const, auto_renew_supported: true, tap_customer_id: "cus_1", tap_card_id: "card_1", tap_agreement_id: "agr_1" }

  it("a hosted charge carries a stable per-invoice reference.idempotent; renewals one per invoice and attempt", async () => {
    const t = idempotentTap(true); setTapBillingTransport(t.transport as any)
    await createHostedCharge(inv, o); await createHostedCharge(inv, o); await createHostedCharge({ ...inv, id: "binv_2" }, o)
    const keys = t.sent.map((x) => x.body.reference.idempotent)
    expect(keys).toEqual(["sub_binv_1_hosted", "sub_binv_1_hosted", "sub_binv_2_hosted"])
    t.sent.length = 0
    await chargeSavedMethod(inv, pm, 1, { webhook_url: "w" }); await chargeSavedMethod(inv, pm, 1, { webhook_url: "w" }); await chargeSavedMethod(inv, pm, 2, { webhook_url: "w" })
    expect(t.sent.filter((x) => x.path === "/v2/charges").map((x) => x.body.reference.idempotent)).toEqual(["sub_binv_1_1", "sub_binv_1_1", "sub_binv_1_2"])
  })
  it("a refund carries our refund row id as reference.idempotent and a documented Tap reason (duplicate for an overpayment)", async () => {
    const t = idempotentTap(true); setTapBillingTransport(t.transport as any)
    const r = { charge_id: "chg_9", amount: "9.900", currency_code: "bhd", reason: "free text", refund_id: "bref_1", tenant_id: "ten_1", invoice_id: "binv_1", webhook_url: "w" }
    await createTapRefund(r); await createTapRefund({ ...r, tap_reason: "duplicate" })
    expect(t.sent.map((x) => [x.body.reference.idempotent, x.body.reason])).toEqual([["bref_1", "requested_by_customer"], ["bref_1", "duplicate"]])
    expect(JSON.stringify(t.sent.map((x) => x.body))).not.toContain(KEY)
  })
  it("the charge probe reports same_id when Tap honours the reference and new_id when it does not", async () => {
    setTapBillingTransport(idempotentTap(true).transport as any)
    expect(await probeChargeIdempotency("qaprobe_a")).toMatchObject({ same: true, verdict: "same_id" })
    setTapBillingTransport(idempotentTap(false).transport as any)
    const bad = await probeChargeIdempotency("qaprobe_b")
    expect(bad).toMatchObject({ same: false, verdict: "new_id" })
    expect(bad.first).not.toBe(bad.second)
  })
  it("the refund probe re-sends the same refund request and reports same_id or new_id", async () => {
    const row = { charge_id: "chg_9", amount: "1.000", currency_code: "bhd", reason: "probe", refund_id: "bref_7", tenant_id: "ten_1", invoice_id: "binv_1", webhook_url: "w" }
    const ok = idempotentTap(true); setTapBillingTransport(ok.transport as any)
    await createTapRefund(row)
    expect(await probeRefundIdempotency(row, "re_1")).toMatchObject({ ours: "re_1", tap_returned: "re_1", same: true, verdict: "same_id" })
    const bad = idempotentTap(false); setTapBillingTransport(bad.transport as any)
    expect(await probeRefundIdempotency(row, "re_0")).toMatchObject({ same: false, verdict: "new_id", tap_returned: "re_1" })
  })
})
