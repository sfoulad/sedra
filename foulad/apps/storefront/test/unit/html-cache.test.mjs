/**
 * Anonymous HTML cache (AR-03 phase B). Offline: the Worker is bundled with esbuild, Core is a stubbed fetch and the
 * Workers Cache API is a fake `caches.default`.
 *   node --test test/unit/html-cache.test.mjs
 */
import test, { before, after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { build } from "esbuild"

const ON = { MEDUSA_URL: "http://backend.test", PUBLISHABLE_KEY: "pk_a", HTML_CACHE: "1" }
const ADDR = { ...ON, PUBLISHABLE_KEY: "", ROOT_HOST: "sedra.one" }
let dir, gen = 0, workerFile, htmlFile, cookieAppFile, sieAppFile
const realFetch = globalThis.fetch
const realNow = Date.now

const bundle = async (entry, name) => {
  const out = join(dir, `${name}.mjs`)
  await build({
    entryPoints: [fileURLToPath(new URL(`../../src/${entry}`, import.meta.url))],
    bundle: true, format: "esm", platform: "neutral", target: "es2022", external: ["node:*"], outfile: out, logLevel: "silent",
    jsx: "automatic", jsxImportSource: "hono/jsx", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"],
  })
  return out
}
const fresh = async (file) => import(pathToFileURL(file).href + "?g=" + gen++)

class FakeCache {
  constructor() { this.store = new Map(); this.puts = [] }
  async match(key) { const e = this.store.get(String(key)); return e ? new Response(e.body, { headers: e.headers }) : undefined }
  async put(key, res) {
    const body = await res.text()
    this.puts.push({ key: String(key), body })
    this.store.set(String(key), { body, headers: Object.fromEntries(res.headers) })
  }
  htmlPuts() { return this.puts.filter((p) => p.key.includes("/__sedra-html/")) }
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "storefront-html-test-"))
  workerFile = await bundle("index.tsx", "worker")
  htmlFile = await bundle("html-cache.ts", "html")
  // A minimal app behind the real middleware: one allow-listed page sets a cookie, one does not.
  const entry = join(dir, "cookie-app.ts")
  writeFileSync(entry, `
    import { Hono } from "hono"
    import { setCookie } from "hono/cookie"
    import { htmlCache } from ${JSON.stringify(fileURLToPath(new URL("../../src/html-cache.ts", import.meta.url)))}
    import { publicationGate } from ${JSON.stringify(fileURLToPath(new URL("../../src/publication-gate.ts", import.meta.url)))}
    const app = new Hono()
    const failClosed = (c) => { c.set("storeOffline", true); return c.text("offline", 503) }
    app.use("*", publicationGate({ store: () => ({ gate: async () => ({ state: "live", can_transact: true, cache_version: "v1", live_version: "lv1" }) }), failClosed }))
    app.use("*", htmlCache({ refetch: (r, e, x) => app.fetch(r, e, x), failClosed }))
    app.get("/", (c) => { setCookie(c, "fos_recent", "tea", { path: "/" }); return c.html("<p>sets a cookie</p>") })
    app.get("/products", (c) => c.html("<p>no cookie</p>"))
    export default app
  `)
  const out = join(dir, "cookie-app.mjs")
  await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "neutral", target: "es2022", external: ["node:*"], jsx: "automatic", jsxImportSource: "hono/jsx", outfile: out, logLevel: "silent", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"], nodePaths: [fileURLToPath(new URL("../../node_modules", import.meta.url))] })
  cookieAppFile = out
  // A minimal app behind the real middleware whose pages can be made to fail (5xx) and can record Core reads.
  const sieEntry = join(dir, "sie-app.ts")
  writeFileSync(sieEntry, `
    import { Hono } from "hono"
    import { htmlCache } from ${JSON.stringify(fileURLToPath(new URL("../../src/html-cache.ts", import.meta.url)))}
    import { publicationGate } from ${JSON.stringify(fileURLToPath(new URL("../../src/publication-gate.ts", import.meta.url)))}
    export { Obs } from ${JSON.stringify(fileURLToPath(new URL("../../src/edge.ts", import.meta.url)))}
    export const ctl = { fail: false, offline: false, reads: [], cacheControl: null, gate: () => ({ state: "live", can_transact: true, cache_version: "v1", live_version: "lv1" }), gateCalls: 0, live: [] }
    const app = new Hono()
    const failClosed = (c) => { c.set("storeOffline", true); return c.text("offline-503", 503) }
    app.use("*", publicationGate({ store: () => { const s = { get live() { return false }, set live(v) { ctl.live.push(v) }, gate: async () => { ctl.gateCalls++; const g = ctl.gate(); if (g instanceof Error) throw g; return g } }; return s }, failClosed }))
    app.use("*", htmlCache({ refetch: (r, e, x) => app.fetch(r, e, x), failClosed }))
    const page = (c, body) => {
      for (const name of ctl.reads) c.env.OBS?.record({ name, ms: 0, cache: "miss", status: 200 })
      if (ctl.offline) { c.set("storeOffline", true); return c.text("closed-503", 503) }
      if (ctl.fail) return c.text("down", 503)
      const res = c.html(body)
      if (ctl.cacheControl) res.headers.set("cache-control", ctl.cacheControl)
      return res
    }
    app.get("/search", (c) => page(c, "<p>search form</p>"))
    for (const p of ["/cart", "/checkout", "/account", "/order/o1"]) app.get(p, (c) => page(c, "<p>private " + p + "</p>"))
    app.get("/products/:h", (c) => page(c, "<p>a product</p>"))
    export default app
  `)
  sieAppFile = join(dir, "sie-app.mjs")
  await build({ entryPoints: [sieEntry], bundle: true, format: "esm", platform: "neutral", target: "es2022", external: ["node:*"], jsx: "automatic", jsxImportSource: "hono/jsx", outfile: sieAppFile, logLevel: "silent", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"], nodePaths: [fileURLToPath(new URL("../../node_modules", import.meta.url))] })
  globalThis.HTMLRewriter = class { on() { return this } transform(r) { return r } }
})
after(() => {
  globalThis.fetch = realFetch
  Date.now = realNow
  delete globalThis.caches
  if (dir) rmSync(dir, { recursive: true, force: true })
})

