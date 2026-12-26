/**
 * D15 on a store: sign-in (mobile number first, no email/password/guest), the return to the same cart, the session cookie, and the final
 * confirmation of the total (criterion 8) with EN/AR reconfirmation. Core is a fixture backend; flag off = unchanged.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, cartFixture } from "./helpers/harness.mjs"

const DAY = 86400
const NOW = Math.floor(Date.now() / 1000)
const jwt = (c) => `h.${Buffer.from(JSON.stringify(c)).toString("base64url")}.s`
const V2_TOKEN = jwt({ iat: NOW, exp: NOW + 30 * DAY, auth_time: NOW })
const OLD_TOKEN = jwt({ iat: NOW, exp: NOW + DAY, auth_time: NOW })
const V2 = { customer_auth_v2: true, phone: true, apple: true, google: true, email: false, methods: {} }
const POLICY = { sign_in_required: true, sign_in_available: true, verified_contact_required: true, reason: "business_policy", businesses: [], sign_in_methods: { phone: true, apple: true, google: true, email: false }, may_checkout: true, refusal_reason: null, user_message: null, customer_auth_v2: true }
const TOKEN = "sdr_cc_fictional_test_token_0001"
const state = { mode: "delivery", name: "Sara A", option_id: "so_standard", provider: "offline:cash_on_delivery" }
const ready = (sf) => {
  sf.backend.tenant.demo_data = false; sf.backend.tenant.is_test_business = false
  sf.backend.providers = V2; sf.backend.policy = POLICY
  sf.backend.payment = { payment_providers: [], offline_methods: [{ id: "om_1", provider_id: "pp_offline_sedra", method: "cash_on_delivery", applies_to: "any", name: "Cash on delivery", name_en: "Cash on delivery", name_ar: "الدفع عند الاستلام", instructions_en: null, instructions_ar: null, bank: null }] }
  const cart = cartFixture({ withShipping: true, shipping: 1 })
  Object.assign(cart, { email: "s@x.test", shipping_address: { address_1: "Road 1" }, metadata: { sedra_checkout: state } })
  sf.backend.carts.cart_1 = cart
  sf.backend.checkout = {}
  sf.backend.confirm = { ok: { token: TOKEN, expires_in: 900, total: "13.200", currency_code: "bhd", can_confirm: true } }
  return cart
}
const completeCalls = (sf) => sf.backend.calls.filter((c) => c.method === "POST" && /\/(complete|payment-sessions)$/.test(c.path))
const header = (c) => c.headers["x-sedra-checkout-confirmation"]

test("store sign-in (v2): mobile number first, Apple and Google, no email, no password, no guest; the cart is said to be kept", async () => {
  const sf = await storefront()
  sf.backend.providers = V2
  // One screen: with the mobile number offered the store goes straight to it (the central page keeps the cart note and the return path).
  const go = await sf.get("/account/login?next=%2Fcheckout", { cookie: "fos_cart=cart_1" })
  assert.equal(go.status, 303); assert.equal(go.location, "/account/via/phone?next=%2Fcheckout")
  // Apple and Google alone (no mobile number): the store shows them, with the cart note, and no dead terms link.
  sf.backend.providers = { ...V2, phone: false }
  const r = await sf.get("/account/login?next=%2Fcheckout", { cookie: "fos_cart=cart_1" })
  assert.equal(r.status, 200)
  assert.doesNotMatch(r.html, /\/account\/via\/phone/)
  assert.match(r.html, /href="\/account\/via\/apple\?next=%2Fcheckout"/); assert.match(r.html, /href="\/account\/via\/google\?next=%2Fcheckout"/)
  assert.doesNotMatch(r.html, /password=1|\/account\/register|name="email"|continue as guest|href="\/pages\/(terms|privacy)"/i)
  assert.match(r.text, /Your cart is saved/)
  assert.match(r.html, /href="https:\/\/sedra\.one\/account\/earlier"/)
  const ar = await sf.get("/account/login", { lang: "ar" })
  assert.match(ar.text, /سجّل الدخول للمتابعة/); assert.doesNotMatch(ar.text, /كضيف|كلمة المرور/)
  // A failed return from the central sign-in shows the choices with a plain sentence instead of bouncing again.
  sf.backend.providers = V2
  const failed = await sf.get("/account/login?error=1")
  assert.equal(failed.status, 200); assert.match(failed.text, /We could not sign you in/)
})

test("store sign-in via phone goes to the central page with the merchant's country and a cart hint, and remembers where to come back to", async () => {
  const sf = await storefront()
  sf.backend.providers = V2; sf.backend.phoneConfig = { status: "production", default_country: "SA", countries: [] }
  const r = await sf.get("/account/via/phone?next=%2Fcheckout", { cookie: "fos_cart=cart_1" })
  assert.equal(r.status, 302)
  const u = new URL(r.location)
  assert.equal(u.origin + u.pathname, "https://sedra.one/account/authorize")
  assert.equal(u.searchParams.get("via"), "phone"); assert.equal(u.searchParams.get("cc"), "SA"); assert.equal(u.searchParams.get("cart"), "1")
  assert.match(u.searchParams.get("challenge"), /^[A-Za-z0-9_-]{43}$/)
  const set = r.headers.getSetCookie().join("\n")
  assert.match(set, /fos_next=%2Fcheckout/); assert.match(set, /fos_pkce=/)
  // An unsafe return path is not remembered.
  const bad = await sf.get("/account/via/phone?next=https%3A%2F%2Fevil.test%2F")
  assert.ok(!bad.headers.getSetCookie().join("\n").includes("fos_next"))
})

test("coming back from the central sign-in: the guest cart is attached to the account, the session cookie is 30 days, and the shopper lands on the same checkout", async () => {
  const sf = await storefront()
  sf.backend.providers = V2; sf.backend.checkout = {}; sf.backend.handoffToken = V2_TOKEN
  sf.backend.carts.cart_1 = cartFixture()
  const r = await sf.get("/account/sso?code=one-time", { cookie: "fos_pkce=verifier; fos_next=%2Fcheckout; fos_cart=cart_1" })
  assert.equal(r.status, 303); assert.equal(r.location, "/checkout")
  assert.ok(sf.backend.calls.some((c) => c.method === "POST" && c.path === "/store/carts/cart_1/customer"), "the cart is attached to the account")
  assert.ok(sf.backend.calls.some((c) => c.method === "POST" && c.path === "/sedra/customer/account/cart" && c.body?.cart_id === "cart_1"), "and remembered for other devices")
  const set = r.headers.getSetCookie()
  assert.match(set.find((c) => c.startsWith("fos_ct=")), /Max-Age=2592000/)
  assert.ok(set.some((c) => /^fos_next=;|^fos_next=.*Max-Age=0/i.test(c)))
  assert.ok(!set.some((c) => c.startsWith("fos_cart=") && /Max-Age=0/.test(c)), "the cart cookie is never dropped")
})

test("flag off: the return goes to /account and the session cookie keeps its 14 days (unchanged)", async () => {
  const sf = await storefront()
  sf.backend.handoffToken = OLD_TOKEN
  const r = await sf.get("/account/sso?code=one-time", { cookie: "fos_pkce=verifier; fos_next=%2Fcheckout" })
  assert.equal(r.location, "/checkout") // a leftover cookie is honoured only because it was set by v2; without v2 nothing sets it
  const plain = await sf.get("/account/sso?code=one-time", { cookie: "fos_pkce=verifier" })
  assert.equal(plain.location, "/account")
  assert.match(plain.headers.getSetCookie().find((c) => c.startsWith("fos_ct=")), /Max-Age=1209600/)
})

test("a v2 session on a store is rolled after a day and dropped after 90 days; an earlier token is left alone", async () => {
  const due = jwt({ iat: NOW - 3 * DAY, exp: NOW + 27 * DAY, auth_time: NOW - 3 * DAY })
  const sf = await storefront(); sf.backend.carts.cart_1 = cartFixture()
  sf.backend.refreshed = V2_TOKEN
  await sf.get("/cart", { cookie: `fos_ct=${due}` })
  assert.ok(sf.backend.calls.some((c) => c.path === "/auth/token/refresh" && c.method === "POST"))
  const over = jwt({ iat: NOW - 3 * DAY, exp: NOW + 27 * DAY, auth_time: NOW - 91 * DAY })
  const o = await storefront()
  const r = await o.get("/cart", { cookie: `fos_ct=${over}` })
  assert.ok(!o.backend.calls.some((c) => c.path === "/auth/token/refresh"))
  assert.ok(r.headers.getSetCookie().some((c) => /^fos_ct=;|^fos_ct=.*Max-Age=0/i.test(c)))
  const earlier = await storefront()
  await earlier.get("/cart", { cookie: `fos_ct=${jwt({ iat: NOW - 3 * DAY, exp: NOW - 2 * DAY, auth_time: NOW - 3 * DAY })}` })
  assert.ok(!earlier.backend.calls.some((c) => c.path === "/auth/token/refresh"))
})

test("review step (v2): Core's revalidated total and token are in the page; the order button needs them", async () => {
  const sf = await storefront(); ready(sf)
  const r = await sf.get("/checkout", { cookie: "fos_cart=cart_1; fos_ct=tok" })
  assert.equal(r.status, 200)
  assert.match(r.html, new RegExp(`name="confirmation_token" value="${TOKEN}"`))
  assert.match(r.text, /Total to pay: BHD 13\.200/)
  assert.match(r.text, /prices, discounts, tax, delivery and stock/)
  assert.ok(sf.backend.calls.some((c) => c.method === "POST" && /checkout-confirmation$/.test(c.path)))
  const ar = await sf.get("/checkout", { cookie: "fos_cart=cart_1; fos_ct=tok", lang: "ar" })
  assert.match(ar.text, /المبلغ المطلوب دفعه/); assert.match(ar.text, /13\.200/)
})

test("review step: stock short means the button is disabled with the reason; Core unreachable means no order button works", async () => {
  const sf = await storefront(); ready(sf)
  sf.backend.confirm = { ok: { ...sf.backend.confirm.ok, can_confirm: false } }
  const r = await sf.get("/checkout", { cookie: "fos_cart=cart_1; fos_ct=tok" })
  assert.match(r.html, /<button[^>]*big-cta[^>]*disabled/); assert.match(r.text, /no longer available in the quantity you chose/)
  const down = await storefront(); ready(down); down.backend.confirm = { error: { ok: false, error: { details: { reason: "x" } } } }
  const d = await down.get("/checkout", { cookie: "fos_cart=cart_1; fos_ct=tok" })
  assert.match(d.html, /<button[^>]*big-cta[^>]*disabled/)
})

test("placing the order sends the confirmation with payment and completion (cash on delivery: payment amount = confirmed total)", async () => {
  const sf = await storefront(); ready(sf)
  const r = await sf.post("/checkout/complete", { provider: "offline:cash_on_delivery", option_id: "so_standard", confirmation_token: TOKEN }, { cookie: "fos_cart=cart_1; fos_ct=tok" })
  assert.equal(r.status, 303); assert.equal(r.location, "/order/order_1")
  const calls = completeCalls(sf)
  assert.equal(calls.length, 2, "payment session and completion")
  for (const c of calls) assert.equal(header(c), TOKEN)
})

test("a malformed or missing token is never forwarded (Core then asks for the confirmation)", async () => {
  const sf = await storefront(); ready(sf)
  await sf.post("/checkout/complete", { provider: "offline:cash_on_delivery", option_id: "so_standard", confirmation_token: "x'; drop" }, { cookie: "fos_cart=cart_1; fos_ct=tok" })
  for (const c of completeCalls(sf)) assert.equal(header(c), undefined)
})

test("the total changed: nothing is placed, the shopper is sent back to the review with what changed in their language, then confirms again", async () => {
  const sf = await storefront(); ready(sf)
  const msg = { en: "Your order total changed from BHD 13.200 to BHD 14.300 (item prices, tax). Please review it and confirm again. You have not been charged.", ar: "تغيّر إجمالي طلبك من ١٣.٢٠٠ د.ب. إلى ١٤.٣٠٠ د.ب. (أسعار المنتجات، الضريبة). يُرجى مراجعته والتأكيد مرة أخرى. لم يتم خصم أي مبلغ منك." }
  sf.backend.checkout = { completeError: { ok: false, status: "error", error: { code: "conflict", message: msg.en, details: { reason: "total_changed", previous_total: "13.200", new_total: "14.300" }, user_message: msg } } }
  const r = await sf.post("/checkout/complete", { provider: "offline:cash_on_delivery", option_id: "so_standard", confirmation_token: TOKEN }, { cookie: "fos_cart=cart_1; fos_ct=tok" })
  assert.equal(r.status, 303); assert.equal(r.location, "/checkout")
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith("fos_reconfirm="))
  assert.ok(cookie && /Max-Age=300/.test(cookie) && /HttpOnly/i.test(cookie))
  const jar = `fos_cart=cart_1; fos_ct=tok; ${cookie.split(";")[0]}`
  sf.backend.checkout = {}
  sf.backend.confirm = { ok: { token: `${TOKEN}2`, expires_in: 900, total: "14.300", currency_code: "bhd", can_confirm: true } }
  const en = await sf.get("/checkout", { cookie: jar })
  assert.match(en.text, /Your order changed/); assert.match(en.text, /BHD 13\.200 to BHD 14\.300/); assert.match(en.text, /You have not been charged/)
  assert.match(en.text, /Total to pay: BHD 14\.300/); assert.match(en.html, new RegExp(`value="${TOKEN}2"`))
  assert.ok(en.headers.getSetCookie().some((c) => /^fos_reconfirm=;|^fos_reconfirm=.*Max-Age=0/i.test(c)), "the notice is shown once")
  const ar = await sf.get("/checkout", { cookie: jar, lang: "ar" })
  assert.match(ar.text, /تغيّر طلبك/); assert.match(ar.text, /١٣\.٢٠٠ د\.ب\. إلى ١٤\.٣٠٠ د\.ب\./); assert.match(ar.text, /لم يتم خصم/)
  // Confirming the new total places the order.
  const again = await sf.post("/checkout/complete", { provider: "offline:cash_on_delivery", option_id: "so_standard", confirmation_token: `${TOKEN}2` }, { cookie: "fos_cart=cart_1; fos_ct=tok" })
  assert.equal(again.location, "/order/order_1")
})

test("every reconfirmation reason sends the shopper back; other 409s keep their earlier handling", async () => {
  for (const reason of ["stock_changed", "payment_amount_changed", "confirmation_required"]) {
    const sf = await storefront(); ready(sf)
    sf.backend.checkout = { sessionError: { ok: false, error: { code: "conflict", details: { reason }, user_message: { en: "Please confirm again.", ar: "يُرجى التأكيد مرة أخرى." } } } }
    const r = await sf.post("/checkout/complete", { provider: "offline:cash_on_delivery", option_id: "so_standard", confirmation_token: TOKEN }, { cookie: "fos_cart=cart_1; fos_ct=tok" })
    assert.equal(r.location, "/checkout", reason)
    assert.ok(r.headers.getSetCookie().some((c) => c.startsWith("fos_reconfirm=")), reason)
  }
  const sf = await storefront(); ready(sf)
  sf.backend.checkout = { completeError: { ok: false, error: { code: "conflict", details: { reason: "something_else" }, user_message: { en: "x", ar: "y" } } } }
  const r = await sf.post("/checkout/complete", { provider: "offline:cash_on_delivery", option_id: "so_standard", confirmation_token: TOKEN }, { cookie: "fos_cart=cart_1; fos_ct=tok" })
  assert.match(r.location, /error=/); assert.ok(!r.headers.getSetCookie().some((c) => c.startsWith("fos_reconfirm=")))
})

test("flag off: no confirmation call, no token field, no header (unchanged)", async () => {
  const sf = await storefront(); ready(sf)
  sf.backend.policy = { ...POLICY, customer_auth_v2: false, sign_in_required: false }
  const r = await sf.get("/checkout", { cookie: "fos_cart=cart_1" })
  assert.doesNotMatch(r.html, /confirmation_token/); assert.doesNotMatch(r.text, /Total to pay/)
  assert.ok(!sf.backend.calls.some((c) => /checkout-confirmation/.test(c.path)))
  await sf.post("/checkout/complete", { provider: "offline:cash_on_delivery", option_id: "so_standard" }, { cookie: "fos_cart=cart_1" })
  for (const c of completeCalls(sf)) assert.equal(header(c), undefined)
})

test("a mobile-number account has no email: Core's placeholder address on the cart is never prefilled or shown", async () => {
  const sf = await storefront()
  const cart = ready(sf)
  Object.assign(cart, { email: "phone.0123456789abcdef.a1b2c3@customers.sedra.invalid", metadata: {} })
  sf.backend.profile = { first_name: null, last_name: null, email: null }
  const r = await sf.get("/checkout", { cookie: `fos_cart=cart_1; fos_ct=${V2_TOKEN}` })
  assert.equal(r.status, 200)
  assert.match(r.html, /name="email"[^>]*value=""/)
  assert.doesNotMatch(r.html, /sedra\.invalid/)
})
