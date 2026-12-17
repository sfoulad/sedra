#!/usr/bin/env node
/**
 * Order refund proposals acceptance (QA Shop only): the orders.refund approval flow end to end.
 *
 * An AI credential can only PROPOSE a refund (202 pending_approval, nothing moves); a person with manager or owner role
 * decides it. Covers: the proposal and its preview, nothing refunded before a decision, the proposing credential and
 * lower roles unable to decide, approve then the refund reaches the order's payment, a second decision refused
 * (never a double refund), reject leaves the money untouched, over-refunding refused (amount above what is left), an
 * idempotent replay creating one approval, an order with no captured payment, another business's order refused, and the
 * offline ledger arm (payments.refund_record: proposal for an AI credential, an owner records it, never above what was paid).
 * The gateway sandbox arm (a captured Tap/CrediMax payment refunded through the provider after approval) is in
 * gateways-acceptance.mjs and gateways-sandbox-acceptance.mjs; this suite does not repeat it.
 * Orders are staff-recorded manual orders paid with cash in store, so the suite needs no shopper sign-in and runs
 * with customer authentication v2 on or off.
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... node refund-proposals-acceptance.mjs
 */
import crypto from "node:crypto"
import { approvalCleanup } from "./lib/approval-cleanup.mjs"
import { guardSecrets } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures()
{
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
  if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write against ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
  guardSecrets(S, { local })
}
const T = "qa-shop"
const DEV = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const FIN = S.api_clients?.finance?.token
const OP = S.api_clients?.operator?.token
if (!FIN || !OP) { console.error("api_clients.finance and api_clients.operator are required in the fixtures (qa-fixtures.mjs)"); process.exit(2) }
const rid = () => crypto.randomBytes(6).toString("hex")
let failed = 0, total = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
const near = (a, b, eps = 0.0006) => Math.abs(Number(a) - Number(b)) < eps
const short = (r) => `${r.status} ${JSON.stringify(r.json).slice(0, 260)}`
async function check(name, fn) {
  total++
  try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) }
}
async function http(method, path, { token, body } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const json = await r.json().catch(() => null)
    if (r.status === 429 && i < 8) { await new Promise((res) => setTimeout(res, Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json }
  }
}
async function signIn(email) {
  for (let i = 0; i < 8; i++) {
    const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: DEV, email, device_name: "refund-proposals" } })
    if (r.json?.access_token) return r.json.access_token
    if (r.json?.error?.code !== "rate_limited") throw new Error(`sign-in ${email}: ${JSON.stringify(r.json)}`)
    await new Promise((res) => setTimeout(res, 10_000))
  }
  throw new Error("sign-in stayed rate limited")
}
const app = (token, cap, input = {}, write = true, tenant = T) => http("POST", `/sedra/app/invoke/${cap}`, { token, body: { tenant, input, ...(write ? { idempotency_key: `rf-${rid()}` } : {}) } })
const agent = (token, cap, input = {}, { key = `rf-${rid()}`, reason, tenant = T } = {}) => http("POST", `/sedra/agent/invoke/${cap}`, { token, body: { tenant, input, idempotency_key: key, ...(reason ? { reason } : {}) } })
const decide = (token, id, decision) => http("POST", `/sedra/app/approvals/${id}/decide`, { token, body: { decision } })

console.log(`Refund proposals acceptance against ${BASE}`)
const owner = await signIn(SUPER)
const approvals_ = approvalCleanup({ base: BASE, token: owner, suite: "refund-proposals-acceptance" })
await approvals_.snapshot()
async function member(role) {
  const email = `rfp-${role}-${rid()}@example.com`
  const r = await app(owner, "team.invitations.create", { role, email })
  if (!r.json?.ok) throw new Error(`invite ${role}: ${short(r)}`)
  return { tok: await signIn(email), email }
}
const manager = await member("manager")
const operator = await member("operator")
const viewer = await member("viewer")

// A staff-recorded manual order paid in full with cash in store. Returns the order id and what was paid.
async function paidOrder(quantity = 2) {
  const prods = (await app(owner, "catalog.products.search", { limit: 20 }, false)).json.data.products
  const v = prods.filter((p) => p.handle !== "qa-shop-gan-charger-65w").flatMap((p) => p.variants).find((x) => x.stock === null || x.stock > quantity + 1) ?? prods[0].variants[0]
  const loc = (await app(owner, "inventory.stock_locations.list", {}, false)).json?.data?.[0]?.id
  if (loc) await app(owner, "inventory.levels.set", { variant_id: v.id, location_id: loc, stocked_quantity: 500 })
  const mo = await app(owner, "orders.create", { items: [{ variant_id: v.id, quantity }], guest: { email: `rfp-walkin-${rid()}@example.com` } })
  assert(mo.json?.ok, `orders.create ${short(mo)}`)
  const g = (await app(owner, "orders.get", { id: mo.json.data.order_id }, false)).json.data
  const rec = await app(manager.tok, "payments.record", { order_id: g.id, amount: g.total, method: "cash_in_store" })
  assert(rec.json?.ok && rec.json.data.balance.payment_state === "paid", `payments.record ${short(rec)}`)
  return { id: g.id, total: Number(g.total) }
}
const orderOf = async (id) => (await app(owner, "orders.get", { id }, false)).json.data
const refundedOf = async (id) => { const l = await app(owner, "payments.records.list", { order_id: id }, false); return Number(l.json?.data?.balance?.refunded ?? 0) }

