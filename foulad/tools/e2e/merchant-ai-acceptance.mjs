#!/usr/bin/env node
/**
 * AI-native merchant acceptance (QA Shop only): business intelligence, finance, payment proposals (approved by a
 * person, recorded under their name), website schema / revision / provenance / diff / discard / template / preview,
 * media library (import, dedupe, alt text, upload link, unused, replace), AI connections (connect code, revoke) and
 * isolation. Uses the Agent API (same pipeline as MCP) with the QA operator credential, and the QA owner session.
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... node merchant-ai-acceptance.mjs
 */
import fs from "node:fs"
import { guardSecrets } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import crypto from "node:crypto"
import { approvalCleanup } from "./lib/approval-cleanup.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures() // QA_* environment variables in production acceptance, else the SECRETS file (lib/env-fixtures.mjs)
{
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
  if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write against ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
  guardSecrets(S, { local: true }) // foulad-store is always refused (shared allowlist)
}
const T = "qa-shop"
const OP = S.api_clients.operator.token
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const rid = () => crypto.randomBytes(6).toString("hex")
let failed = 0, total = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
async function check(name, fn) { total++; try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) } }
async function http(method, path, { token, body, raw, type } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { ...(raw ? { "content-type": type ?? "application/octet-stream" } : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) })
    const j = await r.json().catch(() => null)
    if (r.status === 429 && i < 8) { await new Promise((res) => setTimeout(res, Math.min(65_000, (j?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json: j }
  }
}
const ai = (cap, input = {}, write = false, tenant = T) => http("POST", `/sedra/agent/invoke/${cap}`, { token: OP, body: { tenant, input, ...(write ? { idempotency_key: `ai-${rid()}` } : {}) } })
async function signIn(email) {
  for (let i = 0; i < 8; i++) {
    const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: process.env.DEV_AUTH_SECRET, email, device_name: "merchant-ai" } })
    if (r.json?.access_token) return r.json.access_token
    await new Promise((res) => setTimeout(res, 10_000))
  }
  throw new Error("sign-in failed")
}
const owner = await signIn(SUPER)
const approvals_ = approvalCleanup({ base: BASE, token: owner, suite: "merchant-ai-acceptance" })
await approvals_.snapshot()
const app = (cap, input = {}, write = false) => http("POST", `/sedra/app/invoke/${cap}`, { token: owner, body: { tenant: T, input, ...(write ? { idempotency_key: `app-${rid()}` } : {}) } })
const ctx = {}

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

console.log(`Merchant AI acceptance against ${BASE}`)

await check("catalog: new merchant tools are offered; money tools are proposals; team tools are not offered", async () => {
  const r = await http("GET", "/sedra/agent/capabilities", { token: OP })
  const by = Object.fromEntries(r.json.capabilities.map((c) => [c.name, c]))
  for (const n of ["reports.business_overview", "reports.product_performance", "finance.sales_report", "finance.offline_summary", "website.schema", "website.apply_template", "website.diff", "media.import_url", "media.upload_url.create", "customers.search", "orders.shipment.create", "delivery.options.update"]) assert(by[n]?.usable, `${n} not usable`)
  assert(by["payments.record"].usable && by["payments.record"].requires_approval && by["payments.record"].approval_executes_as === "approver", "payments.record must be a proposal")
  for (const n of ["team.members.set_role", "team.permissions.set"]) assert(!by[n].usable, `${n} offered to AI`)
  // Offline payment methods (cash on delivery, ...): AI may only PROPOSE; an owner approves and it runs as the owner.
  const om = by["payments.offline_methods.set"]
  assert(om.usable && om.requires_approval && om.approval_executes_as === "approver", "payments.offline_methods.set must be an owner-approved proposal")
  assert(by["reports.business_overview"].domain === "reports", "domain")
})

