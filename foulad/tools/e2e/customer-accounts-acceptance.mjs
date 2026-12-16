#!/usr/bin/env node
/**
 * Sedra customer accounts acceptance (test addresses and QA Shop only): passwordless email sign-in, one account across
 * stores, profile, Bahrain-format addresses, signed-in checkout saved to the account, My Account orders (store and
 * central views), payment and delivery status, cancellation requests (and the business's view of them), isolation between customers, wishlist,
 * marketing consent, cart recovery, sign-in methods (last one protected), guest-order claim with a proved email,
 * store sign-in handoff (PKCE), data export and account deletion.
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... node customer-accounts-acceptance.mjs
 * D15 (SEDRA_CUSTOMER_AUTH_V2=qa|1): when the server reports customer_auth_v2 for qa-shop, customer email codes and email+password
 * sign-in are closed and guest checkout is refused. The suite then asserts that, signs the shopper in with a Firebase test number
 * and checks out signed in, confirming the revalidated cart before paying. That needs
 *   QA_PHONE_NUMBER (e.g. +16505550102; fallback +16505550103) and QA_PHONE_CODE (its code from the Firebase console;
 *   keep it in the Keychain, never in the repository).
 * Optional second customer for the cross-customer isolation check: QA_PHONE_NUMBER_2 and QA_PHONE_CODE_2 (another test number).
 * Not needed when customer_auth_v2 is false (local runs): nothing changes there.
 */
