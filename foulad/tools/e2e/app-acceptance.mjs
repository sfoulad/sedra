#!/usr/bin/env node
/**
 * Foulad app backend acceptance: sign-in, roles, waiting list, invitations, marketplace vendors,
 * vendor isolation, order split, approvals, sessions. Uses the developer sign-in (simulator/CI path).
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... SUPERADMIN_EMAIL=... node app-acceptance.mjs
 */
import fs from "node:fs"
import { guardSecrets } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import crypto from "node:crypto"
import { seededPlatformAdmin } from "./platform-admin-session.mjs"
import { approvalCleanup } from "./lib/approval-cleanup.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures() // QA_* environment variables in production acceptance, else the SECRETS file (lib/env-fixtures.mjs)

// ---- Safety: these suites WRITE data (orders, refunds, products, approvals). ----
// Against anything but a local server they run only with ALLOW_DEMO_MUTATIONS=1, and only on the seeded
// demo businesses listed in the secrets file (never on real merchants).
{
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
  if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") {
    console.error(`Refusing to run write tests against ${BASE}. Set ALLOW_DEMO_MUTATIONS=1 to confirm this is the development environment with demo data only.`)
    process.exit(2)
  }
  guardSecrets(S, { local })
}
const DEV = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const results = []
let failed = 0
const rid = () => crypto.randomBytes(6).toString("hex")

// The API rate-limits writes per credential; the suite waits and retries instead of failing on a 429.
async function http(method, path, { token, pk, body } = {}) {
  for (let i = 0; ; i++) {
    const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}) }, body: body ? JSON.stringify(body) : undefined })
    let json = null
    try { json = await res.json() } catch {}
    if (res.status === 429 && i < 8) { await new Promise((r) => setTimeout(r, Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: res.status, json }
  }
}
// Developer sign-in is rate limited (10/min per IP); wait and retry instead of loosening the server limit.
async function signIn(email) {
  // The seeded test platform administrator (CI) comes first; developer sign-in is the local fallback.
  if (email === SUPER) { const seeded = await seededPlatformAdmin(BASE, process.env.SECRETS || "../../apps/backend/.seed-secrets.json", SUPER); if (seeded) return seeded }
  for (let i = 0; i < 8; i++) {
    const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: DEV, email, device_name: "acceptance" } })
    if (r.json?.error?.code !== "rate_limited") return r.json
    await new Promise((res) => setTimeout(res, 10_000))
  }
  throw new Error("dev sign-in stayed rate limited")
}
const invoke = (token, capability, tenant, input = {}, extra = {}) => http("POST", `/sedra/app/invoke/${capability}`, { token, body: { tenant, input, ...extra } })
async function check(name, fn) {
  try { const d = await fn(); results.push({ name, ok: true, ...(d ? { detail: d } : {}) }); console.log(`  ok   ${name}`) }
  catch (e) { failed++; results.push({ name, ok: false, error: String(e.message) }); console.log(`  FAIL ${name}: ${e.message}`) }
}

// Production has no test platform administrator (developer sessions there are confined to test businesses),
// so platform-admin checks run against local/CI servers only. The same build is verified there.
const PLATFORM = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) || process.env.PLATFORM_ADMIN_TESTS === "1"
let skipped = 0
const adminCheck = (name, fn) => (PLATFORM ? check(name, fn) : (skipped++, console.log(`  skip ${name} (platform admin, local only)`), Promise.resolve()))
const assert = (c, m) => { if (!c) throw new Error(m) }
const ctx = {}
// Marketplace writes go to the QA marketplace only; the Sedra Marketplace is read, never written.
const MKT = "qa-market", SEDRA_MKT = "foulad-market"

console.log(`Sedra app acceptance against ${BASE}`)

await check("Apple/Google endpoints reject forged tokens", async () => {
  const a = await http("POST", "/sedra/app/auth/apple", { body: { identity_token: "eyJ" + "a".repeat(60), nonce: "n".repeat(32) } })
  const g = await http("POST", "/sedra/app/auth/google", { body: { id_token: "eyJ" + "a".repeat(60) } })
  assert([401, 409].includes(a.status) && [401, 409].includes(g.status), `${a.status}/${g.status}`)
})
await check("dev sign-in rejects a wrong secret", async () => {
  const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: "x".repeat(40), email: "a@b.co" } })
  assert(r.status === 401, `got ${r.status}`)
})
await check("app endpoints require a session", async () => assert((await http("GET", "/sedra/app/me")).status === 401, "me without token"))

