/**
 * The store's return from the central sign-in (sedra.one/account) when the browser that comes back does not hold the sign-in's PKCE
 * verifier: production 2026-12-03, Google on an iPhone signed the shopper in centrally, then the store exchange was sent with an empty
 * verifier and refused (401), and the shopper was left signed out. The store now restarts once from the browser that came back.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, cartFixture } from "./helpers/harness.mjs"

const exchanges = (sf) => sf.backend.calls.filter((c) => c.method === "POST" && c.path === "/store/sedra/auth/handoff/exchange")
const cookie = (r, name) => r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))

test("no verifier in this browser: no exchange is sent and the store restarts the sign-in once from here", async () => {
  const sf = await storefront()
  const r = await sf.get("/account/sso?code=one-time")
  assert.equal(r.status, 303); assert.equal(r.location, "/account/via/sedra?retry=1")
  assert.equal(exchanges(sf).length, 0, "an empty verifier is never sent")
  assert.match(cookie(r, "fos_sso_retry"), /^fos_sso_retry=1;.*Max-Age=120/)
  // The restart sets a fresh verifier in this browser and asks the central page, which already holds this browser's session.
  const again = await sf.get(r.location, { cookie: "fos_sso_retry=1" })
  assert.equal(again.status, 302)
  assert.match(cookie(again, "fos_pkce"), /^fos_pkce=[A-Za-z0-9_-]{43};/)
  const u = new URL(again.location)
  assert.equal(u.origin + u.pathname, "https://sedra.one/account/authorize"); assert.equal(u.searchParams.get("via"), null)
})

test("a refused code (verifier replaced, code already used) restarts once; a second failure shows the sign-in page", async () => {
  for (const reason of ["code_mismatch", "invalid_code"]) {
    const sf = await storefront(); sf.backend.exchangeError = reason
    const first = await sf.get("/account/sso?code=one-time", { cookie: "fos_pkce=verifier" })
    assert.equal(first.location, "/account/via/sedra?retry=1", reason)
    const second = await sf.get("/account/sso?code=one-time", { cookie: "fos_pkce=verifier; fos_sso_retry=1" })
    assert.equal(second.location, "/account/login?error=1", reason)
    assert.match(cookie(second, "fos_sso_retry"), /Max-Age=0/)
  }
})

test("a signed-out session is not retried; a good return signs in and clears the retry marker", async () => {
  const sf = await storefront(); sf.backend.exchangeError = "session_revoked"
  const r = await sf.get("/account/sso?code=one-time", { cookie: "fos_pkce=verifier" })
  assert.equal(r.location, "/account/login?error=1")
  assert.equal(cookie(r, "fos_sso_retry"), undefined)
  const ok = await storefront()
  const good = await ok.get("/account/sso?code=one-time", { cookie: "fos_pkce=verifier; fos_sso_retry=1" })
  assert.equal(good.location, "/account")
  assert.ok(cookie(good, "fos_ct"))
  assert.equal(exchanges(ok)[0].body.code_verifier, "verifier")
  assert.match(cookie(good, "fos_sso_retry"), /Max-Age=0/)
})

test("the cart survives the SSO retry: the cart cookie and the return path are never touched, and the shopper ends on /checkout with the cart attached", async () => {
  const sf = await storefront()
  sf.backend.providers = { customer_auth_v2: true, phone: true, apple: true, google: true, email: false, methods: {} }
  sf.backend.carts.cart_1 = cartFixture()
  const jar = "fos_cart=cart_1; fos_next=%2Fcheckout"
  const first = await sf.get("/account/sso?code=one-time", { cookie: jar })
  assert.equal(first.location, "/account/via/sedra?retry=1")
  const dropped = (r, name) => r.headers.getSetCookie().some((c) => c.startsWith(`${name}=`) && /Max-Age=0|=;/.test(c))
  assert.ok(!dropped(first, "fos_cart") && !dropped(first, "fos_next"))
  const again = await sf.get(first.location, { cookie: `${jar}; fos_sso_retry=1` })
  assert.equal(again.status, 302); assert.ok(!dropped(again, "fos_cart") && !dropped(again, "fos_next"))
  assert.equal(new URL(again.location).searchParams.get("cart"), "1", "the central page is told a cart is kept")
  const good = await sf.get("/account/sso?code=one-time", { cookie: `${jar}; fos_pkce=verifier; fos_sso_retry=1` })
  assert.equal(good.location, "/checkout")
  assert.ok(!dropped(good, "fos_cart"))
  assert.ok(sf.backend.calls.some((c) => c.method === "POST" && c.path === "/store/carts/cart_1/customer"), "the cart is attached to the signed-in account")
})

test("a browser that does not keep the store's cookies is stopped after one restart (no redirect loop)", async () => {
  const sf = await storefront()
  const r = await sf.get("/account/via/sedra?retry=1")
  assert.equal(r.status, 303); assert.equal(r.location, "/account/login?error=1")
  assert.equal(cookie(r, "fos_pkce"), undefined, "no new sign-in is started")
  const ok = await sf.get("/account/via/sedra?retry=1", { cookie: "fos_sso_retry=1" })
  assert.equal(ok.status, 302); assert.match(ok.location, /^https:\/\/sedra\.one\/account\/authorize\?/)
})
