/**
 * One sign-out (owner report 2026-12-03, iPhone): signing out on a store also ends the central session, so the next "Account" tap does not
 * sign the shopper straight back in through the hub handoff; signing out on the hub also ends the sedra.one stores' session; and the
 * account menu's Sign out stays visible on a phone (the row wraps instead of scrolling it off screen). Core is stubbed (no network).
 */
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"
import { storefront } from "./helpers/harness.mjs"

const dir = mkdtempSync(join(tmpdir(), "sf-signout-"))
const out = join(dir, "worker.mjs")
await build({ entryPoints: [new URL("../src/session.ts", import.meta.url).pathname], bundle: true, format: "esm", platform: "neutral", outfile: join(dir, "session.mjs"), logLevel: "silent" })
await build({ entryPoints: [new URL("../src/sign-out.ts", import.meta.url).pathname], bundle: true, format: "esm", platform: "neutral", outfile: join(dir, "sign-out.mjs"), logLevel: "silent" })
await build({ entryPoints: [new URL("../src/index.tsx", import.meta.url).pathname], bundle: true, format: "esm", platform: "neutral", external: ["node:*"], outfile: out, jsx: "automatic", jsxImportSource: "hono/jsx", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"], logLevel: "silent" })
writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }))
const worker = (await import(pathToFileURL(out).href)).default

const coreCalls = []
const coreReqs = []
/** How Core answers the revoke call in the stubbed-fetch tests: a status, or "network" for a thrown fetch. */
let revokeAnswer = 200
globalThis.fetch = async (url, init) => {
  coreCalls.push(String(url))
  coreReqs.push({ url: String(url), method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body })
  const u = String(url)
  if (u.includes("/account/sessions/revoke")) {
    if (revokeAnswer === "network") throw new TypeError("fetch failed")
    return new Response(JSON.stringify(revokeAnswer === 200 ? { revoked: true } : { ok: false }), { status: revokeAnswer, headers: { "content-type": "application/json" } })
  }
  const body = u.includes("/sites/resolve") ? { publishable_key: "pk_qashop", address: "qashop", redirect_to: null } : u.includes("/auth/providers") ? { phone: true, email: true, apple: true, google: true } : u.includes("/auth/handoff") ? { code: "handoff-code" } : {}
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
}
const HUB_ENV = { MEDUSA_URL: "https://api.example.test", PUBLISHABLE_KEY: "", ROOT_HOST: "sedra.one" }
const STORE_ENV = { MEDUSA_URL: "https://api.example.test", PUBLISHABLE_KEY: "pk_test_00000000000000000000" }
const call = (url, env, init) => worker.fetch(new Request(url, init), env, { waitUntil() {} })
const cookies = (r) => (typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [r.headers.get("set-cookie") ?? ""])
const cleared = (r, name, path) => cookies(r).some((c) => c.startsWith(`${name}=;`) && /Max-Age=0/i.test(c) && c.includes(`Path=${path}`))
const post = (origin, cookie) => ({ method: "POST", headers: { origin, cookie } })

test("store sign-out at sedra.one/<address> ends the store and central sessions and lands on the store's home page (address layer)", async () => {
  // Through the address layer, as in production: it prefixes the Location and the store cookie paths with /<address>.
  const r = await call("https://sedra.one/qashop/account/logout", HUB_ENV, post("https://sedra.one", "fos_ct=store-token; sedra_ct=central-token; fos_cart=cart_1"))
  assert.equal(r.status, 303)
  assert.equal(r.headers.get("location"), "/qashop", "the base once (it was /qashop/qashop/, a 404)")
  assert.ok(cleared(r, "fos_ct", "/qashop"), cookies(r).join("\n"))
  assert.ok(cleared(r, "fos_cart", "/qashop"))
  assert.ok(cleared(r, "sedra_ct", "/account"), "central session cleared on the same host")
  assert.ok(!cookies(r).some((c) => c.startsWith("fos_lo=")), "nothing to ask the hub: its session is already gone")
  const home = await call("https://sedra.one/qashop/", HUB_ENV)
  assert.notEqual(home.status, 404)
})