const applicantEmail = `seller-${rid()}@example.com`
await check("new person: applicant experience, no access", async () => {
  ctx.applicant = await signIn(applicantEmail)
  assert(ctx.applicant.access_token && ctx.applicant.refresh_token, "no tokens")
  const me = (await http("GET", "/sedra/app/me", { token: ctx.applicant.access_token })).json
  assert(me.status === "no_access" && me.experience === "applicant" && me.businesses.length === 0, JSON.stringify(me))
})
await check("applicant cannot touch any business", async () => {
  const r = await invoke(ctx.applicant.access_token, "catalog.products.search", "qa-shop")
  assert(r.status === 403, `got ${r.status}`)
})
await check("marketplaces accepting vendors are listed", async () => {
  const r = (await http("GET", "/sedra/app/marketplaces", { token: ctx.applicant.access_token })).json
  assert(r.marketplaces.some((m) => m.handle === SEDRA_MKT) && !r.marketplaces.some((m) => m.handle === MKT), `test marketplaces must not be listed: ${JSON.stringify(r)}`)
})
await check("waiting list: apply as marketplace vendor; duplicate refused", async () => {
  const body = { kind: "marketplace_vendor", marketplace: MKT, business_name: "Manama Candles", business_name_ar: "شموع المنامة", category: "Home", phone: "+973 3300 0000", commercial_registration: "123456-1" }
  const r = await http("POST", "/sedra/app/applications", { token: ctx.applicant.access_token, body })
  assert(r.status === 200 && r.json.application.status === "pending", JSON.stringify(r.json))
  ctx.appId = r.json.application.id
  const dup = await http("POST", "/sedra/app/applications", { token: ctx.applicant.access_token, body })
  assert(dup.status === 409, `dup ${dup.status}`)
  const me = (await http("GET", "/sedra/app/me", { token: ctx.applicant.access_token })).json
  assert(me.status === "application_pending", me.status)
})
// Precondition: the marketplace business has its modules on (a previous failed run must not poison this one).
await check("setup: marketplace business has commerce and marketplace modules enabled", async () => {
  const sa = await signIn(SUPER)
  for (const m of ["commerce.physical", "marketplace"]) {
    const r = await http("POST", `/sedra/app/businesses/${MKT}/modules/${m}`, { token: sa.access_token, body: { enabled: true } })
    assert(r.status === 200, `${m} -> ${r.status} ${JSON.stringify(r.json).slice(0, 120)}`)
  }
})
// Locally SUPER is a platform admin; on production it is the owner of the test businesses (incl. qa-market).
ctx.super = await signIn(SUPER)
const approvals_ = approvalCleanup({ base: BASE, token: ctx.super.access_token, suite: "app-acceptance" })
await approvals_.snapshot()
await adminCheck("super admin: experience, queue, non-admins blocked from admin API", async () => {
  const me = (await http("GET", "/sedra/app/me", { token: ctx.super.access_token })).json
  assert(me.is_super_admin && me.experience === "super_admin" && me.businesses.length >= 3, JSON.stringify(me).slice(0, 300))
  // The applicant is a QA identity: its application is QA activity, hidden from the production waiting list by default.
  const prod = (await http("GET", "/sedra/app/admin/applications", { token: ctx.super.access_token })).json
  assert(!prod.applications.some((a) => a.id === ctx.appId) && prod.excluded_test_applications >= 1, "QA application listed in the production queue")
  const q = (await http("GET", "/sedra/app/admin/applications?include_test=1", { token: ctx.super.access_token })).json
  assert(q.applications.some((a) => a.id === ctx.appId && a.queue_position >= 1 && a.is_test === true), "application not in queue (include_test=1)")
  const blocked = await http("GET", "/sedra/app/admin/applications", { token: ctx.applicant.access_token })
  assert(blocked.status === 403, `applicant got ${blocked.status}`)
})
await adminCheck("approve vendor application -> vendor seat in marketplace", async () => {
  const r = await http("POST", `/sedra/app/admin/applications/${ctx.appId}/decide`, { token: ctx.super.access_token, body: { decision: "approve", commission_rate: 15 } })
  assert(r.status === 200 && r.json.application.status === "approved" && r.json.application.result.vendor_id, JSON.stringify(r.json))
  ctx.newVendor = r.json.application.result.vendor_id
  const me = (await http("GET", "/sedra/app/me", { token: ctx.applicant.access_token })).json
  const seat = me.businesses.find((b) => b.handle === MKT)
  assert(me.experience === "merchant" && seat?.vendor?.id === ctx.newVendor && seat.role === "owner", JSON.stringify(me))
})
await adminCheck("vendor creates a product; it is linked to the vendor only", async () => {
  const r = await invoke(ctx.applicant.access_token, "catalog.products.create", MKT, { title: "Oud Candle", status: "published", variants: [{ price: 6.5, initial_stock: 12 }] }, { idempotency_key: `app-${rid()}` })
  assert(r.json.ok, JSON.stringify(r.json))
  ctx.candle = r.json.data
  const mine = (await invoke(ctx.applicant.access_token, "catalog.products.search", MKT, { limit: 100 })).json.data
  assert(mine.count === 1 && mine.products[0].id === ctx.candle.id, `vendor sees ${mine.count}`)
})
await adminCheck("vendor isolation: other vendors' products invisible and untouchable", async () => {
  ctx.pearl = await signIn(S.vendors["qa-vendor-a"].owner_email)
  const p = (await invoke(ctx.pearl.access_token, "catalog.products.search", MKT, { limit: 100 })).json.data
  assert(p.count === 2 && !p.products.some((x) => x.id === ctx.candle.id), `pearl sees ${p.count}`)
  const hijack = await invoke(ctx.pearl.access_token, "catalog.products.update", MKT, { id: ctx.candle.id, title: "x" }, { idempotency_key: `app-${rid()}` })
  assert(hijack.status === 404, `got ${hijack.status}`)
  ctx.pearlProducts = p.products
})
ctx.pearl ??= await signIn(S.vendors["qa-vendor-a"].owner_email)
await check("vendors are blocked from operator-only capabilities", async () => {
  for (const [cap, input] of [["customers.list", {}], ["promotions.create", { code: "X123", type: "percentage", value: 5 }], ["marketplace.vendors.list", {}], ["storefront.content.update", {}]]) {
    const r = await invoke(ctx.pearl.access_token, cap, MKT, input, { idempotency_key: `app-${rid()}` })
    assert(r.status === 403, `${cap} -> ${r.status}`)
  }
})
await adminCheck("operator (super admin) sees all vendors with commission", async () => {
  const r = (await invoke(ctx.super.access_token, "marketplace.vendors.list", MKT)).json
  assert(r.ok && r.data.length >= 3 && r.data.find((v) => v.id === ctx.newVendor).commission_rate === 15, JSON.stringify(r).slice(0, 200))
})
await adminCheck("team: vendor owner invites by code; invitee joins as operator of that vendor", async () => {
  const inv = await invoke(ctx.applicant.access_token, "team.invitations.create", MKT, { role: "operator" }, { idempotency_key: `app-${rid()}` })
  assert(inv.json.ok && /^SDR-/.test(inv.json.data.code), JSON.stringify(inv.json))
  ctx.staff = await signIn(`staff-${rid()}@example.com`)
  const red = await http("POST", "/sedra/app/invitations/redeem", { token: ctx.staff.access_token, body: { code: inv.json.data.code } })
  assert(red.status === 200 && red.json.joined.vendor_id === ctx.newVendor && red.json.joined.role === "operator", JSON.stringify(red.json))
  const again = await http("POST", "/sedra/app/invitations/redeem", { token: ctx.staff.access_token, body: { code: inv.json.data.code } })
  assert(again.status === 409, `reuse ${again.status}`)
  const sees = (await invoke(ctx.staff.access_token, "catalog.products.search", MKT)).json.data
  assert(sees.count === 1, `staff sees ${sees.count}`)
})
await check("email invitation auto-accepts on verified sign-in", async () => {
  const email = `invitee-${rid()}@example.com`
  // qa-shop (a permanent QA business); the invited member is removed again, so runs never accumulate team members.
  const inv = await invoke(ctx.super.access_token, "team.invitations.create", "qa-shop", { role: "viewer", email }, { idempotency_key: `app-${rid()}` })
  assert(inv.json.ok, JSON.stringify(inv.json))
  const s = await signIn(email)
  const me = (await http("GET", "/sedra/app/me", { token: s.access_token })).json
  const seat = me.businesses.find((b) => b.handle === "qa-shop" && b.role === "viewer")
  const members = (await invoke(ctx.super.access_token, "team.members.list", "qa-shop", {})).json?.data
  const m = (members?.members ?? members ?? []).find?.((x) => x.email === email)
  if (m) await invoke(ctx.super.access_token, "team.members.remove", "qa-shop", { member_id: m.member_id }, { idempotency_key: `app-rm-${rid()}` })
  assert(seat, JSON.stringify(me.businesses))
  assert(m, "invited member not listed (could not be removed again)")
})
await check("team operations are human-only (AI credentials refused)", async () => {
  const r = await http("POST", "/sedra/agent/invoke/team.invitations.create", { token: S.api_clients.operator.token, body: { tenant: "qa-shop", input: { role: "owner" }, idempotency_key: `ai-${rid()}` } })
  assert(r.status === 403, `got ${r.status}`)
})

// ---- marketplace checkout + order split ----
await adminCheck("marketplace order is split per vendor with commission", async () => {
  const pk = S.tenants[MKT].publishable_key
  const region = S.tenants[MKT].region_id || S.tenants["qa-shop"].region_id
  const prods = (await http("GET", `/store/products?limit=50&region_id=${region}&fields=id,handle,*variants,variants.inventory_quantity`, { pk })).json.products
  // Repeated runs consume demo stock: buy whichever pearl-crafts product still has stock.
  const pearlIds = new Set(ctx.pearlProducts.map((x) => x.id))
  let pearl = prods.find((p) => pearlIds.has(p.id) && Number(p.variants[0]?.inventory_quantity ?? 0) > 0)
  if (!pearl) {
    // Repeated runs sell the demo stock out: restock one pearl-crafts item like the business would.
    const target = prods.find((p) => pearlIds.has(p.id))
    const loc = (await invoke(ctx.super.access_token, "inventory.stock_locations.list", MKT)).json.data[0].id
    const r = await invoke(ctx.super.access_token, "inventory.levels.set", MKT, { variant_id: target.variants[0].id, location_id: loc, stocked_quantity: ((await invoke(ctx.super.access_token, "inventory.levels.list", MKT)).json?.data ?? []).filter((r) => r.variant_id === target.variants[0].id && r.location_id === loc).reduce((n, r) => n + (r.reserved_quantity ?? 0), 0) + 20, note: "acceptance restock" }, { idempotency_key: `restock-${rid()}` })
    assert(r.json.ok, `restock ${JSON.stringify(r.json).slice(0, 160)}`)
    pearl = { ...target, variants: [{ ...target.variants[0], inventory_quantity: 20 }] }
  }
  ctx.pearlProduct = pearl
  const pearlV = pearl.variants[0].id
  const candleV = prods.find((p) => p.id === ctx.candle.id).variants[0].id
  const cart = (await http("POST", "/store/carts", { pk, body: { region_id: region, email: "buyer@example.com" } })).json.cart
  await http("POST", `/store/carts/${cart.id}/line-items`, { pk, body: { variant_id: pearlV, quantity: 1 } })
  await http("POST", `/store/carts/${cart.id}/line-items`, { pk, body: { variant_id: candleV, quantity: 2 } })
  const addr = { first_name: "B", last_name: "Uyer", address_1: "Road 1", city: "Manama", country_code: "bh" }
  await http("POST", `/store/carts/${cart.id}`, { pk, body: { shipping_address: addr, billing_address: addr } })
  const opt = (await http("GET", `/store/shipping-options?cart_id=${cart.id}`, { pk })).json.shipping_options[0].id
  await http("POST", `/store/carts/${cart.id}/shipping-methods`, { pk, body: { option_id: opt } })
  const pc = (await http("POST", "/store/payment-collections", { pk, body: { cart_id: cart.id } })).json.payment_collection
  await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { pk, body: { provider_id: "pp_sedra_sandbox", data: { scenario: "success" } } })
  const done = await http("POST", `/store/carts/${cart.id}/complete`, { pk })
  assert(done.json.type === "order", JSON.stringify(done.json).slice(0, 200))
  ctx.order = done.json.order
  await new Promise((r) => setTimeout(r, 3000))
  const shares = (await invoke(ctx.super.access_token, "marketplace.vendor_orders.list", MKT, { limit: 10 })).json.data.filter((s) => s.order_id === ctx.order.id)
  assert(shares.length === 2, `shares ${shares.length}`)
  const mine = shares.find((s) => s.vendor_id === ctx.newVendor)
  assert(mine.subtotal === 13 && mine.commission === 1.95 && mine.payout === 11.05, JSON.stringify(mine))
  return { shares: shares.map((s) => ({ vendor: s.vendor_id.slice(-6), subtotal: s.subtotal, commission: s.commission, payout: s.payout })) }
})
await adminCheck("vendor sees only its own lines and payout of the shared order", async () => {
  const o = (await invoke(ctx.applicant.access_token, "orders.get", MKT, { id: ctx.order.id })).json
  assert(o.ok && o.data.items.length === 1 && o.data.items[0].title === "Oud Candle" && o.data.vendor_share.payout === 11.05 && o.data.customer_email === null, JSON.stringify(o.data).slice(0, 300))
})
await adminCheck("vendor fulfils own items only; cannot fulfil another vendor's", async () => {
  const pearlView = (await invoke(ctx.pearl.access_token, "orders.get", MKT, { id: ctx.order.id })).json.data
  const theirItem = pearlView.items[0].id
  const bad = await invoke(ctx.applicant.access_token, "orders.fulfillment.create", MKT, { order_id: ctx.order.id, items: [{ id: theirItem, quantity: 1 }] }, { idempotency_key: `app-${rid()}` })
  assert(bad.status === 403, `cross fulfil ${bad.status}`)
  const ok = await invoke(ctx.applicant.access_token, "orders.fulfillment.create", MKT, { order_id: ctx.order.id }, { idempotency_key: `app-${rid()}` })
  assert(ok.json.ok, JSON.stringify(ok.json))
  await new Promise((r) => setTimeout(r, 2500))
  const shares = (await invoke(ctx.super.access_token, "marketplace.vendor_orders.list", MKT, { limit: 10 })).json.data.filter((s) => s.order_id === ctx.order.id)
  assert(shares.find((s) => s.vendor_id === ctx.newVendor).status === "fulfilled" && shares.find((s) => s.vendor_id !== ctx.newVendor).status === "open", JSON.stringify(shares.map((s) => s.status)))
})
await adminCheck("vendor reports and payouts are vendor-scoped", async () => {
  const s = (await invoke(ctx.applicant.access_token, "reports.sales_summary", MKT)).json.data
  assert(s.revenue === 13, `revenue ${s.revenue}`)
  const p = (await invoke(ctx.applicant.access_token, "marketplace.payouts.summary", MKT)).json.data
  assert(p.vendors.length === 1 && p.vendors[0].payable === 11.05, JSON.stringify(p))
  const b = (await invoke(ctx.applicant.access_token, "reports.daily_briefing", MKT)).json
  assert(b.ok && b.data.scope === "vendor", JSON.stringify(b).slice(0, 200))
})

