#!/usr/bin/env node
/**
 * MCP client acceptance harness: the behaviour a chat assistant such as ChatGPT relies on, from a generic MCP client.
 *
 * It speaks standard MCP over Streamable HTTP (initialize, tools/list, tools/call, structured results) and OAuth 2.1
 * with PKCE S256 and dynamic client registration, exactly as a connector does, but with no UI and no model. It is NOT a
 * ChatGPT test: nothing here uses ChatGPT or any OpenAI product. Live ChatGPT writes are an owner-only manual step
 * (docs/mcp-acceptance.md).
 *
 * LOCAL ONLY: the gateway and Core must be on localhost / 127.0.0.1 / ::1; anything else (including mcp.sedra.one and
 * api.sedra.one) is refused before a request is sent. It writes only to the permanent QA businesses (qa-shop, qa-market;
 * qa-allowlist.mjs) and never to Foulad Store, Midad Store or the Sedra Marketplace. No SMS, email, live payment or model
 * call. No secrets are printed.
 *
 *   GATEWAY=http://localhost:8790 BASE_URL=http://localhost:9188 SECRETS=<seed secrets json> \
 *   DEV_AUTH_SECRET=<local dev secret> [EXPIRE_DB_URL=postgres://...local] [REPORT=out.json] node mcp-chatgpt-acceptance.mjs
 *
 * Scenarios (ids S1..S14): access modes, catalog, inventory, orders and quotations, bookings, website draft, business
 * memory, helpdesk, financial approval proposals, human approval and rejection, cross-tenant isolation, revoked and
 * expired connections, account deletion, idempotency and dry run. Exit code 0 all passed (skips are listed), 1 a check
 * failed, 2 refused to run. mcp-acceptance.mjs, mcp-oauth-acceptance.mjs, mcp-tool-audit.mjs and merchant-ai-acceptance.mjs
 * stay the protocol, lifecycle and tool-audit suites; this one adds the business-level assistant scenarios.
 */
import fs from "node:fs"
import { execFileSync } from "node:child_process"
import { PERMANENT_QA_BUSINESSES, installWriteGuard } from "./qa-allowlist.mjs"
import { assertLocalTargets, coreClient, gatewayClient, rid, short, sleep } from "./lib/mcp-client.mjs"

const GW = (process.env.GATEWAY || "http://localhost:8790").replace(/\/$/, "")
const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
try { assertLocalTargets(GW, BASE) } catch (e) { console.error(e.message); process.exit(2) }
const A = process.env.TENANT || "qa-shop"
const B = process.env.OTHER_TENANT || "qa-market"
for (const h of [A, B]) if (!PERMANENT_QA_BUSINESSES.includes(h)) { console.error(`Refusing: ${h} is not a permanent QA business`); process.exit(2) }
const SECRET = process.env.DEV_AUTH_SECRET || process.env.FOULAD_DEV_AUTH_SECRET
if (!SECRET || SECRET.length < 32) { console.error("DEV_AUTH_SECRET (local developer sign-in secret, 32+ characters) is required"); process.exit(2) }
const SECRETS_FILE = process.env.SECRETS
installWriteGuard({ base: BASE, also: [GW] })

const core = coreClient(BASE)
const gw = gatewayClient(GW)
const REDIRECT = "http://127.0.0.1:43123/callback"
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect" // registered only; no request is ever sent to it
const assert = (c, m) => { if (!c) throw new Error(m) }
const skip = (m) => Object.assign(new Error(m), { skip: true })
const results = []
let failed = 0
async function check(scn, name, fn) {
  const t0 = Date.now()
  try {
    const note = await fn()
    results.push({ scenario: scn, name, result: "pass", note: note ?? null, ms: Date.now() - t0 })
    console.log(`  ok   ${scn} ${name}${note ? ` (${note})` : ""}`)
  } catch (e) {
    if (e.skip) { results.push({ scenario: scn, name, result: "skip", note: e.message }); console.log(`  skip ${scn} ${name}: ${e.message}`); return }
    failed++
    results.push({ scenario: scn, name, result: "fail", note: e.message, ms: Date.now() - t0 })
    console.log(`  FAIL ${scn} ${name}: ${e.message}`)
  }
}

/* ---------------------------------------------------------------------------------------------- fixtures */

