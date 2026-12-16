/**
 * Offline storefront harness: bundles the Worker with esbuild, calls its fetch handler directly and answers every
 * Store API request from an in-memory fixture backend. No network, no wrangler, no live backend.
 *
 *   const sf = await storefront()            // fresh fixtures (and a fresh public cache) per call
 *   sf.backend.tenant.demo_data = false      // adjust fixtures per test
 *   const r = await sf.get("/products/x", { lang: "ar" })
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { build } from "esbuild"

export const ORIGIN = "https://store.test"
export const ENV = { MEDUSA_URL: "http://backend.test", PUBLISHABLE_KEY: "pk_test" }

let bundled
/** Builds the Worker once per process; every test file shares the bundle. */
export async function bundle() {
  if (bundled) return bundled
  const dir = mkdtempSync(join(tmpdir(), "storefront-unit-"))
  const out = join(dir, "worker.mjs")
  await build({
    entryPoints: [fileURLToPath(new URL("../../src/index.tsx", import.meta.url))],
    bundle: true, format: "esm", platform: "neutral", target: "es2022", outfile: out, logLevel: "silent", external: ["node:*"],
    jsx: "automatic", jsxImportSource: "hono/jsx", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"],
  })
  const worker = (await import(pathToFileURL(out).href)).default
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }))
  bundled = worker
  return worker
}

/** Bundles one source module (e.g. "views.tsx") and returns its exports, for unit tests of pure helpers. */
export async function load(file) {
  const dir = mkdtempSync(join(tmpdir(), "storefront-mod-"))
  const out = join(dir, "mod.mjs")
  await build({
    entryPoints: [fileURLToPath(new URL(`../../src/${file}`, import.meta.url))],
    bundle: true, format: "esm", platform: "neutral", target: "es2022", outfile: out, logLevel: "silent", external: ["node:*"],
    jsx: "automatic", jsxImportSource: "hono/jsx", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"],
  })
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }))
  return import(pathToFileURL(out).href)
}

const variant = (id, price, stock, extra = {}) => ({ id, title: "Default", sku: id.toUpperCase(), manage_inventory: true, inventory_quantity: stock, options: [], calculated_price: { calculated_amount: price, calculated_amount_with_tax: Math.round(price * 1100) / 1000, currency_code: "bhd" }, ...extra })
export const product = (handle, price, stock, extra = {}) => ({ id: `prod_${handle}`, handle, title: handle.replace(/-/g, " "), description: `About ${handle}`, thumbnail: null, metadata: {}, categories: [], images: [], options: [], variants: [variant(`var_${handle}`, price, stock)], ...extra })
export { variant }

/** Default fixtures: a test business that can take payment, with stock, delivery and pickup. */
export function fixtures() {
  return {
    tenant: { handle: "qa-shop", name: "QA Shop", name_ar: "متجر الاختبار", demo_data: true, is_test_business: true, default_locale: "en", supported_locales: ["en", "ar"], currency_code: "bhd", region_id: "reg_bh", theme: {}, content: {}, website_url: null },
    site: null,
    /** The live publication gate (GET /store/sedra/storefront-state): what Core answers on every page view. */
    gate: { state: "live", can_transact: true, cache_version: null, live_version: "lv-default" },
    categories: [],
    products: [product("in-stock-a", 10, 8), product("sold-out-b", 5, 0), product("in-stock-c", 2.5, 3)],
    payment: { payment_providers: [], offline_methods: [] },
    delivery: [
      { id: "so_express", kind: "delivery", name: "Express", name_ar: "سريع", description: "Same day", amount: 3, currency_code: "bhd", pickup: null },
      { id: "so_standard", kind: "delivery", name: "Standard", name_ar: "عادي", description: "2-3 days", amount: 1, currency_code: "bhd", pickup: null },
      { id: "so_pickup", kind: "pickup", name: "Shop pickup", name_ar: "استلام", description: null, amount: 0, currency_code: "bhd", pickup: { name: "Shop", address: "Road 1", city: "Manama", hours: "9-5" } },
    ],
    providers: { email: true, apple: false, google: false, phone: false },
    verification: { status: "not_verified" },
    services: null,
    carts: {},
    orders: {},
    /** My Account order detail responses (GET /sedra/customer/account/orders/:id), by id. */
    accountOrders: {},
    wishlist: [],
    claim: { claimed: 2 },
    /** Every request the Worker made, for assertions: { method, path, body }. */
    calls: [],
    /** Reply of fonts.googleapis.com/css2 (a stylesheet string); undefined = the service is down. */
    fontCss: undefined,
    /** Paths that should fail: path prefix -> { status, body } (or "network" for a thrown fetch). */
    fail: {},
  }
}

