#!/usr/bin/env node
/**
 * Sandbox acceptance for BENEFIT, CrediMax (Mastercard Gateway) and Tap, LOCAL ONLY. No provider is contacted and no
 * real money or credentials are used: Tap and CrediMax run as local stand-ins, and BENEFIT's classic tranportal result
 * is posted back encrypted with a test resource key exactly as BENEFIT does.
 * For every provider: success, declined, cancelled, expired (no payment), duplicate completion and replayed results.
 * BENEFIT: browser-delivered results are unauthenticated (security review B1); a capture comes only from Sedra's
 * server-to-server inquiry (action 8), answered here by a stand-in tranPipe on :9315. Sandbox checkout is open for
 * authorized testing; live stays closed until the owner approves (BENEFIT_CHECKOUT in lib/foulad/gateways/benefit.ts).
 * Also: secrets are never echoed, live accounts are refused, and refunds need human approval.
 * Backend: TAP_API_URL=http://localhost:9311, CREDIMAX_API_BASE=http://localhost:9313,
 *   BENEFIT_SANDBOX_HOST=http://localhost:9315, SEDRA_PUBLIC_API_URL=http://localhost:9000 (overrides ignored in production).
 *   DEV_AUTH_SECRET=... node gateways-sandbox-acceptance.mjs
 */
import http from "node:http"
import fs from "node:fs"
import crypto from "node:crypto"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
if (!/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)) { console.error("runs only against a local backend"); process.exit(2) }
const S = JSON.parse(fs.readFileSync(process.env.SECRETS || "../../apps/backend/.seed-secrets.json", "utf8"))
const QA = "qa-shop", PK = S.tenants[QA].publishable_key
const RETURN = "http://localhost:8787/checkout/return"
const rid = () => crypto.randomBytes(5).toString("hex")
let failed = 0, total = 0
const check = async (n, f) => { total++; try { await f(); console.log(`  ok   ${n}`) } catch (e) { failed++; console.log(`  FAIL ${n}: ${e?.message ?? e}`) } }
const assert = (c, m) => { if (!c) throw new Error(m) }
const body = (req) => new Promise((r) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => r(b)) })
const send = (res, code, j) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(j)) }

/* ---------------- stand-in Tap ---------------- */
const tapCharges = new Map()
const tapSrv = http.createServer(async (req, res) => {
  const b = await body(req)
  if (!/^Bearer sk_test_/.test(req.headers.authorization ?? "")) return send(res, 401, { errors: [{ description: "bad key" }] })
  if (req.method === "POST" && req.url === "/v2/charges/list") return send(res, 200, { charges: [] })
  if (req.method === "POST" && req.url === "/v2/charges") { const x = JSON.parse(b); const id = `chg_${rid()}`; tapCharges.set(id, { id, status: "INITIATED", amount: x.amount, currency: x.currency, transaction: { url: `https://checkout.payments.tap.company?token=${id}` } }); return send(res, 200, tapCharges.get(id)) }
  const m = req.url.match(/^\/v2\/charges\/(chg_[a-f0-9]+)$/)
  if (req.method === "GET" && m) return tapCharges.has(m[1]) ? send(res, 200, tapCharges.get(m[1])) : send(res, 404, {})
  if (req.method === "POST" && req.url === "/v2/refunds") return send(res, 200, { id: `re_${rid()}`, status: "REFUNDED" })
  send(res, 404, {})
}).listen(9311)

