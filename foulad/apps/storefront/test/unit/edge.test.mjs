/**
 * Edge layer (AR-03 phase A, AR-12, AR-13) and the edge health probe (B2). Offline: the Worker is bundled with esbuild,
 * Core is a stubbed fetch, and the Workers Cache API is a fake `caches.default`.
 *   node --test test/unit/edge.test.mjs
 */
import test, { before, after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { build } from "esbuild"

const ENV = { MEDUSA_URL: "http://backend.test", PUBLISHABLE_KEY: "pk_a" }
let dir, gen = 0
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
let workerFile, edgeFile, probeFile, medusaFile
// Fresh module state (isolate caches) for each import.
const fresh = async (file) => import(pathToFileURL(file).href + "?g=" + gen++)

class FakeCache {
  constructor() { this.store = new Map(); this.puts = [] }
  async match(key) {
    const e = this.store.get(String(key))
    return e ? new Response(e.body, { headers: e.headers }) : undefined
  }
  async put(key, res) {
    const body = await res.text()
    this.puts.push({ key: String(key), body, headers: Object.fromEntries(res.headers) })
    this.store.set(String(key), { body, headers: Object.fromEntries(res.headers) })
  }
  async delete(key) { return this.store.delete(String(key)) }
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "storefront-edge-test-"))
  workerFile = await bundle("index.tsx", "worker")
  edgeFile = await bundle("edge.ts", "edge")
  probeFile = await bundle("edge-probe.ts", "probe")
  medusaFile = await bundle("medusa.ts", "medusa")
  globalThis.HTMLRewriter = class { on() { return this } transform(r) { return r } }
})

after(() => {
  globalThis.fetch = realFetch
  Date.now = realNow
  delete globalThis.caches
  if (dir) rmSync(dir, { recursive: true, force: true })
})

let cache, log
beforeEach(() => {
  cache = new FakeCache()
  globalThis.caches = { default: cache }
  Date.now = realNow
  log = []
})

const json = (b, init = {}) => new Response(JSON.stringify(b), { status: init.status ?? 200, headers: { "content-type": "application/json", ...(init.headers ?? {}) } })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Core stub: per-tenant data keyed by publishable key, with a delay so overlap (parallelism) is observable. */
function core({ delay = 20, fail = {}, headers = {} } = {}) {
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    const h = init.headers ?? {}
    const pk = h["x-publishable-api-key"] ?? ""
    const entry = { path: u.pathname, query: u.search, pk, auth: !!h.authorization, method: init.method ?? "GET", signal: !!init.signal, start: realNow() }
    log.push(entry)
    await sleep(delay)
    entry.end = realNow()
    const f = fail[u.pathname]
    if (f === "throw") throw Object.assign(new Error("timed out"), { name: "TimeoutError" })
    if (f) return json({ message: "boom" }, { status: f })
    const hd = headers[u.pathname] ?? {}
    if (u.pathname === "/store/sedra/storefront-state") return json({ state: { state: "live", can_transact: true, cache_version: null, live_version: "lv" } })
    if (u.pathname === "/store/sedra/tenant") return json({ tenant: { name: `Shop ${pk}`, default_locale: "en", region_id: `reg_${pk}`, currency_code: "bhd" } }, { headers: hd })
    if (u.pathname === "/store/sedra/site") return json({ site: null }, { headers: hd })
    if (u.pathname === "/store/sedra/categories") return json({ product_categories: [{ id: `cat_${pk}`, name: `Cat ${pk}` }] }, { headers: hd })
    if (u.pathname === "/store/sedra/delivery-options") return json({ options: [{ id: "so_1", name: `Courier ${pk}`, amount: 1, currency_code: "bhd", kind: "delivery" }] }, { headers: hd })
    // The store can take orders (SFX-01): one offline method. Never edge-cached (edgeRule test above).
    if (u.pathname === "/store/sedra/payment-providers") return json({ payment_providers: [], offline_methods: [{ method: "cash_on_delivery", name_en: "Cash", name_ar: "نقدًا", applies_to: "any" }] })
    if (u.pathname === "/store/products") {
      const handle = u.searchParams.get("handle")
      // Like Core, only the requested fields: stock only when the read asks for it.
      const stock = decodeURIComponent(u.search).includes("inventory_quantity")
      const p = stock ? { id: "prod_1", variants: [{ id: "var_1", manage_inventory: false, inventory_quantity: 0 }] }
        : { id: "prod_1", title: `Tea ${pk}`, handle: handle ?? "tea", variants: [{ id: "var_1", calculated_price: { calculated_amount: 2, currency_code: "bhd" } }] }
      return json({ products: [p], count: 1 }, { headers: hd })
    }
    if (u.pathname.startsWith("/store/carts/")) return json({ cart: { id: "cart_1", items: [{ id: "li_1", quantity: 2, unit_price: 2, title: `Secret ${pk}` }], currency_code: "bhd", metadata: {} } }, { headers: { "set-cookie": "x=1", ...hd } })
    if (u.pathname === "/sedra/sites/resolve") return json(u.searchParams.get("address") === "shop" ? { publishable_key: "pk_shop", address: "shop", redirect_to: null } : null, { status: u.searchParams.get("address") === "shop" ? 200 : 404 })
    if (u.pathname.startsWith("/sedra/customer")) return json({ first_name: "Private" })
    return json({})
  }
}

const ctxStub = () => {
  const waits = []
  return { waits, waitUntil: (p) => waits.push(p), passThroughOnException() {} }
}
/** The cacheable catalog read (not the live availability read, which asks for stock fields only). */
const isCatalog = (x) => x.path === "/store/products" && !decodeURIComponent(x.query).includes("inventory_quantity")
const isStock = (x) => x.path === "/store/products" && decodeURIComponent(x.query).includes("inventory_quantity")
const DEBUG_TOKEN = "debug_token_for_tests_0123456789"
/** debug (default): the request carries the debug token, so Server-Timing is added (on public pages only). */
async function get(w, path, { env = ENV, cookie, host = "store.test", debug = true, headers = {} } = {}) {
  const ctx = ctxStub()
  const h = { ...(cookie ? { cookie } : {}), ...(debug ? { "x-sedra-debug": DEBUG_TOKEN } : {}), ...headers }
  const res = await w.fetch(new Request(`https://${host}${path}`, { headers: h }), { EDGE_HEALTH_TOKEN: DEBUG_TOKEN, ...env }, ctx)
  const body = await res.text()
  await Promise.allSettled(ctx.waits)
  return { res, body }
}

// ---------- cache keys ----------

test("cache keys: tenant, host, base path, locale, currency and query all separate entries", async () => {
  const e = await fresh(edgeFile)
  const base = { api: "http://backend.test", path: "/store/products?region_id=reg_1&limit=8", pk: "pk_a", host: "a.test", base: "", locale: "en", currency: "default" }
  const k = e.canonicalKey(base)
  const variants = [
    { pk: "pk_b" }, { host: "b.test" }, { base: "/shop" }, { locale: "ar" }, { currency: "sar" },
    { path: "/store/products?region_id=reg_2&limit=8" }, { path: "/store/products?region_id=reg_1&limit=8&handle=tea" },
    { api: "http://other.test" },
  ]
  for (const v of variants) assert.notEqual(e.canonicalKey({ ...base, ...v }), k, JSON.stringify(v))
  assert.equal(e.canonicalKey({ ...base, path: "/store/products?limit=8&region_id=reg_1" }), k, "query order does not matter")
  assert.equal(e.canonicalKey({ ...base, host: "A.TEST" }), k, "host is case-insensitive")
  const u1 = await e.cacheKeyUrl(base), u2 = await e.cacheKeyUrl({ ...base, pk: "pk_b" })
  assert.match(u1, /^https:\/\/a\.test\/__sedra-edge\/v1\/[0-9a-f]{64}$/)
  assert.notEqual(u1, u2)
  assert.doesNotMatch(u1, /pk_a/, "the key URL does not carry the raw query or key")
})

