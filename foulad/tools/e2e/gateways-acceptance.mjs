/**
 * Merchant gateway flow end to end, LOCAL ONLY, against a stand-in Tap server (no provider credentials exist yet):
 * connect + verify + enable a Tap sandbox account on qa-shop, checkout through the hosted page, return, server-side
 * confirmation, refund (approval), reconciliation, and refusal of unconfirmed or mismatched payments.
 * The backend must run with TAP_API_URL=http://localhost:9311 and SEDRA_PUBLIC_API_URL=http://localhost:9000.
 *   DEV_AUTH_SECRET=... node gateways-acceptance.mjs
 */
import http from "node:http"
import fs from "node:fs"
import crypto from "node:crypto"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
if (!/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)) { console.error("gateways-acceptance runs only against a local backend"); process.exit(2) }
const S = JSON.parse(fs.readFileSync(process.env.SECRETS || "../../apps/backend/.seed-secrets.json", "utf8"))
const QA = "qa-shop", PK = S.tenants[QA].publishable_key
const rid = () => crypto.randomBytes(5).toString("hex")
let failed = 0, total = 0
const check = async (n, f) => { total++; try { await f(); console.log(`ok   ${n}`) } catch (e) { failed++; console.log(`FAIL ${n}: ${e?.message ?? e}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }

// ---- stand-in Tap API ----
const charges = new Map(), refunds = []
const tap = http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    const send = (code, j) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(j)) }
    if (!/^Bearer sk_test_/.test(req.headers.authorization ?? "")) return send(401, { errors: [{ description: "bad key" }] })
    if (req.method === "POST" && req.url === "/v2/charges/list") return send(200, { charges: [] })
    if (req.method === "POST" && req.url === "/v2/charges") {
      const body = JSON.parse(b); const id = `chg_${rid()}`
      charges.set(id, { id, status: "INITIATED", amount: body.amount, currency: body.currency, reference: body.reference, transaction: { url: `https://checkout.payments.tap.company?mode=page&token=${id}`, created: String(Date.now()) } })
      return send(200, charges.get(id))
    }
    const m = req.url.match(/^\/v2\/charges\/(chg_[a-f0-9]+)$/)
    if (req.method === "GET" && m) return charges.has(m[1]) ? send(200, charges.get(m[1])) : send(404, {})
    if (req.method === "POST" && req.url === "/v2/refunds") { const body = JSON.parse(b); refunds.push(body); const ch = charges.get(body.charge_id); if (ch) ch.refunds = { amount: (ch.refunds?.amount ?? 0) + body.amount }; return send(200, { id: `re_${rid()}`, status: "REFUNDED" }) }
    send(404, {})
  })
}).listen(9311)