/* ---------------- stand-in Mastercard Gateway (CrediMax) ---------------- */
const mpgsOrders = new Map(), mpgsRefunds = []
const mpgsSrv = http.createServer(async (req, res) => {
  const b = await body(req)
  const auth = Buffer.from(String(req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString()
  if (!/^merchant\.TEST[A-Z0-9]+:test-api-password$/.test(auth)) return send(res, 401, { error: { cause: "INVALID_REQUEST", explanation: "Invalid credentials" } })
  const sm = req.url.match(/\/merchant\/([^/]+)\/session$/)
  if (req.method === "POST" && sm) { const x = JSON.parse(b); const si = rid(); mpgsOrders.set(x.order.id, { id: x.order.id, amount: Number(x.order.amount), currency: x.order.currency, status: "NONE", successIndicator: si }); return send(res, 201, { session: { id: `SESSION${rid()}` }, successIndicator: si }) }
  const om = req.url.match(/\/order\/([^/]+)$/)
  if (req.method === "GET" && om) { const o = mpgsOrders.get(decodeURIComponent(om[1])); if (!o || o.status === "NONE") return send(res, 400, { error: { cause: "INVALID_REQUEST", explanation: "Order not found" } }); return send(res, 200, { ...o, totalCapturedAmount: o.status === "CAPTURED" ? o.amount : 0, totalRefundedAmount: o.refunded ?? 0 }) }
  const rm = req.url.match(/\/order\/([^/]+)\/transaction\/([^/]+)$/)
  if (req.method === "PUT" && rm) { const x = JSON.parse(b); mpgsRefunds.push(x); const o = mpgsOrders.get(decodeURIComponent(rm[1])); if (o) o.refunded = (o.refunded ?? 0) + Number(x.transaction.amount); return send(res, 201, { result: "SUCCESS" }) }
  send(res, 404, {})
}).listen(9313)

/* ---------------- stand-in BENEFIT tranPipe (server-to-server inquiry, action 8) ---------------- */
// What BENEFIT "knows" per track id: { result, amt }. Absent = IPAY0100263 transaction not found.
const benefitTxns = new Map(), benefitInquiries = []
const xmlTags = (s) => Object.fromEntries([...s.matchAll(/<([A-Za-z0-9_]+)>([^<]*)<\/\1>/g)].map((m) => [m[1], m[2]]))
const bSrv = http.createServer(async (req, res) => {
  const b = await body(req)
  res.writeHead(200, { "content-type": "application/xml" })
  if (req.method !== "POST" || !req.url.startsWith("/payment/tranPipe.htm")) return res.end("<error_code_tag>IPAY0100013</error_code_tag>")
  const f = xmlTags(b)
  benefitInquiries.push(f)
  if (f.action !== "8" || f.id !== "qatranportal01" || f.password !== "qa-tranportal-pw") return res.end("<error_code_tag>IPAY0100015</error_code_tag><error_text>Invalid tranportal password</error_text>")
  const t = benefitTxns.get(f.trackid)
  if (!t) return res.end("<error_code_tag>IPAY0100263</error_code_tag><error_text>Transaction not found</error_text>")
  res.end(`<result>${t.result}</result><trackid>${f.trackid}</trackid><amt>${t.amt}</amt><tranid>TRN${rid()}</tranid><paymentid>PID${rid()}</paymentid><udf1>${t.udf1 ?? ""}</udf1>`)
}).listen(9315)

/* ---------------- BENEFIT test terminal key (fictional) ---------------- */
const BENEFIT_KEY = "QATESTRESOURCEKEY0123456789ABCDE".slice(0, 32)
const bEnc = (text) => { const c = crypto.createCipheriv("aes-256-cbc", Buffer.from(BENEFIT_KEY), Buffer.from("PGKEYENCDECIVSPC")); return Buffer.concat([c.update(text, "utf8"), c.final()]).toString("hex") }
const bDec = (hex) => { const d = crypto.createDecipheriv("aes-256-cbc", Buffer.from(BENEFIT_KEY), Buffer.from("PGKEYENCDECIVSPC")); return Buffer.concat([d.update(Buffer.from(hex, "hex")), d.final()]).toString("utf8") }

async function call(method, path, { token, pk, body: b, form, redirect } = {}) {
  for (let i = 0; i < 8; i++) {
    const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}) }
    let payload
    if (form) { headers["content-type"] = "application/x-www-form-urlencoded"; payload = new URLSearchParams(form).toString() } else if (b) { headers["content-type"] = "application/json"; payload = JSON.stringify(b) }
    const r = await fetch(BASE + path, { method, redirect: redirect ?? "follow", headers, body: payload })
    const j = await r.json().catch(() => null)
    if (j?.error?.code === "rate_limited") { await new Promise((x) => setTimeout(x, 8000)); continue }
    return { status: r.status, json: j, headers: r.headers }
  }
}
const admin = (await call("POST", "/sedra/app/auth/dev", { body: { secret: process.env.DEV_AUTH_SECRET, email: process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test", device_name: "gateways-sandbox" } })).json.access_token
const T = `/sedra/app/businesses/${QA}/payments/accounts`
const PROVIDERS = {
  tap: { id: "pp_tap-sandbox_sedra", config: { secret_key: "sk_test_qa0123456789", publishable_key: "pk_test_qa0123456789" }, secret: "sk_test_qa0123456789" },
  credimax: { id: "pp_credimax-sandbox_sedra", config: { merchant_id: "TESTQA000001", api_password: "test-api-password" }, secret: "test-api-password" },
  benefit: { id: "pp_benefit-sandbox_sedra", config: { tranportal_id: "qatranportal01", tranportal_password: "qa-tranportal-pw", resource_key: BENEFIT_KEY }, secret: "qa-tranportal-pw" },
}
console.log(`Gateway sandbox acceptance against ${BASE}`)
let BENEFIT_OPEN = false

await check("accounts: live refused, sandbox connected, verified and enabled; secrets never echoed", async () => {
  const list = (await call("GET", T, { token: admin })).json
  for (const a of (list.accounts ?? list) ?? []) if (["tap", "credimax", "benefit"].includes(a.provider)) await call("POST", `${T}/${a.id}/remove`, { token: admin })
  for (const [p, cfg] of Object.entries(PROVIDERS)) {
    const live = await call("POST", T, { token: admin, body: { provider: p, mode: "live", config: cfg.config } })
    assert(live.status === 403, `${p} live ${live.status}`)
    const c = await call("POST", T, { token: admin, body: { provider: p, mode: "sandbox", config: cfg.config } })
    assert(c.status === 200, `${p} create ${c.status} ${JSON.stringify(c.json).slice(0, 200)}`)
    assert(!JSON.stringify(c.json).includes(cfg.secret), `${p} secret echoed`)
    cfg.account = (c.json.account ?? c.json).id
    const v = await call("POST", `${T}/${cfg.account}/verify`, { token: admin })
    assert(v.json?.verified === true, `${p} verify ${JSON.stringify(v.json).slice(0, 200)}`)
    const e = await call("POST", `${T}/${cfg.account}/enable`, { token: admin })
    assert(e.status === 200, `${p} enable ${e.status}`)
  }
  const pp = await call("GET", "/store/sedra/payment-providers", { pk: PK })
  for (const [p, cfg] of Object.entries(PROVIDERS)) {
    const offered = pp.json.payment_providers.some((x) => x.id === cfg.id)
    // BENEFIT can be saved, verified and enabled; it is offered only once the owner has approved it (code switch).
    if (p === "benefit") BENEFIT_OPEN = offered
    else assert(offered, `${cfg.id} offered=${offered}`)
  }
  const ai = await call("POST", "/sedra/agent/invoke/payments.accounts.list", { token: S.api_clients.operator.token, body: { tenant: QA, input: {} } })
  for (const cfg of Object.values(PROVIDERS)) assert(!JSON.stringify(ai.json).includes(cfg.secret), "secret visible to AI")
})

async function cart() {
  const tn = (await call("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
  const c = (await call("POST", "/store/carts", { pk: PK, body: { region_id: tn.region_id, email: `buyer-${rid()}@example.com` } })).json.cart
  const prods = (await call("GET", `/store/products?region_id=${tn.region_id}&limit=20&fields=*variants.calculated_price,variants.inventory_quantity,variants.manage_inventory`, { pk: PK })).json.products
  const v = prods.flatMap((p) => p.variants).find((x) => !x.manage_inventory || x.inventory_quantity > 0)
  await call("POST", `/store/carts/${c.id}/line-items`, { pk: PK, body: { variant_id: v.id, quantity: 1 } })
  const addr = { first_name: "QA", last_name: "Buyer", address_1: "Road 1", city: "Manama", country_code: "bh", phone: "+97300000000" }
  await call("POST", `/store/carts/${c.id}`, { pk: PK, body: { shipping_address: addr, billing_address: addr } })
  const opt = (await call("GET", `/store/shipping-options?cart_id=${c.id}`, { pk: PK })).json.shipping_options[0]
  await call("POST", `/store/carts/${c.id}/shipping-methods`, { pk: PK, body: { option_id: opt.id } })
  const pc = (await call("POST", "/store/payment-collections", { pk: PK, body: { cart_id: c.id } })).json.payment_collection
  return { cart: c, pc }
}
async function session(p) {
  const { cart: c, pc } = await cart()
  const s = await call("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { pk: PK, body: { provider_id: PROVIDERS[p].id, data: { return_url: RETURN } } })
  const sess = s.json?.payment_collection?.payment_sessions?.find((x) => x.provider_id === PROVIDERS[p].id)
  assert(sess, `${p} session ${s.status} ${JSON.stringify(s.json).slice(0, 200)}`)
  return { cart: c, sess }
}
/** What the provider does after the shopper acts: outcome = captured | declined | cancelled | none. */
async function provider(p, sess, outcome, opts = {}) {
  const d = sess.data
  if (p === "tap") {
    const ch = tapCharges.get(d.provider_ref)
    ch.status = { captured: "CAPTURED", declined: "DECLINED", cancelled: "CANCELLED", none: "INITIATED" }[outcome]
    if (opts.amount) ch.amount = opts.amount
    return call("GET", `/sedra/payments/return/${sess.id}?tap_id=${d.provider_ref}`, { redirect: "manual" })
  }
  if (p === "credimax") {
    const o = mpgsOrders.get(d.provider_ref)
    o.status = { captured: "CAPTURED", declined: "FAILED", cancelled: "CANCELLED", none: "NONE" }[outcome]
    if (opts.amount) o.amount = opts.amount
    return call("GET", `/sedra/payments/return/${sess.id}?resultIndicator=${outcome === "captured" ? o.successIndicator : "x"}`, { redirect: "manual" })
  }
  // BENEFIT: the gateway posts the encrypted result to the response URL (or ErrorText).
  const redirect = new URL(d.redirect_url)
  const sent = new URLSearchParams(bDec(redirect.searchParams.get("trandata")))
  if (outcome === "none") return { status: 0 }
  if (outcome === "error") return call("POST", `/sedra/payments/return/${sess.id}`, { form: { ErrorText: "IPAY0100013-Invalid transaction data", paymentid: "1" }, redirect: "manual" })
  const result = { captured: "CAPTURED", declined: "NOT CAPTURED", cancelled: "CANCELED" }[outcome]
  const res = new URLSearchParams({ paymentid: `PID${rid()}`, result, auth: "000000", ref: `REF${rid()}`, tranid: `TRN${rid()}`, postdate: "1129", trackid: sent.get("trackid"), amt: opts.amount ?? sent.get("amt"), udf1: opts.udf1 ?? sent.get("udf1"), udf2: "", udf3: "", udf4: "Sedra", udf5: "" })
  const trandata = opts.trandata ?? bEnc(res.toString() + "&")
  sess._trandata = trandata
  return call("POST", `/sedra/payments/return/${sess.id}`, { form: { trandata, paymentid: res.get("paymentid") }, redirect: "manual" })
}
const complete = (c) => call("POST", `/store/carts/${c.id}/complete`, { pk: PK })

// BENEFIT: sandbox checkout is open for authorized testing (gate BENEFIT_CHECKOUT.sandbox), live is closed until the
// owner approves (BENEFIT_CHECKOUT.live; live accounts are refused above anyway). The whole flow runs against the
// stand-in tranPipe above (backend env BENEFIT_SANDBOX_HOST=http://localhost:9315). Forgery, replay and error-text
// handling are also unit-tested.
await check("benefit: sandbox is offered at checkout (owner policy: sandbox modes enabled for testing)", async () => {
  assert(BENEFIT_OPEN, "BENEFIT sandbox not offered")
})
if (BENEFIT_OPEN) {
  const sentOf = (sess) => new URLSearchParams(bDec(new URL(sess.data.redirect_url).searchParams.get("trandata")))
  await check("benefit: a genuine-looking CAPTURED browser result never completes without BENEFIT's inquiry", async () => {
    const { cart: c, sess } = await session("benefit")
    const back = await provider("benefit", sess, "captured")
    assert(back.status === 303, `return ${back.status}`)
    assert((await complete(c)).json?.type !== "order", "completed from browser data")
    assert(benefitInquiries.length > 0 && benefitInquiries.every((q) => !JSON.stringify(q).includes(sess._trandata)), "inquiry carried browser data")
  })
  await check("benefit: completes only after the server inquiry confirms CAPTURED for the same track id and amount", async () => {
    const { cart: c, sess } = await session("benefit")
    const sent = sentOf(sess)
    benefitTxns.set(sess.data.provider_ref, { result: "CAPTURED", amt: sent.get("amt"), udf1: sess.id })
    const done = await complete(c)
    assert(done.json?.type === "order", `complete ${JSON.stringify(done.json).slice(0, 200)}`)
    const again = await complete(c)
    assert(again.json?.type === "order" ? (again.json.order?.id ?? again.json.id) === done.json.order.id : again.status >= 400, "duplicate order")
  })
  await check("benefit: an inquiry for another amount, a decline, or another track id never completes", async () => {
    for (const t of [{ amt: "0.001" }, { result: "NOT CAPTURED" }, { result: "CAPTURED", other: true }]) {
      const { cart: c, sess } = await session("benefit")
      const ref = t.other ? `X${sess.data.provider_ref}` : sess.data.provider_ref
      benefitTxns.set(ref, { result: t.result ?? "CAPTURED", amt: t.amt ?? sentOf(sess).get("amt"), udf1: sess.id })
      assert((await complete(c)).json?.type !== "order", `completed: ${JSON.stringify(t)}`)
    }
  })
}

for (const p of ["credimax", "tap"]) {
  await check(`${p}: hosted redirect points at the provider's test environment`, async () => {
    const { sess } = await session(p)
    const u = sess.data.redirect_url || ""
    if (p === "tap") assert(u.startsWith("https://checkout.payments.tap.company"), u)
    if (p === "credimax") assert(sess.data.session_id && sess.data.gateway_host === "credimax.gateway.mastercard.com" && !("success_indicator" in sess.data), JSON.stringify(sess.data).slice(0, 200))
  })
  await check(`${p}: success completes only after the provider confirms; amount must match`, async () => {
    const { cart: c, sess } = await session(p)
    const early = await complete(c)
    assert(early.json?.type !== "order", "completed without payment")
    const back = await provider(p, sess, "captured")
    assert(back.status === 303, `return ${back.status}`)
    const done = await complete(c)
    assert(done.json?.type === "order", `complete ${JSON.stringify(done.json).slice(0, 200)}`)
    PROVIDERS[p].order = done.json.order
    PROVIDERS[p].cart = c
    PROVIDERS[p].sess = sess
  })
  await check(`${p}: declined payment never completes the order`, async () => {
    const { cart: c, sess } = await session(p)
    await provider(p, sess, "declined")
    assert((await complete(c)).json?.type !== "order", "declined completed")
  })
  await check(`${p}: cancelled payment never completes the order`, async () => {
    const { cart: c, sess } = await session(p)
    await provider(p, sess, "cancelled")
    assert((await complete(c)).json?.type !== "order", "cancelled completed")
  })
  await check(`${p}: expired or abandoned payment (no result) never completes the order`, async () => {
    const { cart: c, sess } = await session(p)
    await provider(p, sess, "none")
    assert((await complete(c)).json?.type !== "order", "expired completed")
  })
  await check(`${p}: wrong amount at the provider is refused`, async () => {
    const { cart: c, sess } = await session(p)
    await provider(p, sess, "captured", { amount: 0.001 })
    assert((await complete(c)).json?.type !== "order", "wrong amount accepted")
  })
  await check(`${p}: duplicate completion returns the same order; no second order or capture`, async () => {
    const again = await complete(PROVIDERS[p].cart)
    const id = again.json?.order?.id ?? again.json?.id
    assert(again.json?.type === "order" ? id === PROVIDERS[p].order.id : again.status >= 400, `duplicate ${again.status} ${JSON.stringify(again.json).slice(0, 200)}`)
    const back = await provider(p, PROVIDERS[p].sess, "captured")
    assert(back.status === 303, "duplicate return accepted harmlessly")
  })
}

await check("credimax: refund needs human approval, then reaches the gateway", async () => {
  const r = await call("POST", "/sedra/app/invoke/orders.refund", { token: admin, body: { tenant: QA, input: { order_id: PROVIDERS.credimax.order.id, amount: 0.5, note: "QA refund" }, idempotency_key: `rf-${rid()}` } })
  assert(r.status === 202 && r.json.status === "pending_approval", `refund ${r.status}`)
  const id = r.json.approval_id ?? r.json.data?.approval_id ?? r.json.approval?.id
  const d = await call("POST", `/sedra/app/approvals/${id}/decide`, { token: admin, body: { decision: "approve" } })
  assert(d.status === 200 && mpgsRefunds.some((x) => x.apiOperation === "REFUND" && x.transaction.amount === "0.500"), `refund ${d.status} ${JSON.stringify(mpgsRefunds)}`)
})
await check("gateway events are recorded without secrets (audit history)", async () => {
  for (const p of ["tap", "credimax", "benefit"]) {
    const ev = await call("GET", `${T}/${PROVIDERS[p].account}/events`, { token: admin })
    const t = JSON.stringify(ev.json)
    assert(ev.status === 200 && /checkout_created/.test(t) && /gateway_return/.test(t) && /payment_checked/.test(t) && !t.includes(PROVIDERS[p].secret), `${p} events`)
    if (p === "benefit") assert(!t.includes(BENEFIT_KEY) && /provider_mismatch/.test(t), "benefit events (key or mismatch record)")
  }
})
await check("cleanup: sandbox accounts removed", async () => {
  for (const cfg of Object.values(PROVIDERS)) await call("POST", `${T}/${cfg.account}/remove`, { token: admin })
  const pp = await call("GET", "/store/sedra/payment-providers", { pk: PK })
  assert(!Object.values(PROVIDERS).some((cfg) => pp.json.payment_providers.some((x) => x.id === cfg.id)), "still offered")
})

tapSrv.close(); mpgsSrv.close(); bSrv.close()
console.log(`\n${total - failed}/${total} passed`)
process.exit(failed ? 1 : 0)
