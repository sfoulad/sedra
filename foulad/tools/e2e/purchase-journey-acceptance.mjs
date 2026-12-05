#!/usr/bin/env node
/**
 * Purchase journey acceptance (owner directive 2026-12-01): one shopper journey, end to end, on the permanent QA
 * businesses only (qa-shop and qa-market), driven the way a shopper's browser drives the live storefront (HTML pages
 * and form posts, cookies, 303 redirects) and checked through the API.
 *
 *   browse -> inventory (sold out, no oversell) -> cart (add, change, remove, delivery fee) -> signed-in checkout ->
 *   (guest checkout is prohibited, owner 2026-12-04: with customer authentication v2 the QA customer signs in with a Firebase test number,
 *   QA_PHONE_NUMBER / QA_PHONE_CODE, and step 4s asserts the refusals: signed-out checkout shows only sign-in, /checkout/guest is gone,
 *   a guest cart cannot start a payment or complete; 5e: items added signed out survive the sign-in with the same cart id, lines, quantities and
 *   totals, and the order is completed; 5f: the SSO retry (fos_sso_retry, /account/via/sedra?retry=1) keeps the cart too; flag off, the guest
 *   journey runs as before) ->
 *   cash on delivery / cash at pickup (and the server refusing the wrong pairing) -> sandbox online payment ->
 *   confirmation (page + API, totals, VAT) -> merchant (see, record cash, fulfil, delivered, cancel, refund) ->
 *   marketplace cart with two vendors (qa-market)
 *
 * The QA storefronts are not public: the run opens them through a private preview link (website.preview_link).
 * Every storefront POST is checked against the QA website addresses before it is sent, and every API write goes
 * through the shared write guard (qa-allowlist.mjs). Orders the run does not leave as a finished sale are cancelled
 * (captured sandbox payments are refunded first); approval requests the run's AI calls open are rejected.
 *
 *   BASE_URL=https://api.sedra.one SECRETS=... DEV_AUTH_SECRET=... ALLOW_DEMO_MUTATIONS=1 node purchase-journey-acceptance.mjs
 *
 * Covered elsewhere (not repeated here): offline-payments-acceptance.mjs (partial payments, duplicates, permissions,
 * receipts, reversal, refund records, reports), payments-acceptance.mjs (gateway accounts), address-acceptance.mjs
 * (Bahrain address standard), acceptance.mjs (sandbox decline, promotions, tenant isolation).
 */
import crypto from "node:crypto"
import { guardSecrets, isPermanentQaBusiness } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import { approvalCleanup } from "./lib/approval-cleanup.mjs"
import { confirmCheckout, guestRefusalMismatch, qaCheckoutPolicy, signInQaCustomer } from "./lib/qa-customer.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
if (!LOCAL && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write against ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
const S = await loadFixtures()
guardSecrets(S, { local: LOCAL })
const SHOP = "qa-shop", MARKET = "qa-market"
const PK = { [SHOP]: S.tenants[SHOP].publishable_key, [MARKET]: S.tenants[MARKET]?.publishable_key }
const OP = S.api_clients?.operator?.token
const DEV = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const SOLD_OUT_HANDLE = `${SHOP}-journey-sold-out`
const rid = () => crypto.randomBytes(5).toString("hex")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const near = (a, b, eps = 0.0006) => Math.abs(Number(a) - Number(b)) < eps
const assert = (c, m) => { if (!c) throw new Error(m) }
class NotAvailable extends Error {}

// ---------- results ----------
const results = []
async function step(id, name, fn) {
  try {
    const detail = await fn()
    results.push({ id, name, status: "PASS", detail: detail ?? "" })
    console.log(`  PASS ${id} ${name}${detail ? ` :: ${detail}` : ""}`)
  } catch (e) {
    const status = e instanceof NotAvailable ? "N/A " : "FAIL"
    results.push({ id, name, status: status.trim(), detail: e.message })
    console.log(`  ${status} ${id} ${name} :: ${e.message}`)
  }
}

// ---------- API ----------
async function api(method, path, { token, pk, body, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const text = await r.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    if (r.status === 429 && i < 8) { await sleep(Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500)); continue }
    return { status: r.status, json }
  }
}
const brief = (r) => `${r.status} ${r.json?.error?.code ?? r.json?.type ?? ""}${r.json?.error?.details?.reason ? `/${r.json.error.details.reason}` : ""} ${String(r.json?.error?.message ?? r.json?.message ?? "").slice(0, 160)}`.trim()
async function signIn(email) {
  for (let i = 0; i < 8; i++) {
    const r = await api("POST", "/sedra/app/auth/dev", { body: { secret: DEV, email, device_name: "purchase-journey" } })
    if (r.json?.access_token) return r.json.access_token
    if (r.json?.error?.code !== "rate_limited") throw new Error(`sign-in: ${r.status} ${r.json?.error?.code}`)
    await sleep(10_000)
  }
  throw new Error("sign-in stayed rate limited")
}
/** Person (QA owner session, /sedra/app) or AI (operator credential, /sedra/agent). */
const invoke = (who, cap, input = {}, { tenant = SHOP, write = false } = {}) =>
  api("POST", `/sedra/${who === "ai" ? "agent" : "app"}/invoke/${cap}`, { token: who === "ai" ? OP : owner, body: { tenant, input, ...(write ? { idempotency_key: `journey-${rid()}` } : {}) } })
const order = async (id, tenant = SHOP) => { const r = await invoke("owner", "orders.get", { id }, { tenant }); assert(r.json?.ok, `orders.get ${brief(r)}`); return r.json.data }