let cache, log, state
beforeEach(() => {
  cache = new FakeCache()
  globalThis.caches = { default: cache }
  Date.now = realNow
  log = []
  state = { version: "v1", name: "Shop", price: 2, tenantHeaders: {}, fail: {}, publication: "live", canTransact: true, suspended: false }
})

const json = (b, init = {}) => new Response(JSON.stringify(b), { status: init.status ?? 200, headers: { "content-type": "application/json", ...(init.headers ?? {}) } })

/** Core stub: per-business data keyed by publishable key; `state` drives the version, price and failures. */
function core() {
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    const pk = (init.headers ?? {})["x-publishable-api-key"] ?? ""
    log.push({ path: u.pathname, pk, query: u.search, hdrs: init.headers ?? {} })
    if (state.fail[u.pathname]) return json({ message: "down" }, { status: state.fail[u.pathname] })
    if (u.pathname === "/store/sedra/tenant" && state.suspended) return json({ message: "This store is not available" }, { status: 403 })
    if (u.pathname === "/store/sedra/tenant") return json({ tenant: { name: `${state.name} ${pk}`, default_locale: "en", region_id: `reg_${pk}`, currency_code: "bhd", cache_version: state.version } }, { headers: state.tenantHeaders })
    if (u.pathname === "/store/sedra/storefront-state") {
      if (state.suspended) return json({ message: "This store is not available" }, { status: 403 })
      return json({ state: { state: state.publication, can_transact: state.canTransact, cache_version: u.searchParams.get("stamp") === "0" ? null : state.version, live_version: `lv-${state.publication}-${state.canTransact}` } }, { headers: { "cache-control": "no-store" } })
    }
    if (u.pathname === "/store/sedra/site") {
      if (state.publication === "unpublished") return json({ site: { mode: "unpublished", published_state: "unpublished", theme: {}, config: null, unavailable: { since: "2026-12-16T10:00:00.000Z", branding: { store_name: { en: "Closed Shop", ar: null }, logo_url: null }, contact: { phone: "+97312345678" } } } })
      return json({ site: null })
    }
    if (u.pathname === "/store/sedra/categories") return json({ product_categories: [] })
    if (u.pathname === "/store/sedra/delivery-options") return json({ options: [] })
    if (u.pathname === "/store/sedra/payment-providers") return json({ payment_providers: [], offline_methods: [] })
    if (u.pathname === "/store/products") {
      const p = { id: "prod_1", title: `Tea ${pk}`, handle: u.searchParams.get("handle") ?? "tea", variants: [{ id: "var_1", calculated_price: { calculated_amount: state.price, currency_code: "bhd" }, manage_inventory: false }] }
      return json({ products: [p], count: 1 })
    }
    if (u.pathname.startsWith("/store/carts/")) return json({ cart: { id: "cart_1", items: [{ id: "li_1", quantity: 1, unit_price: 2, title: "Secret cart line" }], currency_code: "bhd", metadata: {} } })
    if (u.pathname === "/sedra/sites/resolve") {
      const a = u.searchParams.get("address")
      return a === "shop" || a === "other" ? json({ publishable_key: `pk_${a}`, address: a, redirect_to: null }) : json(null, { status: 404 })
    }
    return json({})
  }
}

const DEBUG_TOKEN = "debug_token_for_tests_0123456789"
const ctxStub = () => { const waits = []; return { waits, waitUntil: (p) => waits.push(p), passThroughOnException() {} } }
async function get(w, path, { env = ON, cookie, host = "store.test", headers = {} } = {}) {
  const ctx = ctxStub()
  // Server-Timing (which carries the html result) only for a debug request (main's rule).
  const res = await w.fetch(new Request(`https://${host}${path}`, { headers: { "x-sedra-debug": DEBUG_TOKEN, ...(cookie ? { cookie } : {}), ...headers } }), { EDGE_HEALTH_TOKEN: DEBUG_TOKEN, ...env }, ctx)
  const body = await res.text()
  await Promise.allSettled(ctx.waits)
  return { res, body, html: /html;desc="([a-z-]+)"/.exec(res.headers.get("server-timing") ?? "")?.[1] ?? null }
}

// ---------- request rules ----------