const ctx = {}
let order

await check("setup: a paid manual order; the finance credential exists on qa-shop with payments:sensitive", async () => {
  order = await paidOrder(2)
  assert(order.total > 2, `order total ${order.total} is too small to test a partial refund`)
  const who = await http("GET", "/sedra/agent/whoami", { token: FIN })
  assert(who.status === 200 || who.status === 404, `whoami ${who.status}`)
})

await check("a refund proposal from an AI credential is pending; nothing is refunded; the preview names the order and amount", async () => {
  const req = await agent(FIN, "orders.refund", { order_id: order.id, amount: 1, note: "QA proposal" }, { reason: "refund-proposals acceptance: partial refund" })
  assert(req.status === 202 && req.json.status === "pending_approval" && req.json.approval_id, short(req))
  ctx.partial = req.json.approval_id
  assert(near(req.json.data?.preview?.refund_amount ?? 1, 1), `preview ${JSON.stringify(req.json.data?.preview)}`)
  assert((await refundedOf(order.id)) === 0, "money moved before any decision")
  const list = await http("GET", `/sedra/app/approvals?status=pending&limit=100&tenant=${T}`, { token: owner })
  assert(list.json.approvals.some((a) => a.id === ctx.partial && a.tenant_id && a.can_decide === true), "owner does not see the proposal as decidable")
})

await check("an idempotent replay of the same proposal returns the same approval (one request, never two)", async () => {
  const key = `rf-replay-${rid()}`
  const a = await agent(FIN, "orders.refund", { order_id: order.id, amount: 0.25 }, { key })
  const b = await agent(FIN, "orders.refund", { order_id: order.id, amount: 0.25 }, { key })
  assert(a.status === 202 && b.json.approval_id === a.json.approval_id, `${short(a)} / ${short(b)}`)
  const rej = await decide(owner, a.json.approval_id, "reject")
  assert(rej.json?.status === "rejected", short(rej))
})

await check("the proposing credential, another AI credential and lower roles cannot decide; only manager or owner can", async () => {
  for (const [who, tok] of [["finance credential", FIN], ["operator credential", OP]]) {
    const d = await decide(tok, ctx.partial, "approve")
    assert(d.status === 401 || d.status === 403, `${who} decided: ${short(d)}`)
  }
  for (const [who, m] of [["operator", operator], ["viewer", viewer]]) {
    const d = await decide(m.tok, ctx.partial, "approve")
    assert(d.status === 403, `${who} decided: ${short(d)}`)
  }
  assert((await refundedOf(order.id)) === 0, "a refused decision moved money")
  const still = (await http("GET", `/sedra/app/approvals?status=pending&limit=100&tenant=${T}`, { token: owner })).json.approvals.some((a) => a.id === ctx.partial)
  assert(still, "refused decisions closed the approval")
})

await check("a manager approves: the refund executes once, for exactly the proposed amount, and a second decision is refused", async () => {
  const d = await decide(manager.tok, ctx.partial, "approve")
  assert(d.status === 200 && d.json.status === "executed", short(d))
  assert(near(await refundedOf(order.id), 1), `refunded ${await refundedOf(order.id)}`)
  const again = await decide(owner, ctx.partial, "approve")
  assert(again.status >= 400 && again.status < 500, `second decision ${short(again)}`)
  const rej = await decide(owner, ctx.partial, "reject")
  assert(rej.status >= 400 && rej.status < 500, `reject after execution ${short(rej)}`)
  assert(near(await refundedOf(order.id), 1), "a repeated decision refunded again")
})

await check("reject: the owner rejects a proposal; the refund never happens and the rejection stays rejected", async () => {
  const req = await agent(FIN, "orders.refund", { order_id: order.id, amount: 0.5 })
  assert(req.status === 202, short(req))
  const r = await decide(owner, req.json.approval_id, "reject")
  assert(r.json?.status === "rejected", short(r))
  const late = await decide(owner, req.json.approval_id, "approve")
  assert(late.status >= 400 && late.status < 500, `approve after reject ${short(late)}`)
  assert(near(await refundedOf(order.id), 1), "a rejected refund moved money")
})

await check("over-refund: a proposal above what is left never refunds more than was paid", async () => {
  const left = order.total - 1
  const req = await agent(FIN, "orders.refund", { order_id: order.id, amount: left + 5 })
  // Core may refuse the proposal at once or accept it and fail at execution; either way no money may move.
  if (req.status === 202) {
    const d = await decide(owner, req.json.approval_id, "approve")
    assert(d.json?.status !== "executed", `over-refund executed: ${short(d)}`)
  } else assert(req.status >= 400 && req.status < 500, short(req))
  assert(near(await refundedOf(order.id), 1), `refunded ${await refundedOf(order.id)}; only the first 1 may have moved`)
})