async function call(method, path, { token, pk, body, redirect } = {}) {
  for (let i = 0; i < 8; i++) {
    const r = await fetch(BASE + path, { method, redirect: redirect ?? "follow", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const j = await r.json().catch(() => null)
    if (j?.error?.code === "rate_limited") { await new Promise((x) => setTimeout(x, 8000)); continue }
    return { status: r.status, json: j, headers: r.headers }
  }
}
const admin = (await call("POST", "/sedra/app/auth/dev", { body: { secret: process.env.DEV_AUTH_SECRET, email: process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test", device_name: "gateways" } })).json.access_token
const T = `/sedra/app/businesses/${QA}/payments/accounts`

let account
await check("tap sandbox account: live keys refused, connect, verify with the provider, enable", async () => {
  const list = (await call("GET", T, { token: admin })).json
  for (const a of (list.accounts ?? list).filter?.((a) => a.provider === "tap") ?? []) await call("POST", `${T}/${a.id}/remove`, { token: admin })
  const live = await call("POST", T, { token: admin, body: { provider: "tap", mode: "sandbox", config: { secret_key: "sk_live_abcdefgh123", publishable_key: "pk_live_abcdefgh123" } } })
  assert(live.status === 400, `live key in sandbox ${live.status}`)
  const c = await call("POST", T, { token: admin, body: { provider: "tap", mode: "sandbox", config: { secret_key: "sk_test_abcdefgh123", publishable_key: "pk_test_abcdefgh123" } } })
  assert(c.status === 200, `create ${c.status} ${JSON.stringify(c.json).slice(0, 200)}`)
  account = c.json.account ?? c.json
  assert(account.implementation === "implemented_pending_verification" && JSON.stringify(c.json).indexOf("sk_test_abcdefgh123") === -1, "secret never echoed")
  const v = await call("POST", `${T}/${account.id}/verify`, { token: admin })
  assert(v.json.verified === true, `verify ${JSON.stringify(v.json).slice(0, 200)}`)
  const e = await call("POST", `${T}/${account.id}/enable`, { token: admin })
  assert(e.status === 200, `enable ${e.status} ${JSON.stringify(e.json).slice(0, 200)}`)
  const pp = await call("GET", "/store/sedra/payment-providers", { pk: PK })
  assert(pp.json.payment_providers.some((p) => p.id === "pp_tap-sandbox_sedra"), "offered at checkout")
  const liveAcct = await call("POST", T, { token: admin, body: { provider: "credimax", mode: "live", config: { merchant_id: "FOULAD", api_password: "x" } } })
  assert(liveAcct.status === 403, `live account ${liveAcct.status}`)
})

async function cartReady() {
  const tn = (await call("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
  const cart = (await call("POST", "/store/carts", { pk: PK, body: { region_id: tn.region_id, email: `buyer-${rid()}@example.com` } })).json.cart
  const prods = (await call("GET", `/store/products?region_id=${tn.region_id}&limit=20&fields=*variants.calculated_price,variants.inventory_quantity,variants.manage_inventory`, { pk: PK })).json.products
  const v = prods.flatMap((p) => p.variants).find((x) => !x.manage_inventory || x.inventory_quantity > 0)
  await call("POST", `/store/carts/${cart.id}/line-items`, { pk: PK, body: { variant_id: v.id, quantity: 1 } })
  const addr = { first_name: "QA", last_name: "Buyer", address_1: "Road 1", city: "Manama", country_code: "bh", phone: "+97300000000" }
  await call("POST", `/store/carts/${cart.id}`, { pk: PK, body: { shipping_address: addr, billing_address: addr } })
  const opt = (await call("GET", `/store/shipping-options?cart_id=${cart.id}`, { pk: PK })).json.shipping_options[0]
  await call("POST", `/store/carts/${cart.id}/shipping-methods`, { pk: PK, body: { option_id: opt.id } })
  const pc = (await call("POST", "/store/payment-collections", { pk: PK, body: { cart_id: cart.id } })).json.payment_collection
  return { cart, pc }
}

let order, charge
await check("hosted checkout: redirect to the provider; return alone never completes; server-confirmed capture does", async () => {
  const { cart, pc } = await cartReady()
  const bad = await call("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { pk: PK, body: { provider_id: "pp_tap-sandbox_sedra", data: { return_url: "https://evil.example.com/x" } } })
  assert(bad.status >= 400, `foreign return url accepted ${bad.status}`)
  const s = await call("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { pk: PK, body: { provider_id: "pp_tap-sandbox_sedra", data: { return_url: "http://localhost:8787/checkout/return" } } })
  const sess = s.json.payment_collection.payment_sessions.find((x) => x.provider_id === "pp_tap-sandbox_sedra")
  assert(/^https:\/\/checkout\.payments\.tap\.company/.test(sess.data.redirect_url), `redirect ${JSON.stringify(sess?.data).slice(0, 200)}`)
  charge = sess.data.provider_ref
  // Shopper comes back but has not paid: completing must fail.
  const back = await call("GET", `/sedra/payments/return/${sess.id}?tap_id=${charge}`, { redirect: "manual" })
  assert(back.status === 303 && back.headers.get("location").startsWith("http://localhost:8787/checkout/return"), `return ${back.status} ${back.headers.get("location")}`)
  const early = await call("POST", `/store/carts/${cart.id}/complete`, { pk: PK })
  assert(early.json?.type !== "order", "completed without a confirmed payment")
  // The provider captures; the same return now completes.
  charges.get(charge).status = "CAPTURED"
  const done = await call("POST", `/store/carts/${cart.id}/complete`, { pk: PK })
  assert(done.json?.type === "order", `complete ${JSON.stringify(done.json).slice(0, 200)}`)
  order = done.json.order
  const g = await call("POST", "/sedra/app/invoke/orders.get", { token: admin, body: { tenant: QA, input: { id: order.id } } })
  const pay = g.json.data.payments[0]
  assert(pay.provider_id === "pp_tap-sandbox_sedra" && pay.status === "captured" && pay.is_sandbox === true && g.json.data.is_sandbox === true, JSON.stringify(g.json.data.payments))
})

await check("tampered amount at the provider is refused", async () => {
  const { cart, pc } = await cartReady()
  const s = await call("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { pk: PK, body: { provider_id: "pp_tap-sandbox_sedra", data: { return_url: "http://localhost:8787/checkout/return" } } })
  const sess = s.json.payment_collection.payment_sessions.find((x) => x.provider_id === "pp_tap-sandbox_sedra")
  const ch = charges.get(sess.data.provider_ref); ch.status = "CAPTURED"; ch.amount = 0.001
  const done = await call("POST", `/store/carts/${cart.id}/complete`, { pk: PK })
  assert(done.json?.type !== "order", "order completed with a wrong amount")
})

await check("refund goes through approval, then to the provider; reconciliation matches", async () => {
  const r = await call("POST", "/sedra/app/invoke/orders.refund", { token: admin, body: { tenant: QA, input: { order_id: order.id, amount: 0.5, note: "QA partial refund" }, idempotency_key: `rf-${rid()}` } })
  assert(r.status === 202 && r.json.status === "pending_approval", `refund ${r.status}`)
  const id = r.json.approval_id ?? r.json.data?.approval_id ?? r.json.approval?.id ?? r.json.data?.approval?.id
  const d = await call("POST", `/sedra/app/approvals/${id}/decide`, { token: admin, body: { decision: "approve" } })
  assert(d.status === 200, `approve ${d.status} ${JSON.stringify(d.json).slice(0, 200)}`)
  assert(refunds.some((x) => x.charge_id === charge && x.amount === 0.5), `refund reached the provider: ${JSON.stringify(refunds)}`)
  const rec = await call("GET", `/sedra/app/businesses/${QA}/payments/reconciliation`, { token: admin })
  const row = rec.json.items.find((i) => i.provider_ref === charge)
  assert(row && row.result === "matched", `reconciliation ${JSON.stringify(row ?? rec.json.summary)}`)
})

await check("account removal stops the method at checkout", async () => {
  await call("POST", `${T}/${account.id}/remove`, { token: admin })
  const pp = await call("GET", "/store/sedra/payment-providers", { pk: PK })
  assert(!pp.json.payment_providers.some((p) => p.id === "pp_tap-sandbox_sedra"), "still offered")
})

tap.close()
console.log(`${total - failed}/${total} passed`)
process.exit(failed ? 1 : 0)