const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } })

function respond(b, method, u, body) {
  // Google Fonts stylesheet (font-css.ts): b.fontCss is the reply; without it the service is down.
  if (u.hostname === "fonts.googleapis.com") return b.fontCss ? new Response(b.fontCss, { headers: { "content-type": "text/css; charset=utf-8" } }) : new Response("down", { status: 503 })
  const p = u.pathname
  // A test's own answer for a call (b.handle returns a JSON body, or undefined to fall through to the fixtures).
  if (b.handle) {
    const own = b.handle(method, p, body)
    if (own !== undefined) return json(own)
  }
  for (const [prefix, f] of Object.entries(b.fail)) {
    // An entry may be a getter (a failure that answers differently on a later call); undefined means no failure.
    if (f && p.startsWith(prefix)) {
      if (f === "network") throw new TypeError("fetch failed")
      if (f === "timeout") return new Promise(() => {})
      return json(f.body ?? { message: "fixture failure" }, f.status ?? 500)
    }
  }
  if (p === "/store/sedra/storefront-state") return json({ state: b.gate })
  if (p === "/store/sedra/tenant") return json({ tenant: b.tenant })
  if (p === "/store/sedra/site") return json({ site: b.site })
  if (p === "/store/sedra/categories") return json({ product_categories: b.categories })
  if (p === "/store/sedra/payment-providers") return json(b.payment)
  if (p === "/store/sedra/delivery-options") return json({ options: b.delivery })
  if (p === "/store/sedra/verification") return json({ verification: b.verification })
  if (p === "/store/sedra/booking/services") return b.services ? json({ services: b.services }) : json({ message: "This store does not take bookings" }, 404)
  if (b.policy && /^\/store\/sedra\/carts\/[^/]+\/checkout-policy$/.test(p)) return json({ checkout: b.policy })
  if (b.confirm && /^\/store\/sedra\/carts\/[^/]+\/checkout-confirmation$/.test(p)) return b.confirm.error ? json(b.confirm.error, 409) : json({ confirmation: b.confirm.ok })
  if (b.checkout && method === "POST" && p === "/store/payment-collections") return json({ payment_collection: { id: "pc_1", payment_sessions: [] } })
  if (b.checkout && method === "POST" && /^\/store\/payment-collections\/[^/]+\/payment-sessions$/.test(p)) return b.checkout.sessionError ? json(b.checkout.sessionError, 409) : json({ payment_collection: { id: "pc_1", payment_sessions: [{ provider_id: "x", data: {} }] } })
  if (b.checkout && method === "POST" && /^\/store\/carts\/[^/]+\/shipping-methods$/.test(p)) return json({ cart: {} })
  if (b.checkout && method === "POST" && /^\/store\/carts\/[^/]+\/complete$/.test(p)) return b.checkout.completeError ? json(b.checkout.completeError, 409) : json({ type: "order", order: { id: "order_1" } })
  if (b.checkout && method === "POST" && /^\/store\/carts\/[^/]+\/customer$/.test(p)) return json({ cart: {} })
  if (p === "/sedra/customer/auth/providers") return json(b.providers)
  if (p === "/sedra/customer/auth/phone/config") return json(b.phoneConfig ?? {})
  if (p === "/auth/token/refresh") return json({ token: b.refreshed ?? "tok_refreshed" })
  if (p === "/store/sedra/auth/handoff/exchange") return b.exchangeError ? json({ error: { message: "Code does not match this store", details: { reason: b.exchangeError } } }, 401) : json({ token: b.handoffToken ?? "tok_test" })
  if (p === "/sedra/customer/auth/email/verify") return json({ token: "tok_test" })
  if (p === "/sedra/customer/auth/email/start") return b.providers.email ? json({ sent: true }) : json({ error: { message: "Email sign-in is not available yet", user_message: { en: "Email sign-in is not available yet" } } }, 409)
  if (p === "/sedra/customer/account/claim-orders") return json(b.claim)
  if (p === "/sedra/customer/account/profile") return json({ first_name: "Sara", last_name: "A", email: "sara@example.test" })
  if (p === "/sedra/customer/account/orders" || p.startsWith("/sedra/customer/account/orders?")) return json({ orders: [] })
  if (p.startsWith("/sedra/customer/account/orders/") && b.accountOrders[decodeURIComponent(p.split("/")[5] ?? "")]) return json(b.accountOrders[decodeURIComponent(p.split("/")[5])])
  if (p === "/sedra/customer/account/bookings") return json({ bookings: [] })
  if (p === "/sedra/customer/account/wishlist") return json({ items: b.wishlist })
  if (p === "/sedra/customer/account/addresses") return json({ addresses: [] })
  if (p.startsWith("/sedra/customer/")) return json({})
  if (p === "/store/sedra/search") {
    if (b.searchUnavailable) return json({ message: "Not found" }, 404)
    // Test double for Core's Arabic-aware search (the real matching is unit-tested in the backend): folds the common Arabic variants.
    const fold = (x) => String(x ?? "").toLowerCase().replace(/[\u064B-\u065F\u0640]/g, "").replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
    const q = fold(u.searchParams.get("q") ?? "")
    const cat = u.searchParams.get("category_id")
    const hit = b.products.filter((x) => (!cat || (x.categories ?? []).some((c) => c.id === cat)) && (!q || fold(`${x.title} ${x.metadata?.title_ar ?? ""} ${x.handle}`).includes(q)))
    const lim = Number(u.searchParams.get("limit") ?? 100), off = Number(u.searchParams.get("offset") ?? 0)
    b.searchCalls = (b.searchCalls ?? 0) + 1
    return json({ product_ids: hit.slice(off, off + lim).map((x) => x.id), count: hit.length, limit: lim, offset: off, has_more: off + lim < hit.length, truncated: false })
  }
  if (p === "/store/products") {
    const handle = u.searchParams.get("handle")
    let list = b.products
    if (handle) list = list.filter((x) => x.handle === handle)
    const ids = u.searchParams.getAll("id[]")
    if (ids.length) list = list.filter((x) => ids.includes(x.id))
    const cats = u.searchParams.getAll("category_id[]")
    if (cats.length) list = list.filter((x) => (x.categories ?? []).some((c) => cats.includes(c.id)))
    const q = u.searchParams.get("q")
    if (q) list = list.filter((x) => x.title.includes(q))
    const total = list.length
    const offset = Number(u.searchParams.get("offset") ?? 0), limit = Number(u.searchParams.get("limit") ?? 0)
    // Like Medusa: the page is cut after the filters and `count` is the total.
    if (limit > 0 && total > limit) list = list.slice(offset, offset + limit)
    return json({ products: list, count: total })
  }
  const cart = /^\/store\/carts\/([^/]+)$/.exec(p)
  if (cart) {
    const c = b.carts[cart[1]]
    if (!c) return json({ message: "Cart not found" }, 404)
    if (method === "POST") Object.assign(c, body ?? {})
    return json({ cart: c })
  }
  if (p === "/store/carts" && method === "POST") {
    const c = { id: `cart_${Object.keys(b.carts).length + 1}`, items: [], currency_code: "bhd", total: 0, metadata: {} }
    b.carts[c.id] = c
    return json({ cart: c })
  }
  const line = /^\/store\/carts\/([^/]+)\/line-items/.exec(p)
  if (line) return b.carts[line[1]] ? json({ cart: b.carts[line[1]] }) : json({ message: "Cart not found" }, 404)
  const order = /^\/store\/orders\/([^/]+)$/.exec(p)
  if (order) return b.orders[order[1]] ? json({ order: b.orders[order[1]] }) : json({ message: "Not found" }, 404)
  // A sedra.one/<address> site for tests that go through the address layer (set backend.site); none by default.
  if (p === "/sedra/sites/resolve") return b.site ? json(b.site) : json(null, 404)
  return json({})
}