test("only anonymous GETs of allow-listed public pages with allow-listed parameters are cacheable", async () => {
  const h = await fresh(htmlFile)
  const ok = (path, search = "", cookie = null) => h.classifyRequest("GET", path, search, cookie, null).cacheable
  for (const p of ["/", "/products", "/products/tea", "/pages/about", "/search"]) assert.ok(ok(p), p)
  assert.ok(ok("/products", "?category=pcat_01ABC&lang=ar&sort=price_low"))
  assert.ok(ok("/products/tea", "?variant=variant_01ABC"))
  assert.ok(ok("/", "", "fos_lang=ar; __cf_bm=abc"), "language and Cloudflare bot cookies are neutral")
  // Never: account, cart, checkout, order status, sign-in, language switch, sitemap, anything unknown.
  for (const p of ["/cart", "/checkout", "/checkout/return", "/account", "/account/login", "/account/orders/o_1", "/order/o_1", "/lang/ar", "/sitemap.xml", "/robots.txt", "/health", "/products/tea/extra"]) assert.equal(ok(p), false, p)
  // Never with a personal or unknown cookie.
  for (const c of ["fos_cart=cart_1", "fos_ct=tok", "fos_preview=tok_1234567890", "sedra_ct=tok", "fos_recent=tea", "fos_last_order=o_1", "session=x", "fos_lang=xx", "fos_lang=ar; fos_cart=c"]) assert.equal(ok("/", "", c), false, c)
  // Never with search, preview, tracking, error or duplicate parameters.
  for (const q of ["?q=tea", "?preview=tok_1234567890", "?utm_source=x", "?error=promo", "?lang=ar&lang=en", "?lang=xx", "?next=/x", "?cart_id=c"]) assert.equal(ok("/products", q), false, q)
  // Values are checked: sort is one of three, category and variant are ids (no unbounded key space).
  for (const q of ["?sort=cheapest", "?sort=", "?category=../x", "?category=c1", "?category=" + "a".repeat(300)]) assert.equal(ok("/products", q), false, q)
  for (const q of ["?variant=x", "?variant=variant_<script>"]) assert.equal(ok("/products/tea", q), false, q)
  assert.equal(h.classifyRequest("POST", "/", "", null, null).cacheable, false)
  assert.equal(h.classifyRequest("HEAD", "/", "", null, null).cacheable, false)
  assert.equal(h.classifyRequest("GET", "/", "", null, "Bearer x").cacheable, false)
  // Only the canonical spelling is cacheable (sorted, standard encoding): no unlimited keys from equivalent spellings.
  assert.equal(h.classifyRequest("GET", "/products", "?category=pcat_1&sort=newest", null, null).query, "category=pcat_1&sort=newest")
  for (const q of ["?sort=newest&category=pcat_1", "?lang=en&&&", "?lang=en&", "?&lang=en", "?%6Cang=en", "?lang=%65n", "?lang=en=", "?lang"]) {
    const v = h.classifyRequest("GET", "/products", q, null, null)
    assert.equal(v.cacheable, false, q)
  }
})

test("keys separate hosts, addresses, paths, queries, locales, currencies, builds, versions and businesses", async () => {
  const h = await fresh(htmlFile)
  const base = { scheme: "https:", host: "a.test", port: "", base: "", path: "/products/tea", query: "", locale: "default", currency: "default", build: "b1", version: "v1", pk: "pk_a" }
  const k = h.htmlCanonicalKey(base)
  for (const v of [{ scheme: "http:" }, { port: "8443" }, { host: "b.test" }, { base: "/shop" }, { path: "/products/coffee" }, { query: "lang=ar" }, { locale: "ar" }, { currency: "sar" }, { build: "b2" }, { version: "v2" }, { pk: "pk_b" }]) {
    assert.notEqual(h.htmlCanonicalKey({ ...base, ...v }), k, JSON.stringify(v))
  }
  assert.match(await h.htmlKeyUrl(base), /^https:\/\/a\.test\/__sedra-html\/v1\/[0-9a-f]{64}$/)
})

test("responses with Set-Cookie, non-200 or non-HTML are never stored", async () => {
  const h = await fresh(htmlFile)
  assert.equal(h.storableResponse(new Response("<p>x</p>", { headers: { "content-type": "text/html", "set-cookie": "a=b" } })), false)
  assert.equal(h.storableResponse(new Response("<p>x</p>", { status: 404, headers: { "content-type": "text/html" } })), false)
  assert.equal(h.storableResponse(new Response("<p>x</p>", { status: 503, headers: { "content-type": "text/html" } })), false)
  assert.equal(h.storableResponse(new Response("{}", { headers: { "content-type": "application/json" } })), false)
  assert.equal(h.storableResponse(new Response("<p>x</p>", { headers: { "content-type": "text/html; charset=UTF-8" } })), true)
})

// ---------- worker behaviour ----------

test("off unless HTML_CACHE=1 (kill switch), and EDGE_CACHE=0 also turns it off", async () => {
  core()
  const w = (await fresh(workerFile)).default
  for (const env of [{ ...ON, HTML_CACHE: undefined }, { ...ON, EDGE_CACHE: "0" }]) {
    const r = await get(w, "/products/tea", { env })
    assert.equal(r.res.status, 200)
    assert.equal(r.html, null)
  }
  assert.equal(cache.htmlPuts().length, 0)
})

test("second anonymous view is a hit: no Core read, no render; shoppers still get private, no-store and Vary: Cookie", async () => {
  core()
  const w = (await fresh(workerFile)).default
  const a = await get(w, "/search")
  assert.equal(a.html, "miss")
  const n = log.length
  const b = await get(w, "/search")
  assert.equal(b.html, "hit")
  assert.deepEqual(log.slice(n).map((l) => l.path), ["/store/sedra/storefront-state"], "a hit costs exactly one Core call: the live publication gate")
  assert.equal(b.body, a.body)
  assert.equal(b.res.headers.get("cache-control"), "private, no-store")
  assert.match(b.res.headers.get("vary") ?? "", /Cookie/)
  assert.match(b.res.headers.get("content-security-policy") ?? "", /script-src 'none'/, "security headers are added to hits too")
  assert.equal(b.res.headers.get("set-cookie"), null)
})

test("no caching with any personal cookie: cart, customer, preview, central account, recent searches", async () => {
  core()
  const w = (await fresh(workerFile)).default
  for (const cookie of ["fos_cart=cart_1", "fos_ct=tok_customer", "sedra_ct=tok", "fos_recent=tea", "fos_preview=tok_1234567890"]) {
    const r = await get(w, "/search", { cookie })
    assert.equal(r.html, "bypass", cookie)
  }
  assert.equal(cache.htmlPuts().length, 0)
  // A cached anonymous page is never served to a shopper with a cart.
  await get(w, "/search")
  const withCart = await get(w, "/search", { cookie: "fos_cart=cart_1" })
  assert.equal(withCart.html, "bypass")
})

test("cart, checkout, account, order status and search results are never cached", async () => {
  core()
  const w = (await fresh(workerFile)).default
  for (const p of ["/cart", "/checkout", "/account/login", "/order/order_1", "/products?q=tea", "/lang/ar?next=/"]) {
    await get(w, p)
    await get(w, p)
  }
  assert.equal(cache.htmlPuts().length, 0)
  assert.ok(!cache.puts.some((p) => /Secret cart line/.test(p.body)))
})

