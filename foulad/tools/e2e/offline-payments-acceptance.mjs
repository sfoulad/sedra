#!/usr/bin/env node
/**
 * Offline payments acceptance (QA Shop only): merchant settings, checkout offering, unpaid placement, full and partial
 * recording, duplicates, per-member permissions, receipts, confirmation, reversal, refund records, manual orders and
 * reports. Business-level only, so it runs locally and on production.
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... node offline-payments-acceptance.mjs
 * D15 (SEDRA_CUSTOMER_AUTH_V2=qa|1): when the server reports customer_auth_v2 for qa-shop's carts, guest checkout is refused, so the
 * shopper is a signed-in QA customer (Firebase test number) who confirms the revalidated cart before paying, and a guest payment
 * session and completion are asserted to be refused with sign_in_required. That needs
 *   QA_PHONE_NUMBER (e.g. +16505550102; fallback +16505550103) and QA_PHONE_CODE (its code from the Firebase console;
 *   keep it in the Keychain, never in the repository). Not needed when customer_auth_v2 is false (local runs).
 */
import fs from "node:fs"
import { approvalCleanup } from "./lib/approval-cleanup.mjs"
import { guardSecrets } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import crypto from "node:crypto"
import { confirmCheckout, qaCheckoutPolicy, signInQaCustomer } from "./lib/qa-customer.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures() // QA_* environment variables in production acceptance, else the SECRETS file (lib/env-fixtures.mjs)
{
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
  if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write against ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
  guardSecrets(S, { local: true }) // foulad-store is always refused (shared allowlist)
}
const T = "qa-shop"
const PK = S.tenants[T].publishable_key
const DEV = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const rid = () => crypto.randomBytes(6).toString("hex")
let failed = 0, total = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
async function check(name, fn) {
  total++
  try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) }
}
async function http(method, path, { token, pk, body, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const text = await r.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    if (r.status === 429 && i < 8) { await new Promise((res) => setTimeout(res, Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json, text, headers: r.headers }
  }
}
async function signIn(email) {
  for (let i = 0; i < 8; i++) {
    const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: DEV, email, device_name: "offline-payments" } })
    if (r.json?.access_token) return r.json.access_token
    if (r.json?.error?.code !== "rate_limited") throw new Error(`sign-in ${email}: ${JSON.stringify(r.json)}`)
    await new Promise((res) => setTimeout(res, 10_000))
  }
  throw new Error("sign-in stayed rate limited")
}
const inv = (token, cap, input = {}, write = true, tenant = T) => http("POST", `/sedra/app/invoke/${cap}`, { token, body: { tenant, input, ...(write ? { idempotency_key: `off-${rid()}` } : {}) } })

// Restock above what earlier runs' unpaid test orders already reserve, so "available" never reaches zero.
async function stockWithHeadroom(path, token, tenant, variantId, loc, base) {
  const rows = (await http("POST", `${path}/inventory.levels.list`, { token, body: { tenant, input: {} } })).json?.data ?? []
  const row = rows.find((r) => r.variant_id === variantId && r.location_id === loc)
  return (row?.reserved_quantity ?? 0) + base
}
async function restock(token, variantId) {
  const loc = (await http("POST", "/sedra/app/invoke/inventory.stock_locations.list", { token, body: { tenant: T, input: {} } })).json?.data?.[0]?.id
  if (loc) await http("POST", "/sedra/app/invoke/inventory.levels.set", { token, body: { tenant: T, input: { variant_id: variantId, location_id: loc, stocked_quantity: await stockWithHeadroom("/sedra/app/invoke", token, T, variantId, loc, 50) }, idempotency_key: `restock-${rid()}` } })
}
const NOT_SHARED = (p) => p.handle !== "qa-shop-gan-charger-65w" // the acceptance suite's fixture product