/** A storefront bound to its own fixture backend. */
let seq = 0
export async function storefront({ env = ENV, origin = ORIGIN } = {}) {
  const worker = await bundle()
  // The Worker caches public reads per publishable key for 30 s: a unique key keeps each storefront's fixtures apart.
  env = { ...env, PUBLISHABLE_KEY: env.PUBLISHABLE_KEY ? `${env.PUBLISHABLE_KEY}_${++seq}` : env.PUBLISHABLE_KEY }
  const backend = fixtures()
  const fetcher = async (input, init = {}) => {
    const req = typeof input === "string" ? new Request(input, init) : input
    const u = new URL(req.url)
    const method = init.method ?? req.method ?? "GET"
    const raw = init.body ?? null
    const body = typeof raw === "string" && raw ? JSON.parse(raw) : undefined
    backend.calls.push({ method, path: u.pathname + u.search, body, headers: init.headers ?? {} })
    if (init.signal?.aborted) throw init.signal.reason ?? new DOMException("aborted", "TimeoutError")
    const res = respond(backend, method, u, body)
    if (init.signal && res instanceof Promise) {
      return new Promise((resolve, reject) => {
        // AbortSignal.timeout() timers do not keep Node's event loop alive; a referenced timer does, until the abort.
        const keepAlive = setTimeout(() => reject(new Error("fixture stall outlived the Worker's time limit")), 30_000)
        init.signal.addEventListener("abort", () => { clearTimeout(keepAlive); reject(init.signal.reason ?? new DOMException("aborted", "TimeoutError")) })
        res.then((v) => { clearTimeout(keepAlive); resolve(v) }, reject)
      })
    }
    return res
  }
  const call = async (path, { method = "GET", form, cookie, lang, headers: extra = {} } = {}) => {
    const headers = { ...extra }
    if (form) headers["content-type"] = "application/x-www-form-urlencoded"
    const cookies = [cookie, lang ? `fos_lang=${lang}` : null].filter(Boolean).join("; ")
    if (cookies) headers.cookie = cookies
    const prev = globalThis.fetch
    globalThis.fetch = fetcher
    try {
      const res = await worker.fetch(new Request(origin + path, { method, headers, body: form ? new URLSearchParams(form) : undefined, redirect: "manual" }), env, {})
      const html = await res.text()
      return { status: res.status, location: res.headers.get("location"), headers: res.headers, html, text: visibleText(html) }
    } finally {
      globalThis.fetch = prev
    }
  }
  return {
    backend,
    get: (path, o = {}) => call(path, o),
    post: (path, form, o = {}) => call(path, { ...o, method: "POST", form }),
  }
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" }
/** Decodes character references in one pass, so "&amp;lt;" stays the text "&lt;" (never double-unescaped). */
const decodeEntities = (text) =>
  text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e.toLowerCase()] ?? m)

