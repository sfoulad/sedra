/**
 * The Sedra customer sign-in standard (owner, 2026-12-03; engineering standard in the sedra-storefronts skill): every storefront,
 * marketplace, custom domain and theme offers the same three methods, mobile number with a one-time code, Google and Apple,
 * at every sign-in and checkout entry point. No guest checkout anywhere (prohibited, owner 2026-12-04). A signed-in
 * customer goes straight to checkout. One implementation for all themes (no per-theme sign-in code).
 * Offline: node --test test/signin-standard.test.mjs (Core is a fixture backend).
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { storefront, cartFixture } from "./helpers/harness.mjs"
import { renderFixtures } from "./fixtures/bundle.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const MANIFESTS = path.join(here, "../../backend/src/lib/foulad/themes/manifests")
const THEMES = fs.readdirSync(MANIFESTS).filter((d) => fs.existsSync(path.join(MANIFESTS, d, "1.json"))).sort()
const r = await renderFixtures()

function siteOf(id) {
  const m = JSON.parse(fs.readFileSync(path.join(MANIFESTS, id, "1.json"), "utf8"))
  const theme = { id, layout: m.layout, defaults: m.defaults }
  const config = r.siteFor(theme)
  const render = { version: 1, variants: m.variants, limits: { banner_max_height_mobile_px: 140, announcement_max_chars: 90, featured_max_products: 8 }, min_storefront_variants: 2 }
  return { mode: "published", theme: { id, version: 1, layout: m.layout, manifest: render }, config }
}

const LIVE = { phone: true, google: true, apple: true, email: false }
const PROVIDERS = { customer_auth_v2: true, ...LIVE, methods: {} }
const policy = (guest) => ({
  sign_in_required: !guest, sign_in_available: true, verified_contact_required: !guest, reason: guest ? null : "business_policy", businesses: [],
  sign_in_methods: LIVE, may_checkout: guest, refusal_reason: guest ? null : "cart_not_signed_in", user_message: null, customer_auth_v2: true,
})

async function store({ theme, guest = false } = {}) {
  const sf = await storefront()
  Object.assign(sf.backend.tenant, { demo_data: false, is_test_business: false })
  sf.backend.providers = PROVIDERS
  sf.backend.policy = policy(guest)
  sf.backend.payment = { payment_providers: [], offline_methods: [{ id: "om_1", provider_id: "pp_offline_sedra", method: "cash_on_delivery", applies_to: "any", name: "Cash on delivery", name_en: "Cash on delivery", name_ar: "الدفع عند الاستلام", instructions_en: null, instructions_ar: null, bank: null }] }
  sf.backend.carts.cart_1 = cartFixture()
  if (theme) sf.backend.site = siteOf(theme)
  return sf
}

/** The sign-in methods offered on the checkout gate, in page order (phone button, then the Google and Apple branded buttons). */
const methodsIn = (html) => [...html.matchAll(/data-(?:method|provider)="(\w+)"/g)].map((m) => m[1])
const detailsForm = (html) => /action="\/checkout\/details"/.test(html)
const NO_PASSWORD_ENTRY = /type="password"|name="password"|Sedra account|\/via\/sedra/i

test("checkout, sign-in required: a dedicated sign-in page with mobile number, Google and Apple in that order, each starting its own flow back to the checkout; no guest, no details form, no password entry", async () => {
  const sf = await store()
  const res = await sf.get("/checkout", { cookie: "fos_cart=cart_1" })
  assert.equal(res.status, 200)
  assert.deepEqual(methodsIn(res.html), ["phone", "google", "apple"])
  for (const m of ["phone", "google", "apple"]) assert.match(res.html, new RegExp(`href="/account/via/${m}\\?next=%2Fcheckout"`))
  assert.match(res.text, /Continue with mobile number/); assert.match(res.text, /Continue with Google/); assert.match(res.text, /Continue with Apple/)
  assert.match(res.html, /<h1>Sign in to continue<\/h1>/); assert.match(res.text, /Your cart is saved/)
  assert.equal(detailsForm(res.html), false)
  assert.doesNotMatch(res.html, NO_PASSWORD_ENTRY); assert.doesNotMatch(res.text, /guest/i)
  assert.match(res.html, /href="https:\/\/sedra\.one\/account\/earlier"/)
})

test("guest checkout is prohibited (owner 2026-12-04): even if a stale Core reported guests allowed, the gate offers no guest button, /checkout/guest is gone and a fos_guest cookie does nothing", async () => {
  const sf = await store({ guest: true })
  const res = await sf.get("/checkout", { cookie: "fos_cart=cart_1" })
  assert.deepEqual(methodsIn(res.html), ["phone", "google", "apple"])
  assert.doesNotMatch(res.html, /checkout\/guest|Continue as guest/i); assert.doesNotMatch(res.text, /guest/i)
  assert.equal(detailsForm(res.html), false)
  const g = await sf.get("/checkout/guest", { cookie: "fos_cart=cart_1" })
  assert.equal(g.status, 404); assert.ok(!g.headers.getSetCookie().some((c) => c.startsWith("fos_guest=")))
  // The old cookie (set by a previous release) no longer opens the details form.
  const after = await sf.get("/checkout", { cookie: "fos_cart=cart_1; fos_guest=cart_1" })
  assert.equal(detailsForm(after.html), false); assert.deepEqual(methodsIn(after.html), ["phone", "google", "apple"])
})