test("only allow-listed public GET reads are cacheable", async () => {
  const e = await fresh(edgeFile)
  for (const p of ["/store/sedra/tenant", "/store/sedra/site", "/store/sedra/categories", "/store/products?handle=x", "/store/sedra/delivery-options", "/sedra/sites/resolve?address=x"]) assert.ok(e.edgeRule("GET", p, false), p)
  assert.equal(e.edgeRule("POST", "/store/products", false), null)
  assert.equal(e.edgeRule("GET", "/store/products", true), null, "a customer token makes it personal")
  assert.equal(e.edgeRule("GET", "/store/sedra/site?preview=tok_1234567890", false), null)
  assert.equal(e.edgeRule("GET", "/sedra/sites/resolve?address=x&preview=tok_1234567890", false), null)
  for (const p of ["/store/carts/cart_1", "/store/orders/o_1", "/sedra/customer/account/profile", "/store/sedra/payment-providers", "/store/shipping-options?cart_id=c", "/auth/customer/emailpass"]) assert.equal(e.edgeRule("GET", p, false), null, p)
})

test("Core's cache directives are respected", async () => {
  const e = await fresh(edgeFile)
  const H = (o) => new Headers(o)
  assert.deepEqual(e.storePolicy(200, H({}), 30), { fresh: 30, shared: true })
  assert.deepEqual(e.storePolicy(200, H({ "cache-control": "public, max-age=10" }), 30), { fresh: 10, shared: true }, "shorter TTL wins")
  assert.deepEqual(e.storePolicy(200, H({ "cache-control": "public, max-age=600" }), 30), { fresh: 30, shared: true }, "never longer than ours")
  assert.deepEqual(e.storePolicy(200, H({ "cache-control": "private, max-age=60" }), 60), { fresh: 60, shared: false }, "private: isolate copy only")
  assert.deepEqual(e.storePolicy(200, H({ "cache-control": "private, max-age=60", "sedra-edge-cache-control": "max-age=60" }), 60), { fresh: 60, shared: true }, "targeted field opts in")
  assert.equal(e.storePolicy(200, H({ "cache-control": "public", "sedra-edge-cache-control": "no-store" }), 60), null, "targeted field opts out")
  assert.equal(e.storePolicy(200, H({ "cache-control": "no-store" }), 60), null)
  assert.equal(e.storePolicy(200, H({ "cache-control": "no-cache" }), 60), null)
  assert.equal(e.storePolicy(200, H({ "cache-control": "max-age=0" }), 60), null)
  assert.equal(e.storePolicy(200, H({ "set-cookie": "a=b" }), 60), null, "Set-Cookie is never stored")
  assert.equal(e.storePolicy(404, H({}), 60), null)
  assert.equal(e.storePolicy(500, H({}), 60), null)
})

// ---------- worker behaviour ----------

test("product page: independent Core calls run in parallel (2 rounds; the cart joins round 1)", async () => {
  // Deterministic: Core answers the tenant only once site, delivery options and the cart have all been requested.
  // A Worker that waited for the tenant before starting them would make this time out (and fail).
  core({ delay: 5 })
  const inner = globalThis.fetch
  let sawOthers = false
  const started = (p) => log.some((x) => x.path.startsWith(p))
  globalThis.fetch = async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    if (u.pathname === "/store/sedra/tenant") {
      const until = realNow() + 2000
      while (!(started("/store/sedra/site") && started("/store/sedra/delivery-options") && started("/store/carts/")) && realNow() < until) await sleep(5)
      sawOthers = started("/store/sedra/site") && started("/store/sedra/delivery-options") && started("/store/carts/")
    }
    return inner(input, init)
  }
  const w = (await fresh(workerFile)).default
  const { res } = await get(w, "/products/tea", { cookie: "fos_cart=cart_1" })
  assert.equal(res.status, 200)
  assert.ok(sawOthers, "site, delivery options and the cart were requested before the tenant answered")
  const tenantEnd = log.find((x) => x.path === "/store/sedra/tenant").end
  assert.ok(log.find((x) => isCatalog(x)).start >= tenantEnd - 1, "the product read waits only for the tenant (region)")
})

test("cart page fetches the cart once, in parallel with the tenant", async () => {
  core({ delay: 30 })
  const w = (await fresh(workerFile)).default
  const { res, body } = await get(w, "/cart", { cookie: "fos_cart=cart_1" })
  assert.equal(res.status, 200)
  assert.equal(log.filter((x) => x.path.startsWith("/store/carts/")).length, 1)
  assert.match(body, /Secret pk_a/)
})

test("Server-Timing has one entry per Core call, the cache result and the total", async () => {
  core()
  const w = (await fresh(workerFile)).default
  let { res } = await get(w, "/products/tea")
  const st = res.headers.get("server-timing")
  assert.match(st, /core-tenant;dur=\d+;desc="miss"/)
  assert.match(st, /core-products;dur=\d+;desc="miss"/)
  assert.match(st, /core-delivery;dur=\d+;desc="miss"/)
  assert.match(st, /cache;desc="miss"/)
  assert.match(st, /total;dur=\d+/)
  ;({ res } = await get(w, "/products/tea"))
  assert.match(res.headers.get("server-timing"), /core-products;dur=\d+;desc="hit"/)
  assert.match(res.headers.get("server-timing"), /cache;desc="hit"/)
  assert.match(res.headers.get("cache-control"), /private, no-store/, "HTML itself is still never cached (phase B not implemented)")
})

test("second view is served from the edge cache in a new isolate; tenants never share entries", async () => {
  core()
  const w1 = (await fresh(workerFile)).default
  await get(w1, "/products/tea")
  const calls = log.length
  const w2 = (await fresh(workerFile)).default // new isolate: empty isolate cache, same data centre cache
  const { body } = await get(w2, "/products/tea")
  assert.match(body, /Tea pk_a/)
  // A product page reads the product and its related-products rail (D16): two catalog reads, both from the edge cache.
  assert.equal(log.filter((x) => isCatalog(x)).length, 2, "products came from the edge cache")
  assert.ok(log.length - calls <= 4, "only the live gate, private-marked reads (tenant, site) and the live stock read of the related rail go back to Core without Core's opt-in")
  // Another business (publishable key) on the same host: nothing leaks across.
  const { body: b2 } = await get(w2, "/products/tea", { env: { ...ENV, PUBLISHABLE_KEY: "pk_b" } })
  assert.match(b2, /Tea pk_b/)
  assert.doesNotMatch(b2, /pk_a/)
  // Another locale: separate entry.
  const before = log.filter((x) => isCatalog(x)).length
  await get(w2, "/products/tea?lang=ar")
  assert.equal(log.filter((x) => isCatalog(x)).length, before + 2)
})