// ---------- storefront "browser" ----------
const QA_SITES = new Map() // "/qashop" -> "qa-shop": the only website addresses this run may post to
class Browser {
  constructor(origin, base, handle) { this.origin = origin; this.base = base; this.handle = handle; this.jar = new Map() }
  cookieHeader() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") }
  store(res) {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = c.split(";")
      const i = pair.indexOf("=")
      const k = pair.slice(0, i).trim(), v = pair.slice(i + 1).trim()
      const gone = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a) || (/^\s*expires=/i.test(a) && new Date(a.split("=")[1]) < new Date()))
      if (gone || v === "") this.jar.delete(k); else this.jar.set(k, v)
    }
  }
  async req(method, path, form) {
    const url = path.startsWith("http") ? path : this.origin + (path.startsWith(this.base) ? path : this.base + path)
    if (method !== "GET") {
      // Storefront write guard: only the QA businesses' website addresses, never a real business's site.
      const u = new URL(url)
      const site = "/" + u.pathname.split("/")[1]
      assert(u.origin === this.origin && QA_SITES.get(site) === this.handle && isPermanentQaBusiness(this.handle), `storefront guard refused ${method} ${u.pathname}`)
    }
    let res = await fetch(url, { method, redirect: "manual", headers: { cookie: this.cookieHeader(), ...(form ? { "content-type": "application/x-www-form-urlencoded", origin: this.origin } : {}) }, body: form ? new URLSearchParams(form).toString() : undefined })
    this.store(res)
    const hops = []
    while ([301, 302, 303, 307].includes(res.status) && hops.length < 6) {
      const loc = new URL(res.headers.get("location"), url).toString()
      hops.push(`${res.status} ${new URL(loc).pathname}${new URL(loc).search.replace(/preview=[^&]+/, "preview=…")}`)
      res = await fetch(loc, { redirect: "manual", headers: { cookie: this.cookieHeader() } })
      this.store(res)
      this.last = loc
    }
    const html = await res.text()
    return { status: res.status, html, hops, url: this.last ?? url, final: hops.length ? hops[hops.length - 1] : null }
  }
  get(p) { this.last = null; return this.req("GET", p) }
  post(p, form) { this.last = null; return this.req("POST", p, form) }
}
// Decode &amp; last, so "&amp;quot;" stays the literal text "&quot;" (no double unescaping).
const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim()
const title = (h) => text((/<title>([\s\S]*?)<\/title>/.exec(h) ?? [])[1] ?? "")
const alertOf = (h) => text((/<div class="alert[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(h) ?? [])[1] ?? "")
const radios = (h, name) => [...h.matchAll(new RegExp(`<label class="opt"><input type="radio" name="${name}" value="([^"]*)"[^>]*>([\\s\\S]*?)</label>`, "g"))].map((m) => ({ value: m[1], label: text(m[2]) }))
const hidden = (h, name) => (new RegExp(`<input type="hidden" name="${name}" value="([^"]*)"`).exec(h) ?? [])[1]
const num = (s) => Number(String(s).replace(/[^\d.-]/g, ""))
/** The Totals block on cart, checkout and confirmation pages: { Subtotal, Shipping, VAT, Total, ... }. */
function totalsOf(h) {
  const block = (/<div class="totals">([\s\S]*?)<\/div>\s*<\/div>/.exec(h) ?? [])[1] ?? ""
  return Object.fromEntries([...block.matchAll(/<div[^>]*><span>([^<]+)<\/span><span class="price">([^<]+)<\/span>/g)].map((m) => [m[1].trim(), num(m[2])]))
}

// ---------- fixtures ----------
console.log(`Purchase journey acceptance against ${BASE}`)
const owner = await signIn(SUPER)
const approvals_ = approvalCleanup({ base: BASE, token: owner, suite: "purchase-journey-acceptance" })
await approvals_.snapshot()
const tenantOf = async (h) => (await api("GET", "/store/sedra/tenant", { pk: PK[h] })).json?.tenant
const tn = { [SHOP]: await tenantOf(SHOP), [MARKET]: PK[MARKET] ? await tenantOf(MARKET) : null }
for (const h of [SHOP, MARKET]) {
  if (!tn[h]) continue
  assert(tn[h].is_test_business === true, `${h} is not flagged as a test business`)
  const u = new URL(tn[h].website_url)
  QA_SITES.set("/" + u.pathname.split("/")[1], h)
}
const created = [] // { id, tenant, keep, why }
const approvals = [] // AI proposals this run opened (rejected at the end)
const ev = {}

// Guest checkout is prohibited (owner 2026-12-04): when the server reports customer authentication v2 for qa-shop, every shopper browser below
// carries the store session of the QA customer (a Firebase test number, QA_PHONE_NUMBER / QA_PHONE_CODE, signed in by step 0), exactly the
// fos_ct cookie a phone sign-in sets. Flag off (local runs): the guest journey, unchanged.
const D15 = (await qaCheckoutPolicy({ base: BASE, publishableKey: PK[SHOP], regionId: tn[SHOP].region_id })).customer_auth_v2
console.log(`customer_auth_v2 reported by the server: ${D15}`)
let QA = null
const qaToken = () => (D15 ? QA?.token : undefined)

// A site has ONE active preview token: every website.preview_link call replaces the previous one (website.ts createPreviewToken), so an
// earlier browser's fos_preview is rejected and its store answers 404 "This website is not available.". One link per business per run.
const PREVIEW_LINKS = new Map()
async function previewUrl(h) {
  if (PREVIEW_LINKS.has(h)) return PREVIEW_LINKS.get(h)
  const r = await invoke(h === SHOP ? "ai" : "owner", "website.preview_link", {}, { tenant: h, write: true })
  if (!r.json?.data?.preview_url) throw new Error(`preview link for ${h}: ${brief(r)}`)
  PREVIEW_LINKS.set(h, r.json.data.preview_url)
  return r.json.data.preview_url
}
async function openStore(h, { signedIn = true } = {}) {
  const r = { json: { data: { preview_url: await previewUrl(h) } } }
  const u = new URL(r.json.data.preview_url)
  const b = new Browser(u.origin, "/" + u.pathname.split("/")[1], h)
  if (D15 && signedIn && QA) b.jar.set("fos_ct", QA.token)
  const home = await b.get(r.json.data.preview_url)
  assert(home.status === 200 && b.jar.has("fos_preview"), `preview open ${home.status}`)
  b.preview = r.json.data.preview_url
  return { b, home }
}
async function storeProducts(h) {
  return (await api("GET", `/store/products?region_id=${tn[h].region_id}&limit=100&fields=id,handle,title,*variants.calculated_price,variants.inventory_quantity,variants.manage_inventory`, { pk: PK[h] })).json?.products ?? []
}
async function levelRow(variantId) {
  const loc = (await invoke("owner", "inventory.stock_locations.list")).json?.data?.[0]?.id
  const rows = (await invoke("owner", "inventory.levels.list")).json?.data ?? []
  return { loc, row: rows.find((r) => r.variant_id === variantId && r.location_id === loc) }
}
async function setAvailable(variantId, available) {
  const { loc, row } = await levelRow(variantId)
  if (!loc) throw new Error("no stock location")
  const r = await invoke("owner", "inventory.levels.set", { variant_id: variantId, location_id: loc, stocked_quantity: (row?.reserved_quantity ?? 0) + available }, { write: true })
  assert(r.json?.ok, `inventory.levels.set ${brief(r)}`)
}
/** A permanent sold-out product on qa-shop (created once; its stock is put back to zero every run). */
async function soldOutProduct() {
  let p = (await storeProducts(SHOP)).find((x) => x.handle === SOLD_OUT_HANDLE)
  if (!p) {
    const r = await invoke("owner", "catalog.products.create", { title: "Journey sold-out item (QA)", handle: SOLD_OUT_HANDLE, status: "published", description: "Purchase journey fixture: always sold out.", variants: [{ title: "Default", sku: "QA--JOURNEY-SOLD-OUT", price: 2.5, initial_stock: 0 }] }, { write: true })
    assert(r.json?.ok, `create sold-out fixture ${brief(r)}`)
    p = (await storeProducts(SHOP)).find((x) => x.handle === SOLD_OUT_HANDLE)
  }
  // Every variant goes back to zero: other QA suites may add an in-stock variant to a qa-shop product, and one
  // in-stock variant makes the whole product page available.
  const stocked = p.variants.filter((v) => !v.manage_inventory || Number(v.inventory_quantity) !== 0)
  for (const v of stocked) await setAvailable(v.id, 0)
  if (stocked.length) p = (await storeProducts(SHOP)).find((x) => x.handle === SOLD_OUT_HANDLE)
  return p
}

const products = await storeProducts(SHOP)
const byHandle = (h) => products.find((p) => p.handle === `${SHOP}-${h}`)
const CABLE = byHandle("usb-c-cable-2m"), PLUG = byHandle("smart-plug"), EARBUDS = byHandle("wireless-earbuds"), CHARGER = byHandle("gan-charger-65w")
assert(CABLE && PLUG && EARBUDS, "qa-shop fixture products missing (run qa-fixtures.mjs)")
for (const p of [CABLE, PLUG]) if (Number(p.variants[0].inventory_quantity) < 20) await setAvailable(p.variants[0].id, 60)
const delivery = (await api("GET", "/store/sedra/delivery-options", { pk: PK[SHOP] })).json?.options ?? []
const STANDARD = delivery.find((o) => o.kind === "delivery" && o.name === "Standard delivery") ?? delivery.find((o) => o.kind === "delivery" && Number(o.amount) > 0)
const PICKUP = delivery.find((o) => o.kind === "pickup")

// =============== 0. The shopper ===============
await step("0", "shopper: the QA customer signs in with a Firebase test number (customer authentication v2), or the guest journey when it is off", async () => {
  if (!D15) return "customer authentication v2 is off on this server: the guest journey runs as before"
  QA = await signInQaCustomer({ base: BASE, publishableKey: PK[SHOP] })
  return `signed in as QA customer ${QA.customer_id} (phone code, test number; no token printed)`
})

// =============== 1. Browse ===============
const { b: shopper, home } = await openStore(SHOP)
await step("1", "browse: home, product list, product page, variant, stock shown", async () => {
  assert(home.status === 200 && title(home.html) && /Powered by Sedra/.test(home.html), `home ${home.status} "${title(home.html)}"`)
  const list = await shopper.get("/products")
  const links = [...new Set([...list.html.matchAll(/href="\/qashop\/products\/([^"?]+)"/g)].map((m) => m[1]))]
  assert(list.status === 200 && links.includes(CABLE.handle), `list ${list.status} ${links.length} links`)
  const pdp = await shopper.get(`/products/${EARBUDS.handle}`)
  const stockLine = (/<p class="small muted">([^<]*)<\/p>/.exec(pdp.html) ?? [])[1]
  assert(pdp.status === 200 && /BHD\s*22\.000/.test(text(pdp.html)) && /Only \d+ left|In stock/.test(stockLine ?? ""), `pdp ${pdp.status} stock "${stockLine}"`)
  const multi = CHARGER?.variants?.length > 1 ? CHARGER : null
  let variantNote = "no multi-variant product"
  if (multi) {
    const v = multi.variants.find((x) => Number(x.calculated_price?.calculated_amount) !== Number(multi.variants[0].calculated_price?.calculated_amount)) ?? multi.variants[1]
    const vp = await shopper.get(`/products/${multi.handle}?variant=${v.id}`)
    // Variant choices are links (?variant=, #116 SFX-13): the chosen variant is the only one in the cart form (hidden
    // field) and its chip is marked aria-current; the server renders that variant's price.
    const checked = (/<input type="hidden" name="variant_id" value="([^"]+)"/.exec(vp.html) ?? [])[1]
    const current = [...vp.html.matchAll(/<a [^>]*href="[^"]*[?&]variant=([^"&]+)"[^>]*aria-current="true"/g)].map((m) => m[1])
    const price = text((/<div class="price big">([^<]*)<\/div>/.exec(vp.html) ?? [])[1] ?? "")
    assert(vp.status === 200 && checked === v.id && current.includes(v.id) && current.every((x) => x === v.id) && near(num(price), v.calculated_price.calculated_amount), `variant page: form ${checked} current ${current} price ${price}`)
    variantNote = `variant ${v.id.slice(-6)} selected, ${price}`
  }
  const shows = text((/<details class="ship"[\s\S]*?<\/details>/.exec(pdp.html) ?? [""])[0])
  ev.pdpDelivery = shows
  return `home "${title(home.html)}", ${links.length} products listed, earbuds "${stockLine}", ${variantNote}`
})

// =============== 2. Inventory ===============
await step("2a", "inventory: an in-stock item is added to the cart (storefront form)", async () => {
  const r = await shopper.post("/cart/add", { variant_id: CABLE.variants[0].id, quantity: "1" })
  assert(r.status === 200 && r.final?.endsWith("/qashop/cart") && shopper.jar.has("fos_cart"), `add ${r.status} ${r.hops.join(" > ")}`)
  ev.cart = shopper.jar.get("fos_cart")
  return `POST /cart/add -> ${r.hops.join(" > ")}, cart ${ev.cart}`
})
/** Units of a variant in the journey cart, read through the Store API (the truth, whatever the page says). */
const unitsInCart = async (variantId) => {
  const c = (await api("GET", `/store/carts/${ev.cart}?fields=items.variant_id,items.quantity`, { pk: PK[SHOP] })).json?.cart
  assert(c, "cart not readable through the Store API")
  return (c.items ?? []).filter((i) => i.variant_id === variantId).reduce((n, i) => n + Number(i.quantity), 0)
}
/** A refused storefront add: an error status, or (since #116 SFX-15) a 303 back to the cart with ?error=stock. */
const refused = (r) => r.status >= 400 || r.hops.some((h) => /^303 \S*\/cart\?error=stock$/.test(h))
await step("2b", "inventory: a sold-out item cannot be added (page offers no buy form; server refuses)", async () => {
  const p = await soldOutProduct()
  const pdp = await shopper.get(`/products/${p.handle}`)
  // #116 SFX-05: a sold-out page says "Sold out" once and offers no quantity, no buy form and no disabled buttons.
  assert(pdp.status === 200 && /<div class="sold-out">/.test(pdp.html) && /Sold out/.test(text(pdp.html)) && !/action="[^"]*\/cart\/add"/.test(pdp.html) && /schema\.org\/OutOfStock/.test(pdp.html), "page does not show it as sold out")
  const before = await unitsInCart(p.variants[0].id)
  const forced = await shopper.post("/cart/add", { variant_id: p.variants[0].id, quantity: "1" })
  const viaApi = await api("POST", `/store/carts/${ev.cart}/line-items`, { pk: PK[SHOP], body: { variant_id: p.variants[0].id, quantity: 1 } })
  const after = await unitsInCart(p.variants[0].id)
  assert(refused(forced) && viaApi.status >= 400 && after === before, `sold out accepted: page ${forced.status} ${forced.hops.join(" > ")}, API ${brief(viaApi)}, units in cart ${before} -> ${after}`)
  return `page "Sold out", no buy form; forced form ${forced.hops.join(" > ") || forced.status} "${alertOf(forced.html).slice(0, 80)}"; API ${brief(viaApi)}; units in cart ${after}`
})
await step("2c", "inventory: more than the available stock is refused (no oversell)", async () => {
  const fresh = (await storeProducts(SHOP)).find((x) => x.id === EARBUDS.id).variants[0]
  const n = Number(fresh.inventory_quantity) + 1
  const before = await unitsInCart(fresh.id)
  const forced = await shopper.post("/cart/add", { variant_id: fresh.id, quantity: String(Math.min(n, 20)) })
  const afterForm = await unitsInCart(fresh.id)
  const viaApi = await api("POST", `/store/carts/${ev.cart}/line-items`, { pk: PK[SHOP], body: { variant_id: fresh.id, quantity: n } })
  const afterApi = await unitsInCart(fresh.id)
  assert(n <= 20 ? refused(forced) && afterForm === before : true, `form accepted ${n} of ${n - 1}: ${forced.status} ${forced.hops.join(" > ")}, units in cart ${before} -> ${afterForm}`)
  assert(viaApi.status >= 400 && afterApi === before, `API accepted ${n} of ${n - 1}: ${brief(viaApi)}, units in cart ${before} -> ${afterApi}`)
  return `available ${n - 1}; asked ${n}: form ${forced.hops.join(" > ") || forced.status} "${alertOf(forced.html).slice(0, 60)}", API ${brief(viaApi)}; units in cart stay ${afterApi}`
})

// =============== 3. Cart ===============
const cartApi = async (id = ev.cart, h = SHOP, token) => (await api("GET", `/store/carts/${id}?fields=*items,*shipping_methods,total,subtotal,item_total,tax_total,shipping_total,discount_total,currency_code`, { token, pk: PK[h] })).json?.cart
await step("3a", "cart: add a second item, change a quantity, remove a line", async () => {
  await shopper.post("/cart/add", { variant_id: PLUG.variants[0].id, quantity: "1" })
  let c = await cartApi()
  assert(c.items.length === 2, `items ${c.items.length}`)
  const cable = c.items.find((i) => i.variant_id === CABLE.variants[0].id), plug = c.items.find((i) => i.variant_id === PLUG.variants[0].id)
  const page = await shopper.get("/cart")
  assert(page.html.includes(`value="${cable.id}"`) && page.html.includes(`value="${plug.id}"`), "cart page misses a line")
  const plus = await shopper.post("/cart/update", { line_id: cable.id, quantity: "2" })
  const rm = await shopper.post("/cart/update", { line_id: plug.id, quantity: "0" })
  c = await cartApi()
  assert(plus.status === 200 && rm.status === 200 && c.items.length === 1 && Number(c.items[0].quantity) === 2, `after update: ${c.items.map((i) => `${i.variant_id.slice(-4)}x${i.quantity}`)}`)
  assert(Number(c.shipping_total) === 0, `shipping before an option ${c.shipping_total}`)
  return `2 lines -> cable x2 (plug removed); shipping_total ${c.shipping_total} before a delivery option`
})

// =============== 4. Guest checkout (delivery, cash on delivery) ===============
async function details(b, mode, email) {
  const r = await b.post("/checkout/details", { name: "QA Journey Buyer", phone: "+97336000000", email, mode })
  assert(r.status === 200 && !alertOf(r.html), `details ${r.status} ${alertOf(r.html)}`)
  return r
}
const ADDRESS = { area: "Block 338", road: "Road 3803", building: "Building 1234", city: "Manama", instructions: "QA journey test order" }
/** The sign-in gate a signed-out shopper gets at /checkout under v2: a sign-in choice, and no details form and no guest entry. */
const isSignInGate = (html) => /\/account\/via\/(phone|google|apple)/.test(html) && !/action="[^"]*\/checkout\/details"/.test(html) && !/continue as (a )?guest/i.test(text(html)) && !/\/checkout\/guest/.test(html)
if (D15) {
  await step("4s", "guest checkout is gone: signed out, checkout shows only sign-in; /checkout/guest is gone; a guest cart cannot start a payment or complete", async () => {
    const { b: guest } = await openStore(SHOP, { signedIn: false })
    await guest.post("/cart/add", { variant_id: CABLE.variants[0].id, quantity: "1" })
    const co = await guest.get("/checkout")
    assert(co.status === 200 && isSignInGate(co.html), `signed-out checkout is not the sign-in gate: ${co.status} "${text(co.html).slice(0, 160)}"`)
    // /checkout/guest was the guest entry. Accepted: 404 (route removed), or a redirect that ends at the sign-in gate with no guest cookie set.
    const g = await guest.get("/checkout/guest")
    const gone = g.status === 404
    const toSignIn = !gone && g.hops.length > 0 && g.status === 200 && isSignInGate(g.html) && !guest.jar.has("fos_guest")
    assert(gone || toSignIn, `/checkout/guest still offers a guest path: ${g.status} ${g.hops.join(" > ")}`)
    const guestRoute = gone ? "404" : `redirect ${g.hops.join(" > ")} ending at the sign-in gate`
    // Core refuses a signed-out cart at payment-session creation and at completion; no order is made.
    const a = await apiCart(STANDARD)
    const ses = await api("POST", `/store/payment-collections/${a.pc.id}/payment-sessions`, { pk: PK[SHOP], body: { provider_id: "pp_offline_sedra", data: { method: "cash_on_delivery" } } })
    const done = await api("POST", `/store/carts/${a.cart.id}/complete`, { pk: PK[SHOP] })
    if (done.json?.type === "order") created.push({ id: done.json.order.id, tenant: SHOP, keep: false, why: "guest order accepted" })
    assert(!guestRefusalMismatch(ses), `guest payment session refused? ${guestRefusalMismatch(ses)}`)
    assert(!guestRefusalMismatch(done), `guest completion refused? ${guestRefusalMismatch(done)}`)
    return `signed-out /checkout = sign-in gate; /checkout/guest -> ${guestRoute}; guest payment session ${brief(ses)}; guest completion ${brief(done)}`
  })
}
await step("4a", D15 ? "signed-in checkout: the QA customer sees the details form (no sign-in gate, no guest entry); customer details and delivery method" : "guest checkout: no account needed; customer details and delivery method", async () => {
  const co = await shopper.get("/checkout")
  if (D15) assert(co.status === 200 && shopper.jar.has("fos_ct") && /action="[^"]*\/checkout\/details"/.test(co.html) && !isSignInGate(co.html) && !/continue as (a )?guest/i.test(text(co.html)), `signed-in checkout ${co.status} ${alertOf(co.html)} "${text(co.html).slice(0, 160)}"`)
  else assert(co.status === 200 && /continue as a guest/.test(text(co.html)), `checkout ${co.status} ${alertOf(co.html)}`)
  ev.email = `qa-journey-${rid()}@example.com`
  await details(shopper, "delivery", ev.email)
  // The Store API silently drops a field that is not in the route's allowed list: `customer_id` is not, `customer.id` is.
  const c = await api("GET", `/store/carts/${ev.cart}?fields=email,customer.id`, { token: qaToken(), pk: PK[SHOP] })
  assert(c.json.cart.email === ev.email, "email not on the cart")
  return `${D15 ? "signed-in checkout shown" : "guest prompt shown"}; cart email set, customer ${c.json.cart.customer?.id ?? "none"}`
})
await step("4b", "checkout lists only real delivery options (no vending machine)", async () => {
  const co = await shopper.get("/checkout")
  const opts = radios(co.html, "option_id")
  ev.coOptions = opts.map((o) => o.label)
  const vend = opts.find((o) => /\bVend\b/i.test(o.label))
  if (vend) {
    // What happens when a shopper picks it?
    const r = await shopper.post("/checkout/address", { ...ADDRESS, option_id: vend.value })
    ev.vendPick = `${r.final ?? r.status} "${alertOf(r.html).slice(0, 100)}"`
    throw new Error(`checkout offers "${vend.label}" (${vend.value}); choosing it -> ${ev.vendPick}`)
  }
  return opts.map((o) => o.label).join(" | ")
})
await step("4c", "delivery address + option; the delivery fee appears on the cart and the page", async () => {
  const r = await shopper.post("/checkout/address", { ...ADDRESS, option_id: STANDARD.id })
  assert(r.status === 200 && !alertOf(r.html), `address ${r.status} ${r.hops.join(" > ")} "${alertOf(r.html)}"`)
  const c = await cartApi()
  assert(near(c.shipping_total, STANDARD.amount * 1.1) || near(c.shipping_total, STANDARD.amount), `shipping_total ${c.shipping_total} for a ${STANDARD.amount} fee`)
  const t = totalsOf(r.html)
  assert(near(t.Shipping, c.shipping_total), `page shipping ${t.Shipping} vs ${c.shipping_total}`)
  ev.cartTotals = { item_total: c.item_total, subtotal: c.subtotal, shipping_total: c.shipping_total, tax_total: c.tax_total, total: c.total }
  return `${STANDARD.name} ${STANDARD.amount} -> cart shipping_total ${c.shipping_total}, tax ${c.tax_total}, total ${c.total}`
})
await step("4d", "payment step offers only methods valid for delivery", async () => {
  const co = await shopper.get("/checkout")
  const methods = radios(co.html, "provider").map((m) => m.value)
  ev.payDelivery = methods
  assert(methods.includes("offline:cash_on_delivery") && !methods.includes("offline:cash_at_pickup"), methods.join(","))
  return methods.join(", ")
})

// =============== 5. Cash on delivery ===============
async function completeVia(b, provider) {
  const p = await b.post("/checkout/payment", { provider })
  assert(p.status === 200 && !alertOf(p.html), `payment ${provider}: ${p.status} "${alertOf(p.html)}"`)
  const review = await b.get("/checkout")
  // D15: the review step carries the confirmation Core issued for the cart as it stands; the form sends it back with the order.
  const confirmation = hidden(review.html, "confirmation_token")
  assert(!D15 || confirmation, "review step has no checkout confirmation (customer authentication v2)")
  const form = { option_id: hidden(review.html, "option_id"), provider: hidden(review.html, "provider"), submit_key: hidden(review.html, "submit_key"), ...(confirmation ? { confirmation_token: confirmation } : {}) }
  assert(form.provider === provider && form.option_id, `review step: ${JSON.stringify({ ...form, confirmation_token: confirmation ? "[present]" : undefined })}`)
  return b.post("/checkout/complete", form)
}
const orderIdOf = (r) => (/\/order\/(order_[0-9A-Z]+)/.exec(r.final ?? "") ?? [])[1]
await step("5a", "cash on delivery: order placed; payment authorized, not paid", async () => {
  const r = await completeVia(shopper, "offline:cash_on_delivery")
  const id = orderIdOf(r)
  assert(id, `complete -> ${r.hops.join(" > ")} "${alertOf(r.html)}"`)
  created.push({ id, tenant: SHOP, keep: true, why: "cod" })
  ev.cod = { id, page: r.html }
  const o = await order(id)
  ev.cod.display = o.display_id
  const p = o.payments.find((x) => x.provider_id === "pp_offline_sedra")
  assert(o.payment_summary.payment_state === "not_paid" && o.payment_summary.paid === 0 && o.payment_summary.awaiting_offline_method === "cash_on_delivery", JSON.stringify(o.payment_summary))
  assert(p && p.status === "awaiting_payment" && !p.captured_at, JSON.stringify(p))
  return `${id} #${o.display_id}: order.payment_status=${o.payment_status}, payment ${p.status} (captured_at ${p.captured_at ?? "null"}), state ${o.payment_summary.payment_state}, outstanding ${o.payment_summary.outstanding}`
})
await step("5b", "inventory is reserved by the order", async () => {
  const after = (await storeProducts(SHOP)).find((x) => x.id === CABLE.id).variants[0]
  const { row } = await levelRow(CABLE.variants[0].id)
  assert(Number(row?.reserved_quantity) >= 2, `reserved ${row?.reserved_quantity}`)
  return `cable: reserved ${row.reserved_quantity}, available now ${after.inventory_quantity}`
})

// Pickup: a second shopper browser (the QA customer when v2 is on, else a guest).
const { b: pickupShopper } = await openStore(SHOP)
await step("5c", "cash at pickup with a pickup option (storefront)", async () => {
  assert(PICKUP, "qa-shop has no pickup option")
  await pickupShopper.post("/cart/add", { variant_id: CABLE.variants[0].id, quantity: "1" })
  await details(pickupShopper, "pickup", `qa-journey-${rid()}@example.com`)
  const co = await pickupShopper.get("/checkout")
  const opts = radios(co.html, "option_id")
  assert(opts.some((o) => o.value === PICKUP.id), `pickup options ${opts.map((o) => o.label)}`)
  const a = await pickupShopper.post("/checkout/address", { option_id: PICKUP.id })
  assert(!alertOf(a.html), `pickup point "${alertOf(a.html)}"`)
  const methods = radios((await pickupShopper.get("/checkout")).html, "provider").map((m) => m.value)
  ev.payPickup = methods
  assert(methods.includes("offline:cash_at_pickup") && !methods.includes("offline:cash_on_delivery"), methods.join(","))
  // The page refuses the delivery-only method for a pickup.
  const wrong = await pickupShopper.post("/checkout/payment", { provider: "offline:cash_on_delivery" })
  assert(/edit=3/.test(wrong.final ?? ""), `page accepted cash on delivery for pickup: ${wrong.final}`)
  const r = await completeVia(pickupShopper, "offline:cash_at_pickup")
  const id = orderIdOf(r)
  assert(id, `complete -> ${r.hops.join(" > ")} "${alertOf(r.html)}"`)
  created.push({ id, tenant: SHOP, keep: false, why: "pickup" })
  const o = await order(id)
  ev.pickup = { id, display: o.display_id }
  assert(o.payment_summary.payment_state === "not_paid" && o.payment_summary.awaiting_offline_method === "cash_at_pickup" && near(o.shipping_total, 0), JSON.stringify(o.payment_summary))
  return `${id} #${o.display_id}: methods ${methods.join(",")}; payment ${o.payments[0]?.status}; shipping ${o.shipping_total}`
})

/** An API cart with one cable line, a Bahrain address and the given delivery option (no storefront). */
async function apiCart(option, token) {
  const cart = (await api("POST", "/store/carts", { token, pk: PK[SHOP], body: { region_id: tn[SHOP].region_id, email: `qa-journey-${rid()}@example.com` } })).json.cart
  await api("POST", `/store/carts/${cart.id}/line-items`, { token, pk: PK[SHOP], body: { variant_id: CABLE.variants[0].id, quantity: 1 } })
  const addr = { first_name: "QA", last_name: "Journey", address_1: "Building 1234, Road 3803, Block 338", city: "Manama", country_code: "bh", phone: "+97336000000" }
  await api("POST", `/store/carts/${cart.id}`, { token, pk: PK[SHOP], body: { shipping_address: addr, billing_address: addr } })
  const sm = await api("POST", `/store/carts/${cart.id}/shipping-methods`, { token, pk: PK[SHOP], body: { option_id: option.id } })
  assert(sm.status === 200, `shipping method ${brief(sm)}`)
  const pc = (await api("POST", "/store/payment-collections", { token, pk: PK[SHOP], body: { cart_id: cart.id } })).json.payment_collection
  return { cart, pc }
}
await step("5d", "server refuses cash on delivery with a pickup option, and cash at pickup with delivery", async () => {
  // D15: signed-in carts (the QA customer) with the checkout confirmation, so the refusal under test is the pairing and not the missing sign-in.
  const tok = qaToken()
  const confirmed = async (cart) => (D15 ? (await confirmCheckout({ base: BASE, publishableKey: PK[SHOP], cartId: cart.id, token: tok })).headers : undefined)
  const a = await apiCart(PICKUP, tok)
  const ha = await confirmed(a.cart)
  const cod = await api("POST", `/store/payment-collections/${a.pc.id}/payment-sessions`, { token: tok, pk: PK[SHOP], headers: ha, body: { provider_id: "pp_offline_sedra", data: { method: "cash_on_delivery" } } })
  const done = cod.status < 400 ? await api("POST", `/store/carts/${a.cart.id}/complete`, { token: tok, pk: PK[SHOP], headers: ha }) : null
  if (done?.json?.type === "order") created.push({ id: done.json.order.id, tenant: SHOP, keep: false, why: "mismatch accepted" })
  const b = await apiCart(STANDARD, tok)
  const hb = await confirmed(b.cart)
  const cap = await api("POST", `/store/payment-collections/${b.pc.id}/payment-sessions`, { token: tok, pk: PK[SHOP], headers: hb, body: { provider_id: "pp_offline_sedra", data: { method: "cash_at_pickup" } } })
  const done2 = cap.status < 400 ? await api("POST", `/store/carts/${b.cart.id}/complete`, { token: tok, pk: PK[SHOP], headers: hb }) : null
  if (done2?.json?.type === "order") created.push({ id: done2.json.order.id, tenant: SHOP, keep: false, why: "mismatch accepted" })
  assert(cod.status >= 400 || done?.json?.type !== "order", `COD + pickup accepted: session ${brief(cod)}, complete ${done && brief(done)}`)
  assert(cap.status >= 400 || done2?.json?.type !== "order", `cash at pickup + delivery accepted: session ${brief(cap)}, complete ${done2 && brief(done2)}`)
  if (D15) for (const [what, r] of [["COD + pickup", cod.status >= 400 ? cod : done], ["cash at pickup + delivery", cap.status >= 400 ? cap : done2]]) assert(r?.json?.error?.details?.reason !== "sign_in_required", `${what} was refused for sign-in, not for the pairing: ${brief(r)}`)
  return `COD+pickup: session ${brief(cod)}; pickup-cash+delivery: session ${brief(cap)}`
})

// =============== 5e/5f. The cart survives sign-in (customer authentication v2) ===============
// The phone code itself is entered through the API (signInQaCustomer): the web phone page needs a browser reCAPTCHA and App Check. What the
// browser then does is the storefront's own sign-in return: the central session cookie (sedra_ct) the page would leave is set in the browser's
// jar, and the store's /account/via/phone -> central /account/authorize -> /account/sso handoff (PKCE) is followed for real, with its cookies.
const cartSnapshot = async (id) => {
  const c = await cartApi(id, SHOP, qaToken())
  assert(c?.items, `cart ${id} not readable`)
  return { id, lines: c.items.map((i) => `${i.variant_id}x${Number(i.quantity)}`).sort(), totals: ["item_total", "subtotal", "tax_total", "total"].map((k) => `${k}=${Number(c[k])}`).join(" ") }
}
const sameCart = (a, b) => a.id === b.id && JSON.stringify(a.lines) === JSON.stringify(b.lines) && a.totals === b.totals
/** One GET that does not follow redirects (the storefront's own redirect chain is walked step by step), keeping the jar. */
async function rawGet(b, url) {
  const res = await fetch(url, { redirect: "manual", headers: { cookie: b.cookieHeader() } })
  b.store(res)
  const loc = res.headers.get("location")
  return { status: res.status, location: loc ? new URL(loc, url).toString() : null }
}
if (D15) {
  await step("5e", "cart preserved: signed out with items, /checkout is the sign-in gate and the cart is intact; sign in; back at checkout with the SAME cart; order completed", async () => {
    const { b } = await openStore(SHOP, { signedIn: false })
    await b.post("/cart/add", { variant_id: CABLE.variants[0].id, quantity: "2" })
    await b.post("/cart/add", { variant_id: PLUG.variants[0].id, quantity: "1" })
    const cartId = b.jar.get("fos_cart")
    assert(cartId, "no cart cookie after adding items")
    const before = await cartSnapshot(cartId)
    assert(before.lines.length === 2 && before.lines.some((l) => l.endsWith("x2")), `cart before: ${before.lines}`)
    const gate = await b.get("/checkout")
    assert(gate.status === 200 && isSignInGate(gate.html), `signed-out /checkout is not the sign-in gate: ${gate.status} ${gate.hops.join(" > ")}`)
    const how = gate.hops.length ? `redirect ${gate.hops.join(" > ")}` : "the sign-in gate is rendered at /checkout itself (no redirect)"
    assert(b.jar.get("fos_cart") === cartId && sameCart(await cartSnapshot(cartId), before), "the cart changed at the sign-in gate")
    // Sign in: the central session the phone page would leave, then the gate's own phone link (it carries next=/checkout).
    b.jar.set("sedra_ct", QA.token)
    const link = (/href="([^"]*\/account\/via\/phone[^"]*)"/.exec(gate.html) ?? [])[1]
    assert(link, "the gate has no phone sign-in link")
    const back = await b.get(link.replace(/&amp;/g, "&"))
    assert(back.status === 200 && /\/checkout$/.test(new URL(back.url).pathname) && b.jar.has("fos_ct"), `sign-in did not return to checkout: ${back.status} ${back.hops.join(" > ")} fos_ct ${b.jar.has("fos_ct")}`)
    assert(/action="[^"]*\/checkout\/details"/.test(back.html) && !isSignInGate(back.html), "checkout after sign-in is not the signed-in checkout")
    const after = await cartSnapshot(cartId)
    assert(b.jar.get("fos_cart") === cartId && sameCart(after, before), `cart after sign-in differs: ${JSON.stringify(before)} -> ${JSON.stringify(after)} (cookie ${b.jar.get("fos_cart")})`)
    // `customer.id`, not `customer_id`: the Store API drops fields outside the route's allowed list, so `customer_id` always reads undefined.
    const owner_ = (await api("GET", `/store/carts/${cartId}?fields=id,customer.id`, { token: qaToken(), pk: PK[SHOP] })).json?.cart
    assert(owner_?.customer?.id === QA.customer_id, `the cart was not attached to the signed-in customer: ${owner_?.customer?.id}`)
    // Complete with the cash-on-delivery path used above.
    await details(b, "delivery", `qa-journey-${rid()}@example.com`)
    const ad = await b.post("/checkout/address", { ...ADDRESS, option_id: STANDARD.id })
    assert(!alertOf(ad.html), `address "${alertOf(ad.html)}"`)
    const r = await completeVia(b, "offline:cash_on_delivery")
    const id = orderIdOf(r)
    assert(id, `complete -> ${r.hops.join(" > ")} "${alertOf(r.html)}"`)
    created.push({ id, tenant: SHOP, keep: false, why: "cart preserved across sign-in" })
    const so = (await api("GET", `/store/orders/${id}?fields=id,*items`, { token: qaToken(), pk: PK[SHOP] })).json?.order
    const lines = (so?.items ?? []).map((i) => `${i.variant_id}x${Number(i.quantity)}`).sort()
    assert(JSON.stringify(lines) === JSON.stringify(before.lines), `order lines ${lines} differ from the cart ${before.lines}`)
    return `cart ${cartId} (${before.lines.length} lines, ${before.totals}); /checkout signed out: ${how}; after sign-in back at ${new URL(back.url).pathname} with the same cart, same lines and totals, attached to the customer; order ${id} has the same lines`
  })
  await step("5f", "SSO retry: a sign-in handed over without the store's verifier restarts once (fos_sso_retry, /account/via/sedra?retry=1) and still lands at checkout with the same cart", async () => {
    const { b } = await openStore(SHOP, { signedIn: false })
    await b.post("/cart/add", { variant_id: CABLE.variants[0].id, quantity: "1" })
    const cartId = b.jar.get("fos_cart")
    assert(cartId, "no cart cookie")
    const before = await cartSnapshot(cartId)
    const start = await rawGet(b, `${b.origin}${b.base}/account/via/phone?next=%2Fcheckout`)
    assert(start.status === 302 && /\/account\/authorize\?/.test(start.location ?? "") && b.jar.has("fos_pkce") && b.jar.has("fos_next"), `via/phone ${start.status} ${start.location} pkce ${b.jar.has("fos_pkce")} next ${b.jar.has("fos_next")}`)
    // The browser that comes back does not hold the verifier (an in-app browser handed over to another one).
    b.jar.delete("fos_pkce")
    b.jar.set("sedra_ct", QA.token)
    const auth = await rawGet(b, start.location)
    assert(auth.status === 302 && /\/account\/sso\?code=/.test(auth.location ?? ""), `central authorize ${auth.status} ${auth.location?.replace(/code=.*/, "code=…")}`)
    const back = await b.get(auth.location)
    assert(back.hops.some((h) => /\/account\/via\/sedra\?retry=1/.test(h)), `no automatic restart through /account/via/sedra?retry=1: ${back.hops.join(" > ")}`)
    assert(back.status === 200 && /\/checkout$/.test(new URL(back.url).pathname) && b.jar.has("fos_ct"), `retry did not end signed in at checkout: ${back.status} ${back.hops.join(" > ")}`)
    assert(!b.jar.has("fos_sso_retry"), "the retry marker was not cleared after the sign-in")
    const after = await cartSnapshot(cartId)
    assert(b.jar.get("fos_cart") === cartId && sameCart(after, before), `cart after the retry differs: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`)
    return `verifier dropped -> ${back.hops.join(" > ")}; signed in, same cart ${cartId}, retry marker cleared`
  })
}

// =============== 6. Sandbox online payment ===============
const { b: cardShopper } = await openStore(SHOP)
await step("6a", "sandbox payment offered on the test business (storefront and API)", async () => {
  const pp = (await api("GET", "/store/sedra/payment-providers", { pk: PK[SHOP] })).json
  assert(pp.payment_providers.some((p) => p.id === "pp_sedra_sandbox"), JSON.stringify(pp.payment_providers))
  await cardShopper.post("/cart/add", { variant_id: PLUG.variants[0].id, quantity: "1" })
  await details(cardShopper, "delivery", `qa-journey-${rid()}@example.com`)
  const a = await cardShopper.post("/checkout/address", { ...ADDRESS, option_id: STANDARD.id })
  assert(!alertOf(a.html), `address "${alertOf(a.html)}"`)
  const methods = radios((await cardShopper.get("/checkout")).html, "provider").map((m) => m.value)
  assert(methods.includes("sandbox:success") && methods.includes("sandbox:decline"), methods.join(","))
  return `providers ${pp.payment_providers.map((p) => p.id)}; page methods ${methods.join(",")}`
})
await step("6b", "sandbox decline places no order; the cart stays", async () => {
  const r = await completeVia(cardShopper, "sandbox:decline")
  assert(!orderIdOf(r) && /\/checkout/.test(r.final ?? "") && cardShopper.jar.has("fos_cart"), `decline -> ${r.hops.join(" > ")}`)
  return `-> ${r.final} "${alertOf(r.html).slice(0, 80)}"`
})
await step("6c", "sandbox success places a paid order", async () => {
  const r = await completeVia(cardShopper, "sandbox:success")
  const id = orderIdOf(r)
  assert(id, `success -> ${r.hops.join(" > ")} "${alertOf(r.html)}"`)
  created.push({ id, tenant: SHOP, keep: false, why: "sandbox" })
  const o = await order(id)
  ev.card = { id, display: o.display_id, page: r.html }
  const p = o.payments.find((x) => x.provider_id === "pp_sedra_sandbox")
  ev.card.payment = p
  ev.card.summary = o.payment_summary
  assert(p && ["authorized", "captured"].includes(p.status) && p.is_sandbox === true, `payment ${JSON.stringify(p)}`)
  return `${id} #${o.display_id}: payment ${p.id} ${p.status} (is_sandbox ${p.is_sandbox}), order.payment_status ${o.payment_status}`
})
await step("6d", "a successful online payment counts as paid for the merchant (captured, nothing outstanding)", async () => {
  const p = ev.card?.payment, s = ev.card?.summary
  assert(p, "no sandbox order")
  assert(p.captured_at && s.payment_state === "paid" && s.outstanding === 0, `payment ${p.status}, captured_at ${p.captured_at}; payment_summary ${s.payment_state}, paid ${s.paid}, outstanding ${s.outstanding}`)
  return `captured ${p.captured_at}`
})

// =============== 7. Confirmation ===============
async function confirmation(label, rec, b, offline) {
  const page = rec.page
  const o = await order(rec.id)
  const store = await api("GET", `/store/orders/${rec.id}?fields=id,display_id,total,subtotal,item_total,item_subtotal,item_tax_total,shipping_total,shipping_subtotal,shipping_tax_total,tax_total,discount_total`, { token: qaToken(), pk: PK[SHOP] })
  const so = store.json?.order
  assert(new RegExp(`#${o.display_id}\\b`).test(text(page)) && /Order received/.test(text(page)), `${label} page misses #${o.display_id}`)
  if (offline) assert(/Payment pending/.test(text(page)), "no payment-pending note")
  const t = totalsOf(page)
  const sum = (t.Subtotal ?? 0) - (t.Discount ?? 0) + (t.Shipping ?? 0) + (t.VAT ?? 0)
  const facts = `page Subtotal ${t.Subtotal} + Shipping ${t.Shipping} + VAT ${t.VAT} = ${sum.toFixed(3)} vs Total ${t.Total}`
  assert(store.status === 200, `GET /store/orders ${brief(store)}`)
  const net = Number(so.item_subtotal ?? so.subtotal) + Number(so.shipping_subtotal ?? 0) - Number(so.discount_total ?? 0)
  const rate = Number(so.tax_total) / net
  ev[`vat_${label}`] = { item_tax: so.item_tax_total, shipping_tax: so.shipping_tax_total, tax_total: so.tax_total, net: net.toFixed(3), rate: rate.toFixed(4) }
  assert(near(net + Number(so.tax_total), so.total, 0.0015), `API: net ${net} + tax ${so.tax_total} != total ${so.total}`)
  // The page shows a VAT line only when VAT is charged (#104/#110: VAT follows the business's registration).
  const vatOk = Number(so.tax_total) > 0 ? near(t.VAT, so.tax_total) : t.VAT === undefined || near(t.VAT, 0)
  assert(near(t.Total, so.total) && vatOk, `page total/VAT ${t.Total}/${t.VAT ?? "none"} vs API ${so.total}/${so.tax_total}`)
  assert(near(sum, t.Total, 0.0015), `${facts} (item_total ${so.item_total} includes VAT)`)
  return `#${o.display_id}: API net ${net.toFixed(3)} + VAT ${so.tax_total} (items ${so.item_tax_total}, shipping ${so.shipping_tax_total}; rate ${(rate * 100).toFixed(2)}%) = ${so.total}; ${facts}`
}
await step("7a", "confirmation (cash on delivery): page and API; totals add up; VAT consistent", () => confirmation("cod", ev.cod, shopper, true))
await step("7b", "confirmation (sandbox card): page and API; totals add up; VAT consistent", () => confirmation("card", ev.card, cardShopper, false))
await step("7c", "confirmation page is private to the buyer's browser", async () => {
  const stranger = new Browser(shopper.origin, shopper.base, SHOP)
  await stranger.get(shopper.preview)
  const r = await stranger.get(`/order/${ev.cod.id}`)
  assert(r.status === 404, `another browser saw the order: ${r.status}`)
  return "another browser: 404"
})

// =============== 8. Merchant order management ===============
await step("8a", "merchant sees the order (operator AI: list + detail, contact withheld)", async () => {
  const l = await invoke("ai", "orders.list", { q: `#${ev.cod.display}` })
  const rows = l.json?.data?.orders ?? l.json?.data?.items ?? l.json?.data ?? []
  const g = await invoke("ai", "orders.get", { id: ev.cod.id })
  assert(g.json?.ok && g.json.data.id === ev.cod.id && g.json.data.customer_email === null, `orders.get ${brief(g)}`)
  assert(JSON.stringify(rows).includes(ev.cod.id), `orders.list ${brief(l)} misses the order`)
  return `orders.list q=#${ev.cod.display} ${l.status}; orders.get ${g.status}, payment ${g.json.data.payment_summary.payment_state}`
})
await step("8b", "AI cannot record money: payments.record by the operator is only a proposal", async () => {
  const r = await invoke("ai", "payments.record", { order_id: ev.cod.id, amount: 1, method: "cash_on_delivery" }, { write: true })
  if (r.json?.approval_id || r.json?.data?.approval_id) approvals.push(r.json.approval_id ?? r.json.data.approval_id)
  assert(r.status === 202 && r.json.status === "pending_approval", brief(r))
  const o = await order(ev.cod.id)
  assert(o.payment_summary.paid === 0, "money recorded by AI")
  return `${r.status} pending_approval; nothing recorded`
})
await step("8b2", "preparation steps: accept, prepare, ready for dispatch (operator AI); a skipped or repeated step is safe", async () => {
  const skip = await invoke("ai", "orders.ready", { order_id: ev.cod.id, ready_for: "dispatch" }, { write: true })
  assert(skip.status === 409 && skip.json?.error?.details?.reason === "invalid_transition" && skip.json.error.details.current_status === "placed", `ready from placed ${brief(skip)}`)
  for (const [cap, input] of [["orders.accept", {}], ["orders.prepare", {}], ["orders.ready", { ready_for: "dispatch" }]]) {
    const r = await invoke("ai", cap, { order_id: ev.cod.id, ...input }, { write: true })
    assert(r.json?.ok && r.json.data.already === false, `${cap} ${brief(r)}`)
  }
  const again = await invoke("ai", "orders.ready", { order_id: ev.cod.id, ready_for: "dispatch" }, { write: true })
  assert(again.json?.ok && again.json.data.already === true, `repeat ready ${brief(again)}`)
  const o = await order(ev.cod.id)
  assert(o.preparation_status === "ready" && o.preparation.ready_for === "dispatch" && o.preparation.accepted_at && o.preparation.preparing_at && o.preparation.ready_at, JSON.stringify(o.preparation))
  assert(["accepted", "preparing", "ready"].every((t) => o.history.some((e) => e.type === t)), "history misses preparation steps")
  return `placed -> accepted -> preparing -> ready (dispatch); ready from placed 409 invalid_transition; repeat already=true`
})
await step("8c", "fulfil, then mark delivered (operator AI)", async () => {
  const f = await invoke("ai", "orders.fulfillment.create", { order_id: ev.cod.id }, { write: true })
  assert(f.json?.ok, `fulfillment ${brief(f)}`)
  let o = await order(ev.cod.id)
  const fid = o.fulfillments.find((x) => !x.canceled_at)?.id
  assert(fid, "no fulfillment")
  const d = await invoke("ai", "orders.delivery.mark_delivered", { order_id: ev.cod.id, fulfillment_id: fid }, { write: true })
  assert(d.json?.ok, `mark_delivered ${brief(d)}`)
  o = await order(ev.cod.id)
  assert(o.fulfillments.find((x) => x.id === fid).delivered_at, "not delivered")
  return `fulfillment ${fid}: fulfillment_status ${o.fulfillment_status}, delivered`
})
await step("8d", "record the cash collected on delivery (offline payment record by the QA owner)", async () => {
  const o = await order(ev.cod.id)
  const r = await invoke("owner", "payments.record", { order_id: ev.cod.id, amount: o.payment_summary.outstanding, method: "cash_on_delivery", note: "QA journey: driver collected cash" }, { write: true })
  assert(r.json?.ok && r.json.data.balance.payment_state === "paid", `payments.record ${brief(r)}`)
  const after = await order(ev.cod.id)
  assert(after.payment_summary.payment_state === "paid" && after.payment_summary.outstanding === 0, JSON.stringify(after.payment_summary))
  return `recorded ${o.payment_summary.outstanding} ${r.json.data.record.currency_code}: ${r.json.data.record.id}; state paid`
})
await step("8e", "cancel: an unpaid pickup order is cancelled (reason required); AI can only propose; twice is refused", async () => {
  const ai = await invoke("ai", "orders.cancel", { order_id: ev.pickup.id, reason: "QA journey" }, { write: true })
  if (ai.json?.approval_id || ai.json?.data?.approval_id) approvals.push(ai.json.approval_id ?? ai.json.data.approval_id)
  assert(ai.status === 202 && ai.json.status === "pending_approval", `AI cancel ${brief(ai)}`)
  const noReason = await invoke("owner", "orders.cancel", { order_id: ev.pickup.id }, { write: true })
  assert(noReason.status === 400, `no reason ${brief(noReason)}`)
  const c = await invoke("owner", "orders.cancel", { order_id: ev.pickup.id, reason: "QA journey: pickup test order" }, { write: true })
  assert(c.json?.ok && c.json.data.status === "canceled", `cancel ${brief(c)}`)
  created.find((x) => x.id === ev.pickup.id).done = true
  const again = await invoke("owner", "orders.cancel", { order_id: ev.pickup.id, reason: "again" }, { write: true })
  assert(again.status === 409, `cancel twice ${brief(again)}`)
  return `#${ev.pickup.display}: AI ${ai.status} pending_approval; owner without reason ${noReason.status}; owner ${c.status} canceled; twice ${again.status}`
})
async function refundAndCancel(rec, tenant) {
  const blocked = await invoke("owner", "orders.cancel", { order_id: rec.id, reason: "QA journey" }, { tenant, write: true })
  assert(blocked.status === 409 && blocked.json.error.details?.reason === "captured_payment", `cancel before refund ${brief(blocked)}`)
  const rf = await invoke("owner", "orders.refund", { order_id: rec.id, note: "QA journey test order" }, { tenant, write: true })
  const approval = rf.json?.approval_id ?? rf.json?.data?.approval_id
  assert(rf.json?.status === "pending_approval" && approval, `refund ${brief(rf)}`)
  const d = await api("POST", `/sedra/app/approvals/${approval}/decide`, { token: owner, body: { decision: "approve" } })
  assert(d.status === 200, `approve refund ${brief(d)}`)
  const o = await order(rec.id, tenant)
  assert(o.payment_summary.refunded > 0 || Number(o.refunded_total ?? 0) > 0 || (o.refunds ?? []).length, `not refunded ${JSON.stringify(o.payment_summary)}`)
  const c = await invoke("owner", "orders.cancel", { order_id: rec.id, reason: "QA journey: sandbox test order" }, { tenant, write: true })
  assert(c.json?.ok, `cancel after refund ${brief(c)}`)
  created.find((x) => x.id === rec.id).done = true
  return `cancel first ${blocked.status}/captured_payment; refund approval ${approval} approved (${d.status}); then canceled`
}
/** Cancels an online-paid order: refund first when captured, else cancelling voids the authorization. */
async function cancelOnline(rec, tenant) {
  const o = await order(rec.id, tenant)
  if ((o.payments ?? []).some((p) => p.captured_at)) return refundAndCancel(rec, tenant)
  const c = await invoke("owner", "orders.cancel", { order_id: rec.id, reason: "QA journey: online test order" }, { tenant, write: true })
  assert(c.json?.ok && c.json.data.status === "canceled", `cancel ${brief(c)}`)
  created.find((x) => x.id === rec.id).done = true
  const after = await order(rec.id, tenant)
  const pay = after.payments.find((p) => p.provider_id === "pp_sedra_sandbox")
  assert(pay?.canceled_at || pay?.status === "canceled", `authorization not voided: ${JSON.stringify(pay)}`)
  return `authorized payment: cancel ${c.status} -> order canceled, payment ${pay.status}`
}
await step("8f", "cancel an online-paid order (authorization voided, or refund first when captured)", () => cancelOnline(ev.card, SHOP))
await step("8g", "refund path for a captured online payment (orders.refund, approved by a person)", async () => {
  if (!ev.card?.payment?.captured_at) throw new NotAvailable(`sandbox payments stay authorized and no merchant capture capability exists, so orders.refund has nothing to refund (cash refunds: payments.refund_record, offline-payments-acceptance.mjs)`)
  return "covered in 8f"
})

// =============== 9. Marketplace (qa-market, two vendors) ===============
await step("9", "marketplace: one cart with two vendors' items, signed-in checkout (guest when v2 is off), split by vendor", async () => {
  if (!tn[MARKET]) throw new NotAvailable("qa-market not in the fixtures")
  const mp = await storeProducts(MARKET)
  const a = mp.find((p) => /vendor-a/.test(p.handle)), bb = mp.find((p) => /vendor-b/.test(p.handle))
  if (!a || !bb) throw new NotAvailable(`vendor products missing (${mp.map((p) => p.handle)})`)
  const { b } = await openStore(MARKET)
  for (const p of [a, bb]) await b.post("/cart/add", { variant_id: p.variants[0].id, quantity: "1" })
  const cartId = b.jar.get("fos_cart")
  const c = await cartApi(cartId, MARKET)
  assert(c?.items?.length === 2, `cart items ${c?.items?.length}`)
  await details(b, "delivery", `qa-journey-${rid()}@example.com`)
  const co = await b.get("/checkout")
  const opt = radios(co.html, "option_id").find((o) => /Standard/.test(o.label)) ?? radios(co.html, "option_id")[0]
  const ad = await b.post("/checkout/address", { ...ADDRESS, option_id: opt.value })
  assert(!alertOf(ad.html), `address "${alertOf(ad.html)}"`)
  const methods = radios((await b.get("/checkout")).html, "provider").map((m) => m.value)
  const r = await completeVia(b, "sandbox:success")
  const id = orderIdOf(r)
  assert(id, `complete -> ${r.hops.join(" > ")} "${alertOf(r.html)}"`)
  created.push({ id, tenant: MARKET, keep: false, why: "marketplace" })
  const o = await order(id, MARKET)
  const vo = await invoke("owner", "marketplace.vendor_orders.list", {}, { tenant: MARKET })
  const mine = JSON.stringify(vo.json?.data ?? {}).includes(id)
  const rows = (vo.json?.data?.vendor_orders ?? vo.json?.data?.orders ?? vo.json?.data ?? []).filter?.((x) => JSON.stringify(x).includes(id)) ?? []
  const vendors = [...new Set(rows.map((x) => x.vendor_id ?? x.vendor?.id ?? x.vendor_handle))]
  ev.market = { id, display: o.display_id }
  const cleanup = await cancelOnline({ id }, MARKET)
  assert(vo.json?.ok && mine && vendors.length === 2, `vendor_orders ${brief(vo)}: ${rows.length} rows, vendors ${vendors}`)
  return `${id} #${o.display_id}: methods ${methods.join(",")}; ${rows.length} vendor orders (${vendors.length} vendors); ${cleanup}`
})

// =============== clean-up ===============
console.log("\nClean-up")
for (const x of created.filter((c) => !c.keep && !c.done)) {
  const o = await order(x.id, x.tenant).catch(() => null)
  if (!o || o.status === "canceled") continue
  const captured = (o.payments ?? []).some((p) => p.captured_at)
  if (captured || x.why === "sandbox" || x.why === "marketplace") { try { console.log(`  ${x.id}: ${await cancelOnline({ id: x.id }, x.tenant)}`) } catch (e) { console.log(`  ${x.id}: cancel failed: ${e.message}`) } ; continue }
  const c = await invoke("owner", "orders.cancel", { order_id: x.id, reason: `QA journey clean-up (${x.why})` }, { tenant: x.tenant, write: true })
  console.log(`  ${x.id} (${x.why}): cancel ${brief(c)}`)
}
for (const a of approvals) {
  const r = await api("POST", `/sedra/app/approvals/${a}/decide`, { token: owner, body: { decision: "reject" } })
  console.log(`  AI proposal ${a}: reject ${r.status}`)
}
for (const x of created.filter((c) => c.keep)) console.log(`  kept ${x.id} (${x.why}): delivered and paid, the finished QA sale`)

// =============== report ===============
console.log("\nEvidence")
console.log(`  checkout delivery options: ${(ev.coOptions ?? []).join(" | ")}`)
console.log(`  product page delivery block: ${ev.pdpDelivery ?? ""}`)
console.log(`  payment methods (delivery): ${(ev.payDelivery ?? []).join(", ")}; (pickup): ${(ev.payPickup ?? []).join(", ")}`)
console.log(`  cart totals before payment: ${JSON.stringify(ev.cartTotals ?? {})}`)
for (const k of Object.keys(ev).filter((k) => k.startsWith("vat_"))) console.log(`  VAT ${k.slice(4)}: ${JSON.stringify(ev[k])}`)
console.log(`  orders: ${created.map((c) => `${c.tenant} ${c.id} (${c.why})`).join("; ")}`)
await approvals_.cleanup()
const failed = results.filter((r) => r.status === "FAIL").length
const na = results.filter((r) => r.status === "N/A").length
console.log(`\n${results.length - failed - na}/${results.length} passed, ${failed} failed, ${na} not available`)
process.exit(failed ? 1 : 0)