/**
 * Text a shopper sees: element content outside <head>, <style>, <script> and <template>, with tags removed, character
 * references decoded once and whitespace collapsed. A small tokenizer walks the markup (tag names compared
 * case-insensitively, any attributes or whitespace allowed) instead of filtering HTML with regular expressions. Test
 * helper only: it reads trusted output of our own renderer and is not a sanitizer.
 */
export function visibleText(html) {
  const hidden = new Set(["head", "style", "script", "template"])
  const out = []
  let i = 0
  let skip = null // name of the hidden element whose content is being skipped
  while (i < html.length) {
    const lt = html.indexOf("<", i)
    const text = html.slice(i, lt === -1 ? html.length : lt)
    if (!skip) out.push(text)
    if (lt === -1) break
    const gt = html.indexOf(">", lt + 1)
    if (gt === -1) { if (!skip) out.push(html.slice(lt)); break }
    const tag = html.slice(lt + 1, gt)
    const closing = tag.startsWith("/")
    const name = tag.replace(/^\//, "").trim().split(/[\s/]/)[0].toLowerCase()
    if (skip) { if (closing && name === skip) skip = null }
    else if (!closing && hidden.has(name) && !tag.trim().endsWith("/")) skip = name
    out.push(" ")
    i = gt + 1
  }
  return decodeEntities(out.join("")).replace(/\s+/g, " ").trim()
}

/** All elements matching a simple tag+attribute test, as raw opening tags. */
export const tags = (html, re) => [...html.matchAll(/<[a-z][^>]*>/g)].map((m) => m[0]).filter((t) => re.test(t))

/** A cart fixture with VAT: two items, optional shipping and discount; totals follow Medusa's rules. */
export function cartFixture({ id = "cart_1", shipping = 0, discount = 0, withShipping = false, items } = {}) {
  const its = items ?? [
    { id: "li_1", title: "Default", product_title: "in stock a", quantity: 2, unit_price: 10, variant_id: "var_in-stock-a", variant: { id: "var_in-stock-a", manage_inventory: true, inventory_quantity: 8, product: { metadata: { title_ar: "منتج أ" } } } },
    { id: "li_2", title: "Default", product_title: "in stock c", quantity: 1, unit_price: 2.5, variant_id: "var_in-stock-c", variant: { id: "var_in-stock-c", manage_inventory: true, inventory_quantity: 3, product: { metadata: {} } } },
  ]
  // Medusa: per item, original_total = subtotal + tax (before discounts); total = original_total - discount.
  for (const i of its) {
    i.subtotal = i.unit_price * i.quantity
    i.tax_total = Math.round(i.subtotal * 100) / 1000
    i.original_total = i.subtotal + i.tax_total
    i.total = i.original_total
  }
  const itemsOriginal = its.reduce((s, i) => s + i.original_total, 0)
  const itemTotal = itemsOriginal - discount
  const shipTax = Math.round(shipping * 100) / 1000
  const shippingTotal = withShipping ? shipping + shipTax : 0
  const r = (n) => Math.round(n * 1000) / 1000
  return {
    id, currency_code: "bhd", email: null, metadata: {}, items: its, promotions: [],
    shipping_methods: withShipping ? [{ id: "sm_1", name: "Standard", amount: shipping, shipping_option_id: "so_standard" }] : [],
    item_total: r(itemTotal), item_subtotal: r(its.reduce((s, i) => s + i.subtotal, 0)), original_item_total: r(itemsOriginal), item_discount_total: discount,
    shipping_total: r(shippingTotal), shipping_subtotal: withShipping ? shipping : 0, shipping_discount_total: 0,
    discount_total: discount, tax_total: r(its.reduce((s, i) => s + i.tax_total, 0) + (withShipping ? shipTax : 0)),
    subtotal: r(its.reduce((s, i) => s + i.subtotal, 0) + (withShipping ? shipping : 0)),
    total: r(itemTotal + shippingTotal),
  }
}