test("Core's private tenant/site/categories stay out of the shared cache unless Core opts in", async () => {
  core({ headers: { "/store/sedra/tenant": { "cache-control": "private, max-age=60" }, "/store/sedra/site": { "cache-control": "private, max-age=60", "sedra-edge-cache-control": "max-age=60" } } })
  const w = (await fresh(workerFile)).default
  await get(w, "/products/tea")
  const stored = cache.puts.map((p) => p.body)
  assert.ok(!stored.some((b) => b.includes('"tenant"')), "private tenant not in the shared cache")
  assert.ok(stored.some((b) => b.includes('"site"')), "site opted in with Sedra-Edge-Cache-Control")
})

test("personalised responses are never cached: carts, customer calls, signed-in reads, Set-Cookie", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await get(w, "/cart", { cookie: "fos_cart=cart_1; fos_ct=tok_customer" })
  await get(w, "/products/tea", { cookie: "fos_cart=cart_1; fos_ct=tok_customer" })
  await get(w, "/checkout", { cookie: "fos_cart=cart_1; fos_ct=tok_customer" })
  for (const p of cache.puts) {
    assert.doesNotMatch(p.body, /Secret|Private|cart_1/, "no cart or customer data in the cache")
    assert.match(p.headers["cache-control"], /^public, max-age=\d+$/)
  }
  // The same cart read twice in separate requests goes to Core twice.
  const n = log.filter((x) => x.path.startsWith("/store/carts/")).length
  await get(w, "/cart", { cookie: "fos_cart=cart_1" })
  assert.equal(log.filter((x) => x.path.startsWith("/store/carts/")).length, n + 1)
})

test("stale-if-error: only the allow-listed public reads (categories) fall back to the last copy when Core fails", async () => {
  core()
  let w = (await fresh(workerFile)).default
  await get(w, "/products/tea")
  // An hour later Core is down (5xx) or unreachable (the request throws) for categories only.
  const t = realNow() + 60 * 60 * 1000
  Date.now = () => t
  core({ fail: { "/store/sedra/categories": 503 }, headers: {} })
  w = (await fresh(workerFile)).default
  let r = await get(w, "/products/tea")
  assert.equal(r.res.status, 200)
  assert.match(r.body, /Tea pk_a/)
  assert.match(r.res.headers.get("server-timing"), /core-categories;dur=\d+;desc="stale-if-error"/)
  // Products carry prices, delivery options are checkout data: neither is ever replaced by a stale copy.
  Date.now = realNow
  cache = new FakeCache(); globalThis.caches = { default: cache }
  core()
  w = (await fresh(workerFile)).default
  await get(w, "/products/tea")
  Date.now = () => t
  core({ fail: { "/store/products": 503 }, headers: {} })
  w = (await fresh(workerFile)).default
  r = await get(w, "/products/tea")
  assert.notEqual(r.res.status, 200)
  assert.doesNotMatch(r.res.headers.get("server-timing") ?? "", /core-products;dur=\d+;desc="stale-if-error"/)
  // Nothing cached and Core failing: no stale copy to serve, and no backend text reaches the shopper.
  Date.now = realNow
  cache = new FakeCache(); globalThis.caches = { default: cache }
  core({ fail: { "/store/sedra/tenant": "throw" } })
  w = (await fresh(workerFile)).default
  r = await get(w, "/products/tea")
  assert.ok(r.res.status >= 500)
  assert.doesNotMatch(r.body, /timed out|boom|Tea pk_a/)
})

test("a failing cart is never replaced by a stale copy", async () => {
  core()
  let w = (await fresh(workerFile)).default
  await get(w, "/cart", { cookie: "fos_cart=cart_1" })
  core({ fail: { "/store/carts/cart_1": 500 } })
  const { body } = await get(w, "/cart", { cookie: "fos_cart=cart_1" })
  assert.doesNotMatch(body, /Secret/)
})

test("address stores: resolution is cached, base path is in the key", async () => {
  core()
  const env = { ...ENV, PUBLISHABLE_KEY: "", ROOT_HOST: "sedra.one" }
  let w = (await fresh(workerFile)).default
  const r = await get(w, "/shop/products/tea", { env, host: "sedra.one" })
  assert.equal(r.res.status, 200)
  w = (await fresh(workerFile)).default
  const before = log.filter((x) => x.path === "/sedra/sites/resolve").length
  await get(w, "/shop/products/tea", { env, host: "sedra.one" })
  assert.equal(log.filter((x) => x.path === "/sedra/sites/resolve").length, before, "resolve served from the edge cache")
  assert.ok(cache.puts.every((p) => p.key.startsWith("https://sedra.one/__sedra-edge/v1/")))
})

test("EDGE_CACHE=0 turns the Cache API off", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await get(w, "/products/tea", { env: { ...ENV, EDGE_CACHE: "0" } })
  assert.equal(cache.puts.length, 0)
})

// ---------- edge health probe ----------

class FakeKV {
  constructor() { this.m = new Map(); this.writes = 0 }
  async get(k, t) { const v = this.m.get(k); return v == null ? null : t === "json" ? JSON.parse(v) : v }
  async put(k, v) { this.writes++; this.m.set(k, v) }
}

test("edge probe is inert without the flag or the KV binding", async () => {
  const p = await fresh(probeFile)
  let called = 0
  globalThis.fetch = async () => { called++; return new Response("ok") }
  assert.equal(await p.runEdgeProbe({ ...ENV }), null)
  assert.equal(await p.runEdgeProbe({ ...ENV, EDGE_PROBE: "1" }), null)
  assert.equal(await p.runEdgeProbe({ ...ENV, EDGE_HEALTH: new FakeKV() }), null)
  assert.equal(called, 0)
})

test("edge probe measures each target with Core's thresholds and keeps a bounded history", async () => {
  const p = await fresh(probeFile)
  globalThis.fetch = async (url, init) => {
    assert.equal(init.redirect, "manual")
    assert.ok(init.signal)
    if (url.includes("down")) return new Response("x", { status: 502, headers: { "cf-ray": "abc-BAH" } })
    if (url.includes("slow")) { await sleep(2600); return new Response("x", { status: 200 }) }
    if (url.includes("dead")) throw Object.assign(new Error("t"), { name: "TimeoutError" })
    return new Response("x", { status: 200, headers: { "cf-ray": "8f00-DXB" } })
  }
  const kv = new FakeKV()
  const env = { ...ENV, EDGE_PROBE: "1", EDGE_HEALTH: kv, EDGE_PROBE_URLS: "ok=https://ok.test/,down=https://down.test/,slow=https://slow.test/,dead=https://dead.test/,bad=http://insecure.test/" }
  const r = await p.runEdgeProbe(env, "*/2 * * * *")
  const by = Object.fromEntries(r.probes.map((x) => [x.name, x]))
  assert.deepEqual(Object.keys(by), ["ok", "down", "slow", "dead"], "only https targets")
  assert.equal(by.ok.status, "ok"); assert.equal(by.ok.colo, "DXB")
  assert.equal(by.down.status, "down"); assert.equal(by.down.http, 502)
  assert.equal(by.slow.status, "degraded")
  assert.equal(by.dead.status, "down"); assert.equal(by.dead.detail, "timeout")
  assert.equal(r.overall, "down")
  assert.equal(kv.writes, 1, "one KV write per run")
  for (let i = 0; i < 70; i++) await p.runEdgeProbe({ ...env, EDGE_PROBE_URLS: "ok=https://ok.test/" })
  const stored = await kv.get("edge-health:v1", "json")
  assert.equal(stored.history.length, p.HISTORY_MAX)
  assert.equal(stored.latest.overall, "ok")
})