test("isolation: hosts, addresses, locales and businesses each get their own page", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await get(w, "/search", { host: "a.test" })
  const b = await get(w, "/search", { host: "b.test", env: { ...ON, PUBLISHABLE_KEY: "pk_b" } })
  assert.equal(b.html, "miss")
  assert.match(b.body, /Shop pk_b/)
  assert.doesNotMatch(b.body, /pk_a/)
  // Same origin, two addresses (sedra.one/<address>): separate pages, each with its own business.
  const s1 = await get(w, "/shop/search", { env: ADDR, host: "sedra.one" })
  const s2 = await get(w, "/other/search", { env: ADDR, host: "sedra.one" })
  assert.equal(s2.html, "miss")
  assert.match(s1.body, /Shop pk_shop/)
  assert.match(s2.body, /Shop pk_other/)
  assert.doesNotMatch(s2.body, /pk_shop/)
  // Locale by query and by cookie: separate entries, and the Arabic page is never served for English.
  const en = await get(w, "/search?lang=en")
  const ar = await get(w, "/search?lang=ar")
  assert.equal(ar.html, "miss")
  assert.match(ar.body, /dir="rtl"/)
  assert.doesNotMatch(en.body, /dir="rtl"/)
  const arCookie = await get(w, "/search", { cookie: "fos_lang=ar" })
  assert.equal(arCookie.html, "miss")
  assert.match(arCookie.body, /dir="rtl"/)
  assert.equal((await get(w, "/search", { cookie: "fos_lang=ar" })).html, "hit")
  assert.doesNotMatch((await get(w, "/search")).body, /dir="rtl"/)
})

test("invalidation: a new Core cache_version gives a new page at once; without it the old page stays until its TTL", async () => {
  core()
  state.tenantHeaders = { "cache-control": "private, max-age=60" } // tenant kept per isolate only, as without Core's opt-in
  let w = (await fresh(workerFile)).default
  const first = await get(w, "/search")
  assert.match(first.body, /Shop pk_a/)
  w = (await fresh(workerFile)).default // another isolate, same data centre cache
  assert.equal((await get(w, "/search")).html, "hit")
  // Price change in Core: the version stamp changes with it.
  state.name = "Renamed"; state.version = "v2"
  w = (await fresh(workerFile)).default
  const after = await get(w, "/search")
  assert.equal(after.html, "miss")
  assert.match(after.body, /Renamed pk_a/)
  // No version stamp: never cached.
  state.version = null
  w = (await fresh(workerFile)).default
  const nov = await get(w, "/search")
  assert.equal(nov.html, "bypass")
  assert.match(nov.res.headers.get("server-timing"), /html;desc="bypass"/)
})

test("a new deploy (version metadata id) starts a fresh HTML cache", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await get(w, "/search", { env: { ...ON, CF_VERSION_METADATA: { id: "deploy-1" } } })
  assert.equal((await get(w, "/search", { env: { ...ON, CF_VERSION_METADATA: { id: "deploy-1" } } })).html, "hit")
  assert.equal((await get(w, "/search", { env: { ...ON, CF_VERSION_METADATA: { id: "deploy-2" } } })).html, "miss")
})

test("after the fresh window the page is rendered again: no stale-while-revalidate for HTML (site and badge reads are at most 60 s old)", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await get(w, "/search")
  const puts = cache.htmlPuts().length
  const t = realNow() + 40_000
  Date.now = () => t
  const r = await get(w, "/search")
  assert.equal(r.html, "miss")
  assert.equal(cache.htmlPuts().length, puts + 1, "a fresh page was stored")
  assert.equal((await get(w, "/search")).html, "hit")
})

/** The failing-page app: one request with its own Obs; returns the status, body and the HTML cache result. */
async function sieCall(mod, path, { cookie, authorization } = {}) {
  const ctx = ctxStub()
  const obs = new mod.Obs(ctx)
  const env = { MEDUSA_URL: "http://backend.test", PUBLISHABLE_KEY: "pk_a", HTML_CACHE: "1", OBS: obs }
  const headers = {}
  if (cookie) headers.cookie = cookie
  if (authorization) headers.authorization = authorization
  const res = await mod.default.fetch(new Request(`https://store.test${path}`, { headers }), env, ctx)
  const body = await res.text()
  await Promise.allSettled(ctx.waits)
  return { status: res.status, body, html: obs.html?.status ?? null, reason: obs.html?.reason }
}
const storedHeaders = () => cache.store.get(cache.htmlPuts().at(-1).key).headers

test("a page that fails to render (5xx) is replaced by its stored copy for one hour at most", async () => {
  const mod = await fresh(sieAppFile)
  mod.ctl.reads = ["categories"]
  assert.equal((await sieCall(mod, "/search")).html, "miss")
  assert.equal(storedHeaders()["x-sedra-sie"], "1")
  assert.ok(Number(/max-age=(\d+)/.exec(storedHeaders()["cache-control"])[1]) <= 30 + 3600, "retention never past the hour")
  mod.ctl.fail = true
  let t = realNow() + (30 + 3600 - 60) * 1000
  Date.now = () => t
  let r = await sieCall(mod, "/search")
  assert.equal(r.status, 200)
  assert.equal(r.html, "stale-if-error")
  assert.match(r.body, /search form/)
  t = realNow() + (30 + 3600 + 60) * 1000
  r = await sieCall(mod, "/search")
  assert.equal(r.status, 503, "past one hour: the error, never the old page")
  assert.equal(r.reason, "error-no-stale")
})