console.log(`Offline payments acceptance against ${BASE}`)
const owner = await signIn(SUPER)
const approvals_ = approvalCleanup({ base: BASE, token: owner, suite: "offline-payments-acceptance" })
await approvals_.snapshot()
async function member(role) {
  const email = `off-${role}-${rid()}@example.com`
  const r = await inv(owner, "team.invitations.create", { role, email })
  if (!r.json?.ok) throw new Error(`invite ${role}: ${JSON.stringify(r.json)}`)
  const tok = await signIn(email)
  const list = await inv(owner, "team.members.list", {}, false)
  return { tok, email, member_id: list.json.data.find((m) => m.email === email).member_id }
}
const manager = await member("manager")
const operator = await member("operator")
const viewer = await member("viewer")

const IBAN = "BH67BMAG00001299123456"
await check("settings: owners only; bank transfer needs valid bank details; cash in store is never offered online", async () => {
  const byManager = await inv(manager.tok, "payments.offline_methods.set", { methods: { cash_on_delivery: { enabled: true } } })
  assert(byManager.status === 403, `manager changed methods ${byManager.status}`)
  const noBank = await inv(owner, "payments.offline_methods.set", { methods: { bank_transfer: { enabled: true, bank: null } } })
  assert(noBank.json.error?.details?.reason === "bank_details_required", JSON.stringify(noBank.json).slice(0, 200))
  const badIban = await inv(owner, "payments.offline_methods.set", { methods: { bank_transfer: { enabled: true, bank: { bank_name: "QA Bank", account_name: "QA Shop WLL", iban: "BH00 NOT AN IBAN" } } } })
  assert(badIban.json.error?.details?.reason === "invalid_iban", JSON.stringify(badIban.json).slice(0, 200))
  const store = await inv(owner, "payments.offline_methods.set", { methods: { cash_in_store: { enabled: true, offer_at_checkout: true } } })
  assert(!store.json.ok, "cash in store offered online")
  const ok = await http("POST", `/sedra/app/businesses/${T}/payments/offline-methods`, { token: owner, body: { methods: {
    cash_on_delivery: { enabled: true, instructions_en: "Please have the exact amount ready.", instructions_ar: "يرجى تجهيز المبلغ" },
    cash_at_pickup: { enabled: true }, card_terminal: { enabled: true }, cash_in_store: { enabled: true },
    bank_transfer: { enabled: true, bank: { bank_name: "QA Bank", account_name: "QA Shop WLL", iban: "bh67 bmag 0000 1299 1234 56", reference_instructions_en: "Use your order number as the reference:" } },
  } } })
  assert(ok.status === 200 && ok.json.methods.find((m) => m.method === "bank_transfer").bank.iban === IBAN, `${ok.status} ${JSON.stringify(ok.json).slice(0, 300)}`)
  const read = await http("GET", `/sedra/app/businesses/${T}/payments/offline-methods`, { token: viewer.tok })
  assert(read.status === 200 && read.json.methods.length === 5, `viewer read ${read.status}`)
})

await check("checkout offers only enabled online methods, with instructions and bank details", async () => {
  const r = await http("GET", "/store/sedra/payment-providers", { pk: PK })
  const ids = r.json.offline_methods.map((m) => m.method).sort()
  assert(JSON.stringify(ids) === JSON.stringify(["bank_transfer", "cash_at_pickup", "cash_on_delivery"]), ids.join(","))
  const bank = r.json.offline_methods.find((m) => m.method === "bank_transfer")
  assert(bank.bank.iban === IBAN && bank.provider_id === "pp_offline_sedra", "bank details")
  assert(r.json.offline_methods.find((m) => m.method === "cash_on_delivery").applies_to === "delivery", "applies_to")
  assert(Array.isArray(r.json.payment_providers), "payment_providers kept")
})