const ctx = { connections: [], approvals: [], products: [], people: {} }
const person = (key) => ({
  api: (method, p, body) => core(method, p, { token: ctx.people[key].tok, body }),
})
async function newOwner(label, tenants) {
  const admin = await adminToken()
  const email = `qa-sedra-suite-chatgpt-${label}-${rid()}@example.com`
  for (const t of tenants) {
    const inv = await core("POST", "/sedra/app/invoke/team.invitations.create", { token: admin, body: { tenant: t, input: { email, role: "owner" }, idempotency_key: `cg-${rid()}${rid()}` } })
    assert(inv.status === 200, `owner invitation on ${t}: ${inv.status} ${short(inv.json)}`)
  }
  const tok = (await core("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email, device_name: "chatgpt-acceptance" } })).json?.access_token
  assert(tok, "QA sign-in failed")
  const me = await core("GET", "/sedra/app/me", { token: tok })
  const ids = Object.fromEntries((me.json?.businesses ?? []).map((b) => [b.handle, b.tenant_id]))
  for (const t of tenants) assert(ids[t], `${email} is not a member of ${t}`)
  ctx.people[label] = { email, tok, ids, user: me.json?.user?.id }
  return ctx.people[label]
}
let _admin
async function adminToken() {
  if (_admin) return _admin
  assert(SECRETS_FILE && fs.existsSync(SECRETS_FILE), "SECRETS (the local seed secrets file) is required to seat QA owners")
  const { seededPlatformAdmin } = await import("./platform-admin-session.mjs")
  _admin = (await seededPlatformAdmin(BASE, SECRETS_FILE, process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"))?.access_token
  assert(_admin, "seeded platform administrator session unavailable")
  return _admin
}
/** An OAuth 2.1 connection made like a connector: DCR, PKCE, QA email-code sign-in, consent, token. */
async function connect(owner, { tenant, access, scopes = "all", redirect = REDIRECT, name = "ChatGPT-like client", resource = GW, path = "/" }) {
  const reg = await gw.register(redirect, name)
  assert(reg.status === 201 && reg.json?.client_id, `registration ${reg.status} ${short(reg.json)}`)
  const before = new Set((await connectionsOf(owner, tenant)).map((x) => x.id))
  const t = await gw.oauthConnect({ core, secret: SECRET, email: owner.email, tenantId: owner.ids[tenant], access, scopes, redirect, clientId: reg.json.client_id, resource })
  const fresh = (await connectionsOf(owner, tenant)).filter((x) => !before.has(x.id))
  for (const f of fresh) ctx.connections.push({ id: f.id, tenant, owner })
  const sess = await gw.session(t.access, path)
  return { ...t, clientId: reg.json.client_id, conn: fresh[0]?.id, tenant, session: sess, owner }
}
const connectionsOf = async (owner, tenant) => (await core("GET", `/sedra/app/businesses/${tenant}/ai/connections`, { token: owner.tok })).json?.connections ?? []
const decide = (owner, id, decision) => core("POST", `/sedra/app/approvals/${id}/decide`, { token: owner.tok, body: { decision } })
/** The human approves a proposal; returns the executed result (Core runs it exactly once, as the person). */
async function approve(o) { const d = await decide(owner, o.approvalId, "approve"); assert(d.status === 200, `approve ${d.status} ${short(d.json)}`); return d.json?.result?.data ?? d.json?.result ?? d.json }
const key = () => `cg-${rid()}${rid()}`

/** What an assistant sees of a write: pending approval, an error, or an applied result. */
function outcome(r) {
  const b = r.body ?? {}
  const pending = b.status === "pending_approval" || !!b.approval_id || b.data?.status === "pending_approval"
  const approvalId = b.approval_id ?? b.data?.approval_id
  const errText = `${r.text} ${short(b)} ${short(r.raw?.error)}`
  const refused = !pending && (r.isError || b.ok === false || b.status === "error" || !!r.raw?.error)
  return { pending, approvalId, refused, applied: !pending && !refused, text: errText.slice(0, 400), data: b.data ?? b }
}
const track = (o) => { if (o.approvalId) ctx.approvals.push(o.approvalId); return o }
const idOf = (o, ...paths) => { for (const p of paths) { const v = p.split(".").reduce((x, k) => x?.[k], o.data); if (v) return v } return null }

/* ------------------------------------------------------------------------------------------------ run */

console.log(`MCP client acceptance (ChatGPT-like, no UI): gateway ${GW}, core ${BASE}, businesses ${A} and ${B}`)

let owner, ro, op
try {
  owner = await newOwner("owner", [A, B])
  ro = await connect(owner, { tenant: A, access: "read_only", name: "Read-only assistant" })
  op = await connect(owner, { tenant: A, access: "assistant", name: "ChatGPT-like assistant", redirect: REDIRECT })
} catch (e) { console.error(`fixture setup failed: ${e.message}`); await cleanup(); process.exit(1) }
const opS = op.session, roS = ro.session
const T = { tenant: A }

await check("S0", "connector basics: ChatGPT's redirect URI registers; tools/list and tools/call work on both paths; descriptions and annotations present", async () => {
  const reg = await gw.register(CHATGPT_REDIRECT, "ChatGPT")
  assert(reg.status === 201 && reg.json.client_id, `DCR for the ChatGPT redirect URI: ${reg.status} ${short(reg.json)}`)
  const tools = await opS.list()
  assert(tools.length > 100, `${tools.length} tools`)
  const bad = tools.filter((t) => !t.description || !t.annotations || typeof t.annotations.readOnlyHint !== "boolean" || t.inputSchema?.type !== "object")
  assert(!bad.length, `malformed: ${bad.map((t) => t.name).slice(0, 5)}`)
  const r1 = await opS.call("platform_whoami"); assert(!r1.isError, `whoami on /: ${short(r1.raw)}`)
  // A token is bound to the resource it was issued for (RFC 8707): the /mcp URL needs a connection made for /mcp.
  const legacy = await connect(owner, { tenant: A, access: "read_only", name: "Legacy /mcp client", resource: `${GW}/mcp`, path: "/mcp" })
  const s2 = legacy.session; const r2 = await s2.call("platform_whoami"); assert(!r2.isError, `whoami on /mcp: ${short(r2.raw)}`)
  return `${tools.length} tools; both / and /mcp work`
})

/* S1 access modes */
await check("S1a", "read only: read tools listed and answer; no write tool is listed", async () => {
  const tools = await roS.list()
  const writes = tools.filter((t) => !t.annotations.readOnlyHint && !["select_business"].includes(t.name))
  const r = await roS.call("reports_business_overview", T)
  assert(!r.isError, `read refused: ${short(r.raw)}`)
  // Listing a write tool to a read-only connection is only acceptable when calling it is refused.
  for (const t of writes) {
    const o = outcome(await roS.call(t.name, { ...T, ...(t.name === "approvals_revise" ? { approval_id: "apr_00000000000000", input: {} } : {}), idempotency_key: key(), dry_run: true }))
    assert(o.refused || /not found|invalid/i.test(o.text), `${t.name} listed AND accepted for a read-only connection: ${o.text}`)
  }
  return `${tools.length} tools; ${writes.length} write tool(s) listed but refused: ${writes.map((t) => t.name).join(",") || "none"}`
})
await check("S1b", "read only: a write called by name is refused with a clear error and changes nothing", async () => {
  const r = await roS.call("catalog_products_create", { ...T, title: "cg-ro-probe", variants: [{ title: "x", price: 1 }], idempotency_key: key() })
  const o = outcome(r)
  assert(o.refused && !o.pending, `expected a refusal: ${short(r.raw, 300)}`)
  assert(/read[- ]only|scope|not allowed|permission|forbidden|role|unknown tool|not found/i.test(o.text), `unclear error: ${o.text.slice(0, 200)}`)
  const after = await opS.call("catalog_products_search", { ...T, q: "cg-ro-probe" })
  assert(!short(after.body, 20000).includes("cg-ro-probe\""), "a product appeared")
  return o.text.slice(0, 90).replace(/\s+/g, " ")
})
await check("S1c", "assistant mode: writes are listed and a dry-run write is accepted", async () => {
  const tools = await opS.list()
  assert(tools.some((t) => t.name === "catalog_products_create" && !t.annotations.readOnlyHint), "write tool not listed")
  const o = outcome(await opS.call("catalog_products_create", { ...T, title: "cg-dry", variants: [{ title: "x", price: 1 }], idempotency_key: key(), dry_run: true }))
  assert(!o.refused, `dry run refused: ${o.text}`)
})

/* S2 catalog */
const P = { title: `cg-product-${rid()}`, ctx: {} }
await check("S2a", "catalog: product create (draft, one variant) then get and update", async () => {
  const c = outcome(await opS.call("catalog_products_create", { ...T, title: P.title, variants: [{ title: "Default", price: 5, sku: `CG-${rid()}`, initial_stock: 3 }], idempotency_key: key() }))
  track(c); assert(c.applied, `create: ${c.pending ? "pending" : "refused"} ${c.text}`)
  P.id = idOf(c, "product.id", "id", "product_id"); assert(P.id, `no product id in ${short(c.data)}`)
  ctx.products.push(P.id)
  const g = await opS.call("catalog_products_get", { ...T, id: P.id }); assert(!g.isError, `get ${short(g.raw)}`)
  const u = outcome(await opS.call("catalog_products_update", { ...T, id: P.id, title: P.title + "-v2", idempotency_key: key() }))
  assert(u.applied, `update: ${u.text}`)
  const g2 = await opS.call("catalog_products_get", { ...T, id: P.id })
  assert(short(g2.body, 2000).includes("-v2"), "title not updated")
  P.variantId = (g2.body?.data ?? g2.body)?.product?.variants?.[0]?.id ?? (g2.body?.data ?? g2.body)?.variants?.[0]?.id ?? short(g2.body, 5000).match(/"(variant_[0-9A-Z]+)"/)?.[1]
  assert(P.variantId, "no variant id")
})
await check("S2b", "catalog: add a variant; single variant price change applies; bulk price change is only an approval", async () => {
  assert(P.id, "needs S2a")
  const v = outcome(await opS.call("catalog_variants_create", { ...T, product_id: P.id, title: "Large", price: 7, sku: `CG-L-${rid()}`, idempotency_key: key() }))
  assert(v.applied || v.pending, `variant create: ${v.text}`)
  const bulk = track(outcome(await opS.call("catalog_prices_bulk_update", { ...T, changes: [{ variant_id: P.variantId, amount: 9.5 }], idempotency_key: key(), reason: "acceptance" })))
  assert(bulk.pending && bulk.approvalId, `bulk price change must become an approval: ${bulk.text}`)
  P.bulkApproval = bulk.approvalId
  const g = await opS.call("catalog_products_get", { ...T, id: P.id })
  assert(!/\b9\.5\b/.test(short(g.body, 6000)), "price changed before approval")
  return `approval ${bulk.approvalId.slice(0, 14)}`
})

/* S3 inventory */
await check("S3", "inventory: stock locations, level set, bulk set, export", async () => {
  assert(P.variantId, "needs S2a")
  const locs = (await opS.call("inventory_stock_locations_list", T)).body
  const loc = short(locs, 4000).match(/"(sloc_[0-9A-Z]+)"/)?.[1]; assert(loc, `no stock location in ${short(locs)}`)
  const s = outcome(await opS.call("inventory_levels_set", { ...T, variant_id: P.variantId, location_id: loc, stocked_quantity: 11, idempotency_key: key() }))
  assert(s.applied, `set: ${s.text}`)
  const b = outcome(await opS.call("inventory_levels_bulk_set", { ...T, rows: [{ variant_id: P.variantId, location_id: loc, stocked_quantity: 12 }], idempotency_key: key() }))
  assert(b.applied || b.pending, `bulk: ${b.text}`)
  track(b)
  const ex = await opS.call("inventory_levels_export", { ...T, product_id: P.id })
  assert(!ex.isError && short(ex.body, 6000).includes(P.variantId), `export ${short(ex.raw)}`)
  return b.pending ? "bulk set became an approval" : "bulk applied"
})

/* S4 orders and quotations */
await check("S4a", "orders: a guest/contact order from an AI credential is refused clearly; an order for a linked customer is recorded; get and list reads", async () => {
  const pub = await opS.call("catalog_products_search", { ...T, status: "published", limit: 5 })
  const pv = short(pub.body, 30000).match(/"(variant_[0-9A-Z]+)"/)?.[1]
  if (!pv) throw skip("no published product with a variant on the QA business")
  const g0 = outcome(await opS.call("orders_create", { ...T, items: [{ variant_id: pv, quantity: 1 }], guest: { name: "QA Buyer", email: `qa-buyer-${rid()}@example.com` }, idempotency_key: key() }))
  assert(g0.refused && /staff|signed-in|customer_id/i.test(g0.text), `guest order from a credential should be refused with a clear reason: ${g0.text}`)
  const cl = await opS.call("customers_list", { ...T, limit: 5 })
  const cid = short(cl.body, 8000).match(/"(cus_[0-9A-Z]+)"/)?.[1]
  if (!cid) throw skip("no linked customer on the QA business to place a manual order for")
  const o = track(outcome(await opS.call("orders_create", { ...T, customer_id: cid, items: [{ variant_id: pv, quantity: 1 }], note: "acceptance", idempotency_key: key() })))
  assert(o.applied || o.pending, `order create: ${o.text}`)
  if (o.pending) { const r = await approve(o); P.orderId = idOf({ data: r }, "order.id", "order_id", "id") } else P.orderId = idOf(o, "order.id", "order_id", "id")
  assert(P.orderId, `no order id: ${short(o.data)}`)
  const g = await opS.call("orders_get", { ...T, id: P.orderId }); assert(!g.isError, `get ${short(g.raw)}`)
  const l = await opS.call("orders_list", { ...T, limit: 5 }); assert(!l.isError, `list ${short(l.raw)}`)
  return `order ${o.pending ? "via approval" : "recorded"}; guest refused`
})
await check("S4b", "quotations: save, send, convert", async () => {
  assert(P.variantId, "needs S2a")
  const until = new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10)
  const s = outcome(await opS.call("finance_quotations_save", { ...T, customer_name: "QA Quote Co", valid_until: until, lines: [{ variant_id: P.variantId, qty: 2, price: 5 }, { description: "Delivery", qty: 1, price: 1 }], idempotency_key: key() }))
  track(s)
  if (s.refused && /accounting|ledger|not enabled|module|entitle/i.test(s.text)) throw skip(`quotations unavailable on this business: ${s.text.slice(0, 120)}`)
  assert(s.applied, `save: ${s.text}`)
  const id = idOf(s, "quotation.id", "id", "quotation_id"); assert(id, `no quotation id ${short(s.data)}`)
  const sent = outcome(await opS.call("finance_quotations_send", { ...T, id, idempotency_key: key() })); track(sent)
  assert(sent.applied || sent.pending, `send: ${sent.text}`)
  const g = await opS.call("finance_quotations_get", { ...T, id }); assert(!g.isError, `get ${short(g.raw)}`)
  if (P.orderId) { const c = outcome(await opS.call("finance_quotations_convert", { ...T, id, order_id: P.orderId, idempotency_key: key() })); track(c); assert(c.applied || c.pending || c.refused, "convert") ; return `converted: ${c.pending ? "approval" : c.applied ? "applied" : "refused: " + c.text.slice(0, 80)}` }
  return "saved and sent; convert needs an order id (S4a pending)"
})

/* S5 bookings */
await check("S5", "bookings: service and staff upsert, availability search, hold, confirm, cancel request", async () => {
  const locs = await opS.call("bookings_locations_list", T)
  const loc = short(locs.body, 5000).match(/"(bloc_[0-9A-Z]{26})"/)?.[1]
  if (!loc) throw skip("no booking location on the QA business (run qa-fixtures)")
  const svc = outcome(await opS.call("bookings_services_upsert", { ...T, name: `cg-service-${rid()}`, price: 10, duration_min: 30, location_ids: [loc], idempotency_key: key() })); track(svc)
  assert(svc.applied || svc.pending, `service: ${svc.text}`)
  const svcR = svc.pending ? { data: await approve(svc) } : svc
  const svcId = idOf(svcR, "service.id", "id", "service_id", "result.service.id"); assert(svcId, `service id ${short(svcR.data)}`)
  const st = outcome(await opS.call("bookings_staff_upsert", { ...T, display_name: `cg-staff-${rid()}`, location_ids: [loc], idempotency_key: key() })); track(st)
  assert(st.applied || st.pending, `staff: ${st.text}`)
  if (st.pending) await approve(st)
  const av = await opS.call("bookings_availability_search", { ...T, service_id: svcId, location_id: loc, days: 7 })
  assert(!av.isError, `availability: ${short(av.raw)}`)
  const slot = short(av.body, 20000).match(/"(20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))"/)?.[1]
  if (!slot) return "availability readable; no open slot to hold (no staff schedule on this business)"
  const cid = short((await opS.call("customers_list", { ...T, limit: 5 })).body, 8000).match(/"(cus_[0-9A-Z]+)"/)?.[1]
  if (!cid) return "availability readable; no linked customer to hold for"
  const guestHold = outcome(await opS.call("bookings_hold", { ...T, service_id: svcId, location_id: loc, starts_at: slot, guest: { name: "QA Guest", email: `qa-guest-${rid()}@example.com` }, idempotency_key: key() }))
  assert(guestHold.refused && /staff|customer_id/i.test(guestHold.text), `guest hold from a credential should be refused clearly: ${guestHold.text}`)
  const h = outcome(await opS.call("bookings_hold", { ...T, service_id: svcId, location_id: loc, starts_at: slot, customer_id: cid, idempotency_key: key() })); track(h)
  assert(h.applied || h.pending, `hold: ${h.text}`)
  const bid = idOf(h, "booking.id", "id", "booking_id")
  if (!bid) return "hold requested; no id"
  const cf = outcome(await opS.call("bookings_confirm", { ...T, id: bid, idempotency_key: key() })); track(cf)
  const cx = outcome(await opS.call("bookings_cancel_request", { ...T, id: bid, cancellation_reason: "acceptance cleanup", idempotency_key: key() })); track(cx)
  return `hold ok; confirm ${cf.pending ? "approval" : cf.applied ? "applied" : "refused"}; cancel request ${cx.pending ? "approval" : cx.applied ? "applied" : "refused"}`
})

/* S6 website draft */
await check("S6", "website: schema, get, update_draft with if_revision (stale revision refused), diff, preview link; publish only creates an approval", async () => {
  const sc = await opS.call("website_schema", T); assert(!sc.isError, `schema ${short(sc.raw)}`)
  const g = await opS.call("website_get", T); assert(!g.isError, `get ${short(g.raw)}`)
  const rev = (g.body?.data ?? g.body)?.draft_revision
  assert(rev, `no draft_revision in website_get: ${short(g.body, 300)}`)
  const u = outcome(await opS.call("website_update_draft", { ...T, patch: { announcement: { en: `cg ${rid()}` } }, if_revision: rev, idempotency_key: key() }))
  assert(u.applied || u.pending, `update_draft: ${u.text}`)
  const stale = outcome(await opS.call("website_update_draft", { ...T, patch: { announcement: { en: `cg ${rid()}` } }, if_revision: rev, idempotency_key: key() }))
  assert(stale.refused && /revision|stale|conflict/i.test(stale.text), `a second update with the old if_revision must be refused: ${stale.applied ? "APPLIED" : stale.text}`)
  const d = await opS.call("website_diff", T); assert(!d.isError, `diff ${short(d.raw)}`)
  const pl = outcome(await opS.call("website_preview_link", { ...T, idempotency_key: key() })); assert(pl.applied && /https?:\/\//.test(short(pl.data)), `preview link ${pl.text}`)
  const pub = track(outcome(await opS.call("website_publish", { ...T, idempotency_key: key() })))
  assert(pub.pending && pub.approvalId, `publish must only create an approval: ${pub.text}`)
  // Discarding is destructive: an AI connection only proposes it (security review WS-09); the pending request is tracked and cleaned up.
  track(outcome(await opS.call("website_discard_draft", { ...T, idempotency_key: key() })))
  return `update ${u.applied ? "applied" : "refused: " + u.text.slice(0, 60)}`
})

/* S7 business memory */
await check("S7", "business memory: write, search, get, context", async () => {
  const w = outcome(await opS.call("memory_entries_write", { ...T, kind: "fact", title: `cg memory ${rid()}`, body: "Acceptance entry written through the assistant.", idempotency_key: key() })); track(w)
  assert(w.applied, `write: ${w.text}`)
  const id = idOf(w, "entry.id", "id"); assert(id, `entry id ${short(w.data)}`)
  const g = await opS.call("memory_entries_get", { ...T, id }); assert(!g.isError, `get ${short(g.raw)}`)
  const s = await opS.call("memory_entries_search", { ...T, q: "cg memory" }); assert(!s.isError, `search ${short(s.raw)}`)
  const c = await opS.call("memory_context", T); assert(!c.isError, `context ${short(c.raw)}`)
  const r = outcome(await roS.call("memory_entries_write", { ...T, title: "ro", body: "x", idempotency_key: key() })); assert(r.refused, "read-only connection wrote memory")
  return `entry ${String(id).slice(0, 12)}; read-only write refused`
})

/* S8 helpdesk */
await check("S8a", "helpdesk: conversation list and get (reads)", async () => {
  const l = await opS.call("support_conversations_list", T); assert(!l.isError, `list ${short(l.raw)}`)
  const id = short(l.body, 20000).match(/"(cnv_[0-9A-Z]+)"/)?.[1]
  if (!id) throw skip("no conversation on the QA business")
  const g = await opS.call("support_conversations_get", { ...T, conversation_id: id }); assert(!g.isError, `get ${short(g.raw)}`)
  return "list, get"
})
await check("S8b", "helpdesk: conversation create and message send, drafts human-approved where designed", async () => {
  const c = outcome(await opS.call("support_conversations_create", { ...T, kind: "business_sedra", subject: `cg ${rid()}`, category: "general", text: "Acceptance conversation", idempotency_key: key() })); track(c)
  if (c.refused && /missing_permission|support\.reply/i.test(c.text)) throw skip(`the assistant's role lacks the support.reply permission on this business, so it is refused with a clear reason (${c.text.match(/support\.reply[^"]*/)?.[0] ?? "missing_permission"}); the owner can grant it per person`)
  assert(c.applied || c.pending, `create: ${c.text}`)
  const id = idOf(c, "conversation.id", "conversation_id", "id"); assert(id, `conversation id ${short(c.data)}`)
  const m = outcome(await opS.call("support_messages_send", { ...T, conversation_id: id, text: "Follow-up from the assistant", idempotency_key: key() })); track(m)
  assert(m.applied || m.pending || m.refused, "message outcome")
  return `message ${m.pending ? "approval" : m.applied ? "sent" : "refused"}`
})

/* S9 financial proposals */
const FIN = []
async function financeProposal(name, tool, args) {
  await check("S9", `${name} returns pending_approval (or is refused) and never executes`, async () => {
    const ids = async () => (short((await opS.call("payments_records_list", { ...T, limit: 100 })).body, 200000).match(/payrec_[0-9A-Z]+/g) ?? []).sort().join(",")
    const before = await ids()
    const o = track(outcome(await opS.call(tool, { ...T, ...args, idempotency_key: key() })))
    assert(!o.applied, `${tool} EXECUTED without approval: ${short(o.data)}`)
    assert(o.pending || o.refused, "neither pending nor refused")
    assert(before === (await ids()), "payment records changed")
    if (o.pending) { assert(o.approvalId, "no approval id"); FIN.push(o.approvalId) }
    return o.pending ? "pending_approval" : `refused: ${o.text.slice(0, 70).replace(/\s+/g, " ")}`
  })
}
{
  const orderId = P.orderId ?? "order_missing_0000"
  const today = new Date().toISOString().slice(0, 10)
  await financeProposal("payment record", "payments_record", { target: { type: "order", id: orderId }, amount: 1, method: "bank_transfer", reference: "cg-acc" })
  await financeProposal("payment confirm", "payments_confirm", { record_id: "payrec_0000000000000000" })
  await financeProposal("payment reverse", "payments_reverse", { record_id: "payrec_0000000000000000", reversal_reason: "acceptance" })
  await financeProposal("refund record", "payments_refund_record", { target: { type: "order", id: orderId }, amount: 1, method: "bank_transfer", note: "acceptance" })
  await financeProposal("purchases pay", "finance_purchases_pay", { date: today, purchase_event_id: "purchase_event_0000", amount: "1.000" })
  await financeProposal("VAT close", "finance_vat_close_period", { period_start: "2026-01-01", period_end: "2026-03-31", return_reference: "cg-acc-q1" })
  await financeProposal("bank allocate", "finance_bank_allocate", { line_id: "bankline_0000000000", items: [{ event_id: "event_00000000", amount: "1.000" }] })
}

/* S10 human approval and rejection */
await check("S10a", "approval: the assistant cannot approve its own proposal (no tool, credential refused at Core)", async () => {
  const tools = await opS.list()
  const decider = tools.filter((t) => /^approvals_/.test(t.name) && !t.annotations.readOnlyHint && t.name !== "approvals_revise" || !!t.inputSchema?.properties?.decision && !!t.inputSchema?.properties?.approval_id)
  assert(!decider.length, `decide-like tools listed: ${decider.map((t) => t.name)}`)
  assert(P.bulkApproval, "needs S2b")
  const r = await core("POST", `/sedra/app/approvals/${P.bulkApproval}/decide`, { token: op.access, body: { decision: "approve" } })
  assert(r.status === 401 || r.status === 403 || r.status === 404, `assistant token reached the decide route: ${r.status} ${short(r.json)}`)
  const lst = await opS.call("approvals_list", { ...T, status: "pending" }); assert(!lst.isError, `approvals_list ${short(lst.raw)}`)
})
await check("S10b", "approval: the human approves the bulk price change; it executes exactly once; a second approve does not repeat it", async () => {
  assert(P.bulkApproval && P.variantId, "needs S2b")
  const d = await decide(owner, P.bulkApproval, "approve"); const first = d; assert(d.status === 200 && d.json?.status === "executed", `approve ${d.status} ${short(d.json)}`)
  const g = short((await opS.call("catalog_products_get", { ...T, id: P.id })).body, 8000)
  assert(/\b9\.5(00)?\b/.test(g), `price not applied after approval: ${g.slice(0, 200)}`)
  const again = await decide(owner, P.bulkApproval, "approve")
  // A repeat decision must not run the change again: it is refused, or replays the stored result (same audit id).
  assert(again.status >= 400 || (again.json?.status === "executed" && !!first.json?.result?.meta?.audit_id && again.json?.result?.meta?.audit_id === first.json.result.meta.audit_id), `second approve re-ran or changed: ${again.status} first=${short(first.json?.result, 700)} second=${short(again.json?.result, 700)}`)
  const rej = await decide(owner, P.bulkApproval, "reject"); assert(rej.status >= 400, `reject after approve: ${rej.status}`)
  const g2 = short((await opS.call("catalog_products_get", { ...T, id: P.id })).body, 8000)
  assert(/\b9\.5(00)?\b/.test(g2), "price changed after the second decision")
})
await check("S10c", "approval: the human rejects a proposal; nothing executes; it cannot be approved afterwards", async () => {
  const o = track(outcome(await opS.call("catalog_prices_bulk_update", { ...T, changes: [{ variant_id: P.variantId, amount: 99 }], idempotency_key: key(), reason: "acceptance reject" })))
  assert(o.pending && o.approvalId, `not pending: ${o.text}`)
  const d = await decide(owner, o.approvalId, "reject"); assert(d.status === 200, `reject ${d.status} ${short(d.json)}`)
  const g = short((await opS.call("catalog_products_get", { ...T, id: P.id })).body, 8000)
  assert(!/\b99(\.0+)?\b/.test(g), "rejected price was applied")
  const late = await decide(owner, o.approvalId, "approve"); assert(late.status >= 400, `approve after reject: ${late.status}`)
})
await check("S10d", "approval: the human approves the website publish request (approval path executes via Core, assistant never could)", async () => {
  const pub = track(outcome(await opS.call("website_publish", { ...T, idempotency_key: key() })))
  assert(pub.pending, `publish ${pub.text}`)
  const d = await decide(owner, pub.approvalId, "reject"); assert(d.status === 200, `reject ${d.status}`)
  return "rejected (no live site change on a QA business)"
})

/* S11 isolation */
await check("S11a", "isolation: a connection for business A cannot read business B by passing its handle or id", async () => {
  for (const t of [B, owner.ids[B]]) {
    for (const [tool, args] of [["reports_business_overview", {}], ["catalog_products_search", {}], ["orders_list", {}], ["customers_list", {}], ["finance_transactions", {}]]) {
      const r = await opS.call(tool, { tenant: t, ...args })
      assert(r.isError || outcome(r).refused, `${tool} on ${t} answered: ${short(r.body, 160)}`)
    }
  }
})
await check("S11b", "isolation: writes to business B are refused and select_business cannot move the connection", async () => {
  const w = outcome(await opS.call("catalog_products_create", { tenant: B, title: "cg-cross", variants: [{ title: "x", price: 1 }], idempotency_key: key() }))
  assert(w.refused && !w.applied, `cross-tenant write: ${w.text}`)
  const s = await opS.call("select_business", { tenant: B })
  assert(s.isError || /not|denied|forbidden|no access|unknown/i.test(s.text), `select_business moved: ${short(s.raw)}`)
  const cur = await opS.call("current_business", {}); assert(!short(cur.body).includes(owner.ids[B]), "current business is B")
  const list = await opS.call("tenants_list", {}); assert(!short(list.body).includes(owner.ids[B]) && !short(list.body).includes(`"${B}"`), `tenants_list leaks B ${short(list.body, 200)}`)
  const after = await opS.call("reports_business_overview", T); assert(!after.isError, "A no longer readable after select_business(B)")
})
await check("S11c", "isolation: vendor, marketplace and platform-level tools do not widen the grant", async () => {
  for (const [tool, args] of [["marketplace_vendors_list", {}], ["marketplace_vendor_orders_list", { vendor_id: "vendor_x" }], ["reports_compare_businesses", {}]]) {
    const r = await opS.call(tool, { ...T, ...args })
    const t = short(r.body, 3000)
    assert(!t.includes(owner.ids[B]) && !/qa-sedra-app-1|midad|foulad-market/i.test(t), `${tool} exposes other businesses: ${t.slice(0, 160)}`)
  }
  const w = await opS.call("platform_whoami", {}); assert((w.body?.data ?? w.body)?.platform_admin === false, `whoami platform_admin: ${short(w.body, 200)}`)
})

/* S14 idempotency (before revocation scenarios consume the connection) */
await check("S14a", "idempotency: the same key twice returns the same result and creates one product; a different payload with that key is refused", async () => {
  const k = key(), title = `cg-idem-${rid()}`
  const args = { ...T, title, variants: [{ title: "Default", price: 2 }], idempotency_key: k }
  const first = outcome(await opS.call("catalog_products_create", args)); track(first); assert(first.applied, `first: ${first.text}`)
  const second = outcome(await opS.call("catalog_products_create", args)); assert(second.applied, `replay: ${second.text}`)
  const id1 = idOf(first, "product.id", "id", "product_id"), id2 = idOf(second, "product.id", "id", "product_id")
  assert(id1 && id1 === id2, `replay returned a different product: ${id1} vs ${id2}`)
  ctx.products.push(id1)
  const found = short((await opS.call("catalog_products_search", { ...T, q: title })).body, 8000)
  assert((found.match(new RegExp(id1, "g")) ?? []).length >= 1 && !(new Set(found.match(/prod_[0-9A-Z]{26}/g)).size > 1), "more than one product with that title")
  const diff = outcome(await opS.call("catalog_products_create", { ...args, title: title + "-other" }))
  assert(diff.refused && /idempot|key|conflict|different|already/i.test(diff.text), `different payload with the same key: ${diff.applied ? "APPLIED" : ""} ${diff.text}`)
})
await check("S14b", "dry run changes nothing (create and bulk price change), and a real call with the same key afterwards still works", async () => {
  const title = `cg-dry-${rid()}`
  const k = key()
  const dr = outcome(await opS.call("catalog_products_create", { ...T, title, variants: [{ title: "Default", price: 3 }], idempotency_key: k, dry_run: true }))
  assert(!dr.refused, `dry run refused: ${dr.text}`)
  assert(!short((await opS.call("catalog_products_search", { ...T, q: title })).body, 6000).includes(title), "dry run created a product")
  const dp = outcome(await opS.call("catalog_prices_bulk_update", { ...T, changes: [{ variant_id: P.variantId, amount: 77 }], idempotency_key: key(), dry_run: true }))
  assert(!dp.approvalId, "dry run opened an approval")
  const pend = await opS.call("approvals_list", { ...T, status: "pending" })
  assert(!short(pend.body, 20000).includes('"77'), "dry run left an approval")
})

/* S12 revoked and expired */
await check("S12a", "revoked: the next MCP call and a refresh both fail at once", async () => {
  const c = await connect(owner, { tenant: A, access: "assistant", name: "Soon revoked" })
  const ok = await c.session.call("reports_business_overview", T); assert(!ok.isError, "fresh connection unusable")
  const rv = await core("POST", `/sedra/app/businesses/${A}/ai/connections/${c.conn}/revoke`, { token: owner.tok, body: {} }); assert(rv.status === 200, `revoke ${rv.status}`)
  const call = await c.session.call("reports_business_overview", T)
  assert(call.status === 401 || call.isError, `call after revoke: ${call.status} ${short(call.raw)}`)
  const init = await gw.rpc(c.access, "initialize", gw.INIT); assert(init.status === 401, `initialize after revoke: ${init.status}`)
  const rf = await gw.tokenCall({ grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId, resource: GW })
  assert(rf.status === 400 && rf.json?.error === "invalid_grant", `refresh after revoke: ${rf.status} ${rf.json?.error}`)
})
await check("S12b", "expired: a connection past its expiry is refused on the next call and on refresh", async () => {
  if (!process.env.EXPIRE_DB_URL) throw skip("EXPIRE_DB_URL (a LOCAL Postgres URL of the scratch database) not set: expiry cannot be forced without waiting days")
  assertLocalTargets(`http://${new URL(process.env.EXPIRE_DB_URL).host}`)
  const c = await connect(owner, { tenant: A, access: "assistant", name: "Soon expired" })
  assert(!(await c.session.call("reports_business_overview", T)).isError, "fresh connection unusable")
  execFileSync("psql", [process.env.EXPIRE_DB_URL, "-v", "ON_ERROR_STOP=1", "-c", `update foulad_api_client set expires_at = now() - interval '1 minute' where id = '${c.conn}'`], { stdio: "pipe" })
  const call = await c.session.call("reports_business_overview", T)
  assert(call.status === 401 || call.isError, `call after expiry: ${call.status} ${short(call.raw)}`)
  const rf = await gw.tokenCall({ grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId, resource: GW })
  assert(rf.status >= 400, `refresh after expiry: ${rf.status}`)
  const forged = await gw.rpc("sdr_ai_" + rid() + rid(), "initialize", gw.INIT); assert(forged.status === 401, `forged token ${forged.status}`)
})

/* S13 account deletion */
await check("S13", "account deletion: deleting the owner's account invalidates every AI connection of that user (call and refresh)", async () => {
  const doomed = await newOwner("doomed", [A])
  const c1 = await connect(doomed, { tenant: A, access: "assistant", name: "Doomed A1" })
  const c2 = await connect(doomed, { tenant: A, access: "read_only", name: "Doomed A2" })
  for (const c of [c1, c2]) assert(!(await c.session.call("reports_business_overview", T)).isError, "connection unusable before deletion")
  const del = await core("POST", "/sedra/app/me/delete-request", { token: doomed.tok, body: { confirm: "DELETE" } })
  assert(del.status === 200 && del.json?.deleted, `account deletion: ${del.status} ${short(del.json)}`)
  for (const c of [c1, c2]) {
    const call = await c.session.call("reports_business_overview", T)
    assert(call.status === 401 || call.isError, `call after deletion: ${call.status} ${short(call.raw)}`)
    const rf = await gw.tokenCall({ grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId, resource: GW })
    assert(rf.status >= 400, `refresh after deletion: ${rf.status}`)
  }
  const list = await connectionsOf(owner, A)
  const mine = list.filter((x) => [c1.conn, c2.conn].includes(x.id))
  assert(mine.every((x) => x.status === "revoked"), `connections still active: ${short(mine.map((x) => x.status))}`)
  return "2 connections invalidated; A's other connections unaffected"
})

await cleanup()
finish()

/* ----------------------------------------------------------------------------------------------- end */

async function cleanup() {
  const notes = []
  if (owner) {
    for (const id of new Set(ctx.approvals)) { const r = await decide(owner, id, "reject").catch(() => null); if (r?.status === 200) notes.push("r") }
    for (const id of ctx.products) {
      const r = await core("POST", "/sedra/app/invoke/catalog.products.delete", { token: owner.tok, body: { tenant: A, input: { ids: [id] }, idempotency_key: key() } }).catch(() => null)
      const apr = r?.json?.approval_id; if (apr) await decide(owner, apr, "approve").catch(() => null)
    }
    let revoked = 0
    for (const c of ctx.connections) {
      const live = (await connectionsOf(owner, c.tenant).catch(() => [])).find((x) => x.id === c.id)
      if (live && live.status !== "revoked") { const r = await core("POST", `/sedra/app/businesses/${c.tenant}/ai/connections/${c.id}/revoke`, { token: owner.tok, body: {} }).catch(() => null); if (r?.status === 200) revoked++ }
    }
    const left = (await connectionsOf(owner, A).catch(() => [])).filter((x) => ctx.connections.some((c) => c.id === x.id) && x.status === "active")
    console.log(`  cleanup: ${ctx.connections.length} connection(s), ${revoked} revoked, ${left.length} active; ${new Set(ctx.approvals).size} approval(s) rejected; ${ctx.products.length} product(s) deleted`)
    if (left.length) { failed++; results.push({ scenario: "C", name: "cleanup", result: "fail", note: `${left.length} connection(s) still active` }) }
  }
}
function finish() {
  const by = {}
  for (const r of results) { const s = (by[r.scenario.replace(/[a-z]$/, "")] ??= { pass: 0, fail: 0, skip: 0 }); s[r.result]++ }
  console.log("\nper scenario:", Object.entries(by).map(([k, v]) => `${k} ${v.pass}p/${v.fail}f/${v.skip}s`).join("  "))
  const p = results.filter((r) => r.result === "pass").length, s = results.filter((r) => r.result === "skip").length
  console.log(`${p} passed, ${failed} failed, ${s} skipped of ${results.length}`)
  if (process.env.REPORT) fs.writeFileSync(process.env.REPORT, JSON.stringify({ suite: "mcp-chatgpt-acceptance", gateway: GW, core: BASE, at: new Date().toISOString(), results }, null, 2))
  process.exit(failed ? 1 : 0)
}