test("edge health read endpoint needs the token and the binding", async () => {
  const kv = new FakeKV()
  await kv.put("edge-health:v1", JSON.stringify({ latest: { overall: "ok" }, history: [] }))
  const w = (await fresh(workerFile)).default
  const call = (env, auth) => w.fetch(new Request("https://sites.sedra.one/_sedra/edge-health", { headers: auth ? { authorization: auth } : {} }), env, ctxStub())
  assert.equal((await call({ ...ENV, EDGE_HEALTH: kv })).status, 404, "no token configured")
  assert.equal((await call({ ...ENV, EDGE_HEALTH_TOKEN: "s3cret-token" })).status, 404, "no binding")
  assert.equal((await call({ ...ENV, EDGE_HEALTH: kv, EDGE_HEALTH_TOKEN: "s3cret-token" })).status, 401)
  assert.equal((await call({ ...ENV, EDGE_HEALTH: kv, EDGE_HEALTH_TOKEN: "s3cret-token" }, "Bearer wrong-token!")).status, 401)
  const ok = await call({ ...ENV, EDGE_HEALTH: kv, EDGE_HEALTH_TOKEN: "s3cret-token" }, "Bearer s3cret-token")
  assert.equal(ok.status, 200)
  assert.equal((await ok.json()).latest.overall, "ok")
})

// ---------- review follow-ups ----------

test("stale-while-revalidate: after the fresh window the copy is served once and refreshed in the background", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await get(w, "/products/tea")
  const n = log.filter((x) => isCatalog(x)).length
  const t = realNow() + 40_000 // products: 30 s fresh, then 30 s stale-while-revalidate
  Date.now = () => t
  const { res } = await get(w, "/products/tea")
  assert.match(res.headers.get("server-timing"), /core-products;dur=\d+;desc="stale"/)
  assert.match(res.headers.get("server-timing"), /cache;desc="(stale|miss)"/, "the summary never calls a stale answer a hit")
  assert.equal(log.filter((x) => isCatalog(x)).length, n + 2, "refreshed in the background (the product and its related rail)")
  const again = await get(w, "/products/tea")
  assert.match(again.res.headers.get("server-timing"), /core-products;dur=\d+;desc="hit"/)
})

test("query order is normalised: the same read with parameters in another order is a hit", async () => {
  core()
  const e = await fresh(edgeFile)
  e.resetEdgeState()
  const send = (url, init) => fetch(url, init)
  const call = (path) => e.coreCall({ url: "http://backend.test" + path, path, init: { method: "GET", headers: {} }, method: "GET", hasAuth: false, send, key: { api: "http://backend.test", pk: "pk_a", host: "a.test", base: "", locale: "default", currency: "default" }, edge: true })
  assert.equal((await call("/store/products?region_id=r1&limit=8&order=-created_at")).cache, "miss")
  assert.equal((await call("/store/products?order=-created_at&limit=8&region_id=r1")).cache, "hit")
})

test("a 4xx from Core is never replaced by a stale copy (a removed product is gone)", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await get(w, "/products/tea")
  const t = realNow() + 10 * 60_000 // past fresh and stale-while-revalidate, inside stale-if-error
  Date.now = () => t
  globalThis.fetch = ((orig) => async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    return u.pathname === "/store/products" ? json({ message: "not found" }, { status: 404 }) : orig(input, init)
  })(globalThis.fetch)
  const { res, body } = await get(w, "/products/tea")
  assert.doesNotMatch(body, /Tea pk_a/)
  assert.notEqual(res.status, 200)
})

test("checkout accepts only delivery options that are enabled now (live read, not the cached list)", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await get(w, "/products/tea") // caches delivery options with so_1
  // The business disables so_1: Core's live list is empty, the edge copy still has it.
  globalThis.fetch = ((orig) => async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    return u.pathname === "/store/sedra/delivery-options" ? json({ options: [] }) : orig(input, init)
  })(globalThis.fetch)
  const post = async (path, form) => {
    const ctx = ctxStub()
    const res = await w.fetch(new Request(`https://store.test${path}`, { method: "POST", headers: { cookie: "fos_cart=cart_1", origin: "https://store.test", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) }), ENV, ctx)
    await Promise.allSettled(ctx.waits)
    return res
  }
  for (const path of ["/checkout/address", "/checkout/complete"]) {
    const res = await post(path, { option_id: "so_1", area: "1", road: "2", building: "3", city: "Manama", provider: "sandbox:success" })
    assert.equal(res.status, 303, path)
    assert.match(res.headers.get("location") ?? "", /\/checkout\?edit=2&error=/, path)
  }
  assert.ok(!log.some((x) => x.method === "POST" && /shipping-methods|complete/.test(x.path)), "nothing was submitted to Core")
})

test("site resolution is served stale for 15 minutes at most during an outage", async () => {
  core()
  const env = { ...ENV, PUBLISHABLE_KEY: "", ROOT_HOST: "sedra.one" }
  let w = (await fresh(workerFile)).default
  await get(w, "/shop/products/tea", { env, host: "sedra.one" })
  const down = ((orig) => async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    return u.pathname === "/sedra/sites/resolve" ? json({ message: "down" }, { status: 503 }) : orig(input, init)
  })(globalThis.fetch)
  globalThis.fetch = down
  let t = realNow() + 10 * 60_000
  Date.now = () => t
  w = (await fresh(workerFile)).default
  assert.equal((await get(w, "/shop/products/tea", { env, host: "sedra.one" })).res.status, 200, "10 minutes: still served")
  t = realNow() + 20 * 60_000
  w = (await fresh(workerFile)).default
  assert.equal((await get(w, "/shop/products/tea", { env, host: "sedra.one" })).res.status, 404, "20 minutes: no longer served")
})

// ---------- delta review follow-ups ----------

const withCore = (override) => {
  const inner = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    const r = await override(u, init)
    return r ?? inner(input, init)
  }
}
const postForm = async (w, path, form, cookie = "fos_cart=cart_1") => {
  const ctx = ctxStub()
  const res = await w.fetch(new Request(`https://store.test${path}`, { method: "POST", headers: { cookie, origin: "https://store.test", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) }), ENV, ctx)
  await Promise.allSettled(ctx.waits)
  return res
}

test("completion checks the cart's own saved delivery option, not only the posted one", async () => {
  core()
  // The cart was set up with so_1, which the business has since disabled; the form posts so_2, which is enabled.
  withCore((u) => {
    if (u.pathname === "/store/sedra/delivery-options") return json({ options: [{ id: "so_2", name: "Pickup", amount: 0, currency_code: "bhd", kind: "delivery" }] })
    if (u.pathname.startsWith("/store/carts/")) return json({ cart: { id: "cart_1", items: [{ id: "li_1", quantity: 1, unit_price: 2 }], currency_code: "bhd", metadata: { sedra_checkout: { option_id: "so_1", mode: "delivery" } }, shipping_methods: [{ shipping_option_id: "so_1" }] } })
  })
  const w = (await fresh(workerFile)).default
  const res = await postForm(w, "/checkout/complete", { option_id: "so_2", provider: "sandbox:success" })
  assert.equal(res.status, 303)
  assert.match(res.headers.get("location") ?? "", /\/checkout\?edit=2&error=/)
  assert.ok(!log.some((x) => x.method === "POST" && /shipping-methods|complete|payment/.test(x.path)), "nothing was submitted to Core")
})