test("stale-if-error HTML: never for a page that read the tenant, site, badge, products, stock, delivery or any other read that is not itself served stale", async () => {
  for (const reads of [["categories", "tenant"], ["categories", "site"], ["categories", "verification"], ["categories", "products"], ["categories", "delivery"], ["categories", "payments"], ["categories", "cart"], ["categories", "customer"], ["categories", "core"]]) {
    cache = new FakeCache(); globalThis.caches = { default: cache }
    Date.now = realNow
    const mod = await fresh(sieAppFile)
    mod.ctl.reads = reads
    assert.equal((await sieCall(mod, "/products/tea")).html, "miss", reads.join())
    assert.equal(storedHeaders()["x-sedra-sie"], "0", reads.join())
    mod.ctl.fail = true
    const t = realNow() + 5 * 60_000
    Date.now = () => t
    const r = await sieCall(mod, "/products/tea")
    assert.equal(r.status, 503, reads.join())
    assert.notEqual(r.html, "stale-if-error", reads.join())
  }
})

test("a page that made a live stock read is never stored (availability is never stale)", async () => {
  const mod = await fresh(sieAppFile)
  mod.ctl.reads = ["categories", "stock"]
  const r = await sieCall(mod, "/search")
  assert.equal(r.html, "bypass")
  assert.equal(r.reason, "live-stock")
  assert.equal(cache.htmlPuts().length, 0)
})

test("stale-if-error HTML: never for a request with a cookie (even the language cookie)", async () => {
  const mod = await fresh(sieAppFile)
  mod.ctl.reads = ["categories"]
  await sieCall(mod, "/search", { cookie: "fos_lang=en" })
  await sieCall(mod, "/search")
  mod.ctl.fail = true
  const t = realNow() + 5 * 60_000
  Date.now = () => t
  const r = await sieCall(mod, "/search", { cookie: "fos_lang=en" })
  assert.equal(r.status, 503)
  assert.notEqual(r.html, "stale-if-error")
  assert.equal((await sieCall(mod, "/search", { cookie: "__cf_bm=abc" })).html, "stale-if-error", "Cloudflare's bot cookie carries no Sedra state")
  assert.equal((await sieCall(mod, "/search")).html, "stale-if-error", "the same page without a cookie is served from the copy")
  assert.equal((await sieCall(mod, "/search", { authorization: "Bearer x" })).status, 503, "authorization")
})

test("a page that marks itself private or no-store is never stored, so never served stale", async () => {
  for (const cc of ["private", "no-store", "private, no-store", "no-store, max-age=0"]) {
    cache = new FakeCache(); globalThis.caches = { default: cache }
    const mod = await fresh(sieAppFile)
    mod.ctl.cacheControl = cc
    await sieCall(mod, "/search")
    assert.equal(cache.htmlPuts().length, 0, cc)
  }
  const h = await fresh(htmlFile)
  const page = (cc) => new Response("<p>x</p>", { status: 200, headers: { "content-type": "text/html", ...(cc ? { "cache-control": cc } : {}) } })
  assert.equal(h.storableResponse(page()), true)
  assert.equal(h.storableResponse(page("public, max-age=30")), true)
  assert.ok(h.HTML_STALE_IF_ERROR_S <= 3600)
})

test("worker: a stored public page carries no stale-if-error mark (tenant, site and badge reads are never served stale); product pages are not stored at all", async () => {
  core()
  const w = (await fresh(workerFile)).default
  assert.equal((await get(w, "/search")).html, "miss")
  assert.equal(storedHeaders()["x-sedra-sie"], "0")
  // Product pages read availability live (stock), so they are never stored.
  const p = await get(w, "/products/tea")
  assert.equal(p.html, "bypass")
  assert.match(p.res.headers.get("server-timing"), /html;desc="bypass"/)
  assert.equal(cache.htmlPuts().length, 1)
})

test("worker: a page rendered while a Core read failed is not stored", async () => {
  core()
  state.fail = { "/store/sedra/categories": 503 }
  const w = (await fresh(workerFile)).default
  const r = await get(w, "/search")
  assert.equal(r.res.status, 200)
  assert.equal(cache.htmlPuts().length, 0)
})

test("a page rendered from a stale-if-error Core answer is never stored (staleness cannot chain past the hour)", async () => {
  core()
  let w = (await fresh(workerFile)).default
  await get(w, "/search")
  const puts = cache.htmlPuts().length
  // HTML copy gone (a new deploy id), Core's categories read failing: the page renders from the categories' stale copy.
  const t = realNow() + 10 * 60_000
  Date.now = () => t
  state.fail = { "/store/sedra/categories": 503 }
  w = (await fresh(workerFile)).default
  const r = await get(w, "/search", { env: { ...ON, CF_VERSION_METADATA: { id: "deploy-2" } } })
  assert.equal(r.res.status, 200)
  assert.match(r.res.headers.get("server-timing"), /core-categories;dur=\d+;desc="stale-if-error"/)
  assert.equal(cache.htmlPuts().length, puts, "not stored")
})

test("an allow-listed page that sets a cookie is never stored (end to end through the middleware)", async () => {
  const app = (await fresh(cookieAppFile)).default
  const env = { MEDUSA_URL: "http://backend.test", PUBLISHABLE_KEY: "pk_a", HTML_CACHE: "1" }
  const call = (path) => app.fetch(new Request(`https://store.test${path}`), env, ctxStub())
  const a = await call("/")
  assert.match(a.headers.get("set-cookie") ?? "", /fos_recent=/)
  await call("/")
  assert.equal(cache.htmlPuts().length, 0, "a response with Set-Cookie is not stored")
  await call("/products")
  assert.equal(cache.htmlPuts().length, 1, "the same middleware stores a cookie-free page")
})