// D15 (SEDRA_CUSTOMER_AUTH_V2=qa|1): qa-shop refuses guest checkout, so the shopper is a signed-in QA customer (Firebase test
// number) and confirms the revalidated cart before paying. With customer_auth_v2 false (local runs) nothing changes: guest cart.
let D15 = null
async function shopper() {
  if (D15 === null) {
    const tn = (await http("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
    const v2 = (await qaCheckoutPolicy({ base: BASE, publishableKey: PK, regionId: tn.region_id })).customer_auth_v2
    console.log(`customer_auth_v2 reported by the server: ${v2}`)
    // Remembered only once complete: a failed sign-in is reported by every check that needs the shopper, never half-applied.
    D15 = { v2, token: v2 ? (await signInQaCustomer({ base: BASE, publishableKey: PK })).token : undefined }
  }
  return D15
}
async function cartReady(kind = "delivery") {
  const sh = await shopper()
  const ST = sh.token
  const tn = (await http("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
  const cart = (await http("POST", "/store/carts", { token: ST, pk: PK, body: { region_id: tn.region_id, email: `buyer-${rid()}@example.com` } })).json.cart
  const prods = (await http("GET", `/store/products?region_id=${tn.region_id}&limit=50&fields=*variants.calculated_price,variants.inventory_quantity,variants.manage_inventory`, { pk: PK })).json.products
  const v = prods.filter(NOT_SHARED).flatMap((p) => p.variants).find((x) => !x.manage_inventory || x.inventory_quantity > 2) ?? prods.filter(NOT_SHARED)[0].variants[0]
  await restock(owner, v.id)
  await http("POST", `/store/carts/${cart.id}/line-items`, { token: ST, pk: PK, body: { variant_id: v.id, quantity: 2 } })
  const addr = { first_name: "QA", last_name: "Buyer", address_1: "Road 1", city: "Manama", country_code: "bh", phone: "+97300000000" }
  await http("POST", `/store/carts/${cart.id}`, { token: ST, pk: PK, body: { shipping_address: addr, billing_address: addr } })
  const opts = (await http("GET", `/store/shipping-options?cart_id=${cart.id}`, { pk: PK })).json.shipping_options
  const opt = opts.find((o) => (kind === "pickup") === !!(o.data?.pickup || /-pickup(-|$)/.test(o.type?.code ?? "")))
  assert(opt, `no ${kind} option`)
  await http("POST", `/store/carts/${cart.id}/shipping-methods`, { token: ST, pk: PK, body: { option_id: opt.id } })
  const pc = (await http("POST", "/store/payment-collections", { token: ST, pk: PK, body: { cart_id: cart.id } })).json.payment_collection
  // D15: confirm the revalidated cart; the token goes on the payment session and on completion (undefined headers for guests).
  const headers = sh.v2 ? (await confirmCheckout({ base: BASE, publishableKey: PK, cartId: cart.id, token: ST })).headers : undefined
  return { cart, pc, headers, token: ST, v2: sh.v2 }
}

const ctx = {}
await check("cash at pickup is refused with a delivery option (checked on the server)", async () => {
  const { pc, headers, token } = await cartReady("delivery")
  const s = await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { token, pk: PK, headers, body: { provider_id: "pp_offline_sedra", data: { method: "cash_at_pickup" } } })
  assert(s.status >= 400 && s.json?.code !== "sign_in_required" && s.json?.error?.details?.reason !== "confirmation_required", `accepted, or refused for the wrong reason ${s.status} ${JSON.stringify(s.json).slice(0, 200)}`)
  const off = await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { token, pk: PK, headers, body: { provider_id: "pp_offline_sedra", data: { method: "cash_in_store" } } })
  assert(off.status >= 400, `cash in store accepted online ${off.status}`)
})

await check("cash on delivery: order placed NOT PAID; awaiting offline payment on the dashboard", async () => {
  const { cart, pc, headers, token, v2 } = await cartReady("delivery")
  if (v2) {
    // D15: no guest checkout on a test business. A guest cannot start a payment session or complete the cart.
    const gs = await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { pk: PK, body: { provider_id: "pp_offline_sedra", data: { method: "cash_on_delivery" } } })
    assert(gs.status === 401 && gs.json?.code === "sign_in_required" && gs.json?.error?.details?.reason === "sign_in_required", `D15: guest payment session ${gs.status} ${JSON.stringify(gs.json).slice(0, 200)}`)
    const gc = await http("POST", `/store/carts/${cart.id}/complete`, { pk: PK })
    assert(gc.status === 401 && gc.json?.code === "sign_in_required", `D15: guest completion ${gc.status} ${JSON.stringify(gc.json).slice(0, 200)}`)
  }
  const s = await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { token, pk: PK, headers, body: { provider_id: "pp_offline_sedra", data: { method: "cash_on_delivery" } } })
  assert(s.status === 200, `session ${s.status} ${JSON.stringify(s.json).slice(0, 200)}`)
  const done = await http("POST", `/store/carts/${cart.id}/complete`, { token, pk: PK, headers })
  assert(done.json.type === "order", JSON.stringify(done.json).slice(0, 300))
  ctx.order = done.json.order
  const o = (await inv(viewer.tok, "orders.get", { id: ctx.order.id }, false)).json.data
  assert(o.payment_summary.payment_state === "not_paid" && o.payment_summary.paid === 0 && Math.abs(o.payment_summary.outstanding - o.total) < 0.0005, JSON.stringify(o.payment_summary))
  assert(o.payment_summary.awaiting_offline_method === "cash_on_delivery", "awaiting method")
  const p = o.payments.find((x) => x.provider_id === "pp_offline_sedra")
  assert(p.source === "offline" && p.verification === "manually_recorded" && p.status === "awaiting_payment" && p.method === "cash_on_delivery", JSON.stringify(p))
  assert(o.history.some((h) => h.type === "offline_payment_selected") && !o.history.some((h) => h.type === "payment_captured"), "history")
  ctx.total = o.total
  const d = await http("GET", `/sedra/app/businesses/${T}/dashboard?environment=sandbox`, { token: owner })
  const att = d.json.attention.find((a) => a.kind === "awaiting_offline_payment")
  assert(att && att.target.ids.includes(ctx.order.id), JSON.stringify(d.json.attention).slice(0, 300))
})

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
await check("partial payment by a manager; more than the outstanding is refused; duplicates are refused", async () => {
  const half = Math.round((ctx.total / 2) * 1000) / 1000
  const r = await inv(manager.tok, "payments.record", { order_id: ctx.order.id, amount: half, method: "cash_on_delivery", note: "Driver collected half" })
  assert(r.json.ok && r.json.data.balance.payment_state === "partially_paid" && r.json.data.record.verification === "manually_recorded", JSON.stringify(r.json).slice(0, 300))
  ctx.first = r.json.data.record
  assert(ctx.first.recorded_by.id && ctx.first.currency_code && ctx.first.received_at, "record fields")
  const over = await inv(manager.tok, "payments.record", { order_id: ctx.order.id, amount: ctx.total, method: "cash_on_delivery" })
  assert(over.json.error?.details?.reason === "exceeds_outstanding", JSON.stringify(over.json).slice(0, 200))
  const dup = await inv(manager.tok, "payments.record", { order_id: ctx.order.id, amount: half, method: "cash_on_delivery" })
  assert(dup.json.error?.details?.reason === "possible_duplicate", JSON.stringify(dup.json).slice(0, 200))
  const decimals = await inv(manager.tok, "payments.record", { order_id: ctx.order.id, amount: 0.0001, method: "cash_on_delivery" })
  assert(!decimals.json.ok, "4 decimals accepted")
  const future = await inv(manager.tok, "payments.record", { order_id: ctx.order.id, amount: 0.001, method: "cash_on_delivery", received_at: new Date(Date.now() + 864e5).toISOString() })
  assert(future.json.error?.details?.reason === "received_at_in_future", "future date accepted")
})