test("cached and live reads of the same path are separate in the per-request memo", async () => {
  core()
  const { Store } = await fresh(medusaFile)
  let options = [{ id: "so_1", kind: "delivery" }]
  let reads = 0
  withCore((u) => (u.pathname === "/store/sedra/delivery-options" ? (reads++, json({ options })) : null))
  const store = new Store({ ...ENV })
  assert.deepEqual((await store.deliveryOptions()).map((o) => o.id), ["so_1"])
  options = [] // disabled since the cached read
  assert.deepEqual(await store.deliveryOptionsLive(), [], "the live read is never answered from the cached read's memo entry")
  assert.equal(reads, 2)
  // A live read in another request also goes to Core, although a cached copy exists from the first read.
  const s2 = new Store({ ...ENV })
  await s2.deliveryOptionsLive()
  assert.equal(reads, 3)
})

test("a step's error is still shown when the sign-in policy hides the checkout steps", async () => {
  core()
  withCore((u) => (u.pathname === "/store/sedra/carts/cart_1/checkout-policy" ? json({ checkout: { sign_in_required: true } })
    : null))
  const w = (await fresh(workerFile)).default
  const { res, body } = await get(w, "/checkout?edit=2&error=Something%20went%20wrong.%20Please%20try%20again.", { cookie: "fos_cart=cart_1" })
  assert.equal(res.status, 200)
  assert.doesNotMatch(body, /action="\/checkout\/details"/, "steps hidden")
  assert.match(body, /class="alert">Something went wrong\. Please try again\./)
})

test("a 4xx on revalidation evicts the stored copy (a removed business is not served stale later)", async () => {
  core()
  let w = (await fresh(workerFile)).default
  await get(w, "/products/tea")
  const keys = cache.store.size
  assert.ok(keys > 0)
  let t = realNow() + 45_000 // tenant (30 s fresh): inside stale-while-revalidate; the background refresh gets a 404
  Date.now = () => t
  withCore((u) => (u.pathname === "/store/sedra/tenant" ? json({ message: "No business" }, { status: 404 }) : null))
  await get(w, "/products/tea")
  // Core is now failing entirely: with the copy evicted there is nothing stale to serve for the tenant.
  t = realNow() + 10 * 60_000
  withCore((u) => (u.pathname === "/store/sedra/tenant" ? json({ message: "down" }, { status: 503 }) : null))
  w = (await fresh(workerFile)).default
  const r = await get(w, "/products/tea")
  assert.notEqual(r.res.status, 200, "the removed business's tenant was not served from a stale copy")
})

// ---------- review fixes (#92) ----------

/** Live stock override: the availability read answers with `qty` (managed inventory); null = Core fails it. */
const withStock = (get) => withCore((u) => {
  if (u.pathname !== "/store/products" || !decodeURIComponent(u.search).includes("inventory_quantity")) return null
  const q = get()
  return q === null ? json({ message: "down" }, { status: 503 }) : json({ products: [{ id: "prod_1", variants: [{ id: "var_1", inventory_quantity: q, manage_inventory: true }] }] })
})

test("stock is always live: the cached catalog read has no stock fields and availability is read every view", async () => {
  core()
  let qty = 5, reads = 0
  withStock(() => (reads++, qty))
  const w = (await fresh(workerFile)).default
  let r = await get(w, "/products/tea")
  assert.match(r.body, /schema.org\/InStock/)
  // Second view: the catalog is a cache hit, availability is read again from Core.
  qty = 0
  r = await get(w, "/products/tea")
  assert.match(r.res.headers.get("server-timing"), /core-products;dur=\d+;desc="hit"/)
  assert.match(r.res.headers.get("server-timing"), /core-stock;dur=\d+;desc="bypass"/)
  assert.match(r.body, /schema.org\/OutOfStock/)
  assert.doesNotMatch(r.body, /schema.org\/InStock/)
  assert.doesNotMatch(r.body, /action="\/cart\/add"/, "no buy controls when the live read says sold out (SFX-05)")
  assert.equal(reads, 4, "one live availability read per catalog read: the product and its related rail, per view")
  for (const x of log.filter(isCatalog)) assert.doesNotMatch(decodeURIComponent(x.query), /inventory_quantity|manage_inventory/)
  for (const p of cache.puts) assert.doesNotMatch(p.body, /inventory_quantity|manage_inventory/, "no stock in any stored copy")
})

test("stock read failing: availability is never guessed or served stale (sold out until Core answers)", async () => {
  core()
  let qty = 5
  withStock(() => qty)
  const w = (await fresh(workerFile)).default
  await get(w, "/products/tea")
  qty = null
  const r = await get(w, "/products/tea")
  assert.equal(r.res.status, 200)
  assert.match(r.body, /schema.org\/OutOfStock/)
  assert.doesNotMatch(r.body, /schema.org\/InStock/)
})

test("withLiveStock: live values win; a variant missing from the live read is unavailable", async () => {
  const m = await fresh(medusaFile)
  const catalog = { count: 1, products: [{ id: "p", variants: [{ id: "a", inventory_quantity: 99, manage_inventory: false }, { id: "b" }] }] }
  const out = m.withLiveStock(catalog, { products: [{ id: "p", variants: [{ id: "a", inventory_quantity: 3, manage_inventory: true }] }] })
  assert.deepEqual(out.products[0].variants.map((v) => [v.id, v.inventory_quantity, v.manage_inventory]), [["a", 3, true], ["b", 0, true]])
  assert.equal(out.count, 1)
  assert.deepEqual(m.withLiveStock(catalog, null).products[0].variants.map((v) => v.inventory_quantity), [0, 0])
  assert.doesNotMatch(m.CATALOG_FIELDS, /inventory|manage_inventory/)
})

const eligible = (e, over = {}) => {
  const obs = new e.Obs()
  obs.staleIfError = true
  return Object.assign(obs, over)
}
const callWith = (e, obs) => (path, over = {}) => e.coreCall({ url: "http://backend.test" + path, path, init: { method: "GET", headers: {} }, method: "GET", hasAuth: false, send: (u, i) => fetch(u, i), key: { api: "http://backend.test", pk: "pk_a", host: "a.test", base: "", locale: "default", currency: "default" }, edge: true, obs, ...over })

test("stale-if-error is an allow-list capped at one hour: categories and site resolution only", async () => {
  const e = await fresh(edgeFile)
  assert.equal(e.STALE_IF_ERROR_S, 3600)
  assert.ok(e.EDGE_RULES.every((r) => (r.staleIfError ?? 0) <= 3600))
  const names = e.EDGE_RULES.filter((r) => (r.staleIfError ?? 0) > 0).map((r) => r.name).sort()
  assert.deepEqual(names, ["categories", "resolve"])
  assert.equal(e.staleEligibleCall("categories"), true)
  for (const n of ["tenant", "site", "verification", "products", "delivery", "stock", "cart", "customer", "payments", "unknown"]) assert.equal(e.staleEligibleCall(n), false, n)
  // A rule asking for more than an hour is clamped; hard-excluded Core paths and stock fields get nothing, whatever the rule says.
  const rule = (staleIfError) => ({ name: "x", test: /./, fresh: 1, swr: 1, staleIfError })
  assert.equal(e.staleIfErrorWindow(rule(6 * 3600), "/store/sedra/categories"), 3600)
  assert.equal(e.staleIfErrorWindow(rule(undefined), "/store/sedra/categories"), 0)
  for (const path of ["/store/carts/c1", "/store/payment-collections", "/store/customers/me", "/store/orders", "/auth/customer", "/store/shipping-options", "/store/inventory-items", "/store/products?fields=id,variants.inventory_quantity", "/store/products?fields=*variants.stock"]) assert.equal(e.staleIfErrorWindow(rule(3600), path), 0, path)
})

