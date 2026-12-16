#!/usr/bin/env node
/**
 * Production QA acceptance for merchant onboarding and business verification, with isolated QA businesses
 * (owner approval 2026-11-29). Uses only reserved QA identities and the QA reviewer (test businesses only; no
 * Platform Admin). Proves: email-bound registration invitations, phone requirement, provisioning on the internal QA
 * plan (never the commercial Free plan), the commercial lock (orders, checkout, reservations), employee invitations
 * and staff limits, manual verification with reviewer decisions, licence expiry, Edge registry lookups within the
 * free allowance (cached, key never exposed), multiple businesses per identity, tenant isolation and safe cleanup.
 * Every business it creates is a test business: hidden from the public, excluded from statistics, sandbox only.
 *   BASE_URL=https://api.sedra.one SECRETS=... DEV_AUTH_SECRET=... ALLOW_DEMO_MUTATIONS=1 node onboarding-qa-production.mjs [--cleanup]
 * Fresh owner identities every run, in the suites' own reserved range (qa-sedra-suite-*; never Sedra-App's
 * qa-sedra-app-*), with email-bound invitations issued by the QA reviewer. --cleanup suspends exactly the QA
 * businesses this run created (ids recorded as they are provisioned, lib/qa-suite.mjs).
 */
import fs from "node:fs"
import crypto from "node:crypto"
import { suiteEmail, runRecord } from "./lib/qa-suite.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = JSON.parse(fs.readFileSync(process.env.SECRETS || "../../apps/backend/.seed-secrets.json", "utf8"))
if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error("Set ALLOW_DEMO_MUTATIONS=1 (test identities and QA businesses only)."); process.exit(2) }
const SECRET = process.env.DEV_AUTH_SECRET
const CLEANUP = process.argv.includes("--cleanup")
const rid = () => crypto.randomBytes(4).toString("hex")
const num = () => `+1${crypto.randomInt(201, 999)}55501${String(crypto.randomInt(0, 100)).padStart(2, "0")}`
let failed = 0, total = 0
const evidence = {}
const assert = (c, m) => { if (!c) throw new Error(m) }
async function check(name, fn) { total++; try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) } }
async function http(method, path, { token, body, pk, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const ct = r.headers.get("content-type") ?? ""
    const j = ct.includes("json") ? await r.json().catch(() => null) : null
    if (r.status === 429 && i < 6) { await new Promise((res) => setTimeout(res, Math.min(65_000, (j?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json: j, bytes: ct.includes("json") ? null : Buffer.from(await r.arrayBuffer()) }
  }
}
const reason = (r) => r.json?.error?.details?.reason ?? r.json?.error?.code
const show = (r) => `${r.status} ${JSON.stringify(r.json).slice(0, 260)}`
const signIn = async (email) => { const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email } }); assert(r.json?.access_token, `sign-in ${show(r)}`); return r.json.access_token }
const app = (t) => ({ get: (p) => http("GET", `/sedra/app${p}`, { token: t }), post: (p, b, h) => http("POST", `/sedra/app${p}`, { token: t, body: b ?? {}, headers: h }) })
const invoke = (t, cap, tenant, input) => http("POST", `/sedra/app/invoke/${cap}`, { token: t, body: { tenant, input, idempotency_key: `qa-${rid()}` } })
const TERMS = { version: "2026-11-29", accepted: true }
const pdf = Buffer.from("%PDF-1.4\n% Sedra QA test document (not a real licence)\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n").toString("base64")
const ctx = {}
const run = runRecord()
const RUN = rid()
const OWNER1 = run.identity(suiteEmail("owner", RUN, "1")), OWNER2 = run.identity(suiteEmail("owner", RUN, "2"))

async function owner(email) {
  const t = await signIn(email)
  const a = app(t)
  const ph = await a.get("/me/phone")
  if (!ph.json?.phone?.verified) { const v = await a.post("/me/phone", { provider: "dev", secret: SECRET, phone: num() }); assert(v.status === 200, `phone ${show(v)}`) }
  return { t, a, email }
}
async function provision(o, name, activities) {
  const d = await o.a.post("/onboarding/draft", { personal: { first_name: "QA", last_name: "Owner" }, business: { name, country: "bh", industry: "general_retail", activities } })
  assert(d.status === 200, `draft ${show(d)}`)
  const p = await o.a.post("/onboarding/provision", { accept_terms: TERMS, declarations: { information_accurate: true } }, { "idempotency-key": `qa-${rid()}` })
  assert(p.json?.status === "provisioned", `provision ${show(p)}`)
  return run.record(p.json.business)
}

console.log(`Production QA acceptance (isolated QA businesses) against ${BASE}`)

await check("QA owner: phone required, email-bound invitation applies, internal QA plan (never the commercial Free plan)", async () => {
  // The QA reviewer issues this run's email-bound registration invitations (owner 1 provisions two businesses).
  ctx.rv = app(await signIn("qa-sedra-reviewer@example.com"))
  for (const [email, count] of [[OWNER1, 2], [OWNER2, 1]]) {
    const r = await ctx.rv.post("/qa/registration-invitations", { email, count })
    assert(r.status === 200 && r.json.issued === count, `invitations for ${email} ${show(r)}`)
  }
  const t = await signIn(OWNER1)
  const before = await app(t).get("/onboarding")
  ctx.o1 = await owner(OWNER1)
  const e = await ctx.o1.a.get("/onboarding")
  assert(e.json.eligibility.eligible === true && e.json.eligibility.qa_identity === true, `eligible ${JSON.stringify(e.json.eligibility.reasons)}`)
  assert(e.json.eligibility.free_plan?.code === "qa-test" && e.json.eligibility.free_plan.card_required === false, JSON.stringify(e.json.eligibility.free_plan))
  evidence.phone_required_before_verification = before.json?.eligibility?.reasons?.includes("phone_verification_required") ?? "already verified"
})

await check("provisioning: isolated QA business, owner, QA plan without card, sedra.one address, test flags", async () => {
  ctx.A = await provision(ctx.o1, `QA Sedra Retail ${rid()}`, ["retail_goods", "services_bookings"])
  assert(ctx.A.is_test_business === true && ctx.A.publishable_key && ctx.A.role === "owner", JSON.stringify(ctx.A))
  const bill = await ctx.o1.a.get(`/businesses/${ctx.A.tenant_id}/billing`)
  assert(bill.json.plan?.code === "qa-test" && bill.json.account.status === "complimentary", show(bill))
  const me = await ctx.o1.a.get("/me")
  const b = me.json.businesses.find((x) => x.tenant_id === ctx.A.tenant_id)
  assert(b && b.can_transact === false && b.commercial_reason === "business_not_verified", JSON.stringify(b))
  evidence.business_a = { tenant_id: ctx.A.tenant_id, handle: ctx.A.handle, plan: "qa-test" }
})

await check("commercial lock before verification: manual orders, storefront checkout and reservations refused", async () => {
  const o = await invoke(ctx.o1.t, "orders.create", ctx.A.tenant_id, { items: [{ variant_id: "variant_qa", quantity: 1 }] })
  assert(o.status === 403 && JSON.stringify(o.json).includes("business_not_verified"), `order ${show(o)}`)
  const regions = await http("GET", "/store/regions", { pk: ctx.A.publishable_key })
  const cart = await http("POST", "/store/carts", { pk: ctx.A.publishable_key, body: { region_id: regions.json.regions[0].id } })
  const done = await http("POST", `/store/carts/${cart.json.cart.id}/complete`, { pk: ctx.A.publishable_key })
  assert(done.status === 403 && reason(done) === "business_not_verified", `checkout ${show(done)}`)
  const hold = await http("POST", "/store/sedra/booking/bookings", { pk: ctx.A.publishable_key, body: { service_id: "svc_qa", location_id: "loc_qa", starts_at: new Date(Date.now() + 864e5).toISOString(), guest: { name: "QA" } } })
  assert(hold.status === 403 && reason(hold) === "business_not_verified", `booking ${show(hold)}`)
})

await check("employee invitation: accepted on sign-in, scoped to the business; staff limit enforced (QA plan: 3)", async () => {
  const empEmail = suiteEmail("employee", rid())
  const inv = await invoke(ctx.o1.t, "team.invitations.create", ctx.A.tenant_id, { email: empEmail, role: "operator" })
  assert(inv.status === 200, `invite ${show(inv)}`)
  ctx.emp = await owner(empEmail)
  const me = await ctx.emp.a.get("/me")
  assert(me.json.businesses.some((b) => b.tenant_id === ctx.A.tenant_id && b.role === "operator"), `employee membership ${JSON.stringify(me.json.businesses)}`)
  const dash = await ctx.emp.a.get(`/businesses/${ctx.A.tenant_id}/dashboard`)
  assert(dash.status === 200, `employee dashboard ${show(dash)}`)
  const ver = await ctx.emp.a.post(`/businesses/${ctx.A.tenant_id}/verification/submit`)
  assert(ver.status === 403, `employees cannot submit verification ${show(ver)}`)
  let refused = null
  for (let i = 0; i < 3 && !refused; i++) { const r = await invoke(ctx.o1.t, "team.invitations.create", ctx.A.tenant_id, { email: suiteEmail("employee", rid()), role: "viewer" }); if (r.status !== 200) refused = r }
  assert(refused && JSON.stringify(refused.json).includes("plan_limit_reached"), `staff limit ${refused ? show(refused) : "never refused"}`)
})

await check("registry for merchants: cached Edge result or manual review (no merchant-triggered credit spend); key never exposed", async () => {
  const r = await ctx.o1.a.post("/onboarding/registry-lookup", { country: "bh", licence_type: "cr", registration_number: "138139" })
  const s = JSON.stringify(r.json)
  assert(r.status === 200 && !/sk_(live|test)_/.test(s) && !s.includes("api.edge.bh"), `no key or endpoint leaked ${s.slice(0, 200)}`)
  evidence.edge = { outcome: r.json.outcome, provider: r.json.source?.provider, mode: r.json.source?.mode, records: r.json.records?.length ?? 0, name_en: r.json.records?.[0]?.name_en ?? null, status: r.json.records?.[0]?.status ?? null, cached: r.json.cached, limited_by: r.json.limited_by ?? null }
  // Merchants never trigger paid live calls (policy registry_live_lookups = reviewers_only): they get a cached
  // result or manual review. Live Edge calls happen only for reviewer decisions and scheduled rechecks.
  const edgeCached = r.json.source?.provider === "edge_bh" && r.json.cached === true
  const manualForMerchants = r.json.outcome === "manual_only" && (r.json.limited_by ?? []).includes("live_lookups:reviewers_only")
  assert(edgeCached || manualForMerchants, `merchant lookup must be cached or manual: ${JSON.stringify(evidence.edge)}`)
})

await check("manual verification: fictional licence, private documents, reviewer requests information, resubmission, approval", async () => {
  const t = ctx.A.tenant_id
  const d = await ctx.o1.a.post(`/businesses/${t}/verification`, { licence_type: "other_licence", registration_number: `QA-${rid().toUpperCase()}`, legal_name_en: "QA Sedra Test Business (not a real company)", authority_role: "owner_or_partner", accept_declaration: true })
  assert(d.status === 200 && d.json.verification.registry?.outcome === "manual_only", show(d))
  for (const key of d.json.verification.missing_documents) {
    const u = await ctx.o1.a.post(`/businesses/${t}/verification/documents`, { requirement_key: key, data_base64: pdf, filename: `${key}-qa.pdf` })
    assert(u.status === 200, `upload ${key} ${show(u)}`)
  }
  const s = await ctx.o1.a.post(`/businesses/${t}/verification/submit`)
  assert(s.json?.status === "submitted", `submit ${show(s)}`)
  const view = await ctx.rv.get(`/qa/verifications/${t}`)
  assert(view.status === 200 && view.json.status === "submitted", `reviewer view ${show(view)}`)
  const link = await ctx.rv.post(`/qa/verifications/${t}/documents/${view.json.documents[0].id}/link`)
  const doc = await http("GET", new URL(link.json.url).pathname)
  assert(doc.status === 200 && doc.bytes?.subarray(0, 5).toString() === "%PDF-", "reviewer opens the private document")
  assert((await ctx.rv.post(`/qa/verifications/${t}/decide`, { decision: "start_review" })).json.status === "under_review", "start review")
  const ri = await ctx.rv.post(`/qa/verifications/${t}/decide`, { decision: "request_info", documents: ["authorization_letter"], message: "QA: please add the authorization letter." })
  assert(ri.json.status === "info_required", show(ri))
  await ctx.o1.a.post(`/businesses/${t}/verification/documents`, { requirement_key: "authorization_letter", data_base64: pdf, filename: "authorization-qa.pdf" })
  const re = await ctx.o1.a.post(`/businesses/${t}/verification/submit`)
  assert(re.json.status === "submitted", show(re))
  const ap = await ctx.rv.post(`/qa/verifications/${t}/decide`, { decision: "approve", reason: "QA approval of a fictional licence (test business)", licence_expires_at: new Date(Date.now() + 2 * 864e5).toISOString() })
  assert(ap.json.status === "verified" && ap.json.history.some((h) => h.kind === "approved" && String(h.actor_id).startsWith("qa_reviewer:")), show(ap))
})

await check("lock lifted after verification; still never public: no public badge page for a test business", async () => {
  const o = await invoke(ctx.o1.t, "orders.create", ctx.A.tenant_id, { items: [{ variant_id: "variant_qa", quantity: 1 }] })
  assert(!JSON.stringify(o.json).includes("business_not_verified"), `lock lifted ${show(o)}`)
  const address = ctx.A.website_url ? new URL(ctx.A.website_url).pathname.replace(/^\//, "") : null
  if (address) { const pub = await http("GET", `/sedra/sites/verification/${address}`); assert(pub.status === 404, `test business hidden from public ${pub.status}`) }
})

await check("licence expiry (simulated time, this test business only): expired, new sales refused again, records kept", async () => {
  const t = ctx.A.tenant_id
  const ex = await ctx.rv.post(`/qa/verifications/${t}/expiry`, { at: new Date(Date.now() + 3 * 864e5).toISOString() })
  assert(ex.status === 200, show(ex))
  const v = await ctx.o1.a.get(`/businesses/${t}/verification`)
  assert(v.json.status === "expired", JSON.stringify(v.json.commercial))
  evidence.expiry = { status: v.json.status, reason: v.json.commercial.reason, grace_until: v.json.grace_until }
  if (v.json.grace_until && v.json.commercial.reason === "licence_grace_period") {
    // A legal grace period is configured for this country: trading continues until grace_until (by design).
    assert(v.json.commercial.can_transact === true, "grace period allows trading")
  } else {
    assert(v.json.commercial.can_transact === false && v.json.commercial.reason === "licence_expired", JSON.stringify(v.json.commercial))
    const o = await invoke(ctx.o1.t, "orders.create", t, { items: [{ variant_id: "variant_qa", quantity: 1 }] })
    assert(JSON.stringify(o.json).includes("licence_expired"), `refused again ${show(o)}`)
  }
  const list = await invoke(ctx.o1.t, "orders.list", t, {})
  assert(list.status === 200, "existing records stay readable")
})

await check("multiple businesses per identity and tenant isolation", async () => {
  ctx.B = await provision(ctx.o1, `QA Sedra Second ${rid()}`, ["retail_goods"])
  const vb = await ctx.o1.a.get(`/businesses/${ctx.B.tenant_id}/verification`)
  assert(vb.json.status === "not_started" && vb.json.commercial.can_transact === false, "independent verification and lock")
  ctx.o2 = await owner(OWNER2)
  ctx.C = await provision(ctx.o2, `QA Sedra Other ${rid()}`, ["retail_goods"])
  for (const p of [`/businesses/${ctx.A.tenant_id}/verification`, `/businesses/${ctx.A.tenant_id}/dashboard`, `/businesses/${ctx.A.tenant_id}/billing`]) {
    const r = await ctx.o2.a.get(p)
    assert(r.status === 403 || r.status === 404, `${p} ${r.status}`)
  }
  const ord = await invoke(ctx.o2.t, "orders.list", ctx.A.tenant_id, {})
  assert(ord.status >= 400, "other owner cannot list orders")
  const real = await ctx.rv.get("/qa/verifications/qa-isolation-probe") // reserved probe handle, never a real business
  assert(real.status === 404, "QA reviewer cannot see a real business")
  const admin = await ctx.rv.get("/admin/verifications")
  assert(admin.status === 403, "QA reviewer is not Platform Admin")
  evidence.businesses = [ctx.A, ctx.B, ctx.C].map((b) => ({ tenant_id: b.tenant_id, handle: b.handle }))
})

await check("cleanup path: lists exactly the QA businesses this run created (nothing else)", async () => {
  assert(run.tenantIds.length === 3, `recorded ${run.tenantIds.length} businesses`)
  const r = await ctx.rv.post("/qa/cleanup", run.cleanupBody(true))
  assert(r.status === 200 && r.json.businesses.length === 3 && !(r.json.refused ?? []).length && r.json.businesses.every((b) => run.tenantIds.includes(b.tenant_id)), show(r))
  if (CLEANUP) {
    const c = await ctx.rv.post("/qa/cleanup", run.cleanupBody(false))
    assert(c.json.businesses.length === 3 && c.json.businesses.every((b) => b.status === "suspended"), show(c))
    evidence.cleanup = "suspended"
  }
})

console.log("\nEvidence:", JSON.stringify(evidence, null, 1))
console.log(`${total - failed}/${total} passed`)
process.exit(failed ? 1 : 0)