test("checkout, sign-in required: /checkout/guest does not exist and sets no cookie", async () => {
  const sf = await store({ guest: false })
  const g = await sf.get("/checkout/guest", { cookie: "fos_cart=cart_1" })
  assert.equal(g.status, 404)
  assert.ok(!g.headers.getSetCookie().some((c) => c.startsWith("fos_guest=")))
  const res = await sf.get("/checkout", { cookie: "fos_cart=cart_1; fos_guest=cart_1" })
  assert.equal(detailsForm(res.html), false); assert.doesNotMatch(res.html, /checkout\/guest/)
})

test("checkout in Arabic: the same three methods, translated, right-to-left", async () => {
  const sf = await store()
  const res = await sf.get("/checkout", { cookie: "fos_cart=cart_1", lang: "ar" })
  assert.deepEqual(methodsIn(res.html), ["phone", "google", "apple"])
  assert.match(res.html, /dir="rtl"/)
  assert.match(res.text, /المتابعة برقم الهاتف المحمول/); assert.match(res.text, /المتابعة باستخدام Google/); assert.match(res.text, /المتابعة باستخدام Apple/); assert.doesNotMatch(res.text, /كضيف/)
  assert.match(res.text, /هل كان لديك حساب ببريد إلكتروني وكلمة مرور؟/); assert.match(res.text, /استعده/)
})

test("only methods Core reports live are offered (never a button that cannot work)", async () => {
  const sf = await store()
  sf.backend.policy = { ...policy(false), sign_in_methods: { phone: false, google: true, apple: true, email: false } }
  const res = await sf.get("/checkout", { cookie: "fos_cart=cart_1" })
  assert.deepEqual(methodsIn(res.html), ["google", "apple"])
})

test("a signed-in customer goes straight to checkout, no sign-in page", async () => {
  const sf = await store({ guest: true })
  const res = await sf.get("/checkout", { cookie: "fos_cart=cart_1; fos_ct=tok" })
  assert.equal(res.status, 200)
  assert.deepEqual(methodsIn(res.html), [])
  assert.equal(detailsForm(res.html), true)
})

test("store sign-in entry points (header sign-in, account): the same standard, never a password or Sedra account entry", async () => {
  const sf = await store()
  for (const p of ["/account/login", "/account/login?next=%2Fcheckout"]) {
    const res = await sf.get(p, { cookie: "fos_cart=cart_1" })
    // Mobile number first: the store hands over to the mobile number page, which also offers Google and Apple (signin-v2.test.mjs).
    assert.equal(res.status, 303, p); assert.match(res.location, /^\/account\/via\/phone/, p)
  }
  sf.backend.providers = { ...PROVIDERS, phone: false }
  const res = await sf.get("/account/login", { cookie: "fos_cart=cart_1" })
  assert.deepEqual(methodsIn(res.html), ["google", "apple"])
  assert.match(res.text, /Continue with Google/); assert.match(res.text, /Continue with Apple/)
  assert.doesNotMatch(res.html, NO_PASSWORD_ENTRY); assert.doesNotMatch(res.text, /guest/i)
  assert.match(res.html, /href="https:\/\/sedra\.one\/account\/earlier"/)
})

test(`every theme (${THEMES.join(", ")}) presents the same sign-in at checkout`, async () => {
  assert.ok(THEMES.length >= 5, "theme manifests found")
  for (const id of THEMES) {
    const sf = await store({ theme: id })
    const res = await sf.get("/checkout", { cookie: "fos_cart=cart_1" })
    assert.equal(res.status, 200, id)
    assert.deepEqual(methodsIn(res.html), ["phone", "google", "apple"], id)
    assert.equal(detailsForm(res.html), false, id)
    assert.match(res.html, /class="sbtn sbtn-google"/, id)
  }
})

test("v2 off: checkout shows no sign-in gate (details form as before) and the legacy login keeps its entries, with the official Google and Apple buttons", async () => {
  const sf = await store({ guest: true })
  sf.backend.providers = { customer_auth_v2: false, phone: false, google: true, apple: true, email: true, methods: {} }
  sf.backend.policy = { ...policy(true), customer_auth_v2: false }
  const co = await sf.get("/checkout", { cookie: "fos_cart=cart_1" })
  assert.equal(detailsForm(co.html), true); assert.doesNotMatch(co.html, /si-panel|checkout\/guest/)
  assert.match(co.html, /href="\/account\/login\?next=%2Fcheckout"/)
  const g = await sf.get("/checkout/guest", { cookie: "fos_cart=cart_1" })
  assert.equal(g.status, 404); assert.ok(!g.headers.getSetCookie().some((c) => c.startsWith("fos_guest=")))
  const res = await sf.get("/account/login")
  assert.equal(res.status, 200)
  assert.deepEqual(methodsIn(res.html), ["apple", "google"]) // legacy order unchanged
  assert.match(res.html, /class="sbtn sbtn-google"/); assert.match(res.html, /class="sbtn sbtn-apple"/); assert.match(res.html, /fill="#4285F4"/)
  assert.match(res.html, /href="\/account\/via\/sedra"/); assert.match(res.html, /name="email"/) // the legacy entries stay
  assert.ok(res.html.includes(".sbtn-google{background:#fff"))
  assert.doesNotMatch(res.html, /class="btn sso (apple|google)"/)
})

test("v2 store login in Arabic: right-to-left, branded buttons, recovery link in Arabic", async () => {
  const sf = await store()
  sf.backend.providers = { ...PROVIDERS, phone: false }
  const res = await sf.get("/account/login", { lang: "ar" })
  assert.match(res.html, /dir="rtl"/); assert.match(res.text, /المتابعة باستخدام Google/); assert.match(res.text, /استعده/)
  assert.match(res.html, /class="sbtn sbtn-google"/)
})