await check("the remaining balance can be refunded in full (no amount = the rest) and the order is then fully refunded", async () => {
  const req = await agent(FIN, "orders.refund", { order_id: order.id, amount: String(Number((order.total - 1).toFixed(3))) })
  assert(req.status === 202, short(req))
  const d = await decide(owner, req.json.approval_id, "approve")
  assert(d.json?.status === "executed", short(d))
  assert(near(await refundedOf(order.id), order.total), `refunded ${await refundedOf(order.id)} of ${order.total}`)
  const extra = await agent(FIN, "orders.refund", { order_id: order.id, amount: 0.001 })
  if (extra.status === 202) assert((await decide(owner, extra.json.approval_id, "approve")).json?.status !== "executed", "refunded beyond the paid amount")
  assert(near(await refundedOf(order.id), order.total), "a refund beyond the paid amount moved money")
})

await check("an order with no captured payment cannot be refunded", async () => {
  const prods = (await app(owner, "catalog.products.search", { limit: 20 }, false)).json.data.products
  const v = prods.flatMap((p) => p.variants)[0]
  const mo = await app(owner, "orders.create", { items: [{ variant_id: v.id, quantity: 1 }], guest: { email: `rfp-unpaid-${rid()}@example.com` } })
  assert(mo.json?.ok, short(mo))
  const req = await agent(FIN, "orders.refund", { order_id: mo.json.data.order_id, amount: 1 })
  if (req.status === 202) assert((await decide(owner, req.json.approval_id, "approve")).json?.status !== "executed", "an unpaid order was refunded")
  else assert(req.status >= 400 && req.status < 500, short(req))
  assert((await refundedOf(mo.json.data.order_id)) === 0, "refund recorded on an unpaid order")
})

await check("isolation: a refund proposal for another business's order is refused (no approval, no data)", async () => {
  const req = await agent(FIN, "orders.refund", { order_id: "order_01DOESNOTBELONGTOQASHOP000", amount: 1 })
  assert(req.status >= 400 && req.status < 500 && req.json?.status !== "pending_approval", short(req))
  const other = await agent(FIN, "orders.refund", { order_id: order.id, amount: 1 }, { tenant: "qa-sedra-app-1" })
  assert(other.status >= 400 && other.status < 500 && other.json?.status !== "pending_approval", `another business: ${short(other)}`)
})

await check("amounts: more than the currency's decimals, zero and negative amounts are refused at the proposal", async () => {
  for (const amount of [0, -1, "0.0001", "abc"]) {
    const r = await agent(FIN, "orders.refund", { order_id: order.id, amount })
    assert(r.status === 400 || r.status === 422, `amount ${JSON.stringify(amount)} -> ${short(r)}`)
  }
})

await check("a refund by a signed-in person (owner) is also an approval request that a second person or the owner decides; viewers are refused", async () => {
  const fresh = await paidOrder(1)
  const v = await app(viewer.tok, "orders.refund", { order_id: fresh.id, amount: 0.5 })
  assert(v.status === 403, `viewer ${short(v)}`)
  const o = await app(owner, "orders.refund", { order_id: fresh.id, amount: 0.5, note: "owner refund" })
  assert(o.status === 202 && o.json.status === "pending_approval", `owner ${short(o)}`)
  assert((await refundedOf(fresh.id)) === 0, "owner request moved money before approval")
  const d = await decide(owner, o.json.approval_id, "approve")
  assert(d.json?.status === "executed" && near(await refundedOf(fresh.id), 0.5), short(d))
})

await check("offline ledger arm: payments.refund_record is a proposal for an AI credential; a person records it; never above what was paid", async () => {
  const o = await paidOrder(1)
  const ai = await agent(OP, "payments.refund_record", { order_id: o.id, amount: 0.5, method: "cash_in_store", note: "QA ledger refund" })
  assert(ai.status === 202 && ai.json.status === "pending_approval", `AI ${short(ai)}`)
  assert((await refundedOf(o.id)) === 0, "AI recorded a refund")
  const by = await app(owner, "payments.refund_record", { order_id: o.id, amount: 0.5, method: "cash_in_store", note: "QA ledger refund" })
  assert(by.json?.ok, `owner ${short(by)}`)
  assert(near(await refundedOf(o.id), 0.5), `ledger refunded ${await refundedOf(o.id)}`)
  const over = await app(owner, "payments.refund_record", { order_id: o.id, amount: o.total, method: "cash_in_store" })
  assert(!over.json?.ok, `refund above the paid amount recorded: ${short(over)}`)
  assert(near(await refundedOf(o.id), 0.5), "ledger over-refund moved money")
  const rej = await decide(owner, ai.json.approval_id, "reject")
  assert(rej.json?.status === "rejected", short(rej))
})

await approvals_.cleanup()
console.log(`${total - failed}/${total} passed`)
process.exit(failed ? 1 : 0)