test("scheme and port each get their own page; only the canonical query spelling is cached (canonical links use all three)", async () => {
  core()
  const w = (await fresh(workerFile)).default
  const at = async (url) => {
    const ctx = ctxStub()
    const res = await w.fetch(new Request(url, { headers: { "x-sedra-debug": DEBUG_TOKEN } }), { EDGE_HEALTH_TOKEN: DEBUG_TOKEN, ...ON }, ctx)
    const body = await res.text()
    await Promise.allSettled(ctx.waits)
    return { html: /html;desc="([a-z-]+)"/.exec(res.headers.get("server-timing") ?? "")?.[1], canonical: /<link rel="canonical" href="([^"]+)"/.exec(body)?.[1] }
  }
  const b = await at("https://store.test/search?lang=en")
  assert.equal(b.html, "miss")
  assert.equal((await at("https://store.test/search?lang=en")).html, "hit")
  // Another spelling of the same page is served uncached; it never reaches the cache.
  const a = await at("https://store.test/search?lang=en&")
  assert.equal(a.html, "bypass")
  const http = await at("http://store.test/search?lang=en")
  assert.equal(http.html, "miss")
  assert.match(http.canonical, /^http:/)
  const port = await at("https://store.test:8443/search?lang=en")
  assert.equal(port.html, "miss")
  assert.match(port.canonical, /:8443\//)
})

// ---------- publication gate (owner decision 2026-12-16, conditions 2-4) ----------

const gateCalls = () => log.filter((l) => l.path === "/store/sedra/storefront-state")

/** A page stored while the site is live, then served once as a hit (so the stored copy is certainly there). */
async function warm(w, path = "/search", opts = {}) {
  const a = await get(w, path, opts)
  assert.equal(a.html, "miss")
  assert.equal(a.res.status, 200)
  assert.equal((await get(w, path, opts)).html, "hit")
  return a
}

test("unpublish: the very next request is a miss and the store-offline 503, never the stored 200 (and nothing is stored)", async () => {
  core()
  const w = (await fresh(workerFile)).default
  const live = await warm(w)
  const puts = cache.htmlPuts().length
  // Core's version changes with the unpublish (checked in the backend spec); the same isolate, the same cache, inside the fresh window.
  state.publication = "unpublished"; state.version = "v2"
  const r = await get(w, "/search")
  assert.equal(r.res.status, 503)
  assert.notEqual(r.html, "hit")
  assert.equal(r.html, "bypass")
  assert.match(r.body, /Closed Shop/, "the offline page of the business, from a live site read")
  assert.equal(r.res.headers.get("retry-after"), "3600")
  assert.equal(r.res.headers.get("cache-control"), "no-store")
  assert.notEqual(r.body, live.body)
  assert.equal(cache.htmlPuts().length, puts, "the offline page is never stored")
  // Back online with the same version as before the unpublish: the stored page is valid again (nothing in it changed).
  state.publication = "live"; state.version = "v1"
  assert.equal((await get(w, "/search")).html, "hit")
})

test("unpublish with an unchanged version (the worst case: nothing but the state changed): still the 503, not the stored page, not an edge-cached site", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await warm(w)
  // A fresh site copy (live) is also in the edge cache from the warm-up renders; the gate must still win.
  state.publication = "unpublished"
  const r = await get(w, "/search")
  assert.equal(r.res.status, 503)
  assert.match(r.body, /Closed Shop/)
  assert.notEqual(r.html, "hit")
})

test("unpublish while Core's site read fails: the gate still answers the store-offline 503, never a 200", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await warm(w)
  state.publication = "unpublished"; state.version = "v2"
  state.fail = { "/store/sedra/site": 500 }
  const r = await get(w, "/search")
  assert.equal(r.res.status, 503)
  assert.equal(r.res.headers.get("cache-control"), "no-store")
})

test("suspended business: the request after the suspension is the store-offline 503 (fail closed), never the stored 200", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await warm(w)
  const puts = cache.htmlPuts().length
  state.suspended = true // Core answers 403 to the tenant and the state reads
  const r = await get(w, "/search")
  assert.equal(r.res.status, 503)
  assert.match(r.res.headers.get("server-timing") ?? "", /html;desc="bypass"/)
  assert.equal(cache.htmlPuts().length, puts)
  for (const path of ["/", "/products", "/pages/about"]) assert.equal((await get(w, path)).res.status, 503, path)
})

test("commercial lock: the request after the lock is never the stored page and is rendered live as without the cache (the lock blocks checkout; it does not take the site offline)", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await warm(w)
  const puts = cache.htmlPuts().length
  state.canTransact = false; state.version = "v2"
  const a = await get(w, "/search")
  assert.equal(a.html, "bypass")
  assert.match(a.res.headers.get("server-timing") ?? "", /html;desc="bypass"/)
  assert.equal(cache.htmlPuts().length, puts, "a locked business's pages are not stored")
  // Same version as the stored page (lock flag alone): still never the stored copy.
  state.version = "v1"
  const b = await get(w, "/search")
  assert.equal(b.html, "bypass")
  assert.equal(cache.htmlPuts().length, puts)
  // What flag-off does for the same state, so the flag adds no difference for a locked business.
  const off = await get(w, "/search", { env: { ...ON, HTML_CACHE: undefined } })
  assert.equal(off.res.status, a.res.status)
  // Lock lifted: cached again.
  state.canTransact = true
  assert.equal((await get(w, "/search")).html, "hit")
})

test("never_published or no version: rendered as without the cache, nothing stored or served", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await warm(w)
  const puts = cache.htmlPuts().length
  state.publication = "never_published"
  assert.equal((await get(w, "/search")).html, "bypass")
  state.publication = "live"; state.version = null
  assert.equal((await get(w, "/search")).html, "bypass")
  assert.equal(cache.htmlPuts().length, puts)
})