await check("offline payment methods: AI proposes, nothing changes until an owner approves; bank details never from AI", async () => {
  const before = (await ai("payments.offline_methods.get")).json.data.methods
  const p = await ai("payments.offline_methods.set", { methods: { cash_on_delivery: { enabled: !before.find((m) => m.method === "cash_on_delivery").enabled } } }, true)
  assert(p.status === 202 && p.json.status === "pending_approval", `proposal ${p.status} ${JSON.stringify(p.json).slice(0, 200)}`)
  const after = (await ai("payments.offline_methods.get")).json.data.methods
  assert(JSON.stringify(after) === JSON.stringify(before), "methods changed before approval")
  const ap = (await http("GET", `/sedra/app/approvals?tenant=${T}`, { token: owner })).json.approvals.find((a) => a.id === p.json.approval_id)
  assert(ap && ap.capability === "payments.offline_methods.set", JSON.stringify(ap).slice(0, 200))
  const rej = await http("POST", `/sedra/app/approvals/${p.json.approval_id}/decide`, { token: owner, body: { decision: "reject" } })
  assert(rej.json.status === "rejected", JSON.stringify(rej.json).slice(0, 200))
  const bank = await ai("payments.offline_methods.set", { methods: { bank_transfer: { enabled: true, bank: { bank_name: "QA Bank", account_name: "QA", iban: "BH67BMAG00001299123456" } } } }, true)
  assert(!bank.json.ok && bank.json.error?.details?.reason === "bank_details_human_only", `bank from AI ${bank.status}`)
})

await check("website: contact details belong to the business profile (refused to AI in the draft); branding edits the draft directly", async () => {
  const g = (await ai("website.get")).json.data
  const c = await ai("website.update_draft", { patch: { contact: { email: "qa-proposal@example.com" } }, if_revision: g.draft_revision }, true)
  assert(c.status === 400 && c.json.error?.details?.reason === "draft_validation_failed" && c.json.error.details.issues.some((i) => i.code === "profile_owned_key"), `contact ${c.status} ${JSON.stringify(c.json).slice(0, 200)}`)
  assert((await ai("website.get")).json.data.draft_revision === g.draft_revision, "draft changed by a refused write")
})

await check("business overview: per-currency sales with comparison, attention, top products, website status", async () => {
  const r = await ai("reports.business_overview", { period: "this_month" })
  assert(r.json.ok, JSON.stringify(r.json).slice(0, 300))
  const d = r.json.data
  assert(Array.isArray(d.sales) && Array.isArray(d.attention) && Array.isArray(d.top_products) && d.website && d.is_sedra_revenue === false && d.previous_period, JSON.stringify(d).slice(0, 300))
  const p = await ai("reports.product_performance", { period: "last_30_days", limit: 5 })
  assert(p.json.ok && Array.isArray(p.json.data.products), "product performance")
  const other = await ai("reports.business_overview", {}, false, "qa-isolation-probe") // reserved probe handle, never a real business
  assert(other.status === 403, `another business ${other.status}`)
})

await check("finance: sales report, unpaid transactions and offline summary from the same definitions", async () => {
  const s = await ai("finance.sales_report", { period: "last_30_days", environment: "sandbox" })
  assert(s.json.ok && s.json.data.is_sedra_revenue === false && s.json.data.breakdowns?.by_payment_method, JSON.stringify(s.json).slice(0, 200))
  const tx = await ai("finance.transactions", { period: "last_30_days", environment: "sandbox", payment_status: "not_paid", limit: 10 })
  assert(tx.json.ok, JSON.stringify(tx.json).slice(0, 200))
  const off = await ai("finance.offline_summary", { period: "last_30_days" })
  assert(off.json.ok && Array.isArray(off.json.data.by_method), JSON.stringify(off.json).slice(0, 200))
})