await check("permissions: operators cannot record until the owner grants it; revoking removes it again", async () => {
  const denied = await inv(operator.tok, "payments.record", { order_id: ctx.order.id, amount: 0.001, method: "bank_transfer" })
  assert(denied.status === 403 && denied.json.error.details.permission === "payments.record", `${denied.status} ${JSON.stringify(denied.json).slice(0, 200)}`)
  const byManager = await inv(manager.tok, "team.permissions.set", { member_id: operator.member_id, permission: "payments.record", allowed: true })
  assert(byManager.status === 403, "manager granted a permission")
  const g = await inv(owner, "team.permissions.set", { member_id: operator.member_id, permission: "payments.record", allowed: true })
  assert(g.json.ok && g.json.data.permissions["payments.record"].allowed === true, JSON.stringify(g.json).slice(0, 200))
  const rest = Math.round((ctx.total - ctx.first.amount) * 1000) / 1000
  ctx.ref = `TRX-${rid()}`
  const r = await inv(operator.tok, "payments.record", { order_id: ctx.order.id, amount: rest, method: "bank_transfer", reference: ctx.ref, received_at: new Date(Date.now() - 3600e3).toISOString(), attachment: { data_base64: PNG, filename: "slip.png" } })
  assert(r.json.ok && r.json.data.balance.payment_state === "paid" && r.json.data.balance.outstanding === 0 && r.json.data.record.has_attachment, JSON.stringify(r.json).slice(0, 300))
  ctx.second = r.json.data.record
  const list = (await inv(owner, "team.permissions.list", {}, false)).json.data
  assert(list.members.find((m) => m.member_id === operator.member_id).permissions["payments.record"].source === "granted_or_revoked", "listed as granted")
  const rv = await inv(owner, "team.permissions.set", { member_id: operator.member_id, permission: "payments.record", allowed: false })
  assert(rv.json.ok, "revoke")
  const again = await inv(operator.tok, "payments.record", { order_id: ctx.order.id, amount: 0.001, method: "bank_transfer" })
  assert(again.status === 403, "still allowed after revoke")
  const mgr = await inv(owner, "team.permissions.set", { member_id: manager.member_id, permission: "payments.reverse", allowed: null })
  assert(mgr.json.ok && mgr.json.data.permissions["payments.reverse"].allowed === false, "manager default for reverse")
})

