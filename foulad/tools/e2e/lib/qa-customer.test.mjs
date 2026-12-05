// Offline: node --test lib/qa-customer.test.mjs (from foulad/tools/e2e). A local mock of Core's phone routes; nothing leaves the machine.
import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import {
  QA_TEST_NUMBER_RECAPTCHA_PLACEHOLDER, QaCaptchaRejectedError, QaCustomerConfigError, QaCustomerSignInError,
  QaAppCheckRequiredError, checkoutSettingsMismatches, confirmCheckout, guestRefusalMismatch, maskPhone, qaCheckoutPolicy, qaPhoneFromEnv, signInQaCustomer,
} from "./qa-customer.mjs"

const PHONE = "+16505550102"
const CODE = "424242"
const PK = "pk_testtesttesttesttesttest"
const ENV = { QA_PHONE_NUMBER: PHONE, QA_PHONE_CODE: CODE }

async function serve(handler) {
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null
    calls.push({ method: req.method, url: req.url, headers: req.headers, body })
    const out = handler({ method: req.method, url: req.url, body, headers: req.headers }) ?? { status: 404, json: {} }
    res.writeHead(out.status, { "content-type": "application/json" })
    res.end(JSON.stringify(out.json))
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  return { base: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) }
}

test("the placeholder token meets the route's minimum and says what it is", () => {
  assert.ok(QA_TEST_NUMBER_RECAPTCHA_PLACEHOLDER.length >= 20)
  assert.match(QA_TEST_NUMBER_RECAPTCHA_PLACEHOLDER, /test-number-placeholder/)
})

test("phone numbers are masked", () => {
  assert.equal(maskPhone(PHONE), "+1********02")
  assert.ok(!maskPhone(PHONE).includes("5550102"))
  assert.equal(maskPhone(""), "[no number]")
})

test("missing variables fail clearly, naming the variable and never a value", () => {
  assert.throws(() => qaPhoneFromEnv({}), (e) => e instanceof QaCustomerConfigError && /QA_PHONE_NUMBER and QA_PHONE_CODE are not set/.test(e.message))
  assert.throws(() => qaPhoneFromEnv({ QA_PHONE_NUMBER: PHONE }), (e) => /QA_PHONE_CODE is not set/.test(e.message) && !e.message.includes(PHONE))
  assert.throws(() => qaPhoneFromEnv({ QA_PHONE_CODE: CODE }), (e) => /QA_PHONE_NUMBER is not set/.test(e.message) && !e.message.includes(CODE))
  assert.deepEqual(qaPhoneFromEnv({ QA_PHONE_NUMBER_2: "+16505550103", QA_PHONE_CODE_2: "111111" }, 2), { phone: "+16505550103", code: "111111" })
})

test("signs in: start with the placeholder token and the QA key, then verify; returns token and customer_id", async () => {
  const s = await serve(({ url, body }) => {
    if (url === "/sedra/customer/auth/phone/start") return { status: 200, json: { verification_id: "pv_abcdefgh" } }
    if (url === "/sedra/customer/auth/phone/verify") return body.code === CODE ? { status: 200, json: { token: "tok", token_type: "Bearer", customer_id: "cus_1", provider: "phone" } } : { status: 401, json: { error: { details: { reason: "invalid_code" } } } }
  })
  try {
    const r = await signInQaCustomer({ base: s.base, publishableKey: PK, env: ENV })
    assert.deepEqual(r, { token: "tok", customer_id: "cus_1" })
    const [start, verify] = s.calls
    assert.deepEqual(start.body, { phone: PHONE, recaptcha: { version: "v2", token: QA_TEST_NUMBER_RECAPTCHA_PLACEHOLDER } })
    assert.equal(start.headers["x-publishable-api-key"], PK)
    assert.deepEqual(verify.body, { verification_id: "pv_abcdefgh", code: CODE })
  } finally { await s.close() }
})

test("captcha_failed: a specific error, no retry, number masked, code absent", async () => {
  const s = await serve(() => ({ status: 401, json: { error: { code: "unauthenticated", details: { reason: "captcha_failed" } } } }))
  try {
    await assert.rejects(() => signInQaCustomer({ base: s.base, publishableKey: PK, env: ENV }), (e) => {
      assert.ok(e instanceof QaCaptchaRejectedError)
      assert.match(e.message, /Firebase rejected the test-number placeholder/)
      assert.match(e.message, /Core must be told/)
      assert.ok(!e.message.includes(PHONE) && !e.message.includes(CODE))
      return true
    })
    assert.equal(s.calls.length, 1, "start is not retried and verify is never reached")
  } finally { await s.close() }
})