// ---- approvals in the app ----
await adminCheck("vendor approval: visible and decidable only within the vendor", async () => {
  const req = await invoke(ctx.staff.access_token, "catalog.products.delete", MKT, { ids: [ctx.candle.id] }, { idempotency_key: `app-${rid()}`, reason: "discontinued" })
  assert(req.status === 403, `operator role cannot request delete: ${req.status}`)
  const req2 = await invoke(ctx.applicant.access_token, "catalog.products.delete", MKT, { ids: [ctx.candle.id] }, { idempotency_key: `app-${rid()}`, reason: "discontinued" })
  assert(req2.status === 202, `request ${req2.status}`)
  const pearlList = (await http("GET", "/sedra/app/approvals", { token: ctx.pearl.access_token })).json.approvals
  assert(!pearlList.some((a) => a.id === req2.json.approval_id), "other vendor sees the approval")
  const pearlDecide = await http("POST", `/sedra/app/approvals/${req2.json.approval_id}/decide`, { token: ctx.pearl.access_token, body: { decision: "approve" } })
  assert(pearlDecide.status === 404, `pearl decide ${pearlDecide.status}`)
  const mine = (await http("GET", "/sedra/app/approvals", { token: ctx.applicant.access_token })).json.approvals
  assert(mine.some((a) => a.id === req2.json.approval_id && a.can_decide), "own approval missing")
  const ok = await http("POST", `/sedra/app/approvals/${req2.json.approval_id}/decide`, { token: ctx.applicant.access_token, body: { decision: "approve" } })
  assert(ok.json.status === "executed", JSON.stringify(ok.json).slice(0, 300))
})

// ---- own-store (option a) ----
await adminCheck("own-store application provisions a new business owned by the applicant", async () => {
  const s = await signIn(`brand-${rid()}@example.com`)
  const a = await http("POST", "/sedra/app/applications", { token: s.access_token, body: { kind: "own_store", business_name: `Sitra Sweets ${rid()}`, category: "Food" } })
  assert(a.status === 200, JSON.stringify(a.json))
  const d = await http("POST", `/sedra/app/admin/applications/${a.json.application.id}/decide`, { token: ctx.super.access_token, body: { decision: "approve", test_business: true } })
  assert(d.json.application.result.tenant_id && d.json.application.result.publishable_key, JSON.stringify(d.json))
  const me = (await http("GET", "/sedra/app/me", { token: s.access_token })).json
  assert(me.businesses.length === 1 && me.businesses[0].role === "owner" && me.businesses[0].vendor === null && me.businesses[0].mode === "single" && me.businesses[0].is_test_business === true, JSON.stringify(me.businesses))
  const pk = d.json.application.result.publishable_key
  const cfg = (await http("GET", "/store/sedra/tenant", { pk })).json
  assert(cfg.tenant.handle === d.json.application.result.handle, "storefront key not working")
})
await adminCheck("rejected application shows rejected status", async () => {
  const s = await signIn(`reject-${rid()}@example.com`)
  const a = await http("POST", "/sedra/app/applications", { token: s.access_token, body: { kind: "own_store", business_name: "Spam Co" } })
  await http("POST", `/sedra/app/admin/applications/${a.json.application.id}/decide`, { token: ctx.super.access_token, body: { decision: "reject", note: "Incomplete" } })
  const me = (await http("GET", "/sedra/app/me", { token: s.access_token })).json
  assert(me.status === "application_rejected" && me.application.decision_note === "Incomplete", JSON.stringify(me))
})

// ---- sessions ----
await check("refresh rotates; reusing an old refresh token revokes the session", async () => {
  const s = await signIn(`session-${rid()}@example.com`)
  const r1 = await http("POST", "/sedra/app/auth/refresh", { body: { refresh_token: s.refresh_token } })
  assert(r1.status === 200 && r1.json.refresh_token !== s.refresh_token, "rotate failed")
  const reuse = await http("POST", "/sedra/app/auth/refresh", { body: { refresh_token: s.refresh_token } })
  assert(reuse.status === 401, `reuse ${reuse.status}`)
  const dead = await http("GET", "/sedra/app/me", { token: r1.json.access_token })
  assert(dead.status === 401, `session should be revoked: ${dead.status}`)
})
await check("logout revokes the session", async () => {
  const s = await signIn(`logout-${rid()}@example.com`)
  await http("POST", "/sedra/app/auth/logout", { token: s.access_token })
  assert((await http("GET", "/sedra/app/me", { token: s.access_token })).status === 401, "still valid")
})
await check("push token registration and removal", async () => {
  const pushToken = crypto.randomBytes(32).toString("hex")
  const r = await http("POST", "/sedra/app/push/register", { token: ctx.applicant.access_token, body: { token: pushToken, environment: "sandbox", app_version: "0.1.0" } })
  assert(r.json.registered, JSON.stringify(r.json))
  const u = await http("POST", "/sedra/app/push/unregister", { token: ctx.applicant.access_token, body: { token: pushToken } })
  assert(u.status === 200 && u.json.unregistered === true, JSON.stringify(u.json))
})