await check("same transfer reference cannot be recorded twice; receipts are private", async () => {
  const dup = await inv(manager.tok, "payments.record", { order_id: ctx.order.id, amount: 0.001, method: "bank_transfer", reference: ctx.ref })
  assert(dup.status === 409, `dup ref ${dup.status}`)
  const a = await fetch(`${BASE}/sedra/app/businesses/${T}/payments/records/${ctx.second.id}/attachment`, { headers: { authorization: `Bearer ${manager.tok}` } })
  assert(a.status === 200 && a.headers.get("content-type") === "image/png" && /no-store/.test(a.headers.get("cache-control")), `attachment ${a.status}`)
  const v = await fetch(`${BASE}/sedra/app/businesses/${T}/payments/records/${ctx.second.id}/attachment`, { headers: { authorization: `Bearer ${viewer.tok}` } })
  assert(v.status === 403, `viewer read a receipt ${v.status}`)
  const bad = await inv(manager.tok, "payments.records.attach", { record_id: ctx.first.id, attachment: { data_base64: Buffer.from("<script>alert(1)</script>").toString("base64") } })
  assert(bad.json.error?.details?.reason === "attachment_type", "non-image accepted")
})

await check("confirmation, then reversal by the owner keeps the original; refund records give money back", async () => {
  const c = await inv(manager.tok, "payments.confirm", { record_id: ctx.second.id })
  assert(c.json.ok && c.json.data.record.confirmed?.by, JSON.stringify(c.json).slice(0, 200))
  const byMgr = await inv(manager.tok, "payments.reverse", { record_id: ctx.first.id, reason: "Recorded twice" })
  assert(byMgr.status === 403, `manager reversed ${byMgr.status}`)
  const r = await inv(owner, "payments.reverse", { record_id: ctx.first.id, reason: "Driver did not collect it" })
  assert(r.json.ok && r.json.data.original.reversed?.reason === "Driver did not collect it" && r.json.data.reversal.reverses_id === ctx.first.id, JSON.stringify(r.json).slice(0, 300))
  assert(r.json.data.balance.payment_state === "partially_paid" && Math.abs(r.json.data.balance.outstanding - ctx.first.amount) < 0.0005, JSON.stringify(r.json.data.balance))
  const twice = await inv(owner, "payments.reverse", { record_id: ctx.first.id, reason: "again" })
  assert(twice.json.error?.details?.reason === "already_reversed", "reversed twice")
  const pay = await inv(manager.tok, "payments.record", { order_id: ctx.order.id, amount: ctx.first.amount, method: "cash_on_delivery", allow_duplicate: true })
  assert(pay.json.ok && pay.json.data.balance.payment_state === "paid", "paid again")
  const rf = await inv(manager.tok, "payments.refund_record", { order_id: ctx.order.id, amount: 0.5, method: "cash_on_delivery", note: "Damaged packaging, part refund in cash" })
  assert(rf.json.ok && rf.json.data.balance.refunded === 0.5 && rf.json.data.record.kind === "refund", JSON.stringify(rf.json).slice(0, 300))
  const tooMuch = await inv(manager.tok, "payments.refund_record", { order_id: ctx.order.id, amount: ctx.total * 3, method: "cash_on_delivery", note: "Too much" })
  assert(tooMuch.json.error?.details?.reason === "exceeds_refundable", "refund over the money received")
  const o = (await inv(viewer.tok, "orders.get", { id: ctx.order.id }, false)).json.data
  const kinds = o.payment_records.map((x) => x.kind)
  assert(kinds.filter((k) => k === "payment").length === 3 && kinds.includes("reversal") && kinds.includes("refund"), kinds.join(","))
  assert(o.history.filter((h) => h.type === "payment_recorded").length === 3 && o.history.some((h) => h.type === "payment_record_reversed" && h.actor), "history entries")
})