await check("payment proposal: AI only proposes; nothing recorded until a person approves; recorded under the approver", async () => {
  const prods = (await app("catalog.products.search", { limit: 20 })).json.data.products
  const v = prods.filter(NOT_SHARED).flatMap((p) => p.variants).find((x) => x.stock === null || x.stock > 1) ?? prods.filter(NOT_SHARED)[0].variants[0]
  await restock(owner, v.id)
  const mo = await app("orders.create", { items: [{ variant_id: v.id, quantity: 1 }], guest: { email: `ai-${rid()}@example.com` } }, true)
  assert(mo.json.ok, JSON.stringify(mo.json).slice(0, 200))
  ctx.order = mo.json.data.order_id
  const total = (await app("orders.get", { id: ctx.order })).json.data.total
  const p = await ai("payments.record", { order_id: ctx.order, amount: total, method: "cash_in_store" }, true)
  assert(p.status === 202 && p.json.status === "pending_approval" && /Nothing was recorded/.test(p.json.data.message), `${p.status} ${JSON.stringify(p.json).slice(0, 300)}`)
  const before = await app("payments.records.list", { order_id: ctx.order })
  assert(before.json.data.records.length === 0 && before.json.data.balance.payment_state === "not_paid", "recorded before approval")
  const list = (await http("GET", `/sedra/app/approvals?tenant=${T}`, { token: owner })).json.approvals.find((a) => a.id === p.json.approval_id)
  assert(list && list.kind === "payment_proposal" && list.target.type === "order" && list.summary.en, JSON.stringify(list).slice(0, 300))
  const d = await http("POST", `/sedra/app/approvals/${p.json.approval_id}/decide`, { token: owner, body: { decision: "approve" } })
  assert(d.json.status === "executed", JSON.stringify(d.json).slice(0, 300))
  const after = await app("payments.records.list", { order_id: ctx.order })
  const me = (await http("GET", "/sedra/app/me", { token: owner })).json.user.id
  assert(after.json.data.balance.payment_state === "paid" && after.json.data.records[0].recorded_by.id === me, JSON.stringify(after.json.data).slice(0, 300))
  const cancel = await ai("orders.cancel", { order_id: ctx.order, reason: "Customer changed their mind" }, true)
  assert(cancel.status === 202 && cancel.json.status === "pending_approval", `cancel ${cancel.status}`)
})

await check("website: schema, revision check, provenance, diff, discard", async () => {
  const sc = await ai("website.schema", { part: "sections" })
  assert(sc.json.ok && sc.json.data.sections && sc.json.data.animations.includes("rise"), "schema")
  const g = await ai("website.get")
  const rev = g.json.data.draft_revision
  assert(/^[a-f0-9]{16}$/.test(rev), "revision")
  const stale = await ai("website.update_draft", { patch: { announcement: { en: "x" } }, if_revision: "0000000000000000" }, true)
  assert(stale.json.error?.details?.reason === "revision_conflict", JSON.stringify(stale.json).slice(0, 200))
  const bad = await ai("website.update_draft", { patch: { home: { sections: [{ type: "hero", title: { en: 5 } }] } }, if_revision: rev }, true)
  assert(bad.json.error?.details?.issues?.[0]?.pointer?.startsWith("/home/sections/0"), JSON.stringify(bad.json.error?.details).slice(0, 200))
  const sections = [...(g.json.data.draft.home.sections ?? []), { type: "features", items: [{ icon: "delivery", title: { en: "QA feature", ar: "ميزة" } }], style: { animation: "rise" } }]
  const ok = await ai("website.update_draft", { patch: { home: { sections } }, if_revision: rev }, true)
  assert(ok.json.ok && ok.json.data.draft_revision !== rev, JSON.stringify(ok.json).slice(0, 200))
  const w = (await http("GET", `/sedra/app/businesses/${T}/website`, { token: owner })).json.website
  assert(w.draft_changed_by?.type === "ai_assistant" && w.draft.home.sections.every((x) => x.id), JSON.stringify(w.draft_changed_by))
  const appStale = await http("POST", `/sedra/app/businesses/${T}/website/draft`, { token: owner, body: { announcement: { en: "From the app" }, if_revision: rev } })
  assert(appStale.status === 409, `app stale edit ${appStale.status}`)
  const diff = (await http("GET", `/sedra/app/businesses/${T}/website/diff`, { token: owner })).json
  assert(diff.has_changes !== undefined && (diff.never_published || diff.home.added.some((x) => x.type === "features")), JSON.stringify(diff).slice(0, 300))
  if (!diff.never_published) {
    const dis = await http("POST", `/sedra/app/businesses/${T}/website/draft/discard`, { token: owner, body: {} })
    assert(dis.status === 200, `discard ${dis.status}`)
    const back = (await ai("website.diff")).json.data
    assert(back.has_changes === false, "discard left changes")
  }
  const pv = await ai("website.preview_link", {}, true)
  assert(pv.json.ok && /\?preview=/.test(pv.json.data.preview_url ?? "?preview=") , JSON.stringify(pv.json).slice(0, 200))
  const tpl = await http("POST", "/sedra/agent/invoke/website.apply_template", { token: OP, body: { tenant: T, input: { theme_id: "sedra" }, idempotency_key: `ai-${rid()}`, dry_run: true } })
  assert(tpl.json.status === "dry_run" && Array.isArray(tpl.json.data.preview.facts_used) && tpl.json.data.preview.draft.home.sections[0].type === "hero", JSON.stringify(tpl.json).slice(0, 300))
  const pub = await ai("website.publish", {}, true)
  assert(pub.status === 202 && pub.json.status === "pending_approval", `publish ${pub.status}`)
  const ap = (await http("GET", `/sedra/app/approvals?tenant=${T}`, { token: owner })).json.approvals.find((a) => a.id === pub.json.approval_id)
  assert(ap?.kind === "website_publish" && ap.target.type === "website", JSON.stringify(ap).slice(0, 200))
})