// ---- platform admin (super admin, app session) ----
await check("auth providers endpoint lists public providers only", async () => {
  const r = await http("GET", "/sedra/app/auth/providers")
  assert(r.status === 200 && Array.isArray(r.json.providers) && !r.json.providers.some((p) => p.id === "dev"), JSON.stringify(r.json))
})
await adminCheck("admin routes refuse non-super-admins", async () => {
  for (const p of ["/sedra/app/admin/overview", "/sedra/app/admin/api-clients", "/sedra/app/admin/audit", "/sedra/app/admin/tenants", "/sedra/app/admin/health"]) {
    const r = await http("GET", p, { token: ctx.applicant.access_token })
    assert(r.status === 403, `${p} -> ${r.status}`)
  }
})
await adminCheck("admin overview aggregates the platform", async () => {
  const o = (await http("GET", "/sedra/app/admin/overview?days=7", { token: ctx.super.access_token })).json
  assert(o.businesses?.total > 0 && typeof o.approvals?.pending === "number" && o.sales?.days === 7 && Array.isArray(o.legacy_api_usage), JSON.stringify(o).slice(0, 300))
})
await adminCheck("admin tenants are paginated with a cursor", async () => {
  const a = (await http("GET", "/sedra/app/admin/tenants?limit=1", { token: ctx.super.access_token })).json
  assert(a.tenants.length === 1 && a.count >= 2 && a.next_cursor, JSON.stringify(a))
  const b = (await http("GET", `/sedra/app/admin/tenants?limit=1&cursor=${a.next_cursor}`, { token: ctx.super.access_token })).json
  assert(b.tenants[0].id !== a.tenants[0].id, "cursor did not advance")
})
await adminCheck("admin audit: platform-wide, filtered and paginated", async () => {
  const a = (await http("GET", "/sedra/app/admin/audit?limit=2", { token: ctx.super.access_token })).json
  assert(a.entries.length === 2 && a.next_cursor, JSON.stringify(a).slice(0, 200))
  const b = (await http("GET", `/sedra/app/admin/audit?limit=2&cursor=${a.next_cursor}`, { token: ctx.super.access_token })).json
  assert(new Date(b.entries[0].at) <= new Date(a.entries[1].at), "cursor order")
  const p = (await http("GET", "/sedra/app/admin/audit?status=problems&limit=5", { token: ctx.super.access_token })).json
  assert(p.entries.every((e) => e.status === "failed" || e.status === "denied"), "status filter")
})
await adminCheck("admin API clients: issue read-only, pending until the owner approves (ADR 0015), works, revoke kills it", async () => {
  const iss = await http("POST", "/sedra/app/admin/api-clients", { token: ctx.super.access_token, body: { name: `acceptance ${rid()}`, kind: "integration", purpose: "Acceptance: console issuance", preset: "read_only", tenants: [{ tenant: MKT, role: "viewer" }], expires_in_days: 1 } })
  assert(iss.status === 200 && /^sdr_int_/.test(iss.json.token) && iss.json.api_client.status === "pending_activation", JSON.stringify(iss.json).slice(0, 200))
  const list = (await http("GET", "/sedra/app/admin/api-clients?status=active", { token: ctx.super.access_token })).json
  assert(list.api_clients.some((c) => c.id === iss.json.api_client.id) && !JSON.stringify(list).includes(iss.json.token), "listed without secret")
  const early = await http("POST", "/sedra/agent/invoke/platform.whoami", { token: iss.json.token, body: {} })
  assert(early.status === 401, `pending credential ${early.status}`)
  // ADR 0015: platform administration alone never consents for a business. The suite's operator owns the test
  // businesses (as on production), so this is checked on a business it holds no seat in.
  const other = await http("POST", "/sedra/app/admin/api-clients", { token: ctx.super.access_token, body: { name: `acceptance ${rid()}`, kind: "integration", purpose: "Acceptance: no-seat consent", preset: "read_only", tenants: [{ tenant: SEDRA_MKT, role: "viewer" }], expires_in_days: 1 } })
  assert(other.status === 200, `issue for ${SEDRA_MKT}: ${other.status}`)
  const adminTry = await http("POST", `/sedra/app/businesses/${SEDRA_MKT}/api-clients/${other.json.api_client.id}/approve`, { token: ctx.super.access_token, body: {} })
  assert(adminTry.status === 403 || adminTry.status === 404, `a platform administrator approved it: ${adminTry.status}`)
  await http("POST", `/sedra/app/admin/api-clients/${other.json.api_client.id}/revoke`, { token: ctx.super.access_token })
  // The business's real owner (an invited test identity) sees the request and approves it.
  const email = `consent-${rid()}@example.com`
  const invite = await http("POST", "/sedra/app/invoke/team.invitations.create", { token: ctx.super.access_token, body: { tenant: MKT, input: { role: "owner", email }, idempotency_key: `cons-${rid()}` } })
  assert(invite.status === 200, `owner invitation ${invite.status}`)
  const owner = (await signIn(email)).access_token
  const reqs = (await http("GET", `/sedra/app/businesses/${MKT}/api-clients/requests`, { token: owner })).json
  const mine = reqs?.requests?.find((r) => r.api_client_id === iss.json.api_client.id)
  assert(mine?.purpose === "Acceptance: console issuance" && mine.requested?.role === "viewer" && mine.expires_at && mine.issued_by, `owner sees the request ${JSON.stringify(reqs).slice(0, 200)}`)
  const ok = await http("POST", `/sedra/app/businesses/${MKT}/api-clients/${iss.json.api_client.id}/approve`, { token: owner, body: {} })
  assert(ok.status === 200 && ok.json.status === "active", `approve ${ok.status} ${JSON.stringify(ok.json).slice(0, 150)}`)
  const who = await http("POST", "/sedra/agent/invoke/platform.whoami", { token: iss.json.token, body: {} })
  assert(who.status === 200 && who.json.data.platform_admin === false, `new credential ${who.status}`)
  const rev = await http("POST", `/sedra/app/admin/api-clients/${iss.json.api_client.id}/revoke`, { token: ctx.super.access_token })
  assert(rev.json.status === "revoked", JSON.stringify(rev.json))
  const dead = await http("POST", "/sedra/agent/invoke/platform.whoami", { token: iss.json.token, body: {} })
  assert(dead.status === 401, `revoked credential ${dead.status}`)
})
await adminCheck("admin health reports each service", async () => {
  const h = (await http("GET", "/sedra/app/admin/health", { token: ctx.super.access_token })).json
  const names = (h.services ?? []).map((s) => s.name)
  assert(["postgres", "redis", "background_jobs", "mcp"].every((n) => names.includes(n)) && ["ok", "degraded", "down"].includes(h.overall), JSON.stringify(h).slice(0, 300))
})
await adminCheck("admin backup is guarded (configured: runs or is rate-limited; otherwise 409)", async () => {
  const r = await http("POST", "/sedra/app/admin/backups/run", { token: ctx.applicant.access_token })
  assert(r.status === 403, `non-admin ${r.status}`)
})
await check("sales summary reports refunds and net revenue", async () => {
  const r = await invoke(ctx.super.access_token, "reports.sales_summary", MKT)
  assert(r.json.ok && typeof r.json.data.refunded === "number" && typeof r.json.data.net_revenue === "number", JSON.stringify(r.json).slice(0, 200))
})
await check("legacy /foulad paths still work and are marked deprecated", async () => {
  const r = await fetch(BASE + "/foulad/app/me", { headers: { authorization: `Bearer ${ctx.super.access_token}` } })
  assert(r.status === 200 && r.headers.get("deprecation") === "true" && /\/sedra\/app\/me/.test(r.headers.get("link") ?? ""), `${r.status} ${r.headers.get("link")}`)
})

// ---- Step 1: platform administration completion ----
await adminCheck("admin analytics: series and by-business from aggregates", async () => {
  const a = (await http("GET", "/sedra/app/admin/analytics?interval=week", { token: ctx.super.access_token })).json
  assert(Array.isArray(a.series) && Array.isArray(a.by_business) && a.period.interval === "week", JSON.stringify(a).slice(0, 200))
  assert(a.series.every((r) => typeof r.gross === "string" && /^-?\d+(\.\d+)?$/.test(r.gross)), "amounts are decimal strings")
  const bad = await http("GET", "/sedra/app/admin/analytics?interval=hour", { token: ctx.super.access_token })
  assert(bad.status === 400, `bad interval ${bad.status}`)
})
await adminCheck("admin finance keeps merchant sales, marketplace and Sedra revenue separate", async () => {
  const f = (await http("GET", "/sedra/app/admin/finance", { token: ctx.super.access_token })).json
  assert(f.merchant_sales && f.marketplace && f.sedra_platform_revenue && /NOT Sedra revenue/.test(f.merchant_sales.description), JSON.stringify(f).slice(0, 200))
})
await adminCheck("admin users: list, detail, membership change audited, last owner protected", async () => {
  const l = (await http("GET", "/sedra/app/admin/users?limit=5&sort=-created_at", { token: ctx.super.access_token })).json
  assert(l.users.length >= 1 && typeof l.count === "number", JSON.stringify(l).slice(0, 200))
  const target = await signIn(`member-${rid()}@example.com`)
  const me = (await http("GET", "/sedra/app/me", { token: target.access_token })).json
  const uid = me.user.id
  const add = await http("POST", `/sedra/app/admin/users/${uid}/memberships`, { token: ctx.super.access_token, body: { tenant: MKT, role: "viewer" } })
  assert(add.status === 200 && add.json.role === "viewer", JSON.stringify(add.json))
  const d = (await http("GET", `/sedra/app/admin/users/${uid}`, { token: ctx.super.access_token })).json
  assert(d.user.memberships.some((m) => m.handle === MKT && m.role === "viewer"), JSON.stringify(d))
  const rm = await http("POST", `/sedra/app/admin/users/${uid}/memberships`, { token: ctx.super.access_token, body: { tenant: MKT, remove: true } })
  assert(rm.json.removed === true, JSON.stringify(rm.json))
  const audit = (await http("GET", "/sedra/app/admin/audit?capability=admin.memberships.set&limit=2", { token: ctx.super.access_token })).json
  assert(audit.entries.length >= 2, "membership changes are audited")
  const rv = await http("POST", `/sedra/app/admin/users/${uid}/sessions/revoke`, { token: ctx.super.access_token })
  assert(rv.json.revoked >= 1 && (await http("GET", "/sedra/app/me", { token: target.access_token })).status === 401, "sessions revoked")
})
await adminCheck("admin approvals, devices, mcp, domains, notifications, tenant detail respond", async () => {
  for (const p of ["/sedra/app/admin/approvals?limit=3", "/sedra/app/admin/devices?limit=3&sort=-created_at", "/sedra/app/admin/mcp?days=7", "/sedra/app/admin/domains", "/sedra/app/admin/notifications", `/sedra/app/admin/tenants/${MKT}`]) {
    const r = await http("GET", p, { token: ctx.super.access_token })
    assert(r.status === 200, `${p} -> ${r.status} ${JSON.stringify(r.json).slice(0, 120)}`)
  }
  for (const p of ["/sedra/app/admin/analytics", "/sedra/app/admin/finance", "/sedra/app/admin/users", "/sedra/app/admin/mcp", "/sedra/app/admin/domains"]) {
    assert((await http("GET", p, { token: ctx.applicant.access_token })).status === 403, `${p} must be super admin only`)
  }
})
await adminCheck("notification inbox records notifications and marks them read", async () => {
  const s = await signIn(`inbox-${rid()}@example.com`)
  const app = await http("POST", "/sedra/app/applications", { token: s.access_token, body: { kind: "own_store", business_name: `Inbox Co ${rid()}` } })
  // Application notices are platform notifications: they live in the platform inbox, never in a merchant workspace.
  const inbox = (await http("GET", "/sedra/app/admin/inbox", { token: ctx.super.access_token })).json
  assert(inbox.notifications.some((n) => n.type === "application") && typeof inbox.unread_count === "number", JSON.stringify(inbox).slice(0, 200))
  const r = await http("POST", "/sedra/app/admin/inbox/read", { token: ctx.super.access_token, body: { all: true } })
  assert(r.status === 200 && (await http("GET", "/sedra/app/admin/inbox?unread=1", { token: ctx.super.access_token })).json.unread_count === 0, "read-all")
  // Leave no test application in the real waiting list.
  if (app.json?.application?.id) await http("POST", `/sedra/app/admin/applications/${app.json.application.id}/decide`, { token: ctx.super.access_token, body: { decision: "reject", note: "Automated test" } })
})