await check("reports: method classified, reversal excluded from paid and refunds; merchant money, not Sedra revenue", async () => {
  const from = new Date(Date.now() - 3600e3).toISOString()
  const tx = await http("GET", `/sedra/app/businesses/${T}/reports/transactions?environment=sandbox&from=${encodeURIComponent(from)}&limit=200`, { token: owner })
  const row = (tx.json.transactions ?? tx.json.rows ?? []).find((x) => x.id === ctx.order.id)
  assert(row, `order not in transactions ${tx.status} ${JSON.stringify(tx.json).slice(0, 200)}`)
  assert(row.payment_method === "cash_on_delivery" && Math.abs(Number(row.paid) - ctx.total) < 0.0005 && Math.abs(Number(row.refunds) - 0.5) < 0.0005, JSON.stringify(row))
  const rep = await http("GET", `/sedra/app/businesses/${T}/reports/sales?environment=sandbox&from=${encodeURIComponent(from)}`, { token: owner })
  assert(rep.json.is_sedra_revenue === false && rep.json.breakdowns.by_payment_method.some((g) => g.key === "cash_on_delivery"), JSON.stringify(rep.json.breakdowns?.by_payment_method ?? rep.json).slice(0, 300))
})

await check("manual order: cash in store recorded without a checkout; AI credentials can never record money", async () => {
  const prods = (await inv(owner, "catalog.products.search", { limit: 20 }, false)).json.data.products
  const v = prods.filter(NOT_SHARED).flatMap((p) => p.variants).find((x) => x.stock === null || x.stock > 1) ?? prods.filter(NOT_SHARED)[0].variants[0]
  await restock(owner, v.id)
  const mo = await inv(owner, "orders.create", { items: [{ variant_id: v.id, quantity: 1 }], guest: { email: `walkin-${rid()}@example.com` } })
  assert(mo.json.ok, JSON.stringify(mo.json).slice(0, 300))
  const g = (await inv(owner, "orders.get", { id: mo.json.data.order_id }, false)).json.data
  const r = await inv(manager.tok, "payments.record", { order_id: g.id, amount: g.total, method: "cash_in_store" })
  assert(r.json.ok && r.json.data.balance.payment_state === "paid", JSON.stringify(r.json).slice(0, 300))
  const ai = await http("POST", "/sedra/agent/invoke/payments.record", { token: S.api_clients.operator.token, body: { tenant: T, input: { order_id: g.id, amount: 1, method: "cash_in_store" }, idempotency_key: `ai-${rid()}` } })
  // AI may only propose: an approval request is created and nothing is recorded.
  assert(ai.status === 202 && ai.json.status === "pending_approval", `AI call ${ai.status}`)
  const led = await inv(viewer.tok, "payments.records.list", { order_id: g.id }, false)
  assert(led.json.ok && led.json.data.records.length === 1 && led.json.data.balance.outstanding === 0, JSON.stringify(led.json).slice(0, 200))
})

await approvals_.cleanup()
console.log(`${total - failed}/${total} passed`)
process.exit(failed ? 1 : 0)
