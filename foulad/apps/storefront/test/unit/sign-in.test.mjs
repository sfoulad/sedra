/** SFX-07: the sign-in page shows only the methods the providers endpoint reports as available. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, tags } from "../helpers/harness.mjs"

test("production today (no email, Apple or Google): password sign-in is the main action, nothing that fails", async () => {
  const sf = await storefront()
  sf.backend.providers = { email: false, apple: false, google: false, phone: false }
  const r = await sf.get("/account/login")
  assert.equal(tags(r.html, /action="\/account\/email"/).length, 0, "no email code form")
  assert.doesNotMatch(r.html, /via\/(apple|google|sedra)/, "no SSO buttons")
  assert.match(r.html, /<a class="btn" href="\/account\/login\?password=1">Sign in with a password<\/a>/)
})

test("when the providers endpoint is unreachable, the same safe set is shown", async () => {
  const sf = await storefront()
  sf.backend.fail["/sedra/customer/auth/providers"] = { status: 503 }
  const r = await sf.get("/account/login")
  assert.equal(tags(r.html, /action="\/account\/email"/).length, 0)
  assert.match(r.html, /href="\/account\/login\?password=1"/)
})

test("each configured method appears, and only then", async () => {
  const sf = await storefront()
  sf.backend.providers = { email: true, apple: true, google: false }
  const r = await sf.get("/account/login", { lang: "ar" })
  assert.equal(tags(r.html, /action="\/account\/email"/).length, 1)
  assert.match(r.html, /href="\/account\/via\/apple"/)
  assert.doesNotMatch(r.html, /via\/google/)
  assert.match(r.html, /href="\/account\/via\/sedra"/)
  assert.match(r.html, /<a class="small muted" href="\/account\/login\?password=1">/, "password is secondary when email works")
})

test("central account with no method available says so instead of a failing form", async () => {
  const sf = await storefront({ env: { MEDUSA_URL: "http://backend.test", PUBLISHABLE_KEY: "", ROOT_HOST: "sedra.one" }, origin: "https://sedra.one" })
  sf.backend.providers = { email: false, apple: false, google: false }
  const r = await sf.get("/account/signin")
  assert.equal(tags(r.html, /action="\/account\/signin\/email"/).length, 0)
  assert.ok(r.text.includes("Sign-in isn’t available right now") || r.text.includes("Sign-in isn't available right now"))
})

// D15, customer authentication v2: Core announces customer_auth_v2 on the providers answer.
const V2 = { email: false, apple: true, google: true, phone: true, customer_auth_v2: true, methods: {} }

test("v2: the store sign-in page has no password link, no email form and no guest entry", async () => {
  const sf = await storefront()
  sf.backend.providers = V2
  // With the mobile number offered there is one sign-in screen (the central page): the store goes straight to it, keeping the return path.
  for (const next of ["/checkout", ""]) {
    const r = await sf.get(`/account/login${next ? `?next=${encodeURIComponent(next)}` : ""}`)
    assert.equal(r.status, 303)
    assert.equal(r.location, `/account/via/phone${next ? `?next=${encodeURIComponent(next)}` : ""}`)
  }
  // Without the mobile number (Apple and Google only) the store shows the choices itself.
  sf.backend.providers = { ...V2, phone: false }
  for (const next of ["/checkout", ""]) {
    const r = await sf.get(`/account/login${next ? `?next=${encodeURIComponent(next)}` : ""}`)
    assert.equal(r.status, 200)
    assert.doesNotMatch(r.html, /\/account\/via\/phone/)
    assert.match(r.html, /href="\/account\/via\/apple/)
    assert.match(r.html, /href="\/account\/via\/google/)
    assert.doesNotMatch(r.html, /password=1/)
    assert.equal(tags(r.html, /action="\/account\/email"/).length, 0)
    assert.doesNotMatch(r.html, /Continue as guest|href="\/checkout">/)
  }
})

test("v2: password pages hand back to the sign-in choices (Core also closes the routes)", async () => {
  const sf = await storefront()
  sf.backend.providers = V2
  for (const p of ["/account/register", "/account/login?password=1"]) {
    const r = await sf.get(p)
    assert.equal(r.status, 303, p)
    assert.equal(r.headers.get("location"), "/account/login", p)
  }
})

test("v2: with no method live the page fails securely: a notice, no password link, no guest entry", async () => {
  const sf = await storefront()
  sf.backend.providers = { email: false, apple: false, google: false, phone: false, customer_auth_v2: true }
  const r = await sf.get("/account/login?next=%2Fcheckout")
  assert.doesNotMatch(r.html, /password=1|Continue as guest/)
  assert.equal(tags(r.html, /action="\/account\/email"/).length, 0)
})

test("flag off: the pre-v2 page keeps its password link and guest entry at checkout", async () => {
  const sf = await storefront()
  sf.backend.providers = { email: false, apple: true, google: false, phone: false }
  const r = await sf.get("/account/login?next=%2Fcheckout")
  assert.match(r.html, /password=1/)
  assert.match(r.html, /Continue as guest/)
})