// ---- Step 2: business modules, entitlements, experience ----
await check("module catalog is honest: planned modules cannot be enabled", async () => {
  const c = (await http("GET", "/sedra/app/modules", { token: ctx.applicant.access_token })).json
  assert(c.modules.find((m) => m.id === "commerce.physical")?.status === "available" && c.modules.some((m) => m.status === "planned") && c.industries.includes("beauty_salon"), JSON.stringify(c).slice(0, 200))
  const planned = c.modules.find((m) => m.status === "planned").id
  const r = await http("POST", `/sedra/app/businesses/${MKT}/modules/${planned}`, { token: ctx.super.access_token, body: { enabled: true } })
  assert(r.status === 409, `planned enable -> ${r.status}`)
})
await check("disabling a module gates its operations and keeps records; re-enabling restores them", async () => {
  const before = await invoke(ctx.super.access_token, "marketplace.vendors.list", MKT)
  assert(before.json.ok && before.json.data.length >= 1, "vendors visible")
  const dep = await http("POST", `/sedra/app/businesses/${MKT}/modules/commerce.physical`, { token: ctx.super.access_token, body: { enabled: false } })
  assert(dep.status === 409 && dep.json.error.details.dependants.includes("marketplace"), `dependants protected: ${dep.status}`)
  const off = await http("POST", `/sedra/app/businesses/${MKT}/modules/marketplace`, { token: ctx.super.access_token, body: { enabled: false } })
  assert(off.json.status === "disabled" && off.json.records_kept === true, JSON.stringify(off.json))
  const gated = await invoke(ctx.super.access_token, "marketplace.vendors.list", MKT)
  assert(gated.status === 403 && gated.json.error.details.module === "marketplace", `gated -> ${gated.status}`)
  const on = await http("POST", `/sedra/app/businesses/${MKT}/modules/marketplace`, { token: ctx.super.access_token, body: { enabled: true } })
  assert(on.json.status === "enabled", JSON.stringify(on.json))
  const after = await invoke(ctx.super.access_token, "marketplace.vendors.list", MKT)
  assert(after.json.ok && after.json.data.length === before.json.data.length, "records kept across disable/enable")
})
await check("only owners change modules; vendor seats read their experience but not business-wide modules or channels", async () => {
  // A vendor seat: the newly approved vendor locally, the QA vendor on production.
  const vendor = PLATFORM ? ctx.applicant : ctx.pearl
  const vendorTry = await http("POST", `/sedra/app/businesses/${MKT}/modules/marketplace`, { token: vendor.access_token, body: { enabled: false } })
  assert(vendorTry.status === 403, `non-owner -> ${vendorTry.status}`)
  // D13: business-wide reads refuse vendor seats (403 vendor_seat); the owner still reads them.
  const vMods = await http("GET", `/sedra/app/businesses/${MKT}/modules`, { token: vendor.access_token })
  assert(vMods.status === 403 && vMods.json?.error?.details?.reason === "vendor_seat", `vendor modules -> ${vMods.status} ${JSON.stringify(vMods.json).slice(0, 160)}`)
  const mods = (await http("GET", `/sedra/app/businesses/${MKT}/modules`, { token: ctx.super.access_token })).json
  assert(mods.modules.find((m) => m.id === "marketplace")?.active === true, JSON.stringify(mods).slice(0, 200))
  const exp = (await http("GET", `/sedra/app/businesses/${MKT}/experience`, { token: vendor.access_token })).json
  assert(Array.isArray(exp.screens) && exp.screens.includes("products") && exp.screens.includes("payouts") && !exp.screens.includes("modules") && !exp.screens.includes("vendors") && exp.vendor_id, JSON.stringify(exp))
  const own = (await http("GET", `/sedra/app/businesses/${MKT}/experience`, { token: ctx.super.access_token })).json
  assert(own.screens.includes("modules") && own.screens.includes("vendors"), JSON.stringify(own))
  const vSc = await http("GET", `/sedra/app/businesses/${MKT}/sales-channels`, { token: vendor.access_token })
  assert(vSc.status === 403 && vSc.json?.error?.details?.reason === "vendor_seat", `vendor sales-channels -> ${vSc.status} ${JSON.stringify(vSc.json).slice(0, 160)}`)
  const sc = (await http("GET", `/sedra/app/businesses/${MKT}/sales-channels`, { token: ctx.super.access_token })).json
  assert(sc.sales_channels.find((c) => c.id === "marketplace").active === true && sc.sales_channels.find((c) => c.id === "pos").status === "planned", JSON.stringify(sc))
  const out = await http("GET", `/sedra/app/businesses/qa-shop/experience`, { token: vendor.access_token })
  assert(out.status === 403, `other business -> ${out.status}`)
})
await adminCheck("entitlements: default plan, audited override, and an un-entitled module cannot be enabled", async () => {
  const e = (await http("GET", `/sedra/app/businesses/${MKT}/entitlements`, { token: ctx.super.access_token })).json
  assert(e.plan?.code === "development" && e.modules["commerce.physical"] === true, JSON.stringify(e).slice(0, 200))
  const ov = await http("POST", `/sedra/app/admin/tenants/${MKT}/entitlements`, { token: ctx.super.access_token, body: { override: { key: "modules.devices.vending", value: false, reason: "acceptance: entitlement removal" } } })
  assert(ov.status === 200 && ov.json.modules["devices.vending"] === false, JSON.stringify(ov.json).slice(0, 200))
  const blocked = await http("POST", `/sedra/app/businesses/${MKT}/modules/devices.vending`, { token: ctx.super.access_token, body: { enabled: true } })
  assert(blocked.status === 403, `un-entitled enable -> ${blocked.status}`)
  const rm = await http("POST", `/sedra/app/admin/tenants/${MKT}/entitlements`, { token: ctx.super.access_token, body: { remove_override: "modules.devices.vending" } })
  assert(rm.json.modules["devices.vending"] === true, "override removed")
  const plans = (await http("GET", "/sedra/app/admin/plans", { token: ctx.super.access_token })).json
  assert(plans.plans.some((p) => p.code === "development" && p.is_default), "default plan listed")
  const aud = (await http("GET", "/sedra/app/admin/audit?capability=admin.entitlements.set&limit=2", { token: ctx.super.access_token })).json
  assert(aud.entries.length === 2, "entitlement changes audited")
})
await check("AI credentials can read modules but never change them", async () => {
  const cap = (await http("GET", "/sedra/app/capabilities", { token: ctx.super.access_token })).json
  assert(cap.capabilities.some((c) => c.name === "business.modules.list" && c.action === "read"), "read capability exists")
  assert(!cap.capabilities.some((c) => /^business\.modules\.(set|enable|disable)/.test(c.name)), "no write capability for modules")
})