test("a refused verify names the step and reason without the code or the number", async () => {
  const s = await serve(({ url }) => (url.endsWith("/start") ? { status: 200, json: { verification_id: "pv_abcdefgh" } } : { status: 401, json: { error: { details: { reason: "invalid_code" } } } }))
  try {
    await assert.rejects(() => signInQaCustomer({ base: s.base, publishableKey: PK, env: ENV }), (e) => {
      assert.ok(e instanceof QaCustomerSignInError)
      assert.equal(e.step, "phone/verify")
      assert.equal(e.reason, "invalid_code")
      assert.ok(!e.message.includes(PHONE) && !e.message.includes(CODE))
      return true
    })
  } finally { await s.close() }
})

test("the checkout policy probe reads customer_auth_v2 from a cart's policy; the confirmation returns the header", async () => {
  const s = await serve(({ method, url }) => {
    if (url.startsWith("/store/regions")) return { status: 200, json: { regions: [{ id: "reg_1" }] } }
    if (method === "POST" && url === "/store/carts") return { status: 200, json: { cart: { id: "cart_1" } } }
    if (url === "/store/foulad/carts/cart_1/checkout-policy") return { status: 200, json: { checkout: { customer_auth_v2: true, sign_in_required: true, sign_in_methods: { phone: true } } } }
    if (url === "/store/foulad/carts/cart_1/checkout-confirmation") return { status: 200, json: { confirmation: { token: "sdr_cc_x", total: "1.000", currency_code: "bhd", can_confirm: true } } }
  })
  try {
    const p = await qaCheckoutPolicy({ base: s.base, publishableKey: PK })
    assert.equal(p.customer_auth_v2, true)
    const c = await confirmCheckout({ base: s.base, publishableKey: PK, cartId: "cart_1", token: "tok" })
    assert.deepEqual(c.headers, { "x-sedra-checkout-confirmation": "sdr_cc_x" })
  } finally { await s.close() }
})

test("app_check_required at phone/start: a specific error that says why, no retry, number and code absent", async () => {
  for (const reason of ["app_check_required", "app_check_invalid"]) {
    const s = await serve(() => ({ status: 401, json: { error: { code: "unauthenticated", details: { reason } } } }))
    try {
      await assert.rejects(() => signInQaCustomer({ base: s.base, publishableKey: PK, env: ENV }), (e) => {
        assert.ok(e instanceof QaAppCheckRequiredError)
        assert.equal(e.reason, reason)
        assert.match(e.message, /QA context/)
        assert.ok(!e.message.includes(PHONE) && !e.message.includes(CODE))
        return true
      })
      assert.equal(s.calls.length, 1, "start is not retried and verify is never reached")
    } finally { await s.close() }
  }
})

test("guestRefusalMismatch: only 401 with reason sign_in_required passes", () => {
  assert.equal(guestRefusalMismatch({ status: 401, json: { code: "sign_in_required", error: { details: { reason: "sign_in_required" } } } }), null)
  assert.equal(guestRefusalMismatch({ status: 401, json: { error: { details: { reason: "sign_in_required" } } } }), null)
  assert.match(guestRefusalMismatch({ status: 200, json: {} }), /expected 401 sign_in_required, got 200/)
  assert.match(guestRefusalMismatch({ status: 403, json: { error: { code: "forbidden", details: { reason: "customer_sign_in_method_retired" } } } }), /got 403 reason customer_sign_in_method_retired code forbidden/)
  assert.match(guestRefusalMismatch({ status: 401, json: { error: { details: { reason: "contact_unverified" } } } }), /reason contact_unverified/)
  assert.match(guestRefusalMismatch(undefined), /no response/)
})

test("checkoutSettingsMismatches: the prohibited-guest values pass, the old ones are named", () => {
  assert.deepEqual(checkoutSettingsMismatches({ guest_checkout: false, sign_in_required: true, policy: "sign_in_required", guest_checkout_prohibited: true, sign_in_available: true }), [])
  const old = checkoutSettingsMismatches({ guest_checkout: true, sign_in_required: false, policy: "guest_allowed_until_v2" })
  assert.equal(old.length, 4)
  assert.match(old[0], /guest_checkout is true, expected false/)
  assert.match(old[2], /policy is "guest_allowed_until_v2"/)
  assert.equal(checkoutSettingsMismatches(undefined).length, 4)
  assert.equal(checkoutSettingsMismatches({ guest_checkout: false, sign_in_required: true, policy: "sign_in_required" }).length, 1, "an older Core without guest_checkout_prohibited is reported")
})