test("stale-if-error requests: cookies, authorization, methods, previews and shopper paths are excluded", async () => {
  const e = await fresh(edgeFile)
  const ok = (m, p, q, c, a) => e.staleIfErrorRequest(m, p, q, c ?? null, a ?? null).ok
  assert.equal(ok("GET", "/products/tea", ""), true)
  assert.equal(ok("GET", "/", "", "__cf_bm=1; cf_clearance=2; _cfuvid=3"), true)
  for (const c of ["fos_lang=ar", "fos_cart=c1", "fos_ct=t", "sedra_so=1", "other=1"]) assert.equal(ok("GET", "/", "", c), false, c)
  assert.equal(ok("GET", "/", "", null, "Bearer x"), false)
  assert.equal(ok("POST", "/", ""), false)
  for (const p of ["/cart", "/checkout", "/account/login", "/order/o1", "/lang", "/shop/cart", "/shop/checkout/pay"]) assert.equal(ok("GET", p, ""), false, p)
  for (const q of ["?preview=1", "?cart_id=c1", "?campaign_preview=1", "?qa=1"]) assert.equal(ok("GET", "/", q), false, q)
})

test("stale-if-error serves categories for up to an hour past their window, never longer, never for the tenant, and only for an eligible request", async () => {
  const e = await fresh(edgeFile)
  e.resetEdgeState()
  core()
  const t0 = realNow()
  await callWith(e, eligible(e))("/store/sedra/categories")
  await callWith(e, eligible(e))("/store/sedra/tenant")
  await callWith(e, eligible(e))("/store/products?limit=1")
  core({ fail: { "/store/sedra/categories": 503, "/store/sedra/tenant": 503, "/store/products": 503 } })
  // Categories: fresh 120 s + swr 120 s, then one hour. 59 minutes past that window: still served. Tenant and products: never.
  Date.now = () => t0 + (240 + 59 * 60) * 1000
  assert.equal((await callWith(e, eligible(e))("/store/sedra/categories")).cache, "stale-if-error")
  assert.equal((await callWith(e, eligible(e))("/store/sedra/tenant")).status, 503)
  assert.equal((await callWith(e, eligible(e))("/store/products?limit=1")).status, 503)
  // A request that is not eligible (no flag, as for any cookie, authorization or private path) is never answered stale.
  assert.equal((await callWith(e, new e.Obs())("/store/sedra/categories")).status, 503)
  // 61 minutes past the window: no copy is served any more.
  Date.now = () => t0 + (240 + 61 * 60) * 1000
  assert.equal((await callWith(e, eligible(e))("/store/sedra/categories")).status, 503)
  Date.now = realNow
})

test("a 429 never evicts a stored copy and falls back like a 5xx (eligible reads only)", async () => {
  const e = await fresh(edgeFile)
  e.resetEdgeState()
  core()
  const t0 = realNow()
  await callWith(e, eligible(e))("/store/sedra/categories")
  await callWith(e, eligible(e))("/store/sedra/tenant")
  core({ fail: { "/store/sedra/categories": 429, "/store/sedra/tenant": 429 } })
  Date.now = () => t0 + 10 * 60 * 1000
  assert.equal((await callWith(e, eligible(e))("/store/sedra/categories")).cache, "stale-if-error")
  assert.equal((await callWith(e, eligible(e))("/store/sedra/tenant")).status, 429, "the tenant is never served stale")
  // The copy was not evicted: Core recovers and a 5xx still finds it.
  core({ fail: { "/store/sedra/categories": 503 } })
  Date.now = () => t0 + 11 * 60 * 1000
  assert.equal((await callWith(e, eligible(e))("/store/sedra/categories")).cache, "stale-if-error")
  Date.now = realNow
})

test("a copy of a response Core marked private never backs a stale-if-error answer", async () => {
  const e = await fresh(edgeFile)
  e.resetEdgeState()
  core({ headers: { "/store/sedra/categories": { "cache-control": "private, max-age=60" } } })
  const t0 = realNow()
  assert.equal((await callWith(e, eligible(e))("/store/sedra/categories")).cache, "miss")
  core({ fail: { "/store/sedra/categories": 503 } })
  Date.now = () => t0 + 10 * 60 * 1000
  assert.equal((await callWith(e, eligible(e))("/store/sedra/categories")).status, 503)
  Date.now = realNow
})

test("cart, checkout, account and order pages read everything live, tenant included", async () => {
  core()
  const w = (await fresh(workerFile)).default
  await get(w, "/products/tea") // fills the cache with tenant and site
  const before = log.filter((x) => x.path === "/store/sedra/tenant").length
  for (const p of ["/cart", "/checkout", "/account/login", "/order/order_1"]) await get(w, p, { cookie: "fos_cart=cart_1" })
  assert.equal(log.filter((x) => x.path === "/store/sedra/tenant").length, before + 4, "tenant read from Core on every private page")
})

test("Server-Timing only with the debug token, and never on cart, checkout, account or order pages", async () => {
  core()
  const w = (await fresh(workerFile)).default
  assert.equal((await get(w, "/products/tea", { debug: false })).res.headers.get("server-timing"), null)
  assert.equal((await get(w, "/products/tea", { debug: false, headers: { "x-sedra-debug": "wrong_token_for_tests_0123456789" } })).res.headers.get("server-timing"), null)
  assert.equal((await get(w, "/products/tea", { debug: false, env: { ...ENV, EDGE_HEALTH_TOKEN: undefined }, headers: { "x-sedra-debug": "" } })).res.headers.get("server-timing"), null)
  assert.ok((await get(w, "/products/tea")).res.headers.get("server-timing"))
  for (const p of ["/cart", "/checkout", "/account/login", "/order/order_1"]) {
    const { res } = await get(w, p, { cookie: "fos_cart=cart_1" })
    assert.equal(res.headers.get("server-timing"), null, p)
  }
})

test("storePolicy refuses a Vary on anything but the publishable key (and Core's CORS Origin)", async () => {
  const e = await fresh(edgeFile)
  const H = (h) => new Headers(h)
  assert.ok(e.storePolicy(200, H({ vary: "x-publishable-api-key" }), 60))
  assert.ok(e.storePolicy(200, H({ vary: "Origin, X-Publishable-Api-Key" }), 60))
  assert.ok(e.storePolicy(200, H({ vary: "x-publishable-api-key, accept-encoding" }), 60), "Core's compression layer adds Accept-Encoding to every large body")
  assert.equal(e.storePolicy(200, H({ vary: "x-publishable-api-key, accept-encoding, accept-language" }), 60), null)
  assert.equal(e.storePolicy(200, H({ vary: "Accept-Language" }), 60), null)
  assert.equal(e.storePolicy(200, H({ vary: "x-publishable-api-key, Authorization" }), 60), null)
  assert.equal(e.storePolicy(200, H({ vary: "*" }), 60), null)
})

test("edge probe stays inert in config, with a documented default of every 5 minutes at most", async () => {
  const { readFileSync } = await import("node:fs")
  const w = readFileSync(fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url)), "utf8")
  const crons = [...w.matchAll(/^(\s*)(\/\/)?\s*"triggers"\s*:\s*\{\s*"crons"\s*:\s*\[([^\]]*)\]/gm)]
  assert.ok(crons.length >= 1)
  for (const m of crons) {
    assert.equal(m[2], "//", "the cron stays commented out")
    assert.match(m[3], /"\*\/(5|[1-9]\d+) \* \* \* \*"/)
  }
})