test("an unreadable state fails closed: Core down, 429, 403, an old Core without the route, a malformed or partial answer all give the store-offline 503, never a stored page", async () => {
  const cases = {
    "core 500": () => { state.fail = { "/store/sedra/storefront-state": 500 } },
    "rate limited 429": () => { state.fail = { "/store/sedra/storefront-state": 429 } },
    "forbidden 403": () => { state.fail = { "/store/sedra/storefront-state": 403 } },
    "old core 404": () => { state.fail = { "/store/sedra/storefront-state": 404 } },
    "malformed state": () => { state.publication = "maybe" },
    "can_transact missing": () => { state.canTransact = undefined },
    "empty version": () => { state.version = "" },
  }
  for (const [name, break_] of Object.entries(cases)) {
    cache = new FakeCache(); globalThis.caches = { default: cache }
    state = { version: "v1", name: "Shop", price: 2, tenantHeaders: {}, fail: {}, publication: "live", canTransact: true, suspended: false }
    core()
    const w = (await fresh(workerFile)).default
    await warm(w)
    const puts = cache.htmlPuts().length
    break_()
    const r = await get(w, "/search")
    assert.equal(r.res.status, 503, name)
    assert.equal(r.res.headers.get("retry-after"), "60", name)
    assert.equal(r.res.headers.get("cache-control"), "no-store", name)
    assert.notEqual(r.html, "hit", name)
    assert.equal(cache.htmlPuts().length, puts, name)
  }
  // A timeout is the same (the client turns an aborted read into a 503).
  cache = new FakeCache(); globalThis.caches = { default: cache }
  state = { version: "v1", name: "Shop", price: 2, tenantHeaders: {}, fail: {}, publication: "live", canTransact: true, suspended: false }
  core()
  const w = (await fresh(workerFile)).default
  await warm(w)
  const real = globalThis.fetch
  globalThis.fetch = (input, init) => (String(typeof input === "string" ? input : input.url).includes("storefront-state") ? new Promise((_, rej) => setTimeout(() => rej(new DOMException("timed out", "TimeoutError")), 20)) : real(input, init))
  const r = await get(w, "/search")
  assert.equal(r.res.status, 503)
  assert.notEqual(r.html, "hit")
})

test("the gate is read live on every request, never from the edge or isolate cache, and is not charged to the shopper's per-IP budget", async () => {
  core()
  const w = (await fresh(workerFile)).default
  const env = { ...ON, SEDRA_STOREFRONT_IP_SECRET: "s".repeat(40) }
  const headers = { "cf-connecting-ip": "203.0.113.7" }
  await get(w, "/search", { env, headers })
  const n = gateCalls().length
  for (let i = 0; i < 5; i++) await get(w, "/search", { env, headers })
  assert.equal(gateCalls().length, n + 5, "one gate read per request")
  for (const g of gateCalls()) {
    assert.equal(g.hdrs["x-sedra-client-ip"], undefined, "unsigned: nothing counts against a shopper's tenant budget")
    assert.equal(g.hdrs["x-sedra-client-ip-sig"], undefined)
    assert.equal(g.hdrs["x-publishable-api-key"], "pk_a")
  }
  // The tenant read of the same Worker is signed (the per-IP limit counts it, see the backend spec).
  const tenants = log.filter((l) => l.path === "/store/sedra/tenant")
  assert.ok(tenants.length > 0)
  assert.ok(tenants.every((t) => t.hdrs["x-sedra-client-ip-sig"]), "tenant reads are signed")
  assert.equal(cache.puts.filter((p) => p.key.includes("storefront-state")).length, 0, "the gate answer is not stored anywhere")
})

test("price and stock: pages that show them (home, product list, product) read stock live and are never stored; a price change shows at once through the version-keyed catalog read", async () => {
  core()
  const w = (await fresh(workerFile)).default
  const a = await get(w, "/")
  assert.match(a.body, /BHD.2\.000/)
  assert.equal(a.html, "bypass", "a page with prices is not stored (it read live stock)")
  state.price = 3; state.version = "v2" // Core's stamp covers prices and stock levels (backend spec: price_t, n_prices, stock_h)
  const b = await get(w, "/")
  assert.match(b.body, /BHD.3\.000/, "new version, new catalog read: the new price at once, not the 30 s edge copy of the old one")
  assert.equal(cache.htmlPuts().filter((p) => /BHD.\d/.test(p.body)).length, 0, "no stored page ever carries a price")
  for (const path of ["/products", "/products/tea"]) assert.equal((await get(w, path)).html, "bypass", path)
})

test("a stored page is keyed by the live version: a catalog, price or stock change (new version) is a miss, never the old stored page", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await warm(w)
  for (const v of ["v2-price", "v3-stock", "v4-catalog"]) {
    state.version = v
    assert.equal((await get(w, "/search")).html, "miss", v)
  }
})

// ---------- store-offline guard and stale-if-error eligibility ----------

test("the store-offline 503 is never replaced by a stored page, even one marked stale-if-error (seeded) and within its window", async () => {
  const mod = await fresh(sieAppFile)
  mod.ctl.reads = ["categories"]
  assert.equal((await sieCall(mod, "/search")).html, "miss")
  assert.equal(storedHeaders()["x-sedra-sie"], "1", "the seeded entry may replace a plain 5xx")
  const t = realNow() + 5 * 60_000 // past the fresh window, inside the stale-if-error hour
  Date.now = () => t
  mod.ctl.offline = true
  const r = await sieCall(mod, "/search")
  assert.equal(r.status, 503)
  assert.equal(r.body, "closed-503")
  assert.equal(r.reason, "store-offline")
  // The same entry still replaces an ordinary 5xx (the guard is specific, the feature still works).
  mod.ctl.offline = false; mod.ctl.fail = true
  const e = await sieCall(mod, "/search")
  assert.equal(e.status, 200)
  assert.equal(e.html, "stale-if-error")
})