test("QA_SESSION_CACHE: one sign-in per run, reused while valid (mode 600); fresh signs in anew; an invalid cached token signs in anew", async () => {
  const fs = await import("node:fs")
  const os = await import("node:os")
  const path = await import("node:path")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-cache-"))
  const env = { ...ENV, QA_SESSION_CACHE: path.join(dir, "session") }
  let n = 0
  let valid = true
  const s = await serve(({ url, headers }) => {
    if (url === "/sedra/customer/auth/phone/start") return { status: 200, json: { verification_id: "pv_abcdefgh" } }
    if (url === "/sedra/customer/auth/phone/verify") { n++; return { status: 200, json: { token: `tok${n}`, customer_id: "cus_1" } } }
    if (url === "/store/customers/me") return valid && headers.authorization === `Bearer tok${n}` ? { status: 200, json: { customer: { id: "cus_1" } } } : { status: 401, json: {} }
  })
  const starts = () => s.calls.filter((c) => c.url === "/sedra/customer/auth/phone/start").length
  try {
    assert.deepEqual(await signInQaCustomer({ base: s.base, publishableKey: PK, env }), { token: "tok1", customer_id: "cus_1" })
    assert.equal(fs.statSync(`${env.QA_SESSION_CACHE}.slot1.json`).mode & 0o777, 0o600)
    assert.deepEqual(await signInQaCustomer({ base: s.base, publishableKey: PK, env }), { token: "tok1", customer_id: "cus_1" })
    assert.equal(starts(), 1, "a valid cached session is reused without phone/start")
    assert.deepEqual(await signInQaCustomer({ base: s.base, publishableKey: PK, env, fresh: true }), { token: "tok2", customer_id: "cus_1" })
    assert.equal(starts(), 2)
    valid = false
    await signInQaCustomer({ base: s.base, publishableKey: PK, env }).catch(() => null)
    assert.equal(starts(), 3, "an invalid cached token signs in anew")
    assert.ok(!JSON.stringify(s.calls).includes("QA_SESSION_CACHE"))
  } finally { await s.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test("without QA_SESSION_CACHE nothing is cached", async () => {
  const s = await serve(({ url }) => {
    if (url === "/sedra/customer/auth/phone/start") return { status: 200, json: { verification_id: "pv_abcdefgh" } }
    if (url === "/sedra/customer/auth/phone/verify") return { status: 200, json: { token: "tok", customer_id: "cus_1" } }
  })
  try {
    await signInQaCustomer({ base: s.base, publishableKey: PK, env: ENV })
    await signInQaCustomer({ base: s.base, publishableKey: PK, env: ENV })
    assert.equal(s.calls.filter((c) => c.url === "/sedra/customer/auth/phone/start").length, 2)
  } finally { await s.close() }
})

test("wrongCodeFirst: one phone/start; the wrong code is refused on that verification, then the right code signs in", async () => {
  const s = await serve(({ url, body }) => {
    if (url === "/sedra/customer/auth/phone/start") return { status: 200, json: { verification_id: "pv_abcdefgh" } }
    if (url === "/sedra/customer/auth/phone/verify") return body.code === CODE ? { status: 200, json: { token: "tok", customer_id: "cus_1" } } : { status: 401, json: { error: { details: { reason: "invalid_code" } } } }
  })
  try {
    const r = await signInQaCustomer({ base: s.base, publishableKey: PK, env: ENV, wrongCodeFirst: true })
    assert.deepEqual(r, { token: "tok", customer_id: "cus_1", wrongCode: { status: 401, reason: "invalid_code" } })
    assert.equal(s.calls.filter((c) => c.url === "/sedra/customer/auth/phone/start").length, 1)
    const verifies = s.calls.filter((c) => c.url === "/sedra/customer/auth/phone/verify")
    assert.equal(verifies.length, 2)
    assert.notEqual(verifies[0].body.code, CODE)
    assert.equal(verifies[0].body.verification_id, verifies[1].body.verification_id)
  } finally { await s.close() }
})