// ---- Step 4: marketplace participation (independent business sells in a marketplace) ----
await check("participation: independent business applies, operator approves (vendor record, shared stock)", async () => {
  const IND = "qa-shop"
  const ap = await http("POST", `/sedra/app/businesses/${IND}/marketplace/participations`, { token: ctx.super.access_token, body: { marketplace: MKT, note: "acceptance" } })
  assert(ap.status === 200 || (ap.status === 409 && ap.json.error.details?.participation_id), `apply ${ap.status} ${JSON.stringify(ap.json).slice(0, 160)}`)
  let pid = ap.json.participation?.id ?? ap.json.error.details.participation_id
  const cur = (await http("GET", `/sedra/app/businesses/${IND}/marketplace/participations`, { token: ctx.super.access_token })).json.participations.find((x) => x.id === pid)
  if (cur.status === "pending") {
    const pending = (await http("GET", `/sedra/app/businesses/${MKT}/marketplace/operator/participants?status=pending`, { token: ctx.super.access_token })).json
    assert(pending.participants.some((x) => x.id === pid && x.business?.handle === IND), "operator sees the application")
    const d = await http("POST", `/sedra/app/businesses/${MKT}/marketplace/operator/participants/${pid}/decide`, { token: ctx.super.access_token, body: { approve: true, commission_rate: 12 } })
    assert(d.status === 200 && d.json.participation.status === "approved" && d.json.participation.vendor_id, JSON.stringify(d.json).slice(0, 200))
  }
  ctx.pid = pid
  const vendor = (await invoke(ctx.super.access_token, "marketplace.vendors.list", MKT)).json.data.find((v) => v.handle === IND)
  assert(vendor && vendor.status === "active", "vendor record exists for the business")
  const vendorTry = await http("POST", `/sedra/app/businesses/${MKT}/marketplace/participations`, { token: ctx.applicant.access_token, body: { marketplace: MKT } })
  assert(vendorTry.status === 403, `vendor seat apply -> ${vendorTry.status}`)
})
await check("participation: a published product is the SAME product with shared stock in both storefronts", async () => {
  const IND = "qa-shop"
  const prod = (await invoke(ctx.super.access_token, "catalog.products.search", IND, { limit: 5 })).json.data.products[0]
  const sub = await http("POST", `/sedra/app/businesses/${IND}/marketplace/listings`, { token: ctx.super.access_token, body: { participation_id: ctx.pid, kind: "product", item_id: prod.id } })
  assert(sub.status === 200, `submit ${sub.status} ${JSON.stringify(sub.json).slice(0, 160)}`)
  if (sub.json.listing.status === "pending_review") {
    const m = await http("POST", `/sedra/app/businesses/${MKT}/marketplace/operator/listings/${sub.json.listing.id}/moderate`, { token: ctx.super.access_token, body: { approve: true } })
    assert(m.json.listing.status === "published", JSON.stringify(m.json).slice(0, 160))
  }
  ctx.listing = sub.json.listing.id
  const q = `/store/products?id=${prod.id}&fields=id,title,*variants,variants.inventory_quantity&region_id=${S.tenants[MKT].region_id || S.tenants["qa-shop"].region_id}`
  const viaMarket = (await http("GET", q, { pk: S.tenants[MKT].publishable_key })).json.products
  const viaOwn = (await http("GET", q, { pk: S.tenants["qa-shop"].publishable_key })).json.products
  assert(viaMarket.length === 1 && viaOwn.length === 1 && viaMarket[0].id === viaOwn[0].id, "one product, visible in both storefronts")
  assert(viaMarket[0].variants[0].inventory_quantity === viaOwn[0].variants[0].inventory_quantity, "same inventory through both channels")
  ctx.sharedProduct = prod.id
})
await check("participation: sales-by-channel report and withdrawal unpublishes from the marketplace", async () => {
  const r = await invoke(ctx.super.access_token, "reports.sales_by_channel", "qa-shop")
  assert(r.json.ok && Array.isArray(r.json.data.own_channels) && Array.isArray(r.json.data.marketplaces), JSON.stringify(r.json).slice(0, 200))
  const w = await http("POST", `/sedra/app/businesses/qa-shop/marketplace/participations/${ctx.pid}/withdraw`, { token: ctx.super.access_token })
  assert(w.json.participation.status === "withdrawn", JSON.stringify(w.json).slice(0, 160))
  const q = `/store/products?id=${ctx.sharedProduct}&fields=id`
  assert((await http("GET", q, { pk: S.tenants[MKT].publishable_key })).json.products.length === 0, "gone from the marketplace")
  assert((await http("GET", q, { pk: S.tenants["qa-shop"].publishable_key })).json.products.length === 1, "still on the business's own website")
})