test("store sign-out on its own domain cannot reach the central cookie, so its next sign-in asks the hub to sign in afresh", async () => {
  const r = await call("https://shop.example.com/account/logout", STORE_ENV, post("https://shop.example.com", "fos_ct=store-token"))
  assert.equal(r.status, 303)
  assert.equal(r.headers.get("location"), "/")
  assert.ok(cleared(r, "fos_ct", "/"))
  assert.ok(!cookies(r).some((c) => c.startsWith("sedra_ct=")), "no cookie for another site")
  assert.ok(cookies(r).some((c) => c.startsWith("fos_lo=1")))
  // The next sign-in on that store (a store harness; Core stubbed) carries prompt=login once.
  const sf = await storefront()
  const via = await sf.get("/account/via/google", { cookie: "fos_lo=1" })
  assert.equal(via.status, 302)
  const to = new URL(via.location)
  assert.equal(to.origin + to.pathname, "https://sedra.one/account/authorize")
  assert.equal(to.searchParams.get("prompt"), "login")
  assert.ok(cleared(via, "fos_lo", "/"), "asked once")
  const again = await sf.get("/account/via/google")
  assert.equal(new URL(again.location).searchParams.get("prompt"), null, "no prompt without a sign-out")
})

test("the hub honours prompt=login: the old central session is dropped and the shopper signs in, not handed straight back", async () => {
  const q = new URLSearchParams({ host: "shop.example.com", challenge: "c".repeat(43), return: "https://shop.example.com/account/sso", via: "google" })
  coreCalls.length = 0
  const fresh = await call(`https://sedra.one/account/authorize?${q}&prompt=login`, HUB_ENV, { headers: { cookie: "sedra_ct=central-token" } })
  assert.equal(fresh.status, 302)
  assert.match(fresh.headers.get("location"), /^\/account\/signin\/via\/google\?next=/)
  assert.ok(!decodeURIComponent(fresh.headers.get("location")).includes("prompt="), "the return trip carries no prompt (no loop)")
  assert.ok(cleared(fresh, "sedra_ct", "/account"))
  assert.ok(!coreCalls.some((u) => u.includes("/auth/handoff")), "no handoff with the old session")
  const sso = await call(`https://sedra.one/account/authorize?${q}`, HUB_ENV, { headers: { cookie: "sedra_ct=central-token" } })
  assert.equal(sso.headers.get("location"), "https://shop.example.com/account/sso?code=handoff-code", "without a sign-out, single sign-on is unchanged")
})

test("hub sign-out ends the central session; store sessions are scoped to their store and end with its own Sign out", async () => {
  const r = await call("https://sedra.one/account/logout", HUB_ENV, post("https://sedra.one", "sedra_ct=central-token"))
  assert.equal(r.status, 303)
  assert.equal(r.headers.get("location"), "/account/signin")
  assert.ok(cleared(r, "sedra_ct", "/account"))
})

