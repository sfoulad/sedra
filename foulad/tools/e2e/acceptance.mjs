#!/usr/bin/env node
/**
 * Sedra acceptance suite (black-box, HTTP only).
 *   BASE_URL=http://localhost:9000 SECRETS=../../apps/backend/.seed-secrets.json node acceptance.mjs
 * Exits non-zero on any failure. Writes a JSON report when REPORT is set.
 * D15 (SEDRA_CUSTOMER_AUTH_V2=qa|1): when the server reports customer_auth_v2 for qa-shop, customer email+password is closed and guest
 * checkout is refused, so the shopper signs in with a Firebase test number and confirms the revalidated cart before paying. That needs
 *   QA_PHONE_NUMBER (e.g. +16505550102; fallback +16505550103) and QA_PHONE_CODE (its code from the Firebase console;
 *   keep it in the Keychain, never in the repository). Not needed when customer_auth_v2 is false (local CI): nothing changes there.
 */
import fs from "node:fs"
import { guardSecrets, QA_PARTNER } from "./qa-allowlist.mjs"
import crypto from "node:crypto"
import { confirmCheckout, qaCheckoutPolicy, signInQaCustomer } from "./lib/qa-customer.mjs"
import { seededPlatformAdmin } from "./platform-admin-session.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = JSON.parse(fs.readFileSync(process.env.SECRETS || "../../apps/backend/.seed-secrets.json", "utf8"))

// ---- Safety: these suites WRITE data (orders, refunds, products, approvals). ----
// Against anything but a local server they run only with ALLOW_DEMO_MUTATIONS=1, and only on the seeded
// demo businesses listed in the secrets file (never on real merchants).
{
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
  if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") {
    console.error(`Refusing to run write tests against ${BASE}. Set ALLOW_DEMO_MUTATIONS=1 to confirm this is the development environment with demo data only.`)
    process.exit(2)
  }
  guardSecrets(S, { local, readOnlyReal: ["foulad-market"] }) // read for isolation checks only, never written
}
const results = []
let failed = 0
const rid = () => crypto.randomBytes(8).toString("hex")