const IMG = "https://media.sedra.one/media/brand/sedra-logo-180.png"
await check("media: import from a link, optimised and deduplicated; alt text; upload link; unused and safe delete", async () => {
  const a = await ai("media.import_url", { url: IMG, alt: { en: "Sedra logo" }, ai_generated: false }, true)
  assert(a.json.ok && a.json.data.asset.variants.length === 3 && a.json.data.asset.srcset, JSON.stringify(a.json).slice(0, 300))
  ctx.asset = a.json.data.asset
  const again = await ai("media.import_url", { url: IMG }, true)
  assert(again.json.data.deduplicated === true && again.json.data.asset.id === ctx.asset.id, "not deduplicated")
  const ssrf = await ai("media.import_url", { url: "https://127.0.0.1/x.png" }, true)
  assert(!ssrf.json.ok && ssrf.json.error.details?.reason === "url_not_allowed", "private address imported")
  const u = await ai("media.update", { id: ctx.asset.id, alt: { ar: "شعار سيدرا" }, tags: ["brand"] }, true)
  assert(u.json.data.alt.en === "Sedra logo" && u.json.data.alt.ar, "alt")
  const link = await ai("media.upload_url.create", {}, true)
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")
  const up = await fetch(link.json.data.upload_url, { method: "PUT", headers: { "content-type": "image/png" }, body: png }).then((r) => r.json())
  assert(up.ok && up.asset.id, JSON.stringify(up).slice(0, 200))
  const reuse = await fetch(link.json.data.upload_url, { method: "PUT", headers: { "content-type": "image/png" }, body: png })
  assert(reuse.status === 409, `upload link reused ${reuse.status}`)
  const lib = (await http("GET", `/sedra/app/businesses/${T}/media?limit=5`, { token: owner })).json
  assert(Array.isArray(lib.items) && lib.usage.used_bytes > 0 && lib.usage.allowance_bytes > 0, JSON.stringify(lib.usage))
  const unused = await ai("media.unused")
  assert(unused.json.data.assets.some((x) => x.id === up.asset.id), "uploaded image not reported unused")
  const del = await ai("media.delete", { id: up.asset.id }, true)
  assert(del.json.ok, JSON.stringify(del.json).slice(0, 200))
})