import fs from "node:fs"
import { allowPermanentQaId, guardSecrets } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import crypto from "node:crypto"
import { QA_TEST_NUMBER_RECAPTCHA_PLACEHOLDER, checkoutSettingsMismatches, confirmCheckout, guestRefusalMismatch, qaCheckoutPolicy, qaPhoneFromEnv, signInQaCustomer } from "./lib/qa-customer.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures() // QA_* environment variables in production acceptance, else the SECRETS file (lib/env-fixtures.mjs)
{
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
  if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write against ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
  guardSecrets(S, { local: true }) // foulad-store is always refused (shared allowlist)
}
const PK = S.tenants["qa-shop"].publishable_key
const rid = () => crypto.randomBytes(6).toString("hex")
let failed = 0, total = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
async function check(name, fn) { total++; try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) } }
async function http(method, path, { token, pk, body, dev, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(dev ? { "x-sedra-dev-secret": process.env.DEV_AUTH_SECRET } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const j = await r.json().catch(() => null)
    if (r.status === 429 && i < 8) { await new Promise((res) => setTimeout(res, Math.min(65_000, (j?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json: j }
  }
}
async function emailSignIn(email) {
  const s = await http("POST", "/sedra/customer/auth/email/start", { body: { email }, dev: true })
  if (!s.json?.test_code) throw new Error(`no test code ${s.status} ${JSON.stringify(s.json).slice(0, 200)}`)
  const v = await http("POST", "/sedra/customer/auth/email/verify", { body: { email, code: s.json.test_code } })
  if (!v.json?.token) throw new Error(`verify ${v.status} ${JSON.stringify(v.json).slice(0, 200)}`)
  return v.json
}
// Whether the server applies D15 to qa-shop (no guest checkout, no customer email sign-in); false keeps every old path.
const D15 = (await qaCheckoutPolicy({ base: BASE, publishableKey: PK, regionId: S.tenants["qa-shop"].region_id })).customer_auth_v2
console.log(`customer_auth_v2 reported by the server: ${D15}`)
const hasSecondQaCustomer = !!(process.env.QA_PHONE_NUMBER_2 && process.env.QA_PHONE_CODE_2)
/** D15: confirms the revalidated cart (needed before a payment session and completion); headers for those two calls. */
const confirmHeaders = async (cartId, token) => (D15 ? (await confirmCheckout({ base: BASE, publishableKey: PK, cartId, token })).headers : undefined)
const me = (tok, path, opts = {}) => http(opts.method ?? "GET", `/sedra/customer${path}`, { token: tok, pk: opts.store ? PK : undefined, body: opts.body })
const ctx = {}
// Restock above what earlier runs' unpaid test orders already reserve, so "available" never reaches zero.
async function stockWithHeadroom(path, token, tenant, variantId, loc, base) {
  const rows = (await http("POST", `${path}/inventory.levels.list`, { token, body: { tenant, input: {} } })).json?.data ?? []
  const row = rows.find((r) => r.variant_id === variantId && r.location_id === loc)
  return (row?.reserved_quantity ?? 0) + base
}
// Self-healing fixture: top up the QA product this suite buys (QA operator credential, QA Shop only).
async function restock(variantId) {
  const OP = S.api_clients.operator.token
  const loc = (await http("POST", "/sedra/agent/invoke/inventory.stock_locations.list", { token: OP, body: { tenant: "qa-shop", input: {} } })).json?.data?.[0]?.id
  if (loc) await http("POST", "/sedra/agent/invoke/inventory.levels.set", { token: OP, body: { tenant: "qa-shop", input: { variant_id: variantId, location_id: loc, stocked_quantity: await stockWithHeadroom("/sedra/agent/invoke", OP, "qa-shop", variantId, loc, 50) }, idempotency_key: `restock-${rid()}` } })
}
async function anyVariant(tn) {
  const prods = (await http("GET", `/store/products?region_id=${tn.region_id}&limit=50`, { pk: PK })).json.products
  const v = prods.filter((p) => p.handle !== "qa-shop-gan-charger-65w")[0].variants[0]
  await restock(v.id)
  return v
}
console.log(`Customer accounts acceptance against ${BASE}`)

await check("providers and passwordless email: real addresses need an email provider; wrong codes are limited", async () => {
  if (D15) {
    // D15: in the QA context customer email codes and passwords are closed; mobile number with a code is the way in.
    const p = await http("GET", "/sedra/customer/auth/providers", { pk: PK })
    // Email is off for customers (reason not_offered_to_customers). Phone is a boolean: it reads true in qa mode and, with SEDRA_CUSTOMER_AUTH_V2=1,
    // only once production SMS is activated; the QA test-number sign-in below works either way, so its value is not asserted here.
    assert(p.status === 200 && p.json.customer_auth_v2 === true && p.json.email === false && typeof p.json.phone === "boolean" && p.json.methods?.email?.reason === "not_offered_to_customers", JSON.stringify(p.json).slice(0, 300))
    const email = `cust-${rid()}@example.com`
    const closed = await http("POST", "/sedra/customer/auth/email/start", { pk: PK, body: { email }, dev: true })
    assert(closed.status === 403 && closed.json.error.details.reason === "customer_sign_in_method_retired" && closed.json.test_code === undefined, `email start ${closed.status} ${JSON.stringify(closed.json).slice(0, 200)}`)
    const verifyClosed = await http("POST", "/sedra/customer/auth/email/verify", { pk: PK, body: { email, code: "123456" } })
    assert(verifyClosed.status === 403 && verifyClosed.json.error.details.reason === "customer_sign_in_method_retired", `email verify ${verifyClosed.status}`)
    const reg = await http("POST", "/auth/customer/emailpass/register", { pk: PK, body: { email, password: `Qa-${rid()}-pass` } })
    assert(reg.status === 403 && reg.json.code === "customer_sign_in_method_retired", `password registration ${reg.status} ${JSON.stringify(reg.json).slice(0, 200)}`)
    const login = await http("POST", "/auth/customer/emailpass", { pk: PK, body: { email, password: `Qa-${rid()}-pass` } })
    assert(login.status === 403 && login.json.code === "customer_sign_in_method_retired", `password sign-in ${login.status}`)
    // A wrong code is refused (the code is never printed); the right one signs in; a second sign-in is the same account.
    // Sign in first: a refusal here (missing variables, captcha, App Check) is reported by name, not as a bare status.
    // One code request (per-number limits apply to test numbers too): the wrong code is refused on the same verification, then the
    // right one signs in; a later sign-in (the cached session of this run) is the same account.
    const first = await signInQaCustomer({ base: BASE, publishableKey: PK, wrongCodeFirst: true })
    assert(first.wrongCode.status === 401 && first.wrongCode.reason === "invalid_code", `wrong code ${first.wrongCode.status} ${first.wrongCode.reason}`)
    const again = await signInQaCustomer({ base: BASE, publishableKey: PK })
    assert(first.customer_id === again.customer_id, "second sign-in made a duplicate account")
    ctx.A = { ...again }
    // Earlier runs leave the QA customer's saved addresses behind; start from none so the address check counts its own.
    const old = (await me(ctx.A.token, "/account/addresses")).json?.addresses ?? []
    for (const a of old) await me(ctx.A.token, `/account/addresses/${a.id}`, { method: "DELETE" })
    return
  }
  const p = await http("GET", "/sedra/customer/auth/providers")
  assert(p.status === 200 && "email" in p.json && "apple" in p.json && "google" in p.json, JSON.stringify(p.json))
  const email = `cust-${rid()}@example.com`
  const s = await http("POST", "/sedra/customer/auth/email/start", { body: { email }, dev: true })
  assert(/^\d{6}$/.test(s.json.test_code), "test code")
  const wrong = await http("POST", "/sedra/customer/auth/email/verify", { body: { email, code: s.json.test_code === "000000" ? "111111" : "000000" } })
  assert(wrong.status === 401 && wrong.json.error.details.reason === "invalid_code", `wrong code ${wrong.status}`)
  const ok = await http("POST", "/sedra/customer/auth/email/verify", { body: { email, code: s.json.test_code } })
  assert(ok.status === 200 && ok.json.token && ok.json.customer_id, JSON.stringify(ok.json).slice(0, 200))
  const reuse = await http("POST", "/sedra/customer/auth/email/verify", { body: { email, code: s.json.test_code } })
  assert(reuse.status === 401, "code reused")
  const again = await emailSignIn(email)
  assert(again.customer_id === ok.json.customer_id, "second sign-in made a duplicate account")
  ctx.A = { email, ...again }
})

await check("profile and Bahrain-format addresses (default, edit, delete)", async () => {
  const up = await me(ctx.A.token, "/account/profile", { method: "POST", body: { first_name: "Layla", last_name: "QA", phone: "+97333000000", preferred_language: "ar" } })
  assert(up.json.first_name === "Layla" && up.json.preferred_language === "ar" && up.json.sign_in_methods.length === 1, JSON.stringify(up.json).slice(0, 200))
  const a1 = await me(ctx.A.token, "/account/addresses", { method: "POST", body: { label: "Home", country_code: "bh", area: "Seef", block: "428", road: "2803", building: "1450", flat: "21", phone: "+97333000000", instructions: "Ring twice" } })
  assert(a1.json.address.is_default && a1.json.address.block === "428" && /Building 1450/.test(a1.json.address.address_1), JSON.stringify(a1.json).slice(0, 300))
  const a2 = await me(ctx.A.token, "/account/addresses", { method: "POST", body: { label: "Work", country_code: "bh", area: "Manama", building: "77", road: "383", block: "316", is_default: true } })
  const list = (await me(ctx.A.token, "/account/addresses")).json.addresses
  assert(list.length === 2 && list.filter((x) => x.is_default).length === 1 && list.find((x) => x.id === a2.json.address.id).is_default, "one default")
  const ed = await me(ctx.A.token, `/account/addresses/${a1.json.address.id}`, { method: "POST", body: { flat: "22" } })
  assert(ed.json.address.flat === "22" && ed.json.address.area === "Seef", "edit kept other fields")
  const del = await me(ctx.A.token, `/account/addresses/${a2.json.address.id}`, { method: "DELETE" })
  assert(del.status === 200, "delete")
  ctx.addr = a1.json.address
})

await check("signed-in checkout: the order is saved to the account, unpaid (cash on delivery), visible in My Account", async () => {
  const tn = (await http("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
  const cart = (await http("POST", "/store/carts", { token: ctx.A.token, pk: PK, body: { region_id: tn.region_id } })).json.cart
  assert(cart.customer_id === ctx.A.customer_id, "cart not attached to the customer")
  const v = await anyVariant(tn)
  await http("POST", `/store/carts/${cart.id}/line-items`, { token: ctx.A.token, pk: PK, body: { variant_id: v.id, quantity: 1 } })
  const addr = { first_name: "Layla", last_name: "QA", address_1: ctx.addr.address_1, address_2: "Flat 22", city: "Seef", country_code: "bh", phone: "+97333000000" }
  await http("POST", `/store/carts/${cart.id}`, { token: ctx.A.token, pk: PK, body: { shipping_address: addr, billing_address: addr } })
  const rem = await me(ctx.A.token, "/account/cart", { method: "POST", store: true, body: { cart_id: cart.id } })
  assert(rem.json.cart_id === cart.id, "cart remembered")
  const saved = await me(ctx.A.token, "/account/cart", { store: true })
  assert(saved.json.cart_id === cart.id, "cart recovered")
  const opt = (await http("GET", `/store/shipping-options?cart_id=${cart.id}`, { pk: PK })).json.shipping_options.find((o) => !/-pickup/.test(o.type?.code ?? "") && !o.data?.pickup)
  await http("POST", `/store/carts/${cart.id}/shipping-methods`, { token: ctx.A.token, pk: PK, body: { option_id: opt.id } })
  const pc = (await http("POST", "/store/payment-collections", { token: ctx.A.token, pk: PK, body: { cart_id: cart.id } })).json.payment_collection
  const ch = await confirmHeaders(cart.id, ctx.A.token)
  const ses = await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { token: ctx.A.token, pk: PK, headers: ch, body: { provider_id: "pp_offline_sedra", data: { method: "cash_on_delivery" } } })
  assert(ses.status === 200, `cash on delivery not offered ${ses.status} ${JSON.stringify(ses.json).slice(0, 200)}`)
  const done = await http("POST", `/store/carts/${cart.id}/complete`, { token: ctx.A.token, pk: PK, headers: ch })
  assert(done.json.type === "order", JSON.stringify(done.json).slice(0, 200))
  ctx.order = done.json.order
  const store = await me(ctx.A.token, "/account/orders", { store: true })
  assert(store.json.orders.some((o) => o.id === ctx.order.id && o.payment_state === "not_paid" && o.outstanding > 0 && o.delivery_status === "received"), JSON.stringify(store.json).slice(0, 300))
  const central = await me(ctx.A.token, "/account/orders")
  const row = central.json.orders.find((o) => o.id === ctx.order.id)
  assert(row && row.merchant?.handle === "qa-shop", "central view groups by merchant")
  const d = await me(ctx.A.token, `/account/orders/${ctx.order.id}`, { store: true })
  assert(d.json.payment_method?.method === "cash_on_delivery" && d.json.items.length === 1 && d.json.can_request_cancel, JSON.stringify(d.json).slice(0, 300))
  const after = await me(ctx.A.token, "/account/cart", { store: true })
  assert(after.json.cart_id === null, "completed cart still offered")
})

await check("cancellation request goes to the business; nothing is cancelled automatically; once only", async () => {
  const r = await me(ctx.A.token, `/account/orders/${ctx.order.id}/request`, { method: "POST", store: true, body: { kind: "cancel", reason: "Ordered by mistake" } })
  assert(r.status === 200 && r.json.request.status === "requested", JSON.stringify(r.json).slice(0, 200))
  const d = (await me(ctx.A.token, `/account/orders/${ctx.order.id}`)).json
  assert(d.requests.length === 1 && d.status !== "canceled" && d.can_request_cancel === false, "request recorded once")
  const twice = await me(ctx.A.token, `/account/orders/${ctx.order.id}/request`, { method: "POST", body: { kind: "cancel", reason: "again" } })
  assert(twice.status === 409, `second request ${twice.status}`)
  const ro = await me(ctx.A.token, `/account/orders/${ctx.order.id}/reorder`)
  assert(ro.json.items.length === 1, "reorder items")
})

await check("the business sees the request (assistant API, same capabilities as the app and MCP); notes stay internal; deciding is a proposal", async () => {
  const OP = S.api_clients.operator.token // manager on qa-shop (QA only)
  const inv = (cap, input, write = false) => http("POST", `/sedra/agent/invoke/${cap}`, { token: OP, body: { tenant: "qa-shop", input, ...(write ? { idempotency_key: `creq-${rid()}` } : {}) } })
  const list = await inv("orders.customer_requests.list", { order_id: ctx.order.id })
  const req = list.json?.data?.requests?.find((r) => r.kind === "cancel")
  assert(list.status === 200 && req && req.status === "requested" && req.assigned_to?.key === "sales" && req.reason === "Ordered by mistake", JSON.stringify(list.json).slice(0, 300))
  const og = await inv("orders.get", { id: ctx.order.id })
  assert(og.json?.data?.open_customer_requests === 1 && og.json.data.customer_requests?.[0]?.id === req.id, `orders.get summary ${JSON.stringify(og.json?.data?.customer_requests)}`)
  const note = `QA internal note ${rid()}`
  const up = await inv("orders.customer_requests.update", { order_id: ctx.order.id, request_id: req.id, status: "in_review", note }, true)
  assert(up.status === 200 && up.json.data.status === "in_review" && up.json.data.notes.some((n) => n.text === note), JSON.stringify(up.json).slice(0, 300))
  const dec = await inv("orders.customer_requests.decide", { order_id: ctx.order.id, request_id: req.id, decision: "accept", reason: "QA: proposal only" }, true)
  assert(dec.status === 202 && dec.json.status === "pending_approval", `decide by an assistant ${dec.status} ${JSON.stringify(dec.json).slice(0, 200)}`)
  const mine = await me(ctx.A.token, `/account/orders/${ctx.order.id}`, { store: true })
  const r = mine.json.requests.find((x) => x.id === req.id)
  assert(r && r.status === "in_review" && mine.json.status !== "canceled", JSON.stringify(mine.json.requests))
  assert(!JSON.stringify(mine.json).includes(note) && !JSON.stringify(mine.json).includes("api_client"), "shopper sees no internal note or staff ids")
  const store = await http("GET", `/store/orders/${ctx.order.id}`, { token: ctx.A.token, pk: PK })
  assert(store.status !== 200 || (!JSON.stringify(store.json).includes(note) && !store.json.order?.metadata?.sedra_customer_requests), "store order route leaks staff request data")
})

await check("cancellation is once-only under concurrency: 8 simultaneous requests on a fresh order -> exactly one accepted, the rest 409", async () => {
  const tn = (await http("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
  const cart = (await http("POST", "/store/carts", { token: ctx.A.token, pk: PK, body: { region_id: tn.region_id } })).json.cart
  const v = await anyVariant(tn)
  // Reservations from earlier runs can hold the fixed stock; give this test business product ample stock first.
  const OP = S.api_clients.operator.token
  const loc = (await http("POST", "/sedra/agent/invoke/inventory.stock_locations.list", { token: OP, body: { tenant: "qa-shop", input: {} } })).json?.data?.[0]?.id
  if (loc) await http("POST", "/sedra/agent/invoke/inventory.levels.set", { token: OP, body: { tenant: "qa-shop", input: { variant_id: v.id, location_id: loc, stocked_quantity: 100000 }, idempotency_key: `restock-${rid()}` } })
  const li = await http("POST", `/store/carts/${cart.id}/line-items`, { token: ctx.A.token, pk: PK, body: { variant_id: v.id, quantity: 1 } })
  assert(li.status === 200, `line item ${li.status} ${JSON.stringify(li.json).slice(0, 160)}`)
  const addr = { first_name: "Layla", last_name: "QA", address_1: ctx.addr.address_1, address_2: "Flat 22", city: "Seef", country_code: "bh", phone: "+97333000000" }
  await http("POST", `/store/carts/${cart.id}`, { token: ctx.A.token, pk: PK, body: { shipping_address: addr, billing_address: addr } })
  const opt = (await http("GET", `/store/shipping-options?cart_id=${cart.id}`, { pk: PK })).json.shipping_options?.[0]
  if (opt) await http("POST", `/store/carts/${cart.id}/shipping-methods`, { token: ctx.A.token, pk: PK, body: { option_id: opt.id } })
  const pc = (await http("POST", "/store/payment-collections", { token: ctx.A.token, pk: PK, body: { cart_id: cart.id } })).json.payment_collection
  const ch = await confirmHeaders(cart.id, ctx.A.token)
  await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { token: ctx.A.token, pk: PK, headers: ch, body: { provider_id: "pp_offline_sedra", data: { method: "cash_on_delivery" } } })
  const done = await http("POST", `/store/carts/${cart.id}/complete`, { token: ctx.A.token, pk: PK, headers: ch })
  const orderId = done.json?.order?.id
  assert(orderId, `order ${JSON.stringify(done.json).slice(0, 200)}`)
  const N = 8
  const rs = await Promise.all(Array.from({ length: N }, (_, i) => me(ctx.A.token, `/account/orders/${orderId}/request`, { method: "POST", store: true, body: { kind: "cancel", reason: `concurrent ${i}` } })))
  const ok = rs.filter((r) => r.status === 200).length, conflict = rs.filter((r) => r.status === 409).length
  assert(ok === 1 && conflict === N - 1, `accepted ${ok}, refused ${conflict}, statuses ${rs.map((r) => r.status).join(",")}`)
  const d = (await me(ctx.A.token, `/account/orders/${orderId}`)).json
  assert(d.requests.filter((r) => r.kind === "cancel").length === 1, `stored cancel requests ${d.requests.length}`)
  const again = await me(ctx.A.token, `/account/orders/${orderId}/request`, { method: "POST", body: { kind: "cancel", reason: "later" } })
  assert(again.status === 409, `sequential repeat ${again.status}`)
})

await check("isolation: another customer cannot see or act on this order; no store-wide data", async () => {
  if (D15) {
    // D15: a second customer needs a second Firebase test number (QA_PHONE_NUMBER_2 / QA_PHONE_CODE_2). Without it the suite still
    // asserts what an unauthenticated caller cannot do and says plainly that the cross-customer part did not run.
    if (hasSecondQaCustomer) ctx.B = await signInQaCustomer({ base: BASE, publishableKey: PK, slot: 2 })
    else {
      console.log("  NOTE isolation: QA_PHONE_NUMBER_2 / QA_PHONE_CODE_2 not set, so another SIGNED-IN customer was not exercised (anonymous only)")
      const g0 = await http("GET", `/sedra/customer/account/orders/${ctx.order.id}`)
      assert(g0.status === 401, `anonymous read of an order ${g0.status}`)
      const r0 = await http("POST", `/sedra/customer/account/orders/${ctx.order.id}/request`, { body: { kind: "cancel", reason: "x x x" } })
      assert(r0.status === 401, `anonymous cancel request ${r0.status}`)
      return
    }
  } else {
    ctx.B = { email: `cust-b-${rid()}@example.com` }
    Object.assign(ctx.B, await emailSignIn(ctx.B.email))
  }
  const g = await me(ctx.B.token, `/account/orders/${ctx.order.id}`)
  assert(g.status === 404, `other customer read the order ${g.status}`)
  const req = await me(ctx.B.token, `/account/orders/${ctx.order.id}/request`, { method: "POST", body: { kind: "cancel", reason: "x x x" } })
  assert(req.status === 404, `other customer requested cancel ${req.status}`)
  const anon = await http("GET", "/sedra/customer/account/orders")
  assert(anon.status === 401, `anonymous ${anon.status}`)
})

await check("wishlist per store, marketing consent by the customer, sign-in methods (last one protected)", async () => {
  const tn = (await http("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
  const p = (await http("GET", `/store/products?region_id=${tn.region_id}&limit=1`, { pk: PK })).json.products[0]
  const add = await me(ctx.A.token, "/account/wishlist", { method: "POST", store: true, body: { product_id: p.id } })
  assert(add.status === 200, `wishlist add ${add.status}`)
  const noStore = await me(ctx.A.token, "/account/wishlist", { method: "POST", body: { product_id: p.id } })
  assert(noStore.status === 400, "wishlist without a store")
  const w = await me(ctx.A.token, "/account/wishlist")
  assert(w.json.items.some((x) => x.product_id === p.id && x.merchant?.handle === "qa-shop"), "wishlist merchant")
  await me(ctx.A.token, `/account/wishlist/${p.id}`, { method: "DELETE" })
  assert(!(await me(ctx.A.token, "/account/wishlist")).json.items.length, "removed")
  const pref = (await me(ctx.A.token, "/account/preferences")).json
  const qa = pref.businesses.find((b) => b.handle === "qa-shop")
  assert(qa, "relationship with qa-shop after ordering")
  allowPermanentQaId("qa-shop", qa.tenant_id) // the write below names qa-shop by the id Core reported for it
  const c = await me(ctx.A.token, "/account/preferences", { method: "POST", body: { tenant_id: qa.tenant_id, marketing_consent: true } })
  assert(c.json.businesses.find((b) => b.handle === "qa-shop").marketing_consent === true, "consent")
  const m = (await me(ctx.A.token, "/account/sign-in-methods")).json.methods
  const last = await me(ctx.A.token, `/account/sign-in-methods/${m[0].id}`, { method: "DELETE" })
  assert(last.status === 409 && last.json.error.details.reason === "last_method", `last method ${last.status}`)
})

// Guest checkout is prohibited platform-wide (owner 2026-12-04): a read-only look at what qa-shop publishes (no cart, no write).
if (D15) {
  await check("guest checkout prohibited: qa-shop's public checkout settings report guest_checkout false and policy sign_in_required", async () => {
    const t = await http("GET", "/store/sedra/tenant", { pk: PK })
    assert(t.status === 200, `tenant ${t.status}`)
    const bad = checkoutSettingsMismatches(t.json.tenant?.checkout)
    assert(bad.length === 0, bad.join("; "))
  })
}

await check("guest orders are claimed only after the email is proved", async () => {
  const email = `guest-${rid()}@example.com`
  const tn = (await http("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
  const cart = (await http("POST", "/store/carts", { pk: PK, body: { region_id: tn.region_id, email } })).json.cart
  const v = await anyVariant(tn)
  await http("POST", `/store/carts/${cart.id}/line-items`, { pk: PK, body: { variant_id: v.id, quantity: 1 } })
  const addr = { first_name: "Guest", last_name: "QA", address_1: "Road 1", city: "Manama", country_code: "bh", phone: "+97300000000" }
  await http("POST", `/store/carts/${cart.id}`, { pk: PK, body: { shipping_address: addr, billing_address: addr } })
  const opt = (await http("GET", `/store/shipping-options?cart_id=${cart.id}`, { pk: PK })).json.shipping_options.find((o) => !/-pickup/.test(o.type?.code ?? ""))
  await http("POST", `/store/carts/${cart.id}/shipping-methods`, { pk: PK, body: { option_id: opt.id } })
  const pc = (await http("POST", "/store/payment-collections", { pk: PK, body: { cart_id: cart.id } })).json.payment_collection
  if (D15) {
    // D15: no guest orders exist on a test business, so there is nothing to claim: a guest can neither start a payment session nor
    // complete the cart. (Claiming by a proved email has no equivalent here: email cannot be proved for customers.)
    const gs = await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { pk: PK, body: { provider_id: "pp_offline_sedra", data: { method: "cash_on_delivery" } } })
    assert(!guestRefusalMismatch(gs) && gs.json?.code === "sign_in_required", `D15: guest payment session refused? ${guestRefusalMismatch(gs)}`)
    const gc = await http("POST", `/store/carts/${cart.id}/complete`, { pk: PK })
    assert(!guestRefusalMismatch(gc) && gc.json?.code === "sign_in_required", `D15: guest completion refused? ${guestRefusalMismatch(gc)}`)
    // The refused guest cart did not turn into an order: it is still open.
    const still = await http("GET", `/store/carts/${cart.id}?fields=id,completed_at`, { pk: PK })
    assert(still.status === 200 && !still.json.cart?.completed_at, `D15: refused guest cart was completed ${still.status}`)
    return
  }
  await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { pk: PK, body: { provider_id: "pp_offline_sedra", data: { method: "cash_on_delivery" } } })
  const done = await http("POST", `/store/carts/${cart.id}/complete`, { pk: PK })
  assert(done.json.type === "order", JSON.stringify(done.json).slice(0, 200))
  const other = await me(ctx.B.token, "/account/claim-orders", { method: "POST" })
  assert(!(await me(ctx.B.token, "/account/orders")).json.orders.some((o) => o.id === done.json.order.id), "claimed with a different email")
  const owner = await emailSignIn(email)
  const cl = await me(owner.token, "/account/claim-orders", { method: "POST" })
  assert(cl.json.claimed >= 1, JSON.stringify(cl.json))
  assert((await me(owner.token, "/account/orders")).json.orders.some((o) => o.id === done.json.order.id), "claimed order not in history")
  void other
})

await check("store sign-in handoff: one-time PKCE code bound to the store, from the central account", async () => {
  const tn = (await http("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
  const addr = tn.website_url ? new URL(tn.website_url).pathname.split("/")[1] : null
  const host = addr ? `sedra.one/${addr}` : "localhost"
  const verifier = crypto.randomBytes(32).toString("base64url")
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url")
  const h = await me(ctx.A.token, "/auth/handoff", { method: "POST", body: { host, code_challenge: challenge } })
  assert(h.status === 200 && /^sdr_ho_/.test(h.json.code), `${h.status} ${JSON.stringify(h.json).slice(0, 200)}`)
  const bad = await http("POST", "/store/sedra/auth/handoff/exchange", { pk: PK, body: { code: h.json.code, code_verifier: "x".repeat(43), host } })
  assert(bad.status === 401, `wrong verifier ${bad.status}`)
  const h2 = await me(ctx.A.token, "/auth/handoff", { method: "POST", body: { host, code_challenge: challenge } })
  const ex = await http("POST", "/store/sedra/auth/handoff/exchange", { pk: PK, body: { code: h2.json.code, code_verifier: verifier, host } })
  assert(ex.status === 200 && ex.json.customer_id === ctx.A.customer_id, `exchange ${ex.status}`)
  const used = await http("POST", "/store/sedra/auth/handoff/exchange", { pk: PK, body: { code: h2.json.code, code_verifier: verifier, host } })
  assert(used.status === 401, "handoff code reused")
})

await check("data export and account deletion (orders stay with the store; signing in again starts a new account)", async () => {
  // D15 without a second QA customer: the (only) QA customer is exported and deleted last; signing in again starts a new account.
  const target = ctx.B ?? ctx.A
  const exp = await me(target.token, "/account/export")
  assert(exp.status === 200 && exp.json.format_version === 1, "export")
  const no = await me(target.token, "/account/delete", { method: "POST", body: { confirm: "no" } })
  assert(no.status === 400, "delete without confirmation")
  const del = await me(target.token, "/account/delete", { method: "POST", body: { confirm: "DELETE" } })
  assert(del.status === 200, `delete ${del.status} ${JSON.stringify(del.json).slice(0, 200)}`)
  const fresh = D15 ? await signInQaCustomer({ base: BASE, publishableKey: PK, slot: ctx.B ? 2 : 1, fresh: true }) : await emailSignIn(ctx.B.email)
  assert(fresh.customer_id !== target.customer_id, "deleted account came back")
})

console.log(`${total - failed}/${total} passed`)
process.exit(failed ? 1 : 0)