test("D5: the site (campaign overlay) is never revalidated in the background or served stale; campaign previews are never cached", async () => {
  const e = await fresh(edgeFile)
  const site = e.EDGE_RULES.find((r) => r.name === "site")
  assert.deepEqual([site.fresh, site.swr, site.staleIfError], [60, 0, 0])
  assert.equal(e.edgeRule("GET", "/store/sedra/site", false)?.name, "site")
  assert.equal(e.edgeRule("GET", "/store/sedra/site?campaign_preview=cp_x", false), null)
})

// ---------- D14: the reads Core answers with Vary: accept-encoding are cached, and the bypass rules hold ----------

/** Headers as the real Core sends them (api.sedra.one): a targeted edge field, private browser caching, two Vary lines. */
const REAL = { "cache-control": "private, max-age=60", "sedra-edge-cache-control": "max-age=60", vary: "x-publishable-api-key, accept-encoding" }
const realCore = () => core({ delay: 5, headers: Object.fromEntries(["/store/sedra/tenant", "/store/sedra/site", "/store/sedra/categories", "/store/sedra/delivery-options"].map((p) => [p, REAL]).concat([["/store/products", { vary: "Origin, accept-encoding" }]])) })
const names = () => log.map((x) => x.path + (isStock(x) ? "#stock" : ""))

test("D14: with Core's real headers a second view makes no tenant, site, categories, catalog or delivery call; HTML stays private, no-store", async () => {
  realCore()
  const w = (await fresh(workerFile)).default
  const first = await get(w, "/products/tea")
  assert.equal(first.res.status, 200)
  log.length = 0
  const second = await get(w, "/products/tea")
  assert.equal(second.res.status, 200)
  const n = names()
  for (const p of ["/store/sedra/tenant", "/store/sedra/site", "/store/sedra/delivery-options"]) assert.ok(!n.includes(p), `${p} came from the cache`)
  assert.ok(!log.some(isCatalog), "the catalog read came from the cache")
  assert.ok(n.includes("/store/products#stock"), "live availability is still read every view")
  assert.equal(second.res.headers.get("cache-control"), "private, no-store")
  assert.match(second.res.headers.get("server-timing"), /core-tenant;dur=\d+;desc="hit"/)
  await get(w, "/products")
  log.length = 0
  await get(w, "/products")
  assert.ok(!names().includes("/store/sedra/categories"), "categories are cached too")
})

test("D14: the cache is keyed by business and by language", async () => {
  realCore()
  const w = (await fresh(workerFile)).default
  await get(w, "/products/tea")
  log.length = 0
  await get(w, "/products/tea", { env: { ...ENV, PUBLISHABLE_KEY: "pk_other" } })
  assert.ok(names().includes("/store/sedra/tenant"), "another business never reads this business's copy")
  log.length = 0
  await get(w, "/products/tea?lang=ar")
  assert.ok(names().includes("/store/sedra/tenant"), "another language is its own entry")
  log.length = 0
  await get(w, "/products/tea?lang=ar")
  assert.ok(!names().includes("/store/sedra/tenant"))
})

test("D14: bypass rules: personal, preview, unpublished and non-GET reads are never stored or served from the cache", async () => {
  const e = await fresh(edgeFile)
  const h = (extra = {}) => ({ GET: (p, auth = false) => e.edgeRule("GET", p, auth), ...extra })
  const r = h()
  assert.equal(r.GET("/store/sedra/site")?.name, "site")
  for (const q of ["preview=tok", "campaign_preview=cp_x", "cart_id=cart_1", "customer_id=cus_1", "token=abc"]) assert.equal(r.GET(`/store/sedra/site?${q}`), null, q)
  assert.equal(r.GET("/store/sedra/site", true), null, "a signed-in read")
  assert.equal(e.edgeRule("POST", "/store/sedra/site", false), null)
  for (const p of ["/store/carts/cart_1", "/store/sedra/payment-providers", "/store/orders/o1", "/store/customers/me", "/sedra/customer/account/profile", "/store/shipping-options", "/auth/customer/emailpass"]) assert.equal(r.GET(p), null, p)
  // The site: only a published website (or none) is stored; a preview or an offline (unpublished) answer reads live.
  assert.equal(e.storableBody("site", JSON.stringify({ site: null })), true)
  assert.equal(e.storableBody("site", JSON.stringify({ site: { mode: "published", config: {} } })), true)
  assert.equal(e.storableBody("site", JSON.stringify({ site: { mode: "preview", config: {} } })), false)
  assert.equal(e.storableBody("site", JSON.stringify({ site: { mode: "published", published_state: "unpublished" } })), false)
  assert.equal(e.storableBody("site", "not json"), false)
  assert.equal(e.storableBody("tenant", "anything"), true)
})

test("D14: an unpublished site answer is not stored: the next view reads Core again", async () => {
  core({ delay: 5, headers: { "/store/sedra/site": REAL } })
  const inner = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url)
    if (u.pathname === "/store/sedra/site") { log.push({ path: u.pathname, query: u.search, start: realNow(), end: realNow() }); return json({ site: { mode: "published", published_state: "unpublished", config: {}, unavailable: {} } }, { headers: REAL }) }
    return inner(input, init)
  }
  const w = (await fresh(workerFile)).default
  await get(w, "/")
  log.length = 0
  await get(w, "/")
  assert.ok(names().includes("/store/sedra/site"), "read live again")
  assert.ok(!cache.puts.some((p) => p.body.includes("unpublished")), "nothing about the offline state reached the shared cache")
})

// ---------- D14 owner decision: checkout is always authoritative; cache isolation ----------

test("D14: a stale cached product price never reaches the cart or checkout: totals come from Core, live, every view", async () => {
  let corePrice = 2
  const cartOf = () => ({ id: "cart_1", currency_code: "bhd", items: [{ id: "li_1", quantity: 2, unit_price: corePrice, title: "Tea", variant_id: "var_1" }], item_subtotal: 2 * corePrice, item_total: 2 * corePrice, subtotal: 2 * corePrice, total: 2 * corePrice, tax_total: 0, discount_total: 0, shipping_total: 0, metadata: {}, completed_at: null })
  core({ delay: 3 })
  withCore((u, init) => {
    // Core's catalog price changes to 3 after the page was cached at 2; the cart and every cart write use Core's current price.
    if (u.pathname === "/store/products" && !decodeURIComponent(u.search).includes("inventory_quantity")) return json({ products: [{ id: "prod_1", title: "Tea", handle: "tea", variants: [{ id: "var_1", calculated_price: { calculated_amount: catalogPrice, currency_code: "bhd" } }] }], count: 1 })
    if (u.pathname.startsWith("/store/carts/")) { log.push({ path: u.pathname, query: u.search, method: init.method ?? "GET", start: realNow(), end: realNow() }); return json({ cart: cartOf() }) }
    return null
  })
  let catalogPrice = 2
  const w = (await fresh(workerFile)).default
  const cookie = "fos_cart=cart_1"
  const warm = await get(w, "/products/tea", { cookie })
  assert.match(warm.body, /BHD\s2\.000/)
  catalogPrice = 3; corePrice = 3 // Core's price changed; the cached product read (30 s fresh) still says 2
  log.length = 0
  const stalePage = await get(w, "/products/tea", { cookie })
  assert.match(stalePage.body, /BHD\s2\.000/, "the page is served the cached price (within the 30 s window)")
  assert.ok(!log.some(isCatalog), "and it was served from the cache")
  // The shopper adds it: the write goes to Core live, never through the cache.
  const add = await postForm(w, "/cart/add", { variant_id: "var_1", quantity: "2" }, cookie)
  assert.equal(add.status, 303)
  const posts = log.filter((x) => x.method === "POST")
  assert.ok(posts.some((x) => /\/store\/carts\/cart_1\/line-items$/.test(x.path)), "the line item is added at Core (the form posts only a variant and a quantity, never a price)")
  // Cart and checkout read the cart live: Core's total (6), not 2 x the cached 2 (4).
  for (const page of ["/cart", "/checkout"]) {
    log.length = 0
    const { res, body } = await get(w, page, { cookie })
    assert.equal(res.status, 200, page)
    assert.match(body, /BHD\s6\.000/, `${page} shows Core's total`)
    assert.doesNotMatch(body, /BHD\s4\.000/, `${page} never shows the cached price`)
    assert.ok(log.some((x) => /^\/store\/carts\/cart_1/.test(x.path) && x.method === "GET"), `${page} read the cart from Core`)
    assert.equal(res.headers.get("cache-control"), "private, no-store")
  }
  // Nothing about a cart ever reaches the shared cache, and no cart call is a cache hit.
  assert.ok(!cache.puts.some((p) => /cart_1|line-items/.test(p.body) || /cart/.test(p.key)))
})

