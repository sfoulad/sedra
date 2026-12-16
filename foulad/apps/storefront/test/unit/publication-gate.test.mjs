/**
 * The live publication gate (owner decisions 2026-12-16, PR 365): every storefront page render reads Core's live
 * storefront state once, whatever HTML_CACHE and EDGE_CACHE say, and an unpublished, suspended or unreadable site is the
 * store-offline 503 on the very next request, whatever the cached tenant and site reads (or any stored page) say.
 *   node --test test/unit/publication-gate.test.mjs
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, ENV } from "../helpers/harness.mjs"

const LIVE = { state: "live", can_transact: true, cache_version: null, live_version: "lv-a" }
const GATE = "/store/sedra/storefront-state"
const gateCalls = (sf) => sf.backend.calls.filter((c) => c.path.startsWith(GATE))
const MODES = { "flag off": ENV, "HTML_CACHE=1": { ...ENV, HTML_CACHE: "1" }, "EDGE_CACHE=0": { ...ENV, EDGE_CACHE: "0" }, "HTML_CACHE=1 and EDGE_CACHE=0": { ...ENV, HTML_CACHE: "1", EDGE_CACHE: "0" } }
const PAGES = ["/", "/products", "/products/in-stock-a", "/pages/about", "/search", "/cart", "/checkout", "/sitemap.xml", "/no-such-page", "/products?category=pcat_1"]

test("unpublished: every page render is the store-offline 503 in every cache mode, with exactly one live gate read per request", async () => {
  for (const [mode, env] of Object.entries(MODES)) {
    const sf = await storefront({ env })
    sf.backend.gate = { ...LIVE, state: "unpublished", cache_version: env.HTML_CACHE ? "v1" : null }
    for (const path of PAGES) {
      const before = gateCalls(sf).length
      const r = await sf.get(path)
      assert.equal(r.status, 503, `${mode} ${path}`)
      assert.equal(r.headers.get("cache-control"), "no-store", `${mode} ${path}`)
      assert.ok(r.headers.get("retry-after"), `${mode} ${path}`)
      assert.equal(gateCalls(sf).length - before, 1, `${mode} ${path}: one gate read`)
    }
  }
})

test("a primed cache never overrides the gate: live pages and edge-cached tenant and site, then unpublished or suspended with the SAME version, is the 503 next request", async () => {
  for (const [mode, env] of Object.entries(MODES)) {
    for (const [name, flip] of Object.entries({
      unpublished: (b) => { b.gate = { ...LIVE, state: "unpublished", cache_version: env.HTML_CACHE ? "v1" : null } },
      suspended: (b) => { b.fail[GATE] = { status: 403, body: { message: "This store is not available" } } },
    })) {
      const sf = await storefront({ env })
      sf.backend.gate = { ...LIVE, cache_version: env.HTML_CACHE ? "v1" : null }
      for (const path of ["/", "/products", "/search", "/pages/about"]) assert.notEqual((await sf.get(path)).status, 503, `${mode} warm ${path}`)
      const warm = sf.backend.calls.length
      flip(sf.backend)
      for (const path of ["/", "/products", "/search", "/pages/about", "/products/in-stock-a"]) {
        const r = await sf.get(path)
        assert.equal(r.status, 503, `${mode} ${name} ${path}`)
        assert.doesNotMatch(r.html, /In stock|BHD/, `${mode} ${name} ${path}: no catalog content`)
      }
      assert.ok(sf.backend.calls.length > warm)
    }
  }
})

test("unknown or unreadable publication state fails closed in every cache mode: 500, 429, 403, 404 (old Core), malformed, unknown state, missing version, timeout", async () => {
  const bad = {
    "core 500": (b) => { b.fail[GATE] = { status: 500 } },
    "rate limited 429": (b) => { b.fail[GATE] = { status: 429 } },
    "forbidden 403": (b) => { b.fail[GATE] = { status: 403 } },
    "old core 404": (b) => { b.fail[GATE] = { status: 404 } },
    "network error": (b) => { b.fail[GATE] = "network" },
    "unknown state": (b) => { b.gate = { ...LIVE, state: "maybe" } },
    "no state": (b) => { b.gate = {} },
    "can_transact not boolean": (b) => { b.gate = { ...LIVE, can_transact: "yes" } },
    "missing live_version": (b) => { b.gate = { state: "live", can_transact: true, cache_version: null } },
    "empty live_version": (b) => { b.gate = { ...LIVE, live_version: "" } },
    "null body": (b) => { b.gate = null },
  }
  for (const [mode, env] of Object.entries(MODES)) {
    for (const [name, apply] of Object.entries(bad)) {
      const sf = await storefront({ env })
      sf.backend.gate = LIVE
      assert.equal((await sf.get("/")).status, 200, `${mode} control`)
      apply(sf.backend)
      for (const path of ["/", "/products", "/cart", "/sitemap.xml"]) {
        const r = await sf.get(path)
        assert.equal(r.status, 503, `${mode} ${name} ${path}`)
        assert.equal(r.headers.get("retry-after"), "60", `${mode} ${name}`)
        assert.equal(r.headers.get("cache-control"), "no-store")
      }
    }
  }
})

test("a gate read that does not answer within its 2 s timeout is the store-offline 503, never a page", async () => {
  const sf = await storefront()
  sf.backend.gate = LIVE
  assert.equal((await sf.get("/")).status, 200)
  sf.backend.fail[GATE] = "timeout"
  const t0 = Date.now()
  const r = await sf.get("/")
  assert.equal(r.status, 503)
  assert.ok(Date.now() - t0 < 2_900, "the gate's own 2 s limit, not the 3 s of ordinary reads")
})

test("a commercial lock blocks transactions but does not take the public site offline (every cache mode)", async () => {
  for (const [mode, env] of Object.entries(MODES)) {
    const sf = await storefront({ env })
    sf.backend.gate = { ...LIVE, can_transact: false, cache_version: env.HTML_CACHE ? "v1" : null }
    for (const path of ["/", "/products", "/products/in-stock-a"]) assert.equal((await sf.get(path)).status, 200, `${mode} ${path}`)
  }
})

test("never_published renders as before (there is no published site to hide); all reads are live", async () => {
  const sf = await storefront()
  sf.backend.gate = { ...LIVE, state: "never_published" }
  assert.equal((await sf.get("/")).status, 200)
})

test("paths that are not page renders make no gate read: static files, health, robots, language switch, POSTs", async () => {
  const sf = await storefront()
  sf.backend.gate = { ...LIVE, state: "unpublished" }
  for (const path of ["/health", "/robots.txt", "/lang/ar", "/favicon.ico", "/apple-touch-icon.png", "/app.css", "/x.js", "/fonts/a.woff2", "/map.js.map", "/_sedra/edge-health"]) {
    const r = await sf.get(path)
    assert.notEqual(r.status, 500, path)
  }
  assert.equal(gateCalls(sf).length, 0, "none of them touched the gate")
  assert.equal((await sf.get("/health")).status, 200)
  assert.equal((await sf.get("/robots.txt")).status, 200, "robots.txt answers while the site is offline")
  await sf.post("/cart/update", { line_id: "li_1", quantity: "1" })
  assert.equal(gateCalls(sf).length, 0, "a POST is enforced by Core, not gated here")
})

test("offline-exempt paths (account, orders, payment return) stay reachable for an unpublished site, but an unreadable gate closes them too", async () => {
  const sf = await storefront()
  sf.backend.gate = { ...LIVE, state: "unpublished" }
  assert.equal((await sf.get("/account/login")).status, 200)
  assert.equal((await sf.get("/")).status, 503)
  sf.backend.fail[GATE] = { status: 500 }
  assert.equal((await sf.get("/account/login")).status, 503)
})

test("a preview (valid token, Core's site read in preview mode) of an unpublished site still renders; an unverified token is the 503", async () => {
  const sf = await storefront()
  sf.backend.gate = { ...LIVE, state: "unpublished" }
  sf.backend.site = { mode: "preview", theme: {}, config: null }
  const ok = await sf.get("/?preview=tok_1234567890")
  assert.equal(ok.status, 200)
  sf.backend.site = null
  sf.backend.fail["/store/sedra/site"] = { status: 401, body: { message: "Invalid or expired preview token" } }
  for (const o of [{}, { cookie: "fos_preview=tok_1234567890" }]) {
    const bad = await sf.get("/?preview=tok_1234567890", o)
    assert.equal(bad.status, 503, "Core refused the token: nothing of the site shows")
  }
  assert.equal((await sf.get("/")).status, 503, "no token at all")
})

test("the gate read is unsigned, uncached and asks for the stamp only with the HTML cache", async () => {
  for (const [mode, env] of Object.entries(MODES)) {
    const sf = await storefront({ env: { ...env, SEDRA_STOREFRONT_IP_SECRET: "s".repeat(40) } })
    sf.backend.gate = { ...LIVE, cache_version: "v1" }
    await sf.get("/", { headers: { "cf-connecting-ip": "203.0.113.7" } })
    await sf.get("/", { headers: { "cf-connecting-ip": "203.0.113.7" } })
    const g = gateCalls(sf)
    assert.equal(g.length, 2, `${mode}: one read per request, never reused across requests`)
    for (const c of g) {
      assert.equal(c.headers["x-sedra-client-ip"], undefined)
      assert.equal(c.headers["x-sedra-client-ip-sig"], undefined)
      assert.equal(c.path.endsWith("?stamp=0"), !(env.HTML_CACHE && env.EDGE_CACHE !== "0"), `${mode}: stamp only for the HTML cache`)
    }
  }
})
