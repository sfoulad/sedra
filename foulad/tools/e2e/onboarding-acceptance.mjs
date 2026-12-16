#!/usr/bin/env node
/**
 * Sedra merchant onboarding & business verification acceptance (LOCAL ONLY: it moves dates in the local database).
 * Covers: account routing without a business, mandatory phone verification (dev provider, fictional numbers),
 * duplicate numbers, invitation-only registration, resumable drafts, idempotent provisioning on the free plan,
 * incomplete-onboarding recovery, free-business limit, multiple businesses per identity, registry lookups (found,
 * branches, not found, outage, manual-only Sijilat), automatic approval, attempts to claim another company's CR,
 * manual review with additional information, expired licences and grace periods with automatic renewal, the
 * commercial lock on orders, checkout and bookings, private documents, MCP exposure, cross-tenant isolation,
 * the public badge, employee phone enforcement, customer -> merchant identity linking, and policy guardrails.
 *   DEV_AUTH_SECRET=... node onboarding-acceptance.mjs
 */
import crypto from "node:crypto"
import { execFileSync } from "node:child_process"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)) { console.error("onboarding-acceptance is local-only (it edits dates in the local database)."); process.exit(2) }
// SQL goes to DATABASE_URL when set: it must be a local database too.
if (process.env.DATABASE_URL) {
  let host = null, override = true
  try {
    const u = new URL(process.env.DATABASE_URL)
    host = u.hostname.replace(/^\[|\]$/g, "")
    // libpq lets host= / hostaddr= query parameters override the URL host: refuse them.
    override = [...u.searchParams.keys()].some((k) => ["host", "hostaddr"].includes(k.toLowerCase()))
  } catch {}
  if (override || !["localhost", "127.0.0.1", "::1"].includes(host)) { console.error("onboarding-acceptance is local-only: DATABASE_URL must point at localhost, 127.0.0.1 or ::1 (no host= or hostaddr= parameters)."); process.exit(2) }
}
const SECRET = process.env.DEV_AUTH_SECRET
if (!SECRET) { console.error("DEV_AUTH_SECRET is required"); process.exit(2) }
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const PG = process.env.PG_CONTAINER || "foulad-os-dev-postgres-1"
const rid = () => crypto.randomBytes(5).toString("hex")
const num = () => `+1${crypto.randomInt(201, 999)}55501${String(crypto.randomInt(0, 100)).padStart(2, "0")}`
let failed = 0, total = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
async function check(name, fn) { total++; try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) } }
async function http(method, path, { token, body, pk, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const ct = r.headers.get("content-type") ?? ""
    const j = ct.includes("json") ? await r.json().catch(() => null) : null
    if (r.status === 429 && i < 6 && j?.error?.details?.reason !== "too_many_attempts") { await new Promise((res) => setTimeout(res, Math.min(65_000, (j?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json: j, headers: r.headers, bytes: ct.includes("json") ? null : Buffer.from(await r.arrayBuffer()) }
  }
}
const reason = (r) => r.json?.error?.details?.reason ?? r.json?.error?.code
const show = (r) => `${r.status} ${JSON.stringify(r.json).slice(0, 300)}`
// SQL against the local database: psql with DATABASE_URL (cloud VM), else the Postgres container (docker exec).
const sql = (q) => (process.env.DATABASE_URL
  ? execFileSync("psql", [process.env.DATABASE_URL, "-tAc", q], { encoding: "utf8" })
  : execFileSync("docker", ["exec", PG, "psql", "-U", process.env.PG_USER || "foulad", "-d", "foulad_os", "-tAc", q], { encoding: "utf8" })).trim()

async function signIn(email) {
  const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email } })
  assert(r.json?.access_token, `dev sign-in ${show(r)}`)
  return r.json.access_token
}
const app = (tok) => ({
  get: (p) => http("GET", `/sedra/app${p}`, { token: tok }),
  post: (p, body, headers) => http("POST", `/sedra/app${p}`, { token: tok, body: body ?? {}, headers }),
})
const verifyPhone = (tok, phone) => app(tok).post("/me/phone", { provider: "dev", secret: SECRET, phone })
const pdf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n").toString("base64")
const TERMS = { version: "2026-11-29", accepted: true }

console.log(`Onboarding & verification acceptance against ${BASE}`)
const admin = app(await signIn(SUPER))
const pol = (key, value) => admin.post("/admin/onboarding/policy", { key, value, reason: "acceptance suite" })
const original = (await admin.get("/admin/onboarding/policy")).json?.policy
assert(original, "policy readable")
// Fixture registrations from earlier runs would (correctly) count as claims by other businesses: retire them.
sql(`update foulad_business_verification set deleted_at = now() where registration_number like '99000%' and deleted_at is null`)
await pol("registration_mode", "invitation_only"); await pol("free_business_limit", 1); await pol("phone_requirement", "onboarding_only"); await pol("verification_enforcement", "new_businesses")
// Free plan isolation: the development (default) plan is never offered; a commercial, unpriced plan must be named.
await pol("free_plan_code", null)
{
  // A NON-test identity (real registration path): test identities use the internal QA plan instead.
  const probe = app(await signIn(`onb-plan-${rid()}@sedra-local.net`))
  const e = await probe.get("/onboarding")
  if (!e.json?.eligibility?.reasons?.includes("free_plan_not_configured")) { console.log("  FAIL free plan isolation: development plan was offered"); failed++ } else console.log("  ok   free plan isolation: without a configured commercial Free plan, registration is refused (no development plan)")
  total++
  const dev = await pol("free_plan_code", "development")
  const e2 = await probe.get("/onboarding")
  if (!e2.json?.eligibility?.reasons?.includes("free_plan_not_commercial")) { console.log("  FAIL development plan accepted as free plan"); failed++ } else console.log("  ok   the development plan is refused as the Free plan (free_plan_not_commercial)")
  total++
  void dev
}
await admin.post("/admin/plans", { code: "qa-suite", name: "QA suite plan (internal test)", classification: "internal_test", entitlements: { modules: { "commerce.physical": true, reservations: true }, features: { website_publishing: true }, limits: { staff: 3, locations: 1 } } })
const qaPlanBefore = (await admin.get("/admin/onboarding/policy")).json?.policy?.qa_plan_code ?? null
const qaLimitBefore = (await admin.get("/admin/onboarding/policy")).json?.policy?.qa_business_limit ?? 3
await pol("qa_plan_code", "qa-suite"); await pol("qa_business_limit", 1)

async function newMerchant(label, { phone = num(), invite = true, draft = {} } = {}) {
  const email = `onb-${label}-${rid()}@example.com`
  const tok = await signIn(email)
  const a = app(tok)
  const v = await verifyPhone(tok, phone)
  assert(v.status === 200, `phone ${show(v)}`)
  if (invite) {
    const inv = await admin.post("/admin/onboarding/invitations", { email })
    assert(inv.json?.code, `invite ${show(inv)}`)
    const red = await a.post("/onboarding/invitation", { code: inv.json.code })
    assert(red.status === 200, `redeem ${show(red)}`)
  }
  const d = await a.post("/onboarding/draft", { personal: { first_name: "QA", last_name: label }, business: { name: `QA Onb ${label} ${rid()}`, country: "bh", industry: "general_retail", activities: ["retail_goods"], ...draft } })
  assert(d.status === 200, `draft ${show(d)}`)
  const p = await a.post("/onboarding/provision", { accept_terms: TERMS, declarations: { information_accurate: true } }, { "idempotency-key": `onb-${rid()}` })
  assert(p.json?.status === "provisioned", `provision ${show(p)}`)
  return { tok, a, email, phone, business: p.json.business }
}

const ctx = {}

await check("routing: a new account without a business is routed (never a dead end); no phone is required while real phone verification is unavailable (PR 245)", async () => {
  ctx.tok = await signIn(`onb-new-${rid()}@example.com`)
  ctx.a = app(ctx.tok)
  const me = await ctx.a.get("/me")
  assert(me.status === 200 && me.json.status === "no_access" && me.json.experience === "applicant", `legacy fields kept ${show(me)}`)
  // Owner decision 2026-12-05 (PR 245): the phone applies only where real phone verification works (phone_production_ready
  // and a production provider, neither true locally). The suite forces invitation_only above, so the invitation is what is missing.
  assert(me.json.routing?.route === "invitation_required", `route ${me.json.routing?.route}`)
  assert(me.json.routing.reasons.includes("registration_invitation_required") && !me.json.routing.reasons.includes("phone_verification_required"), JSON.stringify(me.json.routing.reasons))
  assert(me.json.routing.phone.verified === false && me.json.routing.phone_required.create_business === false && me.json.routing.registration_mode === "invitation_only", "phone + mode")
})

await check("phone: only fictional numbers for the dev provider; verification is masked; one active owner per number", async () => {
  const real = await verifyPhone(ctx.tok, "+97336123456")
  assert(real.status === 403 && reason(real) === "test_numbers_only", show(real))
  ctx.phone = num()
  const ok = await verifyPhone(ctx.tok, ctx.phone)
  assert(ok.status === 200 && ok.json.phone.verified && ok.json.phone.phone_masked.endsWith(ctx.phone.slice(-4)) && !JSON.stringify(ok.json).includes(ctx.phone), show(ok))
  const again = await verifyPhone(ctx.tok, ctx.phone)
  assert(again.status === 200 && again.json.changed === false, "same number is a no-op")
  const other = await signIn(`onb-other-${rid()}@example.com`)
  const dup = await verifyPhone(other, ctx.phone)
  assert(dup.status === 409 && reason(dup) === "phone_in_use", show(dup))
  const bad = await app(ctx.tok).post("/me/phone", { provider: "dev", secret: "x".repeat(40), phone: num() })
  assert(bad.status === 401, show(bad))
})

await check("phone change: verifying only the new number replaces it, keeps history and signs out other sessions", async () => {
  const email = `onb-change-${rid()}@example.com`
  const t1 = await signIn(email), t2 = await signIn(email)
  await verifyPhone(t1, num())
  const n2 = num()
  const ch = await verifyPhone(t1, n2)
  assert(ch.status === 200 && ch.json.changed === true, show(ch))
  const h = await app(t1).get("/me/phone")
  assert(h.json.history.length >= 2 && h.json.history.some((x) => x.status === "replaced"), JSON.stringify(h.json.history))
  const stale = await app(t2).get("/me")
  assert(stale.status === 401, `other session revoked ${stale.status}`)
})

await check("phone sign-in: the account that owns a verified number signs in; no second account", async () => {
  const s = await http("POST", "/sedra/app/auth/phone", { body: { provider: "dev", secret: SECRET, phone: ctx.phone } })
  assert(s.json?.access_token, show(s))
  const me1 = await ctx.a.get("/me"), me2 = await app(s.json.access_token).get("/me")
  assert(me1.json.user.id === me2.json.user.id, "same account")
})

await check("invitation-only: no invitation means no business; wrong account, used and revoked invitations are refused", async () => {
  await ctx.a.post("/onboarding/draft", { personal: { first_name: "QA" }, business: { name: `QA Onb Main ${rid()}`, country: "bh", activities: ["retail_goods"] } })
  const p = await ctx.a.post("/onboarding/provision", { accept_terms: TERMS }, { "idempotency-key": `onb-${rid()}` })
  assert(p.status === 403 && reason(p) === "registration_invitation_required", show(p))
  const wrong = await admin.post("/admin/onboarding/invitations", { email: `someone-else-${rid()}@example.com` })
  const w = await ctx.a.post("/onboarding/invitation", { code: wrong.json.code })
  assert(w.status === 403 && reason(w) === "wrong_account", show(w))
  const rev = await admin.post("/admin/onboarding/invitations", {})
  await admin.post(`/admin/onboarding/invitations/${rev.json.invitation.id}/revoke`)
  const r = await ctx.a.post("/onboarding/invitation", { code: rev.json.code })
  assert(r.status === 409 && reason(r) === "invitation_revoked", show(r))
  const bad = await ctx.a.post("/onboarding/invitation", { code: "SDR-R-000000000000" })
  assert(bad.status === 404 && reason(bad) === "invalid_code", show(bad))
  const good = await admin.post("/admin/onboarding/invitations", {})
  const g = await ctx.a.post("/onboarding/invitation", { code: good.json.code })
  assert(g.status === 200, show(g))
  const again = await ctx.a.post("/onboarding/invitation", { code: good.json.code })
  assert(again.status === 409 && reason(again) === "invitation_already_redeemed", show(again))
})

await check("draft: resumable, merged and validated; routing shows onboarding_resume", async () => {
  const bad = await ctx.a.post("/onboarding/draft", { business: { country: "zz" } })
  assert(bad.status === 400 && reason(bad) === "country_not_supported", show(bad))
  const act = await ctx.a.post("/onboarding/draft", { business: { activities: ["space_travel"] } })
  assert(act.status === 400 && reason(act) === "activity_not_supported", show(act))
  await ctx.a.post("/onboarding/draft", { business: { industry: "general_retail", licence_type: "cr", registration_number: "9900001", branch_number: "1" }, step: "licence" })
  const g = await ctx.a.get("/onboarding")
  assert(g.json.application.data.personal.first_name === "QA" && g.json.application.data.business.registration_number === "9900001" && g.json.application.data.step === "licence", JSON.stringify(g.json.application))
  assert(g.json.eligibility.eligible === true, JSON.stringify(g.json.eligibility.reasons))
  const me = await ctx.a.get("/me")
  assert(me.json.routing.route === "onboarding_resume" && me.json.routing.incomplete_onboarding, me.json.routing.route)
})

await check("provisioning: Idempotency-Key and terms required; idempotent replay; key reuse with another request is refused", async () => {
  const nokey = await ctx.a.post("/onboarding/provision", { accept_terms: TERMS })
  assert(nokey.status === 400 && nokey.json?.error?.code === "idempotency_key_required", show(nokey))
  const terms = await ctx.a.post("/onboarding/provision", { accept_terms: { version: "2020-01-01", accepted: true } }, { "idempotency-key": `onb-${rid()}` })
  assert(terms.status === 400 && reason(terms) === "terms_not_accepted", show(terms))
  ctx.key = `onb-${rid()}`
  const p = await ctx.a.post("/onboarding/provision", { accept_terms: TERMS, declarations: { information_accurate: true } }, { "idempotency-key": ctx.key })
  assert(p.status === 200 && p.json.status === "provisioned" && p.json.business?.tenant_id && p.json.replayed === false, show(p))
  ctx.biz = p.json.business
  assert(ctx.biz.is_test_business === true && ctx.biz.publishable_key && /sedra\.one\//.test(ctx.biz.website_url ?? ""), JSON.stringify(ctx.biz))
  const again = await ctx.a.post("/onboarding/provision", { accept_terms: TERMS, declarations: { information_accurate: true } }, { "idempotency-key": ctx.key })
  assert(again.json.replayed === true && again.json.business.tenant_id === ctx.biz.tenant_id, show(again))
  const diff = await ctx.a.post("/onboarding/provision", { accept_terms: TERMS, application_id: "onb_other" }, { "idempotency-key": ctx.key })
  assert(diff.status === 409 && diff.json?.error?.code === "idempotency_conflict", show(diff))
})

await check("provisioned business: owner membership, free plan without card, modules, address, checklist, pre-filled verification", async () => {
  const me = await ctx.a.get("/me")
  const b = me.json.businesses.find((x) => x.tenant_id === ctx.biz.tenant_id)
  assert(b && b.role === "owner" && me.json.routing.route === "merchant", `${me.json.routing.route} ${JSON.stringify(b)}`)
  assert(b.verification_status === "in_progress" && b.can_transact === false && b.commercial_reason === "business_not_verified", JSON.stringify(b))
  const bill = await ctx.a.get(`/businesses/${ctx.biz.tenant_id}/billing`)
  assert(bill.status === 200 && bill.json.account.status === "complimentary" && bill.json.plan?.code === "qa-suite", show(bill))
  const setup = await ctx.a.get(`/businesses/${ctx.biz.tenant_id}/setup`)
  assert(setup.status === 200 && setup.json.ready_to_transact === false && setup.json.items.find((i) => i.key === "business_created").state === "done", show(setup))
  // PR 245: a new business gets every available module its plan includes (the QA plan includes reservations), so services apply.
  assert(setup.json.items.find((i) => i.key === "services_configured").state === "todo" && setup.json.next_actions.length > 0, "applicability and next actions")
  assert(!("percentage" in setup.json) && !("percent" in setup.json), "no artificial percentages")
  const v = await ctx.a.get(`/businesses/${ctx.biz.tenant_id}/verification`)
  assert(v.json.registration_number === "9900001" && v.json.legal_name_en === "QA Trading W.L.L." && v.json.registry.outcome === "found", show(v))
})

await check("commercial lock: no manual/API orders, checkout or reservations before verification (server-side)", async () => {
  const o = await http("POST", "/sedra/app/invoke/orders.create", { token: ctx.tok, body: { tenant: ctx.biz.tenant_id, input: { items: [{ variant_id: "variant_x", quantity: 1 }] }, idempotency_key: `o-${rid()}` } })
  assert(o.status === 403 && JSON.stringify(o.json).includes("business_not_verified"), show(o))
  const regions = await http("GET", "/store/regions", { pk: ctx.biz.publishable_key })
  const cart = await http("POST", "/store/carts", { pk: ctx.biz.publishable_key, body: { region_id: regions.json.regions[0].id } })
  assert(cart.json?.cart?.id, show(cart))
  const done = await http("POST", `/store/carts/${cart.json.cart.id}/complete`, { pk: ctx.biz.publishable_key })
  assert(done.status === 403 && reason(done) === "business_not_verified", show(done))
  await http("POST", `/store/carts/${cart.json.cart.id}`, { pk: ctx.biz.publishable_key, body: { metadata: { sedra_test_checkout: true } } })
  const spoof = await http("POST", `/store/carts/${cart.json.cart.id}/complete`, { pk: ctx.biz.publishable_key })
  assert(spoof.status === 403, `client marker alone never unlocks: ${show(spoof)}`)
  const pub = await http("GET", "/store/sedra/verification", { pk: ctx.biz.publishable_key })
  assert(pub.status === 200 && pub.json.verification.verified === false && pub.json.verification.badge === null, show(pub))
})

await check("verification: incomplete submissions are refused; automatic approval only when every check passes", async () => {
  const t = ctx.biz.tenant_id
  const early = await ctx.a.post(`/businesses/${t}/verification/submit`)
  assert(early.status === 400 && reason(early) === "verification_incomplete" && early.json.error.details.blocking_checks.includes("declaration"), show(early))
  const d = await ctx.a.post(`/businesses/${t}/verification`, { authority_role: "owner_or_partner", accept_declaration: true })
  assert(d.status === 200 && d.json.verification.checks.licence_valid.state === "pass" && d.json.verification.checks.registration_active.state === "pass", show(d))
  assert(d.json.verification.checks.authority.state === "manual", "authority is never assumed from a lookup")
  // The suite's owner number is not the one the (fictional) registry lists, so documents are required.
  assert(d.json.verification.missing_documents.includes("owner_identity") && !d.json.verification.missing_documents.includes("cr_certificate"), JSON.stringify(d.json.verification.missing_documents))
  ctx.ownerPhoneMain = ctx.phone
})

await check("verification: owner listed in the registry with the verified mobile is approved automatically", async () => {
  const m = await newMerchant("auto", { phone: "+12025550101", draft: { licence_type: "cr", registration_number: "9900001", branch_number: "1" } }).catch(async (e) => {
    // +12025550101 may already be held by a previous run's account: free it (local database only) and retry once.
    sql(`update foulad_phone_verification set status='revoked' where phone_e164='+12025550101' and status='active'`)
    return newMerchant("auto", { phone: "+12025550101", draft: { licence_type: "cr", registration_number: "9900001", branch_number: "1" } })
  })
  ctx.auto = m
  const t = m.business.tenant_id
  await m.a.post(`/businesses/${t}/verification`, { authority_role: "owner_or_partner", accept_declaration: true })
  const s = await m.a.post(`/businesses/${t}/verification/submit`)
  assert(s.status === 200, show(s))
  assert(s.json.status === "verified" && s.json.history.some((h) => h.kind === "auto_approved"), `${s.json.status} ${JSON.stringify(s.json.checks)}`)
})

await check("claiming another company's CR: a second business with the same CR+branch is never auto-approved", async () => {
  const t = ctx.biz.tenant_id
  await ctx.a.post(`/businesses/${t}/verification/documents`, { requirement_key: "owner_identity", data_base64: pdf, filename: "cpr.pdf" })
  const s = await ctx.a.post(`/businesses/${t}/verification/submit`)
  assert(s.status === 200 && s.json.status === "submitted", show(s))
  const adm = await admin.get(`/admin/verifications/${t}`)
  const ev = adm.json.history.find((h) => h.kind === "submitted")
  assert(ev?.evidence?.other_business_count >= 1, `claim flagged for review ${JSON.stringify(ev)}`)
})

await check("admin review: queue with counts, start review, request info, resubmit, approve with reviewer audit", async () => {
  const t = ctx.biz.tenant_id
  const q = await admin.get(`/admin/verifications?status=submitted&q=${encodeURIComponent("9900001")}`)
  assert(q.status === 200 && q.json.items.some((i) => i.tenant_id === t) && typeof q.json.counts.submitted === "number", show(q))
  const st = await admin.post(`/admin/verifications/${t}/decide`, { decision: "start_review" })
  assert(st.json.status === "under_review", show(st))
  const ri = await admin.post(`/admin/verifications/${t}/decide`, { decision: "request_info", documents: ["authorization_letter"], message: "Please add the signed authorization." })
  assert(ri.json.status === "info_required", show(ri))
  const view = await ctx.a.get(`/businesses/${t}/verification`)
  assert(view.json.info_request.message && view.json.missing_documents.includes("authorization_letter"), JSON.stringify(view.json.info_request))
  const early = await ctx.a.post(`/businesses/${t}/verification/submit`)
  assert(early.status === 400 && early.json.error.details.missing_documents.includes("authorization_letter"), show(early))
  await ctx.a.post(`/businesses/${t}/verification/documents`, { requirement_key: "authorization_letter", data_base64: pdf, filename: "auth.pdf" })
  const re = await ctx.a.post(`/businesses/${t}/verification/submit`)
  assert(re.json.status === "submitted" && re.json.history.some((h) => h.kind === "resubmitted"), show(re))
  const rej = await admin.post(`/admin/verifications/${t}/decide`, { decision: "reject" })
  assert(rej.status === 400 && reason(rej) === "reason_required", show(rej))
  const ap = await admin.post(`/admin/verifications/${t}/decide`, { decision: "approve", reason: "Certificate and authorization checked." })
  assert(ap.json.status === "verified" && ap.json.decision.decided_by && ap.json.history.some((h) => h.kind === "approved" && h.actor_id), show(ap))
})

await check("manual review cannot approve a lapsed CR: registry re-checked at approval; no renewal evidence, no approval", async () => {
  const m = await newMerchant("lapsed", { draft: { licence_type: "cr", registration_number: "9900001", branch_number: "1" } })
  const t = m.business.tenant_id
  await m.a.post(`/businesses/${t}/verification`, { authority_role: "owner_or_partner", accept_declaration: true })
  const up = await m.a.get(`/businesses/${t}/verification`)
  for (const key of up.json.missing_documents) await m.a.post(`/businesses/${t}/verification/documents`, { requirement_key: key, data_base64: pdf, filename: `${key}.pdf` })
  const s1 = await m.a.post(`/businesses/${t}/verification/submit`)
  assert(["submitted", "verified"].includes(s1.json?.status), show(s1))
  if (s1.json.status === "verified") return // auto-approved (owner listed); the refusal paths are covered below with a fresh business
  // The registration lapses after submission (simulated: the registry now shows the expired fixture).
  sql(`update foulad_business_verification set registration_number = '9900002' where tenant_id = '${t}'`)
  const a1 = await admin.post(`/admin/verifications/${t}/decide`, { decision: "approve", reason: "documents look fine", licence_expires_at: new Date(Date.now() + 365 * 864e5).toISOString() })
  assert(a1.status === 409 && reason(a1) === "registration_not_active", show(a1))
  // Registry unreachable now, and its last authoritative record showed the CR as not active: still no approval.
  sql(`update foulad_business_verification set registration_number = '9900099', registry = jsonb_build_object('outcome','found','source',jsonb_build_object('provider','test_registry','mode','authorized_api'),'records',jsonb_build_array(jsonb_build_object('registration_number','9900099','branch_number','1','status','expired','expires_at','2024-01-01'))) where tenant_id = '${t}'`)
  const a2 = await admin.post(`/admin/verifications/${t}/decide`, { decision: "approve", reason: "documents look fine", licence_expires_at: new Date(Date.now() + 365 * 864e5).toISOString() })
  assert(a2.status === 409 && reason(a2) === "renewal_not_evidenced", show(a2))
  const v = await m.a.get(`/businesses/${t}/verification`)
  assert(v.json.status === "submitted" && v.json.commercial.can_transact === false, "still not verified, still locked")
  // Official Sijilat evidence (reviewer-attested, audited) resolves stale third-party data; documents alone never do.
  const noAttest = await admin.post(`/admin/verifications/${t}/decide`, { decision: "record_registry_evidence", reason: "checked", registry_evidence: { method: "sijilat_portal", reference: "portal check", status: "active", expires_at: new Date(Date.now() + 365 * 864e5).toISOString() } })
  assert(noAttest.status === 400, `attestation required ${show(noAttest)}`)
  const cancelled = await admin.post(`/admin/verifications/${t}/decide`, { decision: "record_registry_evidence", reason: "Official portal shows cancelled", registry_evidence: { attested: true, method: "sijilat_portal", reference: "sijilat.bh CR page", status: "cancelled" } })
  assert(cancelled.status === 200 && cancelled.json.official_evidence?.status === "cancelled", show(cancelled))
  const a3 = await admin.post(`/admin/verifications/${t}/decide`, { decision: "approve", reason: "docs ok" })
  assert(a3.status === 409 && reason(a3) === "registration_not_active" && a3.json.error.details.registry.resolved_by === "official_registry_evidence", `official 'not active' prevails ${show(a3)}`)
  const exp = new Date(Date.now() + 200 * 864e5).toISOString()
  const active = await admin.post(`/admin/verifications/${t}/decide`, { decision: "record_registry_evidence", reason: "Renewed: confirmed on the official Sijilat portal", registry_evidence: { attested: true, method: "sijilat_portal", reference: "sijilat.bh CR page, renewed", status: "active", expires_at: exp } })
  assert(active.status === 200 && active.json.official_evidence?.current === true, show(active))
  const a4 = await admin.post(`/admin/verifications/${t}/decide`, { decision: "approve", reason: "official evidence of renewal" })
  assert(a4.status === 200 && a4.json.status === "verified" && a4.json.licence_expires_at && Math.abs(new Date(a4.json.licence_expires_at).getTime() - new Date(exp).getTime()) < 1000, `official evidence resolves stale data ${show(a4)}`)
  assert(a4.json.history.some((h) => h.kind === "official_registry_evidence_recorded" && h.actor_id), "audited")
})

await check("plan management without deploys: storefront limit enforced, plans retired and re-activated by Platform Admin", async () => {
  const t = ctx.second?.tenant_id ?? ctx.biz.tenant_id
  const o = await admin.post(`/admin/tenants/${t}/entitlements`, { override: { key: "limits.stores", value: 0, reason: "acceptance: no storefront" } })
  assert(o.status === 200, show(o))
  const pub = await ctx.a.post(`/businesses/${t}/website/publish`, {})
  assert(pub.status === 403 && reason(pub) === "plan_limit_reached" && pub.json.error.details.limit_key === "limits.stores", `storefront limit ${show(pub)}`)
  await admin.post(`/admin/tenants/${t}/entitlements`, { remove_override: "limits.stores" })
  const code = `qa-retire-${rid()}`
  await admin.post("/admin/plans", { code, name: "QA retire test", classification: "internal_test", entitlements: { modules: { "commerce.physical": true }, features: {}, limits: {} } })
  const r = await admin.post(`/admin/plans/${code}/status`, { status: "retired", reason: "acceptance" })
  assert(r.status === 200 && r.json.plan.status === "retired", show(r))
  const back = await admin.post(`/admin/plans/${code}/status`, { status: "active", reason: "acceptance" })
  assert(back.json.plan.status === "active", show(back))
})

await check("verified: commercial lock lifts, badge shows only permitted public details, notification deep-links", async () => {
  const t = ctx.biz.tenant_id
  const o = await http("POST", "/sedra/app/invoke/orders.create", { token: ctx.tok, body: { tenant: t, input: { items: [{ variant_id: "variant_x", quantity: 1 }] }, idempotency_key: `o-${rid()}` } })
  assert(!JSON.stringify(o.json).includes("business_not_verified"), `lock lifted ${show(o)}`)
  const pub = await http("GET", "/store/sedra/verification", { pk: ctx.biz.publishable_key })
  const v = pub.json.verification
  assert(v.verified && v.legal_name.en === "QA Trading W.L.L." && v.licence.reference === "9900001-1" && v.country.code === "bh" && v.last_verified_at, show(pub))
  const s = JSON.stringify(pub.json)
  assert(!/document|cpr|phone|email|owner|reviewer|decided_by|note/i.test(s.replace(/"storefront_name":"[^"]*"/, "")), `no private data ${s}`)
  const n = await ctx.a.get("/notifications")
  assert((n.json.notifications ?? n.json.items ?? []).some((x) => x.type === "business_verification" && x.data?.deep_link?.includes(t)), "verification notification with deep link")
})

await check("documents: private signed links for the owner only; tampered links fail; MCP sees no documents", async () => {
  const t = ctx.biz.tenant_id
  const v = await ctx.a.get(`/businesses/${t}/verification`)
  const doc = v.json.documents[0]
  const l = await ctx.a.post(`/businesses/${t}/verification/documents/${doc.id}/link`)
  assert(l.status === 200 && l.json.expires_in === 300, show(l))
  const path = new URL(l.json.url).pathname
  const f = await http("GET", path)
  assert(f.status === 200 && f.bytes?.subarray(0, 5).toString() === "%PDF-" && /no-store/.test(f.headers.get("cache-control")), `doc ${f.status}`)
  const bad = await http("GET", path.slice(0, -3) + "abc")
  assert(bad.status === 404, `tampered ${bad.status}`)
  const other = await ctx.auto.a.post(`/businesses/${t}/verification/documents/${doc.id}/link`)
  assert(other.status === 403, `other owner ${show(other)}`)
  const mcp = await http("POST", "/sedra/app/invoke/business.verification.status", { token: ctx.tok, body: { tenant: t, input: {} } })
  const ms = JSON.stringify(mcp.json)
  assert(mcp.status === 200 && !ms.includes(doc.id) && !ms.includes("verification-documents") && !ms.includes("cpr.pdf"), `mcp ${ms.slice(0, 300)}`)
})

await check("cross-tenant isolation: another merchant cannot read or change this business's verification", async () => {
  const t = ctx.biz.tenant_id
  const r = await ctx.auto.a.get(`/businesses/${t}/verification`)
  assert(r.status === 403 || r.status === 404, show(r))
  const w = await ctx.auto.a.post(`/businesses/${t}/verification/submit`)
  assert(w.status === 403 || w.status === 404, show(w))
  const adm = await ctx.a.get("/admin/verifications")
  assert(adm.status === 403, "admin queue is Platform Admin only")
})

await check("registry: branches, not found, outage and Sijilat manual-only (no invented results)", async () => {
  const multi = await ctx.a.post("/onboarding/registry-lookup", { country: "bh", licence_type: "cr", registration_number: "9900003" })
  assert(multi.json.outcome === "found" && multi.json.records.length === 2, show(multi))
  const nf = await ctx.a.post("/onboarding/registry-lookup", { country: "bh", licence_type: "cr", registration_number: "9900050" })
  assert(nf.json.outcome === "not_found" && nf.json.records.length === 0, show(nf))
  const down = await ctx.a.post("/onboarding/registry-lookup", { country: "bh", licence_type: "cr", registration_number: "9900099" })
  assert(down.json.outcome === "unavailable", show(down))
  const real = await ctx.a.post("/onboarding/registry-lookup", { country: "bh", licence_type: "cr", registration_number: "138139" })
  assert(real.json.outcome === "manual_only" && real.json.records.length === 0 && real.json.source.url === "https://www.sijilat.bh/", show(real))
  const fmt = await ctx.a.post("/onboarding/registry-lookup", { country: "bh", licence_type: "cr", registration_number: "12ab" })
  assert(fmt.status === 400 && reason(fmt) === "invalid_registration_number", show(fmt))
})

await check("expired registration in the registry blocks submission", async () => {
  const m = await newMerchant("expired", { draft: { licence_type: "cr", registration_number: "9900002", branch_number: "1" } })
  const t = m.business.tenant_id
  await m.a.post(`/businesses/${t}/verification`, { authority_role: "owner_or_partner", accept_declaration: true })
  const s = await m.a.post(`/businesses/${t}/verification/submit`)
  assert(s.status === 400 && s.json.error.details.blocking_checks.includes("registration_active"), show(s))
})

await check("licence expiry: notices, expired state, legal grace period, then automatic restore after renewal", async () => {
  const t = ctx.biz.tenant_id
  const pol0 = (await admin.get("/admin/onboarding/policy")).json.policy
  const withGrace = pol0.countries.map((c) => (c.code === "bh" ? { ...c, expiry_grace_days: 10 } : c))
  const g = await pol("countries", withGrace)
  assert(g.status === 200, show(g))
  // Notices and grace without an automated registry (as for Sijilat today): licence type without a registry.
  sql(`update foulad_business_verification set licence_type = 'other_licence', licence_expires_at = now() + interval '5 days' where tenant_id = '${t}'`)
  let run = await admin.post("/admin/onboarding/expiry/run")
  let v = await ctx.a.get(`/businesses/${t}/verification`)
  assert(v.json.status === "expiring_soon" && v.json.commercial.can_transact, `${v.json.status} ${show(run)}`)
  sql(`update foulad_business_verification set licence_expires_at = now() - interval '1 day' where tenant_id = '${t}'`)
  await admin.post("/admin/onboarding/expiry/run")
  v = await ctx.a.get(`/businesses/${t}/verification`)
  assert(v.json.status === "expired" && v.json.grace_until && v.json.commercial.can_transact && v.json.commercial.reason === "licence_grace_period", JSON.stringify(v.json.commercial))
  sql(`update foulad_business_verification set grace_until = now() - interval '1 minute' where tenant_id = '${t}'`)
  v = await ctx.a.get(`/businesses/${t}/verification`)
  assert(!v.json.commercial.can_transact && v.json.commercial.reason === "licence_expired", JSON.stringify(v.json.commercial))
  const ord = await http("POST", "/sedra/app/invoke/orders.list", { token: ctx.tok, body: { tenant: t, input: {} } })
  assert(ord.status === 200, `existing records stay accessible ${ord.status}`)
  // Renewal: the (authorized) registry shows a later expiry -> automatic restore.
  sql(`update foulad_business_verification set licence_type = 'cr', licence_expires_at = now() - interval '1 day' where tenant_id = '${t}'`)
  await admin.post("/admin/onboarding/expiry/run")
  v = await ctx.a.get(`/businesses/${t}/verification`)
  assert(v.json.status === "verified" && v.json.commercial.can_transact && v.json.history.some((h) => h.kind === "renewal_confirmed"), `${v.json.status}`)
  await pol("countries", pol0.countries)
})

await check("free-business limit: one identity, several businesses only within the Platform Admin limit; no silent paid plan", async () => {
  const inv = await admin.post("/admin/onboarding/invitations", {})
  await ctx.a.post("/onboarding/invitation", { code: inv.json.code })
  await ctx.a.post("/onboarding/draft", { personal: { first_name: "QA" }, business: { name: `QA Onb Second ${rid()}`, country: "bh", activities: ["services_bookings"] } })
  const e = await ctx.a.get("/onboarding")
  assert(e.json.eligibility.reasons.includes("free_business_limit_reached") && e.json.eligibility.free_businesses.used === 1, JSON.stringify(e.json.eligibility))
  const p = await ctx.a.post("/onboarding/provision", { accept_terms: TERMS }, { "idempotency-key": `onb-${rid()}` })
  assert(p.status === 403 && p.json.error.details.reasons.includes("free_business_limit_reached"), show(p))
  await pol("qa_business_limit", 2)
  const p2 = await ctx.a.post("/onboarding/provision", { accept_terms: TERMS }, { "idempotency-key": `onb-${rid()}` })
  assert(p2.json.status === "provisioned" && p2.json.business.tenant_id !== ctx.biz.tenant_id, show(p2))
  ctx.second = p2.json.business
  const me = await ctx.a.get("/me")
  assert(me.json.routing.route === "choose_business" && me.json.businesses.length >= 2, me.json.routing.route)
  const v2 = await ctx.a.get(`/businesses/${ctx.second.tenant_id}/verification`)
  assert(v2.json.status === "not_started", "each business has its own verification")
  await pol("qa_business_limit", 1)
})

await check("reservations are locked for an unverified business (booking hold)", async () => {
  const pk = ctx.second.publishable_key
  const r = await http("POST", "/store/sedra/booking/bookings", { pk, body: { service_id: "svc_x", location_id: "loc_x", starts_at: new Date(Date.now() + 864e5).toISOString(), guest: { name: "QA" } } })
  assert(r.status === 403 && reason(r) === "business_not_verified", show(r))
})

await check("incomplete onboarding recovery: a timed-out provisioning is retried safely with the same key", async () => {
  const m = await newMerchant("recover").catch((e) => { throw e })
  const inv = await admin.post("/admin/onboarding/invitations", {})
  await pol("qa_business_limit", 2)
  await m.a.post("/onboarding/invitation", { code: inv.json.code })
  await m.a.post("/onboarding/draft", { personal: { first_name: "QA" }, business: { name: `QA Onb Recover ${rid()}`, country: "bh", activities: ["retail_goods"] } })
  const app0 = (await m.a.get("/onboarding")).json.application
  const key = `onb-${rid()}`
  sql(`update foulad_onboarding_application set status='provisioning', idempotency_key='${key}', request_hash=null, provisioning_started_at = now() - interval '5 minutes' where id='${app0.id}'`)
  const g = await m.a.get("/onboarding")
  assert(g.json.application.status === "failed" && g.json.application.retryable && g.json.application.error.code === "provisioning_timeout", JSON.stringify(g.json.application))
  const p = await m.a.post("/onboarding/provision", { accept_terms: TERMS }, { "idempotency-key": key })
  assert(p.json.status === "provisioned" && p.json.business.tenant_id, show(p))
  await pol("qa_business_limit", 1)
})

await check("employees: enforced mobile requirement is dormant while real phone verification is unavailable (PR 245); a verified mobile still works", async () => {
  const t = ctx.biz.tenant_id
  const empEmail = `onb-emp-${rid()}@example.com`
  const inv = await http("POST", "/sedra/app/invoke/team.invitations.create", { token: ctx.tok, body: { tenant: t, input: { email: empEmail, role: "operator" }, idempotency_key: `i-${rid()}` } })
  assert(inv.status === 200, show(inv))
  const emp = app(await signIn(empEmail))
  await pol("phone_requirement", "enforced")
  // phoneRequiredForMerchantAccess needs phone_production_ready and a production provider (not available locally), so staff are not blocked.
  const open = await emp.get(`/businesses/${t}/dashboard`)
  assert(open.status === 200, show(open))
  const me = await emp.get("/me")
  assert(me.json.routing.route === "merchant" && me.json.routing.phone_required.merchant_access === false, JSON.stringify(me.json.routing))
  const empTok = await signIn(empEmail)
  await verifyPhone(empTok, num())
  const ok = await app(empTok).get(`/businesses/${t}/dashboard`)
  assert(ok.status === 200, show(ok))
  await pol("phone_requirement", "onboarding_only")
})

await check("plan limits are enforced: team members (members + pending invitations) and locations", async () => {
  const t = ctx.biz.tenant_id
  const inv = async () => http("POST", "/sedra/app/invoke/team.invitations.create", { token: ctx.tok, body: { tenant: t, input: { email: `onb-lim-${rid()}@example.com`, role: "viewer" }, idempotency_key: `i-${rid()}` } })
  let refused = null
  for (let i = 0; i < 4 && !refused; i++) { const r = await inv(); if (r.status !== 200) refused = r }
  assert(refused && JSON.stringify(refused.json).includes("plan_limit_reached") && JSON.stringify(refused.json).includes("limits.staff"), `staff limit ${refused ? show(refused) : "never refused"}`)
  const loc = await http("POST", "/sedra/app/invoke/bookings.locations.upsert", { token: ctx.tok, body: { tenant: ctx.second.tenant_id, input: { name: "Second branch", timezone: "Asia/Bahrain" }, idempotency_key: `l-${rid()}` } })
  assert(JSON.stringify(loc.json).includes("plan_limit_reached") && JSON.stringify(loc.json).includes("limits.locations"), `location limit ${show(loc)}`)
  const ent = await ctx.a.get(`/businesses/${t}/entitlements`)
  const staff = (ent.json.entitlements ?? ent.json.items ?? []).find?.((e) => e.key === "limits.staff")
  assert(!staff || staff.enforcement === "enforced", "catalog marks staff as enforced")
})

await check("unset limits stay unlimited: existing businesses on plans without limits are never blocked", async () => {
  const r = await http("POST", "/sedra/app/invoke/team.invitations.create", { token: await signIn(SUPER), body: { tenant: "qa-shop", input: { email: `onb-unl-${rid()}@example.com`, role: "viewer" }, idempotency_key: `i-${rid()}` } })
  assert(r.status === 200, show(r))
})

await check("existing customer becomes a merchant: one identity, linked with proof of both accounts", async () => {
  const email = `onb-cust-${rid()}@example.com`
  const s = await http("POST", "/sedra/customer/auth/email/start", { body: { email }, headers: { "x-sedra-dev-secret": SECRET } })
  const c = await http("POST", "/sedra/customer/auth/email/verify", { body: { email, code: s.json.test_code } })
  assert(c.json?.token, show(c))
  const ms = await http("POST", "/sedra/app/auth/email/start", { body: { email, dev_secret: SECRET } })
  assert(ms.json?.test_code, show(ms))
  const crossNs = await http("POST", "/sedra/app/auth/email/verify", { body: { email, code: s.json.test_code } })
  assert(crossNs.status === 401, "a shopper code never signs in to a merchant account")
  const mv = await http("POST", "/sedra/app/auth/email/verify", { body: { email, code: ms.json.test_code } })
  assert(mv.json?.access_token, show(mv))
  const a = app(mv.json.access_token)
  const bad = await a.post("/me/customer-account", { customer_token: "x".repeat(40) })
  assert(bad.status === 401 && reason(bad) === "invalid_customer_token", show(bad))
  const l = await a.post("/me/customer-account", { customer_token: c.json.token })
  assert(l.status === 200 && l.json.linked && l.json.customer_id, show(l))
  const me = await a.get("/me")
  // No phone is required without real phone verification (PR 245); the proven email carries on, and only the invitation is missing here.
  assert(me.json.routing.route === "invitation_required" && me.json.routing.reasons.includes("registration_invitation_required") && !me.json.routing.reasons.includes("phone_verification_required"), "same person continues to merchant onboarding")
})

await check("policy guardrails and history: public registration needs no production phone verification (PR 245); phone_production_ready still does", async () => {
  const p = await pol("registration_mode", "public")
  assert(p.status === 200, show(p))
  await pol("registration_mode", "invitation_only")
  const r = await pol("phone_production_ready", true)
  assert(r.status === 409 && reason(r) === "phone_provider_not_configured", show(r))
  const h = await admin.get("/admin/onboarding/policy")
  assert(h.json.history.some((x) => x.key === "free_business_limit" && x.changed_by) && h.json.phone_verification.test_only === true, "history")
  const c = await admin.get("/admin/onboarding/compatibility")
  assert(c.status === 200 && c.json.summary && Array.isArray(c.json.transition_policy), show(c))
  const cs = await http("GET", "/sedra/app/onboarding/countries")
  assert(cs.status === 200 && cs.json.countries[0].code === "bh" && cs.json.countries[0].licence_types.some((l) => l.key === "sijili"), show(cs))
})

await check("existing businesses are unaffected (transition): qa-shop keeps its commercial access", async () => {
  const c = await admin.get("/admin/onboarding/compatibility")
  const real = c.json.businesses.filter((b) => !b.is_test_business && !b.self_service)
  assert(real.every((b) => b.can_transact_now), JSON.stringify(real.filter((b) => !b.can_transact_now)))
})

for (const [k, v] of Object.entries(original)) if (["registration_mode", "free_business_limit", "phone_requirement", "verification_enforcement", "free_plan_code"].includes(k)) await pol(k, v)
await pol("qa_plan_code", qaPlanBefore); await pol("qa_business_limit", qaLimitBefore)
console.log(`\n${total - failed}/${total} passed`)
process.exit(failed ? 1 : 0)