await check("customers: AI gets no names or contact values (has_* only), cannot search for a person; consent is not changeable by AI", async () => {
  const r = await ai("customers.search", { limit: 5 })
  assert(r.json.ok, JSON.stringify(r.json).slice(0, 200))
  const s = JSON.stringify(r.json.data)
  assert(!s.includes("@") && !s.includes("***"), "an email or masked contact reached the AI view")
  for (const cu of r.json.data.customers ?? []) assert(cu.first_name === null && cu.last_name === null && cu.email === null && cu.phone === null && typeof cu.has_email === "boolean" && typeof cu.has_phone === "boolean", `AI customer view ${JSON.stringify(cu).slice(0, 200)}`)
  const byEmail = await ai("customers.search", { q: "example.com", limit: 5 })
  assert(byEmail.status === 403 && byEmail.json.error?.details?.reason === "person_search_not_allowed_for_assistants", `AI person search -> ${byEmail.status}`)
  const byName = await ai("orders.list", { q: "Layla", limit: 5 })
  assert(byName.status === 403 && byName.json.error?.details?.reason === "person_search_not_allowed_for_assistants", `AI order search by name -> ${byName.status}`)
  const byNumber = await ai("orders.list", { q: "#1", limit: 5 })
  assert(byNumber.json.ok, `AI order search by number -> ${byNumber.status}`)
  const bad = await ai("customers.notes.update", { customer_id: "cus_x", notes: "x", marketing_consent: true }, true)
  // Assistants never hold people permissions, so notes.update is refused before the input is read. A credential issued before
  // customers:write existed (#514; not added until its owner does) is refused earlier, on the scope. No other refusal passes.
  const e = bad.json?.error
  const noPermission = e?.details?.reason === "missing_permission" && e.details.permission === "customers.notes"
  const noScope = e?.message === "Missing scope customers:write"
  assert(bad.status === 403 && e?.code === "forbidden" && (noPermission || noScope), `consent write: ${bad.status} ${JSON.stringify(e).slice(0, 200)}`)
})

await check("price change (MCP-S-02): AI only proposes a variant price; other variant edits apply; a person's own price edit applies", async () => {
  const p = (await app("catalog.products.search", { limit: 20 })).json.data.products.filter(NOT_SHARED)[0]
  const cv = await app("catalog.variants.create", { product_id: p.id, title: `QA price ${rid()}`, price: 2, manage_inventory: false }, true)
  assert(cv.json.ok, JSON.stringify(cv.json).slice(0, 200))
  const id = cv.json.data.id
  const priceOf = async () => (await app("catalog.products.get", { id: p.id })).json.data.variants.find((x) => x.id === id)?.prices?.map((x) => x.amount)
  const pr = await ai("catalog.variants.update", { id, price: 0.01 }, true)
  assert(pr.status === 202 && pr.json.status === "pending_approval" && pr.json.approval_id, `${pr.status} ${JSON.stringify(pr.json).slice(0, 300)}`)
  assert((await priceOf()).includes(2) && !(await priceOf()).includes(0.01), "price changed before approval")
  const sku = await ai("catalog.variants.update", { id, sku: `QA-AI-${rid()}` }, true)
  assert(sku.status === 200 && sku.json.status === "success", `non-price edit ${sku.status} ${JSON.stringify(sku.json).slice(0, 200)}`)
  const ap = (await http("GET", `/sedra/app/approvals?tenant=${T}`, { token: owner })).json.approvals.find((a) => a.id === pr.json.approval_id)
  assert(ap && ap.kind === "price_change" && ap.capability === "catalog.variants.update", JSON.stringify(ap).slice(0, 300))
  const d = await http("POST", `/sedra/app/approvals/${pr.json.approval_id}/decide`, { token: owner, body: { decision: "approve" } })
  assert(d.json.status === "executed", JSON.stringify(d.json).slice(0, 300))
  assert((await priceOf()).includes(0.01), "approved price not applied")
  const own = await app("catalog.variants.update", { id, price: 3 }, true)
  assert(own.json.ok && own.json.status === "success" && (await priceOf()).includes(3), `person's own price edit ${JSON.stringify(own.json).slice(0, 200)}`)
  const del = await app("catalog.variants.delete", { id }, true)
  if (del.json.approval_id) await http("POST", `/sedra/app/approvals/${del.json.approval_id}/decide`, { token: owner, body: { decision: "approve" } })
})