test("on a phone the account menu wraps, so Sign out is on screen (it was the ninth item of a scrolling row)", () => {
  const src = readFileSync(new URL("../src/account.tsx", import.meta.url), "utf8")
  const phone = /@media \(max-width:760px\)\{(\.acct\{[^`]*)\}`/.exec(src)?.[1] ?? ""
  assert.match(phone, /\.acct-nav\{flex-direction:row;flex-wrap:wrap\}/)
  assert.doesNotMatch(phone, /overflow-x:auto|nowrap/)
})

/* ------------------------------------------------------------------ central sign-out marker (sedra_so), stores at sedra.one/<address> */

const jwt = (claims) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`
const now = Math.floor(Date.now() / 1000)
// Cloudflare's HTMLRewriter (the address layer prefixes links in HTML) does not exist in Node: pass HTML through unchanged.
globalThis.HTMLRewriter ??= class { on() { return this } transform(r) { return r } }
/** A store at sedra.one/qashop through the address layer, with the full fixture backend. */
const pathStore = async () => {
  const sf = await storefront({ env: { MEDUSA_URL: "http://backend.test", PUBLISHABLE_KEY: "", ROOT_HOST: "sedra.one", EDGE_CACHE: "0" }, origin: "https://sedra.one" })
  sf.backend.site = { publishable_key: "pk_qashop", address: "qashop", redirect_to: null }
  return sf
}
const sentToken = (sf, t) => sf.backend.calls.some((x) => JSON.stringify(x.headers ?? {}).includes(t))
const setCookies = (r) => r.headers.getSetCookie()

test("hub sign-out leaves a host-wide signed-out marker: Path=/, HttpOnly, Secure, host-only, 90 days", async () => {
  const r = await call("https://sedra.one/account/logout", HUB_ENV, post("https://sedra.one", "sedra_ct=central-token"))
  const m = cookies(r).find((c) => c.startsWith("sedra_so="))
  assert.ok(m, cookies(r).join("\n"))
  assert.match(m, /^sedra_so=\d{10};/)
  for (const part of ["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=7776000"]) assert.ok(m.split(/;\s*/).includes(part), part)
  assert.doesNotMatch(m, /Domain=/i, "host-only: never sent to other sites")
})

test("after a hub sign-out, a store session from before it ends at sedra.one/<address>: cookie and cart cleared, the token never reaches Core", async () => {
  const so = String(now - 60)
  for (const [name, token] of [
    ["signed in before", jwt({ iat: now - 3600, exp: now + 86400 * 30, auth_time: now - 3600 })],
    ["rolled after sign-out, original sign-in before", jwt({ iat: now, exp: now + 86400 * 30, auth_time: now - 3600 })],
    ["unreadable (fail closed)", "not-a-jwt-token-value"],
    ["no time claims (fail closed)", jwt({ sub: "cus_1" })],
  ]) {
    const sf = await pathStore()
    const r = await sf.get("/qashop/account", { cookie: `fos_ct=${token}; fos_cart=cart_1; sedra_so=${so}` })
    const sc = setCookies(r).join(" | ")
    assert.ok(/fos_ct=;[^|]*Max-Age=0[^|]*Path=\/qashop/.test(sc), `${name}: ${r.status} ${sc}`)
    assert.ok(/fos_cart=;[^|]*Max-Age=0[^|]*Path=\/qashop/.test(sc), name)
    assert.equal(r.status, 303, name); assert.equal(r.location, "/qashop/account/login", `${name}: signed out`)
    assert.ok(sf.backend.calls.length > 0 && !sentToken(sf, token), `${name}: the old token reached Core`)
  }
})

test("a sign-in after the hub sign-out stays signed in, and without a marker nothing changes", async () => {
  const fresh = jwt({ iat: now, exp: now + 86400 * 30, auth_time: now })
  for (const cookie of [`fos_ct=${fresh}; sedra_so=${now - 60}`, `fos_ct=${fresh}`]) {
    const sf = await pathStore()
    const r = await sf.get("/qashop/account", { cookie })
    assert.ok(!setCookies(r).some((c) => c.startsWith("fos_ct=;")), cookie)
    assert.ok(sentToken(sf, fresh), `${cookie}: the session is used (${r.status})`)
  }
})

test("supersededBySignOut: auth_time first, then iat; fail closed only when a marker is present", async () => {
  const { supersededBySignOut } = await import(pathToFileURL(join(dir, "session.mjs")).href)
  const m = String(now)
  assert.equal(supersededBySignOut(jwt({ iat: now + 5, auth_time: now - 5 }), m), true)
  assert.equal(supersededBySignOut(jwt({ iat: now - 5 }), m), true)
  assert.equal(supersededBySignOut(jwt({ iat: now + 5 }), m), false)
  assert.equal(supersededBySignOut(jwt({ iat: now }), m), false, "same second: kept")
  assert.equal(supersededBySignOut("garbage", m), true)
  assert.equal(supersededBySignOut("garbage", null), false)
  assert.equal(supersededBySignOut(jwt({ iat: now - 5 }), "not-a-time"), false, "an unreadable marker is ignored")
  assert.equal(supersededBySignOut(undefined, m), false)
})

/* ------------------------------------------------------------------ server-side sign-out (owner decision 2026-12-03): Core ends every session */

const REVOKE_PATH = "/sedra/customer/account/sessions/revoke"
const revokeCalls = () => coreReqs.filter((r) => r.url.includes(REVOKE_PATH))
const authOf = (r) => new Headers(r.headers).get("authorization")
const reset = () => { coreReqs.length = 0; revokeAnswer = 200 }

test("store sign-out on its own domain asks Core to revoke ALL the customer's sessions with the current token, then clears the cookies", async () => {
  reset()
  const token = jwt({ iat: now, exp: now + 86400 * 30, auth_time: now })
  const r = await call("https://shop.example.com/account/logout", STORE_ENV, post("https://shop.example.com", `fos_ct=${token}; fos_cart=cart_1`))
  const rv = revokeCalls()
  assert.equal(rv.length, 1)
  assert.equal(rv[0].method, "POST")
  assert.equal(authOf(rv[0]), `Bearer ${token}`)
  assert.ok(rv[0].url.startsWith("https://api.example.test/sedra/customer/account/sessions/revoke"), rv[0].url)
  assert.equal(r.status, 303)
  assert.ok(cleared(r, "fos_ct", "/") && cleared(r, "fos_cart", "/"))
  assert.ok(cookies(r).some((c) => c.startsWith("fos_lo=1")), "its next sign-in still asks the hub to sign in afresh")
})

test("store sign-out at sedra.one/<address> revokes too, and the hub sign-out revokes with the central token", async () => {
  reset()
  const store = jwt({ iat: now, exp: now + 86400 * 30, auth_time: now })
  const r = await call("https://sedra.one/qashop/account/logout", HUB_ENV, post("https://sedra.one", `fos_ct=${store}; sedra_ct=central-token; fos_cart=cart_1`))
  assert.equal(authOf(revokeCalls()[0]), `Bearer ${store}`, "one call is enough: revocation is per customer")
  assert.equal(revokeCalls().length, 1)
  assert.ok(cleared(r, "fos_ct", "/qashop") && cleared(r, "sedra_ct", "/account"))
  reset()
  const hub = await call("https://sedra.one/account/logout", HUB_ENV, post("https://sedra.one", "sedra_ct=central-token"))
  assert.equal(revokeCalls().length, 1)
  assert.equal(authOf(revokeCalls()[0]), "Bearer central-token")
  assert.equal(hub.status, 303)
  assert.ok(cleared(hub, "sedra_ct", "/account"))
  assert.ok(cookies(hub).some((c) => c.startsWith("sedra_so=")), "the browser-only sign-out marker is kept")
})

test("signing out with no session sends nothing to Core", async () => {
  reset()
  const r = await call("https://shop.example.com/account/logout", STORE_ENV, post("https://shop.example.com", ""))
  assert.equal(revokeCalls().length, 0)
  assert.equal(r.status, 303)
})

test("best effort: if Core fails or is unreachable the cookies are still cleared; a 401 (already revoked) is not a failure", async () => {
  const token = jwt({ iat: now, exp: now + 86400 * 30, auth_time: now })
  const err = console.error
  console.error = () => {}
  try {
    for (const answer of [500, 503, "network"]) {
      reset(); revokeAnswer = answer
      const r = await call("https://shop.example.com/account/logout", STORE_ENV, post("https://shop.example.com", `fos_ct=${token}; fos_cart=cart_1`))
      assert.equal(r.status, 303, String(answer))
      assert.ok(cleared(r, "fos_ct", "/") && cleared(r, "fos_cart", "/"), String(answer))
    }
    reset(); revokeAnswer = 500
    const hub = await call("https://sedra.one/account/logout", HUB_ENV, post("https://sedra.one", "sedra_ct=central-token"))
    assert.ok(cleared(hub, "sedra_ct", "/account") && cookies(hub).some((c) => c.startsWith("sedra_so=")))
  } finally { console.error = err; reset() }
})

test("a failed revoke is logged as storefront.sign_out_revoke_failed with the status only (no token), a 401 is not logged", async () => {
  const token = jwt({ iat: now, exp: now + 86400 * 30, auth_time: now })
  const logged = []
  const err = console.error
  console.error = (...a) => logged.push(a.join(" "))
  try {
    reset(); revokeAnswer = 500
    await call("https://shop.example.com/account/logout", STORE_ENV, post("https://shop.example.com", `fos_ct=${token}`))
    assert.equal(logged.length, 1)
    assert.deepEqual(JSON.parse(logged[0]), { msg: "storefront.sign_out_revoke_failed", status: 500 })
    logged.length = 0; reset(); revokeAnswer = 401
    await call("https://shop.example.com/account/logout", STORE_ENV, post("https://shop.example.com", `fos_ct=${token}`))
    assert.equal(logged.length, 0)
  } finally { console.error = err; reset() }
})

/* ------------------------------------------------------------------ a revoked session ends on a store of any domain (custom domains included) */

const REVOKED = { status: 401, body: { ok: false, status: "error", error: { code: "unauthenticated", message: "Please sign in again", details: { reason: "session_revoked" } } } }
const copied = () => jwt({ iat: now - 3600, exp: now + 86400 * 30, auth_time: now - 3600 })
const cartOf = () => ({ id: "cart_1", items: [], currency_code: "bhd", total: 0, metadata: {} })

test("custom-domain store: Core answers 401 session_revoked to an account page, so the session cookies are dropped and the visitor goes to sign in", async () => {
  const token = copied()
  const sf = await storefront()
  sf.backend.carts.cart_1 = cartOf()
  sf.backend.fail["/sedra/customer/account"] = REVOKED
  const r = await sf.get("/account", { cookie: `fos_ct=${token}; fos_cart=cart_1` })
  const sc = setCookies(r).join(" | ")
  assert.ok(/fos_ct=;[^|]*Max-Age=0/.test(sc), `${r.status} ${sc}`)
  assert.ok(/fos_cart=;[^|]*Max-Age=0/.test(sc), sc)
  assert.equal(r.status, 303)
  assert.equal(r.location, "/account/login")
  assert.ok(sf.backend.calls.some((c) => JSON.stringify(c.headers).includes(token)), "the token reached Core once: that is how the store learns")
})

test("custom-domain store: a 401 the page swallows still ends the session, and the page does not fail", async () => {
  const sf = await storefront()
  sf.backend.carts.cart_1 = cartOf()
  sf.backend.fail["/sedra/customer/account"] = REVOKED
  // The product page reads the wishlist for a signed-in shopper and ignores a failure.
  const r = await sf.get("/products/in-stock-a", { cookie: `fos_ct=${copied()}; fos_cart=cart_1` })
  const sc = setCookies(r).join(" | ")
  assert.equal(r.status, 200)
  assert.ok(/fos_ct=;[^|]*Max-Age=0/.test(sc), `${r.status} ${sc}`)
  assert.ok(/fos_cart=;[^|]*Max-Age=0/.test(sc), sc)
})

test("N3: any other 401 (expired or unknown token) ends the session but keeps the cart cookie; only session_revoked clears the cart too", async () => {
  for (const body of [{ message: "Unauthorized" }, { ok: false, error: { code: "unauthenticated", details: { reason: "session_expired" } } }]) {
    const sf = await storefront()
    sf.backend.carts.cart_1 = cartOf()
    sf.backend.fail["/sedra/customer/account"] = { status: 401, body }
    const r = await sf.get("/account", { cookie: `fos_ct=${copied()}; fos_cart=cart_1` })
    const sc = setCookies(r).join(" | ")
    assert.ok(/fos_ct=;[^|]*Max-Age=0/.test(sc), sc)
    assert.ok(!/fos_cart=;/.test(sc), `the cart is kept: ${sc}`)
  }
})

test("a valid session is untouched, and a 401 with no session sent clears nothing", async () => {
  const sf = await storefront()
  sf.backend.carts.cart_1 = cartOf()
  const ok = await sf.get("/account", { cookie: `fos_ct=${jwt({ iat: now, exp: now + 86400 * 30, auth_time: now })}; fos_cart=cart_1` })
  assert.ok(!setCookies(ok).some((c) => /^fos_(ct|cart)=;/.test(c)), setCookies(ok).join(" | "))
  const anon = await storefront()
  anon.backend.carts.cart_1 = cartOf()
  anon.backend.fail["/sedra/customer/account"] = REVOKED
  const r = await anon.get("/products/in-stock-a", { cookie: "fos_cart=cart_1" })
  assert.ok(!setCookies(r).some((c) => /^fos_cart=;/.test(c)), "an anonymous visitor keeps the guest cart")
})

test("an old session token is never sent to the public sign-in reads, so a stale cookie cannot break signing in again", async () => {
  const sf = await storefront()
  sf.backend.fail["/sedra/customer/account"] = REVOKED
  const r = await sf.get("/account/login", { cookie: `fos_ct=${copied()}` })
  assert.notEqual(r.status, 500)
  const providers = sf.backend.calls.filter((c) => c.path.includes("/sedra/customer/auth/providers"))
  assert.ok(providers.length > 0)
  assert.ok(providers.every((c) => !JSON.stringify(c.headers).toLowerCase().includes("authorization")))
})

test("the session cookie of a sign-in made in the same response is not undone by an earlier 401", async () => {
  const { setsSessionCookie } = await import(pathToFileURL(join(dir, "sign-out.mjs")).href)
  const h = new Headers(); h.append("set-cookie", "fos_ct=newtoken; Path=/; HttpOnly")
  assert.equal(setsSessionCookie(h), true)
  const e = new Headers(); e.append("set-cookie", "fos_ct=; Max-Age=0; Path=/")
  assert.equal(setsSessionCookie(e), false)
  assert.equal(setsSessionCookie(new Headers()), false)
})