test("D14: cart creation, line items, shipping, payment and complete are live Core writes; none is edge-cacheable", async () => {
  const e = await fresh(edgeFile)
  for (const [m, p] of [["POST", "/store/carts"], ["POST", "/store/carts/cart_1/line-items"], ["POST", "/store/carts/cart_1/line-items/li_1"], ["DELETE", "/store/carts/cart_1/line-items/li_1"], ["POST", "/store/carts/cart_1/shipping-methods"], ["POST", "/store/payment-collections"], ["POST", "/store/payment-collections/pc_1/payment-sessions"], ["POST", "/store/carts/cart_1/complete"]])
    assert.equal(e.edgeRule(m, p, true), null, `${m} ${p}`)
  for (const p of ["/store/carts/cart_1", "/store/carts/cart_1?cart_id=cart_1", "/store/sedra/payment-providers", "/store/shipping-options?cart_id=cart_1"]) assert.equal(e.edgeRule("GET", p, false), null, `GET ${p}`)
  // The same holds through the Worker: a full checkout sends every write to Core, none from a cache.
  core({ delay: 2 })
  const w = (await fresh(workerFile)).default
  await postForm(w, "/cart/add", { variant_id: "var_1", quantity: "1" })
  const writes = log.filter((x) => x.method !== "GET")
  assert.ok(writes.length > 0 && writes.every((x) => /^\/store\/carts/.test(x.path)), "the add-to-cart write went to Core")
  assert.equal(cache.puts.length, 0, "a write stores nothing")
})

test("D14: cache isolation: business, host, base path, language and currency never share an entry", async () => {
  const e = await fresh(edgeFile)
  const base = { api: "https://api.sedra.one", path: "/store/products?limit=8", pk: "pk_a", host: "store.test", base: "", locale: "en", currency: "bhd" }
  const variants = { pk: "pk_b", host: "other.test", base: "/shop", locale: "ar", currency: "usd", api: "https://api2.sedra.one", path: "/store/products?limit=9" }
  const keys = new Set([e.canonicalKey(base)])
  const urls = new Set([await e.cacheKeyUrl(base)])
  for (const [k, v] of Object.entries(variants)) {
    keys.add(e.canonicalKey({ ...base, [k]: v })); urls.add(await e.cacheKeyUrl({ ...base, [k]: v }))
  }
  assert.equal(keys.size, 1 + Object.keys(variants).length, "each field alone changes the key")
  assert.equal(urls.size, keys.size)
  assert.equal(e.canonicalKey({ ...base, path: "/store/products?b=2&a=1" }), e.canonicalKey({ ...base, path: "/store/products?a=1&b=2" }), "only parameter order is normalised")
  // Through the cache itself: a send counter shows each variation is fetched once, then hit.
  let sends = 0
  const call = (over) => e.coreCall({ url: "http://x/store/sedra/categories", path: "/store/sedra/categories", init: { headers: { "x-publishable-api-key": over.pk ?? base.pk } }, method: "GET", hasAuth: false, edge: true, key: { api: base.api, host: over.host ?? base.host, base: over.base ?? base.base, locale: over.locale ?? base.locale, currency: over.currency ?? base.currency, pk: over.pk ?? base.pk }, send: async () => { sends++; return json({ product_categories: [{ id: "c", name: `${over.pk}|${over.host}|${over.base}|${over.locale}|${over.currency}` }] }) } })
  const cases = [{}, { pk: "pk_b" }, { host: "other.test" }, { base: "/shop" }, { locale: "ar" }, { currency: "usd" }]
  const seen = []
  for (const c of cases) seen.push((await call(c)).json.product_categories[0].name)
  assert.equal(sends, cases.length, "six different identities, six Core reads")
  assert.equal(new Set(seen).size, cases.length)
  for (const c of cases) await call(c)
  assert.equal(sends, cases.length, "the second pass is all hits")
})

test("D14: two businesses, the same path, different keys: each page shows its own data; en and ar pages are separate entries", async () => {
  core()
  const w = (await fresh(workerFile)).default
  const a1 = await get(w, "/products/tea", { env: { ...ENV, PUBLISHABLE_KEY: "pk_a" } })
  const b1 = await get(w, "/products/tea", { env: { ...ENV, PUBLISHABLE_KEY: "pk_b" } })
  assert.match(a1.body, /Tea pk_a/); assert.match(b1.body, /Tea pk_b/)
  assert.doesNotMatch(b1.body, /pk_a/)
  // A second round is served from the cache, still separated.
  const a2 = await get(w, "/products/tea", { env: { ...ENV, PUBLISHABLE_KEY: "pk_a" } })
  const b2 = await get(w, "/products/tea", { env: { ...ENV, PUBLISHABLE_KEY: "pk_b" } })
  assert.match(a2.body, /Tea pk_a/); assert.doesNotMatch(a2.body, /pk_b/)
  assert.match(b2.body, /Tea pk_b/); assert.doesNotMatch(b2.body, /pk_a/)
  // en vs ar: two entries for the same business.
  const before = log.filter(isCatalog).length
  await get(w, "/products/tea?lang=ar", { env: { ...ENV, PUBLISHABLE_KEY: "pk_a" } })
  await get(w, "/products/tea?lang=en", { env: { ...ENV, PUBLISHABLE_KEY: "pk_a" } })
  // Each product page reads two catalog entries: the product itself and its related products (D16).
  assert.equal(log.filter(isCatalog).length, before + 4, "ar and an explicit en are each their own entry")
  // Same business on another host, and on a base path: other entries.
  const hostBefore = log.filter(isCatalog).length
  await get(w, "/products/tea", { env: { ...ENV, PUBLISHABLE_KEY: "pk_a" }, host: "other.test" })
  assert.equal(log.filter(isCatalog).length, hostBefore + 2)
  const keys = cache.puts.map((p) => p.key)
  assert.equal(new Set(keys).size, keys.length, "no two stores wrote the same Cache API key")
})