await check("approver consent (MCP-S-02): an approved price change is refused when the price changed since the request", async () => {
  const p = (await app("catalog.products.search", { limit: 20 })).json.data.products.filter(NOT_SHARED)[0]
  const cv = await app("catalog.variants.create", { product_id: p.id, title: `QA consent ${rid()}`, price: 2, manage_inventory: false }, true)
  const id = cv.json.data.id
  const pr = await ai("catalog.variants.update", { id, price: 1 }, true)
  assert(pr.json.status === "pending_approval", JSON.stringify(pr.json).slice(0, 200))
  const ap = (await http("GET", `/sedra/app/approvals?tenant=${T}`, { token: owner })).json.approvals.find((a) => a.id === pr.json.approval_id)
  assert(ap.preview.changes[0].old_amount === 2 && ap.preview.changes[0].new_amount === 1, JSON.stringify(ap.preview))
  await app("catalog.variants.update", { id, price: 5 }, true)
  const d = await http("POST", `/sedra/app/approvals/${pr.json.approval_id}/decide`, { token: owner, body: { decision: "approve" } })
  assert(d.json.status === "failed" && d.json.result?.error?.details?.reason === "price_changed" && /price changed since this was requested/.test(d.json.result.error.message), JSON.stringify(d.json).slice(0, 300))
  const now = (await app("catalog.products.get", { id: p.id })).json.data.variants.find((x) => x.id === id).prices.map((x) => x.amount)
  assert(now.includes(5) && !now.includes(1), `price after refused approval: ${now}`)
  const del = await app("catalog.variants.delete", { id }, true)
  if (del.json.approval_id) await http("POST", `/sedra/app/approvals/${del.json.approval_id}/decide`, { token: owner, body: { decision: "approve" } })
})

await check("create-then-swap (MCP-S-02): visible creates, enabling and activation are proposals; hidden ones are free", async () => {
  const en = await ai("delivery.options.create", { kind: "delivery", name: `QA free ${rid()}`, amount: 0, enabled: true }, true)
  assert(en.status === 202 && en.json.status === "pending_approval", `enabled create ${en.status}`)
  const off = await ai("delivery.options.create", { kind: "delivery", name: `QA hidden ${rid()}`, amount: 0, enabled: false }, true)
  assert(off.json.status === "success", `disabled create ${off.status} ${JSON.stringify(off.json).slice(0, 200)}`)
  const on = await ai("delivery.options.update", { id: off.json.data.option.id, enabled: true }, true)
  assert(on.status === 202 && on.json.status === "pending_approval", `enable ${on.status}`)
  const promo = await ai("promotions.create", { code: `QA${rid().slice(0, 6).toUpperCase()}`, type: "percentage", value: 90, activate: true }, true)
  assert(promo.status === 202 && promo.json.status === "pending_approval", `active promotion ${promo.status}`)
  const draft = await ai("promotions.create", { code: `QD${rid().slice(0, 6).toUpperCase()}`, type: "percentage", value: 5 }, true)
  assert(draft.json.status === "success", `draft promotion ${draft.status}`)
  const act = await ai("promotions.set_status", { id: draft.json.data.id, status: "active" }, true)
  assert(act.status === 202 && act.json.status === "pending_approval", `activate ${act.status}`)
  await app("delivery.options.delete", { id: off.json.data.option.id }, true)
})

await check("AI connection: one-time code, redeemed once, listed, revoked access stops working", async () => {
  const c = await http("POST", `/sedra/app/businesses/${T}/ai/connections`, { token: owner, body: { name: `QA Claude ${rid()}`, access: "read_only", expires_in_days: 1 } })
  assert(c.status === 200 && /^SDR-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(c.json.connect_code) && c.json.mcp_url === "https://mcp.sedra.one", JSON.stringify(c.json).slice(0, 300))
  const dead = await http("GET", "/sedra/agent/capabilities", { token: "sdr_ai_000000000000_" + "a".repeat(43) })
  assert(dead.status === 401, "dead key")
  const red = await http("POST", "/sedra/agent/connect/redeem", { body: { code: c.json.connect_code.toLowerCase(), client_name: "Claude" } })
  assert(red.status === 200 && /^sdr_ai_/.test(red.json.token) && red.json.tenant.handle === T, JSON.stringify(red.json).slice(0, 200))
  const twice = await http("POST", "/sedra/agent/connect/redeem", { body: { code: c.json.connect_code } })
  assert(twice.status === 401, `code reused ${twice.status}`)
  const cat = await http("GET", "/sedra/agent/capabilities", { token: red.json.token })
  assert(cat.status === 200 && Object.keys(cat.json.actor.memberships).length === 1, "connected assistant sees one business")
  const w = await http("POST", "/sedra/agent/invoke/website.update_draft", { token: red.json.token, body: { tenant: T, input: { patch: {} }, idempotency_key: `ro-${rid()}` } })
  assert(w.status === 403, `read-only wrote ${w.status}`)
  const list = (await http("GET", `/sedra/app/businesses/${T}/ai/connections`, { token: owner })).json.connections.find((x) => x.id === c.json.connection.id)
  assert(list?.status === "active" && list.client_name === "Claude" && list.kind === "oauth", JSON.stringify(list))
  const act = await http("GET", `/sedra/app/businesses/${T}/ai/activity?limit=5`, { token: owner })
  assert(act.status === 200 && Array.isArray(act.json.activity), "activity")
  await http("POST", `/sedra/app/businesses/${T}/ai/connections/${c.json.connection.id}/revoke`, { token: owner })
  const after = await http("GET", "/sedra/agent/capabilities", { token: red.json.token })
  assert(after.status === 401, `revoked still works ${after.status}`)
})