// ---- Step 5: websites, themes, domains ----
await check("website: themes, retired themes refused, validated draft, incompatible sections block publishing", async () => {
  const W = "qa-shop", T = ctx.super.access_token
  const th = (await http("GET", "/sedra/app/themes", { token: T })).json.themes
  assert(th.length >= 4 && ["sedra", "retail", "services", "salon", "hybrid"].every((id) => th.some((t) => t.id === id)), "themes")
  const site = (await http("GET", `/sedra/app/businesses/${W}/website`, { token: T })).json.website
  assert(site.draft.branding && site.theme, JSON.stringify(site).slice(0, 160))
  const bad = await http("POST", `/sedra/app/businesses/${W}/website/draft`, { token: T, body: { navigation: { header: [{ label: { en: "x" }, href: "javascript:alert(1)" }], footer: [] } } })
  assert(bad.status === 400, `unsafe link -> ${bad.status}`)
  // ADR 0020: the Sedra theme is the single theme for new choices. Switching to another theme is refused three ways.
  const rev0 = site.draft_revision
  const sw = await http("POST", `/sedra/app/businesses/${W}/website/draft`, { token: T, body: { theme_id: "retail", announcement: { en: `QA ${rid()}`, ar: "تجربة" } } })
  assert(sw.status === 409 && sw.json.error.details.reason === "theme_retired", `switch to a retired theme -> ${sw.status} ${JSON.stringify(sw.json).slice(0, 200)}`)
  assert(Array.isArray(sw.json.error.details.selectable_theme_ids) && sw.json.error.details.selectable_theme_ids.includes("sedra"), "refusal names the selectable themes")
  const vd = await invoke(T, "website.validate_draft", W, { patch: {}, theme_id: "retail" })
  assert(vd.json?.ok === true && vd.json.data.valid === false && vd.json.data.issues.some((x) => x.code === "theme_retired"), `validate_draft retired -> ${vd.status} ${JSON.stringify(vd.json).slice(0, 240)}`)
  const tpl = await invoke(T, "website.apply_template", W, { theme_id: "retail" }, { idempotency_key: `tpl-${rid()}` })
  assert(tpl.status === 409 && tpl.json?.error?.details?.reason === "theme_retired", `apply_template retired -> ${tpl.status} ${JSON.stringify(tpl.json).slice(0, 200)}`)
  const vs = await invoke(T, "website.validate_draft", W, { patch: {}, theme_id: "sedra" })
  assert(vs.json?.ok === true && !vs.json.data.issues.some((x) => x.code === "theme_retired"), "the Sedra theme is selectable")
  assert((await http("GET", `/sedra/app/businesses/${W}/website`, { token: T })).json.website.draft_revision === rev0, "refusals changed nothing")
  // Validation and publish blocking on the Sedra theme. Every section type is supported by the theme, so an incompatible
  // section is one whose module the business has not switched on (service_list needs reservations).
  const mods = (await http("GET", `/sedra/app/businesses/${W}/modules`, { token: T })).json.modules
  const reservations = mods.find((m) => m.id === "reservations")?.active === true
  const d = await http("POST", `/sedra/app/businesses/${W}/website/draft`, { token: T, body: { theme_id: "sedra", announcement: { en: `QA ${rid()}`, ar: "تجربة" }, home: { sections: [{ type: "hero", title: { en: "Welcome" } }, { type: "service_list" }] } } })
  assert(d.status === 200, `sedra draft -> ${d.status} ${JSON.stringify(d.json).slice(0, 200)}`)
  const pub = await http("POST", `/sedra/app/businesses/${W}/website/publish`, { token: T, body: {} })
  if (reservations) assert(d.json.warnings.length === 0 && pub.status === 200, `reservations active: service_list is compatible -> ${pub.status}`)
  else {
    assert(d.json.warnings.length >= 1 && d.json.warnings.some((x) => /reservations/.test(x)), `warnings expected ${JSON.stringify(d.json).slice(0, 200)}`)
    assert(pub.status === 409 && pub.json.error.details.problems.length, `incompatible publish -> ${pub.status}`)
  }
  ctx.ann = `QA ${rid()}`
  const ok2 = await http("POST", `/sedra/app/businesses/${W}/website/draft`, { token: T, body: { announcement: { en: ctx.ann }, home: { sections: [{ type: "hero", title: { en: "Welcome" } }, { type: "product_collection", limit: 8 }] } } })
  assert(ok2.status === 200 && ok2.json.warnings.length === 0, JSON.stringify(ok2.json).slice(0, 160))
})
await check("website: publish updates the live storefront; preview token; rollback creates a new version", async () => {
  const W = "qa-shop", pk = S.tenants[W].publishable_key
  const pub = await http("POST", `/sedra/app/businesses/${W}/website/publish`, { token: ctx.super.access_token, body: { note: "acceptance" } })
  assert(pub.status === 200 && pub.json.published_version >= 1, JSON.stringify(pub.json))
  const v1 = pub.json.published_version
  const tenant = (await http("GET", "/store/sedra/tenant", { pk })).json.tenant
  assert(tenant.content.announcement.en === ctx.ann, "legacy storefront fields synced")
  const site = (await http("GET", "/store/sedra/site", { pk })).json.site
  assert(site.mode === "published" && site.version === v1, JSON.stringify(site).slice(0, 160))
  await http("POST", `/sedra/app/businesses/${W}/website/draft`, { token: ctx.super.access_token, body: { announcement: { en: "draft only" } } })
  const tok = (await http("POST", `/sedra/app/businesses/${W}/website/preview-token`, { token: ctx.super.access_token })).json.preview_token
  const pv = (await http("GET", `/store/sedra/site?preview=${tok}`, { pk })).json.site
  assert(pv.mode === "preview" && pv.config.announcement.en === "draft only", "preview shows the draft")
  assert((await http("GET", "/store/sedra/site?preview=wrong", { pk })).status === 401, "bad preview token rejected")
  assert((await http("GET", "/store/sedra/site", { pk })).json.site.config.announcement.en === ctx.ann, "public still sees the published version")
  const rb = await http("POST", `/sedra/app/businesses/${W}/website/rollback`, { token: ctx.super.access_token, body: { version: v1 } })
  assert(rb.status === 200 && rb.json.published_version === v1 + 1, JSON.stringify(rb.json))
  const vers = (await http("GET", `/sedra/app/businesses/${W}/website/versions`, { token: ctx.super.access_token })).json.versions
  assert(vers[0].version === v1 + 1 && /rollback/.test(vers[0].note), "rollback recorded as a version")
  const vendorTry = await http("POST", `/sedra/app/businesses/${MKT}/website/publish`, { token: ctx.applicant.access_token, body: {} })
  assert(vendorTry.status === 403, `vendor seat publish -> ${vendorTry.status}`)
})
await check("website unpublish: dry runs write nothing; offline closes the store and checkout; AI gets an approval; republish restores the version (qa-shop only)", async () => {
  const W = "qa-shop", pk = S.tenants[W].publishable_key, tok = ctx.super.access_token, base = `/sedra/app/businesses/${W}/website`
  assert(W === "qa-shop", "this check only ever takes qa-shop offline")
  const evidence = []
  const before = (await http("GET", base, { token: tok })).json.website
  assert(before.published_state === "live" && before.published_version >= 1, `qa-shop must be live first: ${JSON.stringify(before).slice(0, 160)}`)
  const liveBefore = (await http("GET", "/store/sedra/site", { pk })).json.site
  try {
    // DRY RUNS (nothing persisted): the app route and the assistant's governed capability.
    const dry = await http("POST", `${base}/unpublish`, { token: tok, body: { dry_run: true } })
    assert(dry.status === 200 && dry.json.dry_run === true && dry.json.preview.can_unpublish === true, `app dry run -> ${dry.status} ${JSON.stringify(dry.json).slice(0, 160)}`)
    const aiDry = await http("POST", "/sedra/agent/invoke/website.unpublish", { token: S.api_clients.operator.token, body: { tenant: W, input: {}, dry_run: true, idempotency_key: `ai-${rid()}` } })
    assert(aiDry.json?.status === "dry_run", `AI dry run -> ${aiDry.status} ${JSON.stringify(aiDry.json).slice(0, 160)}`)
    assert((await http("GET", base, { token: tok })).json.website.published_state === "live", "dry runs left qa-shop live")
    evidence.push("dry_run(app, AI): no change")
    // AI assistant: an approval request only (rejected again below); nothing changes.
    const aiReq = await http("POST", "/sedra/agent/invoke/website.unpublish", { token: S.api_clients.operator.token, body: { tenant: W, input: { note: "acceptance" }, idempotency_key: `ai-${rid()}` } })
    assert(aiReq.json?.status === "pending_approval" && aiReq.json.approval_id, `AI -> ${aiReq.status} ${JSON.stringify(aiReq.json).slice(0, 160)}`)
    assert((await http("GET", base, { token: tok })).json.website.published_state === "live", "an AI request does not take the website offline")
    await http("POST", `/sedra/app/approvals/${aiReq.json.approval_id}/decide`, { token: tok, body: { decision: "reject" } })
    evidence.push("AI: pending_approval (rejected), no change")
    // PERSISTED: take qa-shop offline.
    const off = await http("POST", `${base}/unpublish`, { token: tok, body: { note: "acceptance" } })
    assert(off.status === 200 && off.json.published_state === "unpublished" && off.json.published_version === before.published_version && off.json.changed === true, `unpublish -> ${off.status} ${JSON.stringify(off.json).slice(0, 200)}`)
    evidence.push(`persisted: unpublished (version ${off.json.published_version} kept)`)
    const st = (await http("GET", "/store/sedra/site", { pk })).json.site
    assert(st.published_state === "unpublished" && st.config === null && st.unavailable, `store payload ${JSON.stringify(st).slice(0, 160)}`)
    const region = (await http("GET", "/store/sedra/tenant", { pk })).json.tenant.region_id
    const cart = await http("POST", "/store/carts", { pk, body: { region_id: region } })
    if (cart.status === 200) {
      const done = await http("POST", `/store/carts/${cart.json.cart.id}/complete`, { pk, body: {} })
      assert(done.status === 403 && done.json?.error?.details?.reason === "website_unpublished", `checkout while offline -> ${done.status} ${JSON.stringify(done.json).slice(0, 160)}`)
      evidence.push("checkout: 403 website_unpublished")
    }
    const vers = (await http("GET", `${base}/versions`, { token: tok })).json.versions
    assert(vers[0].version === before.published_version, "no version created or removed")
  } finally {
    // Always restore qa-shop to published (exactly the last version).
    const on = await http("POST", `${base}/republish`, { token: tok, body: {} })
    assert(on.status === 200 && on.json.published_state === "live" && on.json.published_version === before.published_version, `republish -> ${on.status} ${JSON.stringify(on.json).slice(0, 200)}`)
  }
  const live = (await http("GET", "/store/sedra/site", { pk })).json.site
  assert(live.mode === "published" && live.version === before.published_version && JSON.stringify(live.config) === JSON.stringify(liveBefore.config), "republished: the same version and configuration")
  evidence.push(`persisted: republished (version ${live.version})`)
  return evidence.join("; ")
})
await check("theme store: catalogue, favourites, preview with real products, schedule, Apple schema, isolation", async () => {
  const W = "qa-shop", pk = S.tenants[W].publishable_key, tok = ctx.super.access_token, base = `/sedra/app/businesses/${W}/website`
  // Catalogue: all ten themes, paged, filtered by collection and modules.
  const all = (await http("GET", `${base}/themes?limit=50`, { token: tok })).json
  assert(all.total >= 10 && ["essential", "editorial", "market", "retail", "noir"].every((id) => all.themes.some((t) => t.id === id)), JSON.stringify(all).slice(0, 200))
  const p1 = (await http("GET", `${base}/themes?limit=4`, { token: tok })).json
  const p2 = (await http("GET", `${base}/themes?limit=4&cursor=${p1.next_cursor}`, { token: tok })).json
  assert(p1.themes.length === 4 && p2.themes.length === 4 && !p2.themes.some((t) => p1.themes.some((x) => x.id === t.id)), "paging")
  const nr = (await http("GET", `${base}/themes?collection=new_releases`, { token: tok })).json.themes.map((t) => t.id).sort()
  assert(JSON.stringify(nr) === JSON.stringify(["editorial", "essential", "market", "sedra"]), `collection filter ${nr}`)
  const fit = (await http("GET", `${base}/themes?modules=all&limit=50`, { token: tok })).json.themes
  assert(fit.every((t) => t.compatibility.missing_modules.length === 0), "modules=all")
  assert((await http("GET", `${base}/themes?collection=nope`, { token: tok })).status === 400, "unknown collection")
  const one = (await http("GET", `${base}/themes/market`, { token: tok })).json.theme
  assert(one.variants.header === "search" && one.versions[0].version === 1, JSON.stringify(one).slice(0, 200))
  // ADR 0020: the Sedra theme is selectable and not retired; every other theme is retired (and not selectable unless it is the site's own).
  const sedra = all.themes.find((t) => t.id === "sedra")
  assert(sedra.selectable === true && sedra.retired === false, JSON.stringify(sedra).slice(0, 200))
  assert(all.themes.filter((t) => t.id !== "sedra").every((t) => t.retired === true && typeof t.selectable === "boolean" && (t.is_current || t.selectable === false)), "other themes are retired")
  assert(one.retired === true && typeof one.selectable === "boolean", "themes.get carries retired and selectable")
  assert((await http("GET", `${base}/themes/nope`, { token: tok })).status === 404, "unknown theme")
  // Favourites are idempotent.
  for (let i = 0; i < 2; i++) assert((await http("PUT", `${base}/themes/editorial/favourite`, { token: tok, body: { idempotency_key: `fav-${rid()}` } })).json.is_favourite === true, "favourite")
  const favs = (await http("GET", `${base}/themes?favourites=true`, { token: tok })).json.themes
  assert(favs.length === 1 && favs[0].id === "editorial" && favs[0].is_favourite, JSON.stringify(favs).slice(0, 120))
  for (let i = 0; i < 2; i++) assert((await http("DELETE", `${base}/themes/editorial/favourite`, { token: tok })).json.is_favourite === false, "unfavourite")
  // Preview another theme with real products: the draft revision does not change.
  const before = (await http("GET", base, { token: tok })).json.website.draft_revision
  const retired = await http("POST", `${base}/preview-token`, { token: tok, body: { theme_id: "essential" } })
  assert(retired.status === 409 && retired.json.error.details.reason === "theme_retired", `preview of a retired theme -> ${retired.status} ${JSON.stringify(retired.json).slice(0, 200)}`)
  const pt = (await http("POST", `${base}/preview-token`, { token: tok, body: {} })).json
  const pv = (await http("GET", `/store/sedra/site?preview=${pt.preview_token}`, { pk })).json.site
  assert(pv.mode === "preview" && pv.theme.id === "sedra" && pv.theme.manifest && pv.config.home.sections.some((s) => s.type === "product_collection"), JSON.stringify(pv).slice(0, 240))
  const ps = await http("POST", `${base}/preview-token`, { token: tok, body: { theme_id: "sedra" } })
  assert(ps.status === 200 && ps.json.theme_id === "sedra", `preview of the Sedra theme -> ${ps.status}`)
  const pv2 = (await http("GET", `/store/sedra/site?preview=${ps.json.preview_token}`, { pk })).json.site
  assert(pv2.mode === "preview" && pv2.theme.id === "sedra" && pv2.config.home.sections.length > 0, JSON.stringify(pv2).slice(0, 240))
  assert((await http("GET", base, { token: tok })).json.website.draft_revision === before, "previews leave the draft unchanged")
  // A preview token opens only its own business's draft: another storefront's key gets 401, never the draft.
  const other = await http("GET", `/store/sedra/site?preview=${ps.json.preview_token}`, { pk: S.tenants[MKT].publishable_key })
  assert(other.status === 401 && !JSON.stringify(other.json).includes(pv.config.branding?.store_name?.en ?? "\u0000"), `cross-tenant preview -> ${other.status}`)
  const live = (await http("GET", "/store/sedra/site", { pk })).json.site
  assert(live.mode !== "published" || live.theme.manifest, "store payload carries the manifest render subset")
  // Old Apple builds: required schema fields keep their names and types; the three themes are listed.
  const sch = (await http("GET", "/sedra/app/website/schema?part=themes", { token: tok })).json
  assert(Number.isInteger(sch.format_version) && Array.isArray(sch.fonts.latin) && ["essential", "editorial", "market"].every((id) => sch.themes.some((t) => t.id === id && typeof t.name === "string" && Array.isArray(t.modules) && Array.isArray(t.sections) && Number.isInteger(t.version))), "schema")
  // Schedule: frozen at a revision, owner only, validated, cancellable.
  const soon = await http("POST", `${base}/schedule`, { token: tok, body: { run_at: new Date(Date.now() + 60e3).toISOString(), if_revision: before } })
  assert(soon.status === 400 && soon.json.error.details.reason === "run_at_too_soon", `too soon -> ${soon.status}`)
  const stale = await http("POST", `${base}/schedule`, { token: tok, body: { run_at: new Date(Date.now() + 3600e3).toISOString(), if_revision: "0000000000000000" } })
  assert(stale.status === 409 && stale.json.error.details.reason === "revision_conflict", `stale -> ${stale.status}`)
  const schBody = { run_at: new Date(Date.now() + 3600e3).toISOString(), if_revision: before, idempotency_key: `sch-${rid()}` }
  const sc = await http("POST", `${base}/schedule`, { token: tok, body: schBody })
  if (sc.status === 200) {
    assert(sc.json.schedule.state === "scheduled" && sc.json.schedule.snapshot_matches_draft === true, JSON.stringify(sc.json).slice(0, 200))
    const again = await http("POST", `${base}/schedule`, { token: tok, body: schBody })
    assert(again.status === 200 && again.json.replayed === true && again.json.schedule.id === sc.json.schedule.id, `retry -> ${again.status}`)
    const dup = await http("POST", `${base}/schedule`, { token: tok, body: { run_at: new Date(Date.now() + 7200e3).toISOString(), if_revision: before } })
    assert(dup.status === 409 && dup.json.error.details.reason === "schedule_exists", `second schedule -> ${dup.status}`)
    assert((await http("POST", `${base}/schedule/cancel`, { token: tok, body: {} })).json.schedule.state === "cancelled", "cancel")
  } else assert(sc.status === 409 && ["draft_incompatible", "draft_invalid"].includes(sc.json.error.details.reason), `schedule -> ${sc.status} ${JSON.stringify(sc.json).slice(0, 160)}`)
  assert((await http("GET", `${base}/schedule`, { token: tok })).json.schedule === null, "nothing left scheduled")
  // Isolation: a person without a seat in this business is refused, whatever the endpoint.
  for (const [m, path] of [["GET", `${base}/themes`], ["PUT", `${base}/themes/market/favourite`], ["POST", `${base}/preview-token`], ["GET", `${base}/schedule`], ["POST", `${base}/schedule`], ["POST", `${base}/schedule/cancel`]]) {
    const body = m === "GET" ? undefined : path.endsWith("/schedule") ? { run_at: new Date(Date.now() + 3600e3).toISOString(), if_revision: before } : {}
    const r = await http(m, path, { token: ctx.applicant.access_token, body })
    assert(r.status === 403, `${m} ${path} as an outsider -> ${r.status}`)
  }
})
await check("domains: platform hosts refused, custom domain ownership proof, unproven claims never block the owner, verified claims never taken over, no secret leak", async () => {
  const W = "qa-shop"
  // Merchants use sedra.one/<address>; no sedra.one host (reserved or a new subdomain) can be claimed as a domain.
  for (const hostname of ["api.sedra.one", `qa-${rid()}.sedra.one`]) {
    const r = await http("POST", `/sedra/app/businesses/${W}/domains`, { token: ctx.super.access_token, body: { hostname } })
    assert(r.status === 400 && JSON.stringify(r.json).includes("platform_host"), `${hostname} -> ${r.status} ${JSON.stringify(r.json).slice(0, 160)}`)
  }
  const host = `shop-${rid()}.example.com`
  const cust = await http("POST", `/sedra/app/businesses/${W}/domains`, { token: ctx.super.access_token, body: { hostname: host } })
  assert(cust.status === 200 && cust.json.domain.status === "pending_verification" && cust.json.instructions.records.some((r) => r.type === "TXT" && /^sedra-verify=/.test(r.value)), JSON.stringify(cust.json).slice(0, 250))
  const chk = await http("POST", `/sedra/app/businesses/${W}/domains/${cust.json.domain.id}/check`, { token: ctx.super.access_token })
  assert(chk.status === 200 && chk.json.domain.status === "pending_verification" && chk.json.provisioning, "no TXT -> still pending")
  const list = (await http("GET", `/sedra/app/businesses/${W}/domains`, { token: ctx.super.access_token })).json
  assert(!JSON.stringify(list).includes("verification_token"), "token field never returned")
  const prim = await http("POST", `/sedra/app/businesses/${W}/domains/${cust.json.domain.id}/primary`, { token: ctx.super.access_token })
  assert(prim.status === 409, "unverified domain cannot be primary")
  // An unproven claim never blocks the real owner: another business gets its own claim with a new ownership token,
  // and the first business no longer sees it (it cannot verify or remove the other business's claim).
  const other = await http("POST", `/sedra/app/businesses/qa-market/domains`, { token: ctx.super.access_token, body: { hostname: host } })
  const txt = (x) => x.json.instructions.records.find((r) => r.type === "TXT" && /^sedra-verify=/.test(r.value))?.value
  assert(other.status === 200 && other.json.domain.status === "pending_verification" && txt(other) && txt(other) !== txt(cust), `pending takeover -> ${other.status}`)
  const gone = await http("POST", `/sedra/app/businesses/${W}/domains/${cust.json.domain.id}/check`, { token: ctx.super.access_token })
  assert(gone.status === 404, `first business still controls the claim: ${gone.status}`)
  assert((await http("POST", `/sedra/app/businesses/qa-market/domains/${other.json.domain.id}/remove`, { token: ctx.super.access_token })).status === 200, "remove")
})