async function http(method, path, { token, pk, body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(pk ? { "x-publishable-api-key": pk } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  let json = null
  try { json = await res.json() } catch {}
  return { status: res.status, json }
}
const agent = (token, capability, tenant, input = {}, extra = {}) =>
  http("POST", `/sedra/agent/invoke/${capability}`, { token, body: { tenant, input, ...extra } })

async function check(name, fn) {
  const t0 = Date.now()
  try {
    const detail = await fn()
    results.push({ name, ok: true, ms: Date.now() - t0, ...(detail ? { detail } : {}) })
    console.log(`  ok   ${name}`)
  } catch (e) {
    failed++
    results.push({ name, ok: false, ms: Date.now() - t0, error: String(e.message || e) })
    console.log(`  FAIL ${name}: ${e.message || e}`)
  }
}

// Production has no test platform administrator (developer sessions there are confined to test businesses),
// so platform-admin checks run against local/CI servers only. The same build is verified there.
const PLATFORM = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) || process.env.PLATFORM_ADMIN_TESTS === "1"
let skipped = 0
const adminCheck = (name, fn) => (PLATFORM ? check(name, fn) : (skipped++, console.log(`  skip ${name} (platform admin, local only)`), Promise.resolve()))
function assert(cond, msg) { if (!cond) throw new Error(msg) }

const OP = S.api_clients.operator.token
const OTHER = QA_PARTNER // isolation partner: the permanent QA business qa-sedra-app-1, no grants for the operator key
const RO = S.api_clients.isolation_readonly.token
const FIN = S.api_clients.finance.token
const PK_F = S.tenants["qa-shop"].publishable_key
const PK_M = S.tenants[OTHER].publishable_key
const REGION = S.tenants["qa-shop"].region_id
const ctx = {}

console.log(`Sedra acceptance against ${BASE}`)

// ---------- platform ----------
await check("liveness /health", async () => assert((await fetch(BASE + "/health")).status === 200, "health not 200"))
await check("deep health: database ok", async () => {
  const r = await http("GET", "/sedra/health")
  assert(r.status === 200 && r.json.database === "ok", JSON.stringify(r.json))
  return { memory_mb: r.json.memory_mb, redis: r.json.redis, jobs: r.json.jobs }
})
await check("OpenAPI document generated from capability registry", async () => {
  const r = await http("GET", "/sedra/openapi")
  assert(r.status === 200 && Object.keys(r.json.paths).length >= 25, "too few paths")
  return { operations: Object.keys(r.json.paths).length }
})

// ---------- agent authn/authz ----------
await check("unauthenticated agent call rejected (401)", async () => {
  const r = await agent(undefined, "tenants.list", null)
  assert(r.status === 401, `got ${r.status}`)
})
await check("forged token rejected (401)", async () => {
  const r = await agent(`${/^((?:fos|sdr)_ai_[0-9a-f]{12})_/.exec(OP)[1]}_${"A".repeat(43)}`, "tenants.list", null)
  assert(r.status === 401, `got ${r.status}`)
})
await check("operator sees only its authorized businesses", async () => {
  const r = await agent(OP, "tenants.list", null)
  const handles = r.json.data.map((t) => t.handle).sort()
  assert(JSON.stringify(handles) === JSON.stringify(["qa-market", "qa-shop"]), handles.join(","))
  return { handles }
})
await check("cross-tenant read denied (operator -> another business)", async () => {
  const r = await agent(OP, "catalog.products.search", OTHER)
  assert(r.status === 403 && r.json.error.code === "tenant_forbidden", JSON.stringify(r.json.error))
})
await check("unknown tenant indistinguishable from forbidden tenant", async () => {
  const r = await agent(OP, "catalog.products.search", "does-not-exist")
  assert(r.status === 403 && r.json.error.code === "tenant_forbidden", `got ${r.status}`)
})
await check("insufficient role denied (viewer on qa-market cannot create)", async () => {
  const r = await agent(OP, "catalog.products.create", "qa-market", { title: "x", variants: [{ price: 1 }] }, { idempotency_key: rid() })
  assert(r.status === 403, `got ${r.status}`)
})
await check("missing scope denied (read-only client cannot write)", async () => {
  const r = await agent(RO, "catalog.products.create", OTHER, { title: "x", variants: [{ price: 1 }] }, { idempotency_key: rid() })
  assert(r.status === 403 && r.json.error.code === "forbidden", JSON.stringify(r.json.error))
})
await check("invalid input rejected with structured details", async () => {
  const r = await agent(OP, "catalog.products.create", "qa-shop", { title: "", variants: [] }, { idempotency_key: rid() })
  assert(r.status === 400 && r.json.error.code === "invalid_input" && r.json.error.details, JSON.stringify(r.json))
})
await check("no SQL / shell / raw capabilities exist", async () => {
  const r = await http("GET", "/sedra/agent/capabilities", { token: OP })
  const names = r.json.capabilities.map((c) => c.name)
  assert(!names.some((n) => /sql|shell|exec|raw|query\.|command/i.test(n)), names.join(","))
  return { capability_count: names.length }
})

// ---------- AI product & inventory management ----------
await check("AI product search (qa-shop)", async () => {
  const r = await agent(OP, "catalog.products.search", "qa-shop", { limit: 50 })
  assert(r.json.ok && r.json.data.count >= 6, JSON.stringify(r.json).slice(0, 300))
  assert(r.json.meta.untrusted_content === true, "untrusted marker missing")
  ctx.fsProducts = r.json.data.products
})
await check("writes require idempotency key", async () => {
  const r = await agent(OP, "catalog.products.create", "qa-shop", { title: "No key", variants: [{ price: 1 }] })
  assert(r.status === 400 && r.json.error.code === "idempotency_key_required", JSON.stringify(r.json.error))
})
await check("dry-run returns preview and changes nothing", async () => {
  const before = (await agent(OP, "catalog.products.search", "qa-shop", { q: "Acceptance Lamp" })).json.data.count
  const r = await agent(OP, "catalog.products.create", "qa-shop", { title: "Acceptance Lamp", variants: [{ price: 7.125 }] }, { dry_run: true })
  const after = (await agent(OP, "catalog.products.search", "qa-shop", { q: "Acceptance Lamp" })).json.data.count
  assert(r.json.status === "dry_run" && before === after, `status ${r.json.status} ${before}->${after}`)
})
const createKey = `acc-${rid()}`
// AI prepares products as drafts; publishing by AI needs a person's approval (MCP-S-02).
const lampInput = { title: `Acceptance Lamp ${createKey}`, title_ar: "مصباح اختبار", status: "draft", variants: [{ title: "Default", sku: `ACC-${createKey}`.toUpperCase(), price: 7.125, initial_stock: 10 }] }
await check("AI creates product (audited, idempotent)", async () => {
  const r = await agent(OP, "catalog.products.create", "qa-shop", lampInput, { idempotency_key: createKey })
  assert(r.json.ok && r.json.status === "success" && r.json.meta.audit_id, JSON.stringify(r.json).slice(0, 400))
  ctx.lamp = r.json.data
  return { product_id: r.json.data.id }
})
await check("idempotent replay returns same result without duplicate", async () => {
  const r = await agent(OP, "catalog.products.create", "qa-shop", lampInput, { idempotency_key: createKey })
  assert(r.json.status === "replayed" && r.json.data.id === ctx.lamp.id, JSON.stringify(r.json).slice(0, 300))
})
await check("idempotency key reuse with different input -> 409", async () => {
  const r = await agent(OP, "catalog.products.create", "qa-shop", { ...lampInput, title: "Other" }, { idempotency_key: createKey })
  assert(r.status === 409, `got ${r.status}`)
})
await check("AI updates product", async () => {
  const r = await agent(OP, "catalog.products.update", "qa-shop", { id: ctx.lamp.id, description: "Updated by acceptance test" }, { idempotency_key: rid() })
  assert(r.json.ok, JSON.stringify(r.json.error))
})
await check("AI publishing a product -> pending approval, still a draft (MCP-S-02)", async () => {
  const r = await agent(OP, "catalog.products.update", "qa-shop", { id: ctx.lamp.id, status: "published" }, { idempotency_key: rid() })
  assert(r.status === 202 && r.json.status === "pending_approval", `${r.status} ${JSON.stringify(r.json).slice(0, 300)}`)
  const p = (await agent(OP, "catalog.products.get", "qa-shop", { id: ctx.lamp.id })).json.data
  assert(p.status === "draft", `published before approval: ${p.status}`)
  ctx.publishApproval = r.json.approval_id
  const c = await agent(OP, "catalog.products.create", "qa-shop", { title: `Published by AI ${rid()}`, status: "published", variants: [{ price: 0.001 }] }, { idempotency_key: rid() })
  assert(c.status === 202 && c.json.status === "pending_approval", `create published ${c.status}`)
})
await check("AI inventory query + adjustment", async () => {
  const locs = (await agent(OP, "inventory.stock_locations.list", "qa-shop")).json.data
  const wh = locs.find((l) => l.kind === "warehouse")
  const v = ctx.lamp.variants[0].id
  const r = await agent(OP, "inventory.levels.set", "qa-shop", { variant_id: v, location_id: wh.id, adjust_by: 5 }, { idempotency_key: rid() })
  assert(r.json.ok && r.json.data.stocked_quantity === 15, JSON.stringify(r.json))
  const lv = (await agent(OP, "inventory.levels.list", "qa-shop", { product_id: ctx.lamp.id })).json.data
  assert(lv.find((x) => x.location_id === wh.id).stocked_quantity === 15, "level mismatch")
  ctx.warehouse = wh.id
  return { locations: locs.length }
})
await check("cannot touch another tenant's product by id (not_found)", async () => {
  const mid = (await agent(RO, "catalog.products.search", OTHER)).json.data.products[0]
  ctx.midadProduct = mid
  const r = await agent(OP, "catalog.products.update", "qa-shop", { id: mid.id, title: "hijack" }, { idempotency_key: rid() })
  assert(r.status === 404, `got ${r.status}`)
})
await check("cannot use another tenant's stock location", async () => {
  const midLoc = (await agent(RO, "inventory.stock_locations.list", OTHER)).json.data[0]
  const r = await agent(OP, "inventory.levels.set", "qa-shop", { variant_id: ctx.lamp.variants[0].id, location_id: midLoc.id, stocked_quantity: 1 }, { idempotency_key: rid() })
  assert(r.status === 404, `got ${r.status}`)
})
await check("sensitive bulk price change -> pending approval, nothing applied", async () => {
  const r = await agent(OP, "catalog.prices.bulk_update", "qa-shop", { changes: [{ variant_id: ctx.lamp.variants[0].id, amount: 1.0 }] }, { idempotency_key: rid(), reason: "acceptance" })
  assert(r.status === 202 && r.json.status === "pending_approval" && r.json.approval_id, JSON.stringify(r.json).slice(0, 300))
  const p = (await agent(OP, "catalog.products.get", "qa-shop", { id: ctx.lamp.id })).json.data
  assert(p.variants[0].prices[0].amount === 7.125, "price changed before approval")
  ctx.priceApproval = r.json.approval_id
})

// ---------- storefront isolation & checkout ----------
await check("storefront config resolved from publishable key", async () => {
  const a = await http("GET", "/store/sedra/tenant", { pk: PK_F })
  const b = await http("GET", "/store/sedra/tenant", { pk: PK_M })
  assert(a.json.tenant.handle === "qa-shop" && b.json.tenant.handle === OTHER, "wrong tenant")
  assert(a.json.tenant.theme.colors.primary !== b.json.tenant.theme.colors.primary, "themes identical")
  assert(["en", "ar"].includes(b.json.tenant.default_locale), "partner default locale")
  return { foulad_primary: a.json.tenant.theme.colors.primary, midad_primary: b.json.tenant.theme.colors.primary }
})
await check("separate catalogs per storefront key", async () => {
  const a = await http("GET", "/store/products?limit=100&fields=handle", { pk: PK_F })
  const b = await http("GET", "/store/products?limit=100&fields=handle", { pk: PK_M })
  const ah = a.json.products.map((p) => p.id), bh = b.json.products.map((p) => p.id)
  const fsIds = (await agent(OP, "catalog.products.search", "qa-shop", { limit: 100 })).json.data.products.map((p) => p.id)
  const mIds = (await agent(RO, "catalog.products.search", OTHER, { limit: 100 })).json.data.products.map((p) => p.id)
  assert(ah.every((id) => fsIds.includes(id)) && bh.every((id) => mIds.includes(id)) && !ah.some((id) => mIds.includes(id)), "catalog leak")
  const leak = await http("GET", `/store/products/${ctx.midadProduct.id}`, { pk: PK_F })
  assert(leak.status === 404, `midad product visible via foulad key: ${leak.status}`)
  return { foulad: ah.length, midad: bh.length }
})
await check("storefront categories are tenant-scoped", async () => {
  const a = (await http("GET", "/store/sedra/categories", { pk: PK_F })).json.product_categories.map((c) => c.handle)
  const b = (await http("GET", "/store/sedra/categories", { pk: PK_M })).json.product_categories.map((c) => c.handle)
  assert(a.length && b.length && a.every((h) => h.startsWith("qa-shop-")) && b.every((h) => h.startsWith(`${OTHER}-`)), `${a} | ${b}`)
})
const email = `acc-${rid()}@example.com`
// Whether the server applies D15 to qa-shop's carts (no guest checkout, no customer email+password); false keeps the old path.
const D15 = (await qaCheckoutPolicy({ base: BASE, publishableKey: PK_F, regionId: REGION })).customer_auth_v2
console.log(`customer_auth_v2 reported by the server: ${D15}`)
await check("customer registration + login", async () => {
  if (D15) {
    const closed = await http("POST", "/auth/customer/emailpass/register", { pk: PK_F, body: { email, password: "Acc-test-pass-1!" } })
    assert(closed.status === 403 && closed.json?.code === "customer_sign_in_method_retired", `D15: password registration ${closed.status} ${JSON.stringify(closed.json).slice(0, 200)}`)
    ctx.custToken = (await signInQaCustomer({ base: BASE, publishableKey: PK_F })).token
    const link = await http("POST", "/store/sedra/customers/link", { token: ctx.custToken, pk: PK_F })
    assert(link.json.linked, "tenant link failed")
    return
  }
  const reg = await http("POST", "/auth/customer/emailpass/register", { body: { email, password: "Acc-test-pass-1!" } })
  assert(reg.status === 200, `register ${reg.status}`)
  const cu = await http("POST", "/store/customers", { token: reg.json.token, pk: PK_F, body: { email, first_name: "Test", last_name: "Buyer" } })
  assert(cu.status === 200, `customer ${cu.status} ${JSON.stringify(cu.json)}`)
  const login = await http("POST", "/auth/customer/emailpass", { body: { email, password: "Acc-test-pass-1!" } })
  assert(login.status === 200 && login.json.token, "login failed")
  ctx.custToken = login.json.token
  const link = await http("POST", "/store/sedra/customers/link", { token: ctx.custToken, pk: PK_F })
  assert(link.json.linked, "tenant link failed")
})
async function makeCart(pk, variantId, scenario) {
  const c = await http("POST", "/store/carts", { token: ctx.custToken, pk, body: { region_id: REGION, email } })
  assert(c.status === 200, `cart ${c.status} ${JSON.stringify(c.json)}`)
  const id = c.json.cart.id
  const li = await http("POST", `/store/carts/${id}/line-items`, { token: ctx.custToken, pk, body: { variant_id: variantId, quantity: 2 } })
  assert(li.status === 200, `line item ${li.status} ${JSON.stringify(li.json)}`)
  const addr = { first_name: "Test", last_name: "Buyer", address_1: "Road 2803, Block 428", city: "Seef", country_code: "bh", phone: "+97333000000" }
  const up = await http("POST", `/store/carts/${id}`, { token: ctx.custToken, pk, body: { shipping_address: addr, billing_address: addr } })
  assert(up.status === 200, `address ${up.status}`)
  return id
}
await check("cart: foreign tenant promo rejected, own promo applied", async () => {
  const v = ctx.fsProducts.find((p) => p.handle === "qa-shop-gan-charger-65w").variants[0].id
  // Self-healing fixture: other suites also buy from QA Shop, so top the charger up before buying it.
  const loc = (await agent(OP, "inventory.stock_locations.list", "qa-shop")).json.data[0]?.id
  if (loc) await agent(OP, "inventory.levels.set", "qa-shop", { variant_id: v, location_id: loc, stocked_quantity: ((await agent(OP, "inventory.levels.list", "qa-shop")).json?.data ?? []).filter((r) => r.variant_id === v && r.location_id === loc).reduce((n, r) => n + (r.reserved_quantity ?? 0), 0) + 100 }, { idempotency_key: `restock-${rid()}` })
  ctx.cartId = await makeCart(PK_F, v)
  const bad = await http("POST", `/store/carts/${ctx.cartId}/promotions`, { token: ctx.custToken, pk: PK_F, body: { promo_codes: ["MIDADSTORE-KHATT15"] } })
  assert(bad.status === 400, `foreign promo status ${bad.status}`)
  const good = await http("POST", `/store/carts/${ctx.cartId}/promotions`, { token: ctx.custToken, pk: PK_F, body: { promo_codes: ["QASHOP-WELCOME10"] } })
  assert(good.status === 200 && Number(good.json.cart.discount_total) > 0, `own promo ${good.status} ${good.json?.cart?.discount_total}`)
  return { discount_total: Number(good.json.cart.discount_total) }
})
await check("only this tenant's shipping options offered", async () => {
  const r = await http("GET", `/store/shipping-options?cart_id=${ctx.cartId}`, { token: ctx.custToken, pk: PK_F })
  const names = r.json.shipping_options.map((o) => o.name)
  assert(names.length >= 2 && !names.some((n) => /Vend/.test(n)), names.join(","))
  ctx.shipOpt = r.json.shipping_options.find((o) => o.name === "Standard delivery").id
  return { options: names }
})
async function pay(cartId, pk, scenario) {
  const sm = await http("POST", `/store/carts/${cartId}/shipping-methods`, { token: ctx.custToken, pk, body: { option_id: ctx.shipOpt } })
  assert(sm.status === 200, `shipping ${sm.status} ${JSON.stringify(sm.json)}`)
  const pc = await http("POST", "/store/payment-collections", { token: ctx.custToken, pk, body: { cart_id: cartId } })
  assert(pc.status === 200, `pc ${pc.status}`)
  // D15: the signed-in customer confirms the revalidated cart; the token goes on the payment session and on completion.
  const headers = D15 ? (await confirmCheckout({ base: BASE, publishableKey: pk, cartId, token: ctx.custToken })).headers : {}
  if (D15) {
    const guest = await http("POST", `/store/payment-collections/${pc.json.payment_collection.id}/payment-sessions`, { pk, body: { provider_id: "pp_sedra_sandbox", data: { scenario } } })
    assert(guest.status === 401 && guest.json?.code === "sign_in_required", `D15: guest payment session ${guest.status} ${JSON.stringify(guest.json).slice(0, 200)}`)
    const guestDone = await http("POST", `/store/carts/${cartId}/complete`, { pk })
    assert(guestDone.status === 401 && guestDone.json?.code === "sign_in_required", `D15: guest completion ${guestDone.status} ${JSON.stringify(guestDone.json).slice(0, 200)}`)
  }
  const ps = await http("POST", `/store/payment-collections/${pc.json.payment_collection.id}/payment-sessions`, { token: ctx.custToken, pk, headers, body: { provider_id: "pp_sedra_sandbox", data: { scenario } } })
  assert(ps.status === 200, `session ${ps.status} ${JSON.stringify(ps.json)}`)
  return http("POST", `/store/carts/${cartId}/complete`, { token: ctx.custToken, pk, headers })
}
await check("sandbox payment success -> order placed (BHD, VAT)", async () => {
  const r = await pay(ctx.cartId, PK_F, "success")
  assert(r.status === 200 && r.json.type === "order", JSON.stringify(r.json).slice(0, 400))
  ctx.order = r.json.order
  assert(r.json.order.currency_code === "bhd", "currency")
  return { order_id: r.json.order.id, total: Number(r.json.order.total), tax_total: Number(r.json.order.tax_total) }
})
await check("sandbox payment decline -> no order", async () => {
  const v = ctx.fsProducts.find((p) => p.handle === "qa-shop-usb-c-cable-2m").variants[0].id
  const cart = await makeCart(PK_F, v)
  const r = await pay(cart, PK_F, "decline")
  assert(r.json?.type !== "order", "declined payment produced an order")
})
await check("customer order history is storefront-scoped", async () => {
  const a = await http("GET", "/store/sedra/orders", { token: ctx.custToken, pk: PK_F })
  const b = await http("GET", "/store/sedra/orders", { token: ctx.custToken, pk: PK_M })
  assert(a.json.orders.some((o) => o.id === ctx.order.id), "order missing in foulad history")
  assert(!b.json.orders.some((o) => o.id === ctx.order.id), "order leaked to midad storefront")
})
await check("order visible to tenant AI, invisible to other tenant AI", async () => {
  const a = await agent(OP, "orders.get", "qa-shop", { id: ctx.order.id })
  // Minimum-necessary disclosure: AI connections get no email at all (not even masked), only whether one exists.
  assert(a.json.ok && a.json.data.customer_email === null && a.json.data.has_customer_email === true, `AI email not withheld ${JSON.stringify(a.json.data ?? a.json).slice(0, 200)}`)
  assert(!JSON.stringify(a.json.data.ship_to ?? {}).match(/Buyer|\+973/) && (a.json.data.ship_to?.phone ?? null) === null, `AI ship_to withheld ${JSON.stringify(a.json.data.ship_to)}`)
  const b = await agent(RO, "orders.get", OTHER, { id: ctx.order.id })
  assert(b.status === 404, `midad read status ${b.status}`)
})
await check("background job linked customer to tenant (order.placed subscriber)", async () => {
  await new Promise((r) => setTimeout(r, 1500))
  const r = await agent(OP, "customers.list", "qa-shop", { limit: 100 })
  assert(r.json.ok && r.json.data.count >= 1, "no tenant customers")
  const ro = await agent(RO, "customers.list", OTHER, { limit: 100 })
  assert(!JSON.stringify(ro.json).includes(email.slice(0, 8)), "customer leaked to midad")
})
await check("AI fulfillment workflow", async () => {
  const r = await agent(OP, "orders.fulfillment.create", "qa-shop", { order_id: ctx.order.id }, { idempotency_key: rid() })
  assert(r.json.ok, JSON.stringify(r.json.error))
  const o = (await agent(OP, "orders.get", "qa-shop", { id: ctx.order.id })).json.data
  assert(o.fulfillment_status === "fulfilled", o.fulfillment_status)
})
await check("AI sales reporting", async () => {
  const r = await agent(OP, "reports.sales_summary", "qa-shop")
  assert(r.json.ok && r.json.data.orders >= 1 && r.json.data.revenue > 0, JSON.stringify(r.json.data))
  const c = await agent(OP, "reports.compare_businesses", null)
  assert(c.json.ok && c.json.data.businesses.every((b) => ["qa-shop", "qa-market"].includes(b.tenant)), "compare leaked businesses")
  return { revenue_bhd: r.json.data.revenue, orders: r.json.data.orders }
})

// ---------- human approval + admin isolation ----------
await check("admin login (platform admin locally, merchant owner)", async () => {
  const m = await http("POST", "/auth/user/emailpass", { body: S.isolation_owner })
  if (PLATFORM) {
    const a = await http("POST", "/auth/user/emailpass", { body: S.platform_admin })
    assert(a.json.token, "platform admin login failed")
    ctx.adminToken = a.json.token
  } else {
    // Production: the seeded password login of the former test platform admin no longer exists.
    const a = await http("POST", "/auth/user/emailpass", { body: S.platform_admin })
    assert(!a.json?.token, "seeded platform-admin password login still works on production")
  }
  assert(m.json.token, "merchant owner login failed")
  ctx.merchantToken = m.json.token
})
await check("merchant owner blocked from un-scoped core Admin API", async () => {
  const r = await http("GET", "/admin/products", { token: ctx.merchantToken })
  assert(r.status === 403, `got ${r.status}`)
  const ov = await http("GET", "/admin/foulad/overview", { token: ctx.merchantToken })
  const seen = (ov.json.tenants ?? []).map((t) => t.handle)
  assert(ov.status === 200 && seen.includes(OTHER) && !seen.includes("qa-shop") && !seen.includes("foulad-store"), JSON.stringify(seen))
  if (PLATFORM) {
    const pa = await http("GET", "/admin/products?limit=1", { token: ctx.adminToken })
    assert(pa.status === 200, `platform admin got ${pa.status}`)
  }
})
await check("merchant owner cannot decide another tenant's approval", async () => {
  const r = await http("POST", `/admin/foulad/approvals/${ctx.priceApproval}/decide`, { token: ctx.merchantToken, body: { decision: "approve" } })
  assert(r.status === 404, `got ${r.status}`)
})
/**
 * ADR 0015: AI proposals are decided by the business's owners or managers BY MEMBERSHIP; a platform administrator
 * who is not a member is refused (403 merchant_membership_required). The seeded merchant owner is made a manager of
 * qa-shop for these checks (through the administration API) and removed again afterwards.
 */
async function asQaShopManager(fn) {
  const me = await http("GET", "/admin/users/me", { token: ctx.merchantToken })
  const uid = me.json?.user?.id
  assert(uid, `merchant user ${me.status}`)
  const sa = await seededPlatformAdmin(BASE, process.env.SECRETS || "../../apps/backend/.seed-secrets.json")
  assert(sa?.access_token, "seeded platform-admin app session (ci-platform-admin-session.ts)")
  const add = await http("POST", `/sedra/app/admin/users/${uid}/memberships`, { token: sa.access_token, body: { tenant: "qa-shop", role: "manager" } })
  assert(add.status === 200, `make manager ${add.status} ${JSON.stringify(add.json).slice(0, 200)}`)
  try {
    return await fn()
  } finally {
    await http("POST", `/sedra/app/admin/users/${uid}/memberships`, { token: sa.access_token, body: { tenant: "qa-shop", remove: true } })
  }
}
await adminCheck("human approval executes the sensitive change", async () => {
  const refused = await http("POST", `/admin/foulad/approvals/${ctx.priceApproval}/decide`, { token: ctx.adminToken, body: { decision: "approve" } })
  assert(refused.status === 403 && refused.json?.error?.details?.reason === "merchant_membership_required", `non-member platform admin decided an AI proposal: ${refused.status} ${JSON.stringify(refused.json).slice(0, 200)}`)
  await asQaShopManager(async () => {
    const r = await http("POST", `/admin/foulad/approvals/${ctx.priceApproval}/decide`, { token: ctx.merchantToken, body: { decision: "approve" } })
    assert(r.json.status === "executed", JSON.stringify(r.json).slice(0, 400))
    const p = (await agent(OP, "catalog.products.get", "qa-shop", { id: ctx.lamp.id })).json.data
    assert(p.variants[0].prices.find((x) => x.currency_code === "bhd").amount === 1, "price not applied")
    const again = await http("POST", `/admin/foulad/approvals/${ctx.priceApproval}/decide`, { token: ctx.merchantToken, body: { decision: "approve" } })
    // Owner criterion: retrying a completed approval returns the original outcome and runs nothing again (PR 362).
    assert(again.status === 200 && again.json?.status === "executed" && again.json?.replayed === true, `retry did not return the original outcome: ${again.status} ${JSON.stringify(again.json).slice(0, 200)}`)
    const p2 = (await agent(OP, "catalog.products.get", "qa-shop", { id: ctx.lamp.id })).json.data
    assert(p2.variants[0].prices.find((x) => x.currency_code === "bhd").amount === 1, "price changed by the retry")
    const opposite = await http("POST", `/admin/foulad/approvals/${ctx.priceApproval}/decide`, { token: ctx.merchantToken, body: { decision: "reject" } })
    assert(opposite.status === 409, `an executed approval was decided again: ${opposite.status}`)
  })
})
await adminCheck("a qa-shop manager's approval publishes the AI's product (MCP-S-02, ADR 0015)", async () => {
  await asQaShopManager(async () => {
    // The price approved above changed the product after publication was requested: the old request is refused.
    const stale = await http("POST", `/admin/foulad/approvals/${ctx.publishApproval}/decide`, { token: ctx.merchantToken, body: { decision: "approve" } })
    assert(stale.json.status === "failed" && stale.json.result?.error?.details?.reason === "changed_since_request", JSON.stringify(stale.json).slice(0, 400))
    const unchanged = (await agent(OP, "catalog.products.get", "qa-shop", { id: ctx.lamp.id })).json.data
    assert(unchanged.status === "draft", `published by a stale approval: ${unchanged.status}`)
    const again = await agent(OP, "catalog.products.update", "qa-shop", { id: ctx.lamp.id, status: "published" }, { idempotency_key: rid() })
    assert(again.status === 202 && again.json.status === "pending_approval", `${again.status} ${JSON.stringify(again.json).slice(0, 300)}`)
    const r = await http("POST", `/admin/foulad/approvals/${again.json.approval_id}/decide`, { token: ctx.merchantToken, body: { decision: "approve" } })
    assert(r.json.status === "executed", JSON.stringify(r.json).slice(0, 400))
  })
  const p = (await agent(OP, "catalog.products.get", "qa-shop", { id: ctx.lamp.id })).json.data
  assert(p.status === "published", `still ${p.status}`)
})
await adminCheck("refund requires approval; executes after capture + approval", async () => {
  const o = (await agent(OP, "orders.get", "qa-shop", { id: ctx.order.id })).json.data
  const cap = await http("POST", `/admin/payments/${o.payments[0].id}/capture`, { token: ctx.adminToken, body: {} })
  assert(cap.status === 200, `capture ${cap.status} ${JSON.stringify(cap.json)}`)
  const req = await agent(FIN, "orders.refund", "qa-shop", { order_id: ctx.order.id, amount: 1 }, { idempotency_key: rid(), reason: "acceptance partial refund" })
  assert(req.status === 202, `refund request ${req.status} ${JSON.stringify(req.json)}`)
  await asQaShopManager(async () => {
    const ok = await http("POST", `/admin/foulad/approvals/${req.json.approval_id}/decide`, { token: ctx.merchantToken, body: { decision: "approve" } })
    assert(ok.json.status === "executed", JSON.stringify(ok.json).slice(0, 400))
  })
})
await check("audit log records AI actions and denials", async () => {
  const r = await agent(OP, "operations.audit_log", "qa-shop", { limit: 200 })
  const st = new Set(r.json.data.map((a) => a.status))
  assert(st.has("success") && st.has("denied") && st.has("replayed") && st.has("dry_run") && st.has("pending_approval"), [...st].join(","))
  return { statuses: [...st] }
})

// ---------- QA vending machine (simulated device) ----------
const DEV = S.devices?.["QATM-001"]
const dev = (method, path, body, nonce = rid() + rid()) => http(method, `/sedra/devices${path}`, { token: DEV, body, headers: { "x-device-timestamp": String(Date.now()), "x-device-nonce": nonce } })
await check("device auth required", async () => {
  const r = await http("GET", "/sedra/devices/catalog")
  assert(r.status === 401, `got ${r.status}`)
})
await check("device catalog: machine-local stock and BHD prices", async () => {
  const r = await dev("GET", "/catalog")
  assert(r.status === 200 && r.json.items.length >= 1, JSON.stringify(r.json))
  ctx.devItem = r.json.items[0]
  return { items: r.json.items.length }
})
await check("device restock: reconcile sets machine stock to the physical count", async () => {
  // Each run dispenses demo stock; a technician-style recount keeps the vend checks repeatable.
  const rc = await dev("POST", "/reconcile", { counts: [{ variant_id: ctx.devItem.variant_id, quantity: 10 }] })
  assert(rc.status === 200, JSON.stringify(rc.json))
  ctx.devItem = (await dev("GET", "/catalog")).json.items.find((i) => i.variant_id === ctx.devItem.variant_id)
  assert(ctx.devItem?.available === 10, `available ${ctx.devItem?.available}`)
})
await check("vend -> payment -> dispensed (captured after dispense)", async () => {
  const v = await dev("POST", "/vends", { items: [{ variant_id: ctx.devItem.variant_id, quantity: 1 }] })
  assert(v.status === 200, JSON.stringify(v.json))
  const p = await dev("POST", `/vends/${v.json.vend_id}/payment`, { payment_reference: `TERM-${rid()}` })
  assert(p.json.status === "paid", JSON.stringify(p.json))
  const d = await dev("POST", `/vends/${v.json.vend_id}/dispensed`, {})
  assert(d.json.status === "dispensed", JSON.stringify(d.json))
  const after = (await dev("GET", "/catalog")).json.items.find((i) => i.variant_id === ctx.devItem.variant_id)
  assert(after.available === ctx.devItem.available - 1, `stock ${ctx.devItem.available} -> ${after?.available}`)
})
await check("vend dispense failure voids payment and restores stock", async () => {
  const before = (await dev("GET", "/catalog")).json.items.find((i) => i.variant_id === ctx.devItem.variant_id).available
  const v = await dev("POST", "/vends", { items: [{ variant_id: ctx.devItem.variant_id, quantity: 1 }] })
  await dev("POST", `/vends/${v.json.vend_id}/payment`, { payment_reference: `TERM-${rid()}` })
  const f = await dev("POST", `/vends/${v.json.vend_id}/failed`, { reason: "motor_jam" })
  assert(f.json.status === "refunded", JSON.stringify(f.json))
  const after = (await dev("GET", "/catalog")).json.items.find((i) => i.variant_id === ctx.devItem.variant_id).available
  assert(after === before, `stock ${before} -> ${after}`)
})
await check("device replay (reused nonce) rejected", async () => {
  const nonce = rid() + rid()
  const a = await dev("POST", "/telemetry", { temperature_c: 24 }, nonce)
  const b = await dev("POST", "/telemetry", { temperature_c: 24 }, nonce)
  assert(a.status === 200 && b.status === 409, `${a.status}/${b.status}`)
})
await check("AI can read device state but no actuation capability exists", async () => {
  const r = await agent(OP, "devices.list", "qa-shop")
  assert(r.json.ok && r.json.data[0].telemetry?.temperature_c === 24, "telemetry missing")
  const caps = (await http("GET", "/sedra/agent/capabilities", { token: OP })).json.capabilities.map((c) => c.name)
  assert(!caps.some((n) => /dispense|actuat|unlock|motor/i.test(n)), "actuation capability exposed")
})

console.log(`\n${results.length - failed}/${results.length} passed${skipped ? `, ${skipped} skipped (platform admin, local only)` : ""}`)
if (process.env.REPORT) fs.writeFileSync(process.env.REPORT, JSON.stringify({ base_url: BASE, at: new Date().toISOString(), passed: results.length - failed, failed, results }, null, 2))
process.exit(failed ? 1 : 0)