await check("read tools answer for the business (smoke: every new merchant read capability)", async () => {
  const reads = ["approvals.list", "bookings.locations.list", "bookings.resources.list", "bookings.staff.list", "business.usage", "business.sales_channels", "domains.list",
    "finance.marketplace", "finance.reconciliation", "participation.marketplaces.list", "participation.listings.list", "participation.list", "media.search", "media.usage",
    "operations.failed", "payments.offline_methods.get", "promotions.list", "promotions.performance", "website.status", "website.versions.list", "platform.capabilities"]
  const bad = []
  for (const cap of reads) { const r = await ai(cap, cap === "promotions.performance" ? { period: "last_30_days" } : {}); if (!r.json?.ok) bad.push(`${cap}: ${r.status} ${r.json?.error?.code}`) }
  assert(!bad.length, bad.join("; "))
  const m = await ai("media.get", { id: ctx.asset.id })
  assert(m.json.ok && m.json.data.id === ctx.asset.id, "media.get")
  const cust = (await ai("customers.search", { limit: 1 })).json.data
  const first = cust.customers?.[0] ?? cust.items?.[0]
  if (first) { const g = await ai("customers.get", { customer_id: first.id }); assert(g.json.ok, `customers.get ${g.status}`) }
})

await check("write tools: order note, image replacement in the draft, rollback is an approval", async () => {
  const n = await ai("orders.note.update", { order_id: ctx.order, note: "Call before delivery" }, true)
  assert(n.json.ok && n.json.data.note === "Call before delivery", JSON.stringify(n.json).slice(0, 200))
  const g = (await ai("website.get")).json.data
  const sections = [...(g.draft.home.sections ?? []), { type: "image_banner", image_url: ctx.asset.url, alt: { en: "Banner" } }]
  await ai("website.update_draft", { patch: { home: { sections } }, if_revision: g.draft_revision }, true)
  const other = (await ai("media.import_url", { url: "https://media.sedra.one/media/brand/sedra-icon-transparent-512.png" }, true)).json.data.asset
  // Local servers store images on http://localhost, which the website schema rightly refuses; production uses https.
  if (ctx.asset.url.startsWith("https://")) {
    const rep = await ai("media.replace_in_draft", { from_url: ctx.asset.url, to_asset_id: other.id }, true)
    assert(rep.json.ok && rep.json.data.replaced >= 1, JSON.stringify(rep.json).slice(0, 200))
    const inUse = await ai("media.delete", { id: other.id }, true)
    assert(inUse.json.error?.details?.reason === "in_use", "deleted an image the draft uses")
  }
  const vs = (await ai("website.versions.list")).json.data.versions
  if (vs.length) { const rb = await ai("website.rollback", { version: vs[0].version }, true); assert(rb.status === 202 && rb.json.status === "pending_approval", `rollback ${rb.status}`) }
  await http("POST", `/sedra/app/businesses/${T}/website/draft/discard`, { token: owner, body: {} })
})

await approvals_.cleanup()
console.log(`${total - failed}/${total} passed`)
process.exit(failed ? 1 : 0)