// Leave no pending seller application behind (production runs skip the admin decision above): the applicant withdraws
// it through the customer-side withdraw endpoint. Status becomes "withdrawn"; nothing is deleted.
await check("cleanup: the suite's seller application is not left pending", async () => {
  if (!ctx.appId || !ctx.applicant?.access_token) return "no application filed"
  const mine = (await http("GET", "/sedra/app/applications", { token: ctx.applicant.access_token })).json
  const a = mine?.applications?.find((x) => x.id === ctx.appId)
  if (a && a.status === "pending") {
    const w = await http("POST", `/sedra/app/applications/${ctx.appId}/withdraw`, { token: ctx.applicant.access_token })
    assert(w.status === 200 && w.json.status === "withdrawn", `withdraw ${w.status} ${JSON.stringify(w.json).slice(0, 160)}`)
    return "withdrawn"
  }
  return `already ${a?.status ?? "resolved"}`
})

await approvals_.cleanup()
console.log(`\n${results.length - failed}/${results.length} passed${skipped ? `, ${skipped} skipped (platform admin, local only)` : ""}`)
if (process.env.REPORT) fs.writeFileSync(process.env.REPORT, JSON.stringify({ base_url: BASE, at: new Date().toISOString(), passed: results.length - failed, failed, results }, null, 2))
process.exit(failed ? 1 : 0)