test("stale-if-error: never for an unpublished, suspended, unreadable or locked site, even with an eligible stored page and a failing render", async () => {
  const mod = await fresh(sieAppFile)
  mod.ctl.reads = ["categories"]
  assert.equal((await sieCall(mod, "/search")).html, "miss")
  assert.equal(storedHeaders()["x-sedra-sie"], "1")
  const t = realNow() + 5 * 60_000
  Date.now = () => t
  mod.ctl.fail = true
  assert.equal((await sieCall(mod, "/search")).html, "stale-if-error", "control: eligible when the site is live")
  const cases = [
    ["unpublished", { state: "unpublished", can_transact: true, cache_version: "v1", live_version: "lv1" }, "offline-503"],
    ["never published", { state: "never_published", can_transact: true, cache_version: "v1", live_version: "lv1" }, "down"],
    ["locked", { state: "live", can_transact: false, cache_version: "v1", live_version: "lv1" }, "down"],
    ["no version", { state: "live", can_transact: true, cache_version: null, live_version: "lv1" }, "down"],
    ["suspended or unreadable", new Error("403"), "offline-503"],
  ]
  for (const [name, g, body] of cases) {
    mod.ctl.gate = () => g
    const r = await sieCall(mod, "/search")
    assert.equal(r.status, 503, name)
    assert.equal(r.body, body, name)
    assert.notEqual(r.html, "stale-if-error", name)
    assert.doesNotMatch(r.body, /search form/, name)
  }
})

test("an unpublished site is answered with the store-offline 503 even when its own render returns 200 or fails", async () => {
  const mod = await fresh(sieAppFile)
  mod.ctl.gate = () => ({ state: "unpublished", can_transact: true, cache_version: "v2", live_version: "lv1" })
  mod.ctl.reads = []
  const a = await sieCall(mod, "/search")
  assert.equal(a.status, 503)
  assert.equal(a.body, "offline-503")
  assert.deepEqual(mod.ctl.live, [true], "every read of the request is live")
  mod.ctl.offline = true // a render that is itself the offline page is kept as it is
  const b = await sieCall(mod, "/search")
  assert.equal(b.body, "closed-503")
  assert.equal(cache.htmlPuts().length, 0)
})

test("stale-if-error: never for personalised, checkout, cart, account or order content (the gate is read for every page, but no stored page is served and nothing replaces the error)", async () => {
  const mod = await fresh(sieAppFile)
  mod.ctl.reads = ["categories"]
  assert.equal((await sieCall(mod, "/search")).html, "miss")
  const t = realNow() + 5 * 60_000
  Date.now = () => t
  mod.ctl.fail = true
  const before = mod.ctl.gateCalls
  for (const path of ["/cart", "/checkout", "/account", "/order/o1"]) {
    const r = await sieCall(mod, path)
    assert.equal(r.status, 503, path)
    assert.equal(r.html, "bypass", path)
  }
  for (const opts of [{ cookie: "fos_ct=token" }, { cookie: "fos_cart=c1" }, { cookie: "fos_lang=ar" }, { authorization: "Bearer x" }]) {
    const r = await sieCall(mod, "/search", opts)
    assert.equal(r.status, 503, JSON.stringify(opts))
  }
  assert.equal(mod.ctl.gateCalls - before, 8, "the live gate runs once for each of the eight page requests, cookie or not")
  assert.equal(cache.htmlPuts().length, 1, "only the one public page was ever stored")
})

test("the unpublished-site page and the fail-closed page are never stored (storableResponse and the offline guard)", async () => {
  core()
  state.publication = "unpublished"
  const w = (await fresh(workerFile)).default
  for (let i = 0; i < 3; i++) assert.equal((await get(w, "/search")).res.status, 503)
  assert.equal(cache.htmlPuts().length, 0)
})

test("baseline without the cache (HTML_CACHE unset), recorded for the gate's design: unpublished is the offline 503, a suspended business a 503 try-again page, a commercially locked one an ordinary 200", async () => {
  const OFF = { ...ON, HTML_CACHE: undefined }
  const reset = () => { cache = new FakeCache(); globalThis.caches = { default: cache }; state = { version: "v1", name: "Shop", price: 2, tenantHeaders: {}, fail: {}, publication: "live", canTransact: true, suspended: false }; core() }
  reset()
  let w = (await fresh(workerFile)).default
  state.publication = "unpublished"
  assert.equal((await get(w, "/search", { env: OFF })).res.status, 503)
  reset(); w = (await fresh(workerFile)).default
  state.suspended = true
  const suspended = await get(w, "/search", { env: OFF })
  assert.equal(suspended.res.status, 503, "without the cache a suspended business is the branded try-again page (Core's 403 on the tenant read), once the edge copy of the tenant has expired")
  reset(); w = (await fresh(workerFile)).default
  assert.equal((await get(w, "/search", { env: ON })).html, "miss")
  state.suspended = true
  assert.equal((await get(w, "/search", { env: ON })).res.status, 503, "with the cache a suspended business is always the store-offline 503")
  reset(); w = (await fresh(workerFile)).default
  state.canTransact = false
  assert.equal((await get(w, "/search", { env: OFF })).res.status, 200, "a lock does not take the site offline")
  assert.equal((await get(w, "/search", { env: ON })).res.status, 200)
})

test("HTML cache off: the edge-cached tenant, site and badge reads are keyed by the gate's live version, so a change of publication, suspension or lock is a fresh read at once (not after 30 to 60 s)", async () => {
  const OFF = { ...ON, HTML_CACHE: undefined }
  core()
  const w = (await fresh(workerFile)).default
  const reads = (p) => log.filter((l) => l.path === p).length
  await get(w, "/search", { env: OFF })
  const t0 = reads("/store/sedra/tenant"), s0 = reads("/store/sedra/site")
  assert.ok(t0 >= 1 && s0 >= 1)
  await get(w, "/search", { env: OFF })
  assert.equal(reads("/store/sedra/tenant"), t0, "unchanged live version: the second view uses the edge copy (the cache still works)")
  assert.equal(reads("/store/sedra/site"), s0)
  state.canTransact = false // any change of the live parts changes the version
  await get(w, "/search", { env: OFF })
  assert.equal(reads("/store/sedra/tenant"), t0 + 1, "new live version: the tenant is read again at once")
  assert.equal(reads("/store/sedra/site"), s0 + 1, "and so is the site")
  assert.equal(state.publication, "live")
  // The keyed read carries the version in its edge key, never in a header sent to Core.
  assert.equal(gateCalls().every((g) => g.query === "?stamp=0"), true, "the cheap form of the gate without the HTML cache")
})
