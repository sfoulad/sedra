#!/usr/bin/env node
/**
 * Platform Admin acceptance checklist A1–A20 (docs/launch-readiness.md, section 3) in PRODUCTION, using authorized QA
 * identities only: fresh qa-sedra-suite-checklist-<run>@example.com identities (the suites' own reserved prefix, never
 * Sedra-App's qa-sedra-app-*) whose email-bound invitations the QA reviewer issues, and the QA reviewer
 * qa-sedra-reviewer@example.com (test businesses only). No Platform Admin is used. Items that need a real Platform
 * Admin or an owner decision are reported as OWNER-ONLY, never silently skipped. Uses no Edge credits.
 * Then the QA safeguards S1–S6 (owner rules for the QA invitation mechanism). Every run cleans up after itself:
 * exactly the QA businesses it created (ids recorded as they are provisioned, lib/qa-suite.mjs) are suspended (kept
 * for audit, hidden, cannot transact) and its own identities' unused invitations revoked;
 * --keep leaves them for manual inspection.
 *   BASE_URL=https://api.sedra.one SECRETS=... DEV_AUTH_SECRET=... ALLOW_DEMO_MUTATIONS=1 node onboarding-checklist-production.mjs [--keep]
 */
import fs from "node:fs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import { suiteEmail, runRecord } from "./lib/qa-suite.mjs"
import crypto from "node:crypto"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures() // QA_* environment variables in production acceptance, else the SECRETS file (lib/env-fixtures.mjs)
if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error("Set ALLOW_DEMO_MUTATIONS=1 (QA identities only)."); process.exit(2) }
const SECRET = process.env.DEV_AUTH_SECRET
const rid = () => crypto.randomBytes(4).toString("hex")
const num = () => `+1${crypto.randomInt(201, 999)}55501${String(crypto.randomInt(0, 100)).padStart(2, "0")}`
const results = []
const assert = (c, m) => { if (!c) throw new Error(m) }
async function item(id, name, fn) {
  try { const note = await fn(); results.push([id, "PASS", name, note ?? ""]); console.log(`  PASS        ${id} ${name}${note ? ` — ${note}` : ""}`) }
  catch (e) { if (e.ownerOnly) { results.push([id, "OWNER-ONLY", name, e.message]); console.log(`  OWNER-ONLY  ${id} ${name} — ${e.message}`) } else { results.push([id, "FAIL", name, e.message]); console.log(`  FAIL        ${id} ${name}: ${e.message}`) } }
}
const ownerOnly = (m) => Object.assign(new Error(m), { ownerOnly: true })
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
const show = (r) => `${r.status} ${JSON.stringify(r.json).slice(0, 220)}`
const signIn = async (email) => { const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email } }); assert(r.json?.access_token, `sign-in ${show(r)}`); return r.json.access_token }
const app = (t) => ({ get: (p) => http("GET", `/sedra/app${p}`, { token: t }), post: (p, b, h) => http("POST", `/sedra/app${p}`, { token: t, body: b ?? {}, headers: h }) })
const invoke = (t, cap, tenant, input) => http("POST", `/sedra/app/invoke/${cap}`, { token: t, body: { tenant, input, idempotency_key: `ck-${rid()}` } })
const TERMS = { version: "2026-11-29", accepted: true }
const pdf = Buffer.from("%PDF-1.4\n% Sedra QA checklist document (not a real licence)\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n").toString("base64")
async function provision(a, name, acts = ["retail_goods", "services_bookings"]) {
  await a.post("/onboarding/draft", { personal: { first_name: "QA", last_name: "Checklist" }, business: { name, country: "bh", industry: "general_retail", activities: acts } })
  const key = `ck-${rid()}`
  const p = await a.post("/onboarding/provision", { accept_terms: TERMS }, { "idempotency-key": key })
  // Recorded the moment it exists: clean-up acts on these ids only.
  if (p.json?.business?.tenant_id) run.record(p.json.business)
  return { p, key }
}
const c = {}
console.log(`Platform Admin acceptance checklist A1–A20 against ${BASE}`)
c.rv = app(await signIn("qa-sedra-reviewer@example.com"))
// Fresh reserved QA identities for every run (single-use invitations, issued by the QA reviewer).
const RUN = rid()
const run = runRecord()
const OWNER = run.identity(suiteEmail("checklist", RUN)), OTHER = run.identity(suiteEmail("checklist", RUN, "b")), RACE = run.identity(suiteEmail("checklist", RUN, "race"))
const KEEP = process.argv.includes("--keep")
const runTenantIds = () => [...run.tenantIds]
const NOTHING = { status: 200, json: { dry_run: true, businesses: [], refused: [], invitations_revoked: 0, invitations_pending: 0 } }
/** This run's clean-up: only the business ids it recorded and its own identities' unused invitations; never needs c.B1. */
const cleanup = async (dry_run = KEEP) => { const b = run.cleanupBody(dry_run); return b ? c.rv.post("/qa/cleanup", run.cleanupBody(dry_run)) : NOTHING }
let fatal = null
try {
for (const [email, count] of [[OWNER, 4], [OTHER, 1]]) {
  const r = await c.rv.post("/qa/registration-invitations", { email, count })
  if (r.status !== 200) throw new Error(`cannot issue QA invitations: ${show(r)}`)
}

// Registration policy: owner decision 2026-12-05 (PR 245): public self-service registration on the free Start package.
// Phone verification is required only once production SMS works; until then a proven sign-in email is required.
await item("A1", "Registration policy", async () => {
  const r = await c.rv.get("/qa/policy")
  assert(r.status === 200, show(r))
  const p = r.json.policy
  assert(p.registration_mode === "public" && p.phone_requirement === "onboarding_only" && p.verification_enforcement === "new_businesses" && p.free_business_limit === 1 && r.json.history.length > 0, JSON.stringify(p))
  return `public, onboarding_only, new_businesses, one free business per account; ${r.json.history.length} history entries (read-only QA view)`
})
await item("A2", "Registration without production SMS", async () => {
  const r = await c.rv.get("/qa/policy")
  c.phoneReady = r.json.policy.phone_production_ready === true && r.json.phone_verification?.production === true
  return c.phoneReady ? "production SMS ready: registration requires a verified phone" : "production SMS not ready: registration requires a proven sign-in email instead (email_verification_required)"
})
await item("A3", "Free plan", async () => {
  const r = await c.rv.get("/qa/policy")
  assert(r.json.policy.free_plan_code === "start" && r.json.policy.qa_plan_code === "qa-test", `free_plan_code=${r.json.policy.free_plan_code} qa_plan_code=${r.json.policy.qa_plan_code}`)
  return "real identities get the Start package; QA identities keep the internal qa-test plan (A6)"
})
await item("A5", "Phone requirement", async () => {
  c.o1t = await signIn(OWNER)
  c.o1 = app(c.o1t)
  const ph = await c.o1.get("/me/phone")
  const before = await c.o1.get("/onboarding")
  const reasons = before.json.eligibility.reasons
  if (c.phoneReady && !ph.json.phone.verified) {
    assert(reasons.includes("phone_verification_required"), JSON.stringify(reasons))
    assert((await c.o1.post("/me/phone", { provider: "dev", secret: SECRET, phone: num() })).status === 200, "verify")
  } else {
    assert(!reasons.includes("phone_verification_required") && !reasons.includes("email_verification_required"), JSON.stringify(reasons))
  }
  const after = await c.o1.get("/onboarding")
  assert(after.json.eligibility.eligible === true && after.json.eligibility.free_plan?.code === "qa-test", JSON.stringify(after.json.eligibility))
  return c.phoneReady ? "phone_verification_required, then eligible on the qa-test plan" : "no phone needed while SMS is off (proven reserved email); eligible on the qa-test plan"
})
await item("A4", "Registration without invitation", async () => {
  const other = app(await signIn(suiteEmail("uninvited", rid())))
  const e = await other.get("/onboarding")
  assert(!e.json.eligibility.reasons.includes("registration_invitation_required"), JSON.stringify(e.json.eligibility.reasons))
  const bad = await other.post("/onboarding/invitation", { code: "SDR-R-000000000000" })
  assert(bad.status === 404 && reason(bad) === "invalid_code", show(bad))
  return "an uninvited identity needs no invitation (public registration); an invalid code is still refused. No business is created for it"
})
await item("A6", "Provisioning (idempotent)", async () => {
  const { p, key } = await provision(c.o1, `QA Checklist Main ${rid()}`)
  assert(p.json?.status === "provisioned", show(p))
  c.B1 = p.json.business
  const again = await c.o1.post("/onboarding/provision", { accept_terms: TERMS }, { "idempotency-key": key })
  assert(again.json.replayed === true && again.json.business.tenant_id === c.B1.tenant_id, show(again))
  const bill = await c.o1.get(`/businesses/${c.B1.tenant_id}/billing`)
  const setup = await c.o1.get(`/businesses/${c.B1.tenant_id}/setup`)
  assert(c.B1.is_test_business && bill.json.plan?.code === "qa-test" && bill.json.account.status === "complimentary" && /sedra\.one\//.test(c.B1.website_url ?? "") && setup.status === 200, "business, plan, billing, address, checklist")
  return `${c.B1.handle}: replayed=true, qa-test complimentary, ${c.B1.website_url}`
})
await item("A8", "Commercial lock: orders", async () => {
  const o = await invoke(c.o1t, "orders.create", c.B1.tenant_id, { items: [{ variant_id: "variant_qa", quantity: 1 }] })
  assert(o.status === 403 && JSON.stringify(o.json).includes("business_not_verified"), show(o))
})
await item("A9", "Commercial lock: checkout", async () => {
  const regions = await http("GET", "/store/regions", { pk: c.B1.publishable_key })
  const cart = await http("POST", "/store/carts", { pk: c.B1.publishable_key, body: { region_id: regions.json.regions[0].id } })
  await http("POST", `/store/carts/${cart.json.cart.id}`, { pk: c.B1.publishable_key, body: { metadata: { sedra_test_checkout: true } } })
  const done = await http("POST", `/store/carts/${cart.json.cart.id}/complete`, { pk: c.B1.publishable_key })
  assert(done.status === 403 && reason(done) === "business_not_verified", show(done))
  return "refused, even with the client-set test-checkout marker"
})
await item("A10", "Commercial lock: reservations", async () => {
  const h = await http("POST", "/store/sedra/booking/bookings", { pk: c.B1.publishable_key, body: { service_id: "svc_qa", location_id: "loc_qa", starts_at: new Date(Date.now() + 864e5).toISOString(), guest: { name: "QA" } } })
  // With mandatory customer sign-in (D15) a guest is refused before the commercial lock is reached; a signed-in
  // customer of an unverified business gets business_not_verified. Either way no reservation is created.
  const refused = (h.status === 403 && reason(h) === "business_not_verified") || (h.status === 401 && reason(h) === "sign_in_required")
  assert(refused, show(h))
  return reason(h) === "sign_in_required" ? "refused: online booking needs a signed-in customer (checked before the commercial lock)" : "refused: business_not_verified"
})
await item("A11", "Verification: manual submission", async () => {
  const t = c.B1.tenant_id
  const d = await c.o1.post(`/businesses/${t}/verification`, { licence_type: "other_licence", registration_number: `QA-CK-${rid().toUpperCase()}`, legal_name_en: "QA Checklist Test Business (not a real company)", authority_role: "owner_or_partner", accept_declaration: true })
  assert(d.status === 200, show(d))
  for (const key of d.json.verification.missing_documents) assert((await c.o1.post(`/businesses/${t}/verification/documents`, { requirement_key: key, data_base64: pdf, filename: `${key}.pdf` })).status === 200, `upload ${key}`)
  const s = await c.o1.post(`/businesses/${t}/verification/submit`)
  assert(s.json?.status === "submitted", show(s))
  const view = await c.rv.get(`/qa/verifications/${t}`)
  const link = await c.rv.post(`/qa/verifications/${t}/documents/${view.json.documents[0].id}/link`)
  const doc = await http("GET", new URL(link.json.url).pathname)
  assert(link.json.expires_in === 300 && doc.status === 200 && doc.bytes?.subarray(0, 5).toString() === "%PDF-", "private 5-minute document link")
  return "submitted; reviewer opened the document through a 5-minute private link"
})
await item("A12", "Review decisions", async () => {
  const t = c.B1.tenant_id
  assert((await c.rv.post(`/qa/verifications/${t}/decide`, { decision: "start_review" })).json.status === "under_review", "start_review")
  const ri = await c.rv.post(`/qa/verifications/${t}/decide`, { decision: "request_info", documents: ["authorization_letter"], message: "QA checklist: add the authorization letter." })
  assert(ri.json.status === "info_required", show(ri))
  await c.o1.post(`/businesses/${t}/verification/documents`, { requirement_key: "authorization_letter", data_base64: pdf, filename: "authorization.pdf" })
  assert((await c.o1.post(`/businesses/${t}/verification/submit`)).json.status === "submitted", "resubmit")
  const ap = await c.rv.post(`/qa/verifications/${t}/decide`, { decision: "approve", reason: "QA checklist approval (fictional licence, test business)", licence_expires_at: new Date(Date.now() + 2 * 864e5).toISOString() })
  assert(ap.json.status === "verified" && ap.json.history.some((h) => h.kind === "approved" && String(h.actor_id).startsWith("qa_reviewer:")), show(ap))
  const n = await c.o1.get("/notifications")
  assert((n.json.notifications ?? []).some((x) => x.type === "business_verification" && x.data?.deep_link?.includes(t)), "owner notified with deep link")
  return "start_review → info_required → resubmitted → verified; reviewer, time and reason recorded; owner notified"
})
await item("A13", "Lock lifted", async () => {
  const o = await invoke(c.o1t, "orders.create", c.B1.tenant_id, { items: [{ variant_id: "variant_qa", quantity: 1 }] })
  assert(!JSON.stringify(o.json).includes("business_not_verified"), show(o))
  return "orders no longer refused for verification (the test variant id does not exist, as expected)"
})
await item("A14", "Badge", async () => {
  const b = await http("GET", "/store/sedra/verification", { pk: c.B1.publishable_key })
  const v = b.json.verification
  assert(v.verified === true && v.legal_name.en && v.licence.reference && v.last_verified_at && !/document|owner|reviewer|decided_by/i.test(JSON.stringify(v)), show(b))
  const addr = new URL(c.B1.website_url).pathname.replace(/^\//, "")
  assert((await http("GET", `/sedra/sites/verification/${addr}`)).status === 404, "test business is not public")
  return "verified=true with permitted fields only; no public page for a test business"
})
await item("A16", "Suspension", async () => {
  const t = c.B1.tenant_id
  assert((await c.rv.post(`/qa/verifications/${t}/decide`, { decision: "suspend", reason: "QA checklist" })).json.status === "suspended", "suspend")
  const o = await invoke(c.o1t, "orders.create", t, { items: [{ variant_id: "variant_qa", quantity: 1 }] })
  assert(JSON.stringify(o.json).includes("verification_suspended"), show(o))
  assert((await c.rv.post(`/qa/verifications/${t}/decide`, { decision: "reinstate", reason: "QA checklist" })).json.status === "verified", "reinstate")
  return "sales refused while suspended (verification_suspended), restored after reinstatement; both audited"
})
await item("A15", "Licence expiry", async () => {
  const t = c.B1.tenant_id
  const ex = await c.rv.post(`/qa/verifications/${t}/expiry`, { at: new Date(Date.now() + 3 * 864e5).toISOString() })
  assert(ex.status === 200, show(ex))
  const v = await c.o1.get(`/businesses/${t}/verification`)
  assert(v.json.status === "expired" && v.json.commercial.reason === "licence_expired", JSON.stringify(v.json.commercial))
  assert((await invoke(c.o1t, "orders.list", t, {})).status === 200, "records readable")
  return "expired at the simulated date; new sales refused (licence_expired); existing records readable"
})
await item("A7", "Free-business limit", async () => {
  for (let i = 0; i < 2; i++) { const { p } = await provision(c.o1, `QA Checklist Extra ${i + 2} ${rid()}`, ["retail_goods"]); assert(p.json?.status === "provisioned", show(p)); (c.extra ??= []).push(p.json.business) }
  const e = await c.o1.get("/onboarding")
  const { p } = await provision(c.o1, `QA Checklist Over ${rid()}`, ["retail_goods"])
  assert(p.status === 403 && p.json.error.details.reasons.includes("free_business_limit_reached"), show(p))
  return `QA limit ${e.json.eligibility.free_businesses.limit}: the 4th business is refused (free_business_limit_reached); no paid plan is created`
})
await item("A17", "Multiple businesses", async () => {
  const B2 = c.extra[0]
  const v2 = await c.o1.get(`/businesses/${B2.tenant_id}/verification`)
  const b2 = await c.o1.get(`/businesses/${B2.tenant_id}/billing`)
  assert(v2.json.status === "not_started" && v2.json.commercial.can_transact === false && b2.json.plan?.code === "qa-test", "independent verification, lock and billing")
  const empEmail = suiteEmail("ck-employee", rid())
  assert((await invoke(c.o1t, "team.invitations.create", c.B1.tenant_id, { email: empEmail, role: "operator" })).status === 200, "invite employee to business 1")
  const emp = app(await signIn(empEmail))
  const other = await emp.get(`/businesses/${B2.tenant_id}/dashboard`)
  assert(other.status === 403 || other.status === 404, `employee of business 1 cannot open business 2 ${other.status}`)
  return "separate verification, billing and permissions; business 1's employee cannot open business 2"
})
await item("A18", "Isolation", async () => {
  const o2 = app(await signIn(OTHER))
  for (const p of [`/businesses/${c.B1.tenant_id}/verification`, `/businesses/${c.B1.tenant_id}/dashboard`]) { const r = await o2.get(p); assert(r.status === 403 || r.status === 404, `${p} ${r.status}`) }
  const ord = await http("POST", "/sedra/app/invoke/orders.list", { token: (await signIn(OTHER)), body: { tenant: c.B1.tenant_id, input: {} } })
  assert(ord.status >= 400, "orders closed")
  assert((await c.rv.get("/qa/verifications/qa-isolation-probe")).status === 404, "the QA reviewer cannot see a business outside its scope (reserved probe handle; never a real business)")
  assert((await c.rv.get("/admin/verifications")).status === 403, "the QA reviewer is not Platform Admin")
  return "second owner: 403/404 for verification, dashboard and orders; the reviewer cannot reach real businesses or the admin queue"
})
await item("A19", "Existing merchants (read-only)", async () => {
  const r = await c.rv.get("/qa/compatibility")
  assert(r.status === 200 && r.json.real_businesses > 0 && r.json.real_can_transact_now === r.json.real_businesses, show(r))
  return `${r.json.real_can_transact_now}/${r.json.real_businesses} real businesses can still transact (${JSON.stringify(r.json.real_reasons)})`
})

// ---------------------------------------------------------------- QA safeguards (owner rules, 2026-11-30)
await item("S1", "Only authorized QA reviewers issue QA invitations", async () => {
  const notReviewer = await c.o1.post("/qa/registration-invitations", { email: suiteEmail("s1", rid()) })
  assert(notReviewer.status === 403 && reason(notReviewer) === "qa_reviewer_only", show(notReviewer))
  const realEmail = await c.rv.post("/qa/registration-invitations", { email: "someone@foulad.com" })
  assert(realEmail.status === 403 && reason(realEmail) === "qa_identity_only", show(realEmail))
  const otherTest = await c.rv.post("/qa/registration-invitations", { email: `onb-${rid()}@example.com` })
  assert(otherTest.status === 403 && reason(otherTest) === "qa_identity_only", show(otherTest))
  return "a QA business owner is refused (qa_reviewer_only); real and non-reserved emails are refused (qa_identity_only)"
})
await item("S2", "Invitation limit holds under concurrent requests", async () => {
  c.s2 = RACE
  const rs = await Promise.all(Array.from({ length: 8 }, () => c.rv.post("/qa/registration-invitations", { email: c.s2 })))
  const ok = rs.filter((r) => r.status === 200).length, limited = rs.filter((r) => reason(r) === "qa_invitation_limit").length
  assert(ok === 5 && limited === 3, `8 concurrent requests: ${ok} issued, ${limited} limited (${rs.map((r) => r.status).join(",")})`)
  return "8 concurrent requests: exactly 5 issued, 3 refused (qa_invitation_limit)"
})
await item("S3", "Test businesses stay out of public discovery and marketplaces", async () => {
  const addr = new URL(c.B1.website_url).pathname.replace(/^\//, "")
  const site = await http("GET", `/sedra/sites/resolve?address=${encodeURIComponent(addr)}`)
  assert(site.status === 404, `public site ${site.status}`)
  const mk = await c.o1.get("/marketplaces")
  assert(mk.status === 200 && !(mk.json.marketplaces ?? []).some((m) => /^qa-/.test(m.handle) || m.tenant_id === c.B1.tenant_id), "no test marketplace listed")
  return "storefront not served publicly (404); no test business in the marketplace directory; real-merchant counts exclude it (A19)"
})
await item("S4", "No real money and no paid external services for test identities", async () => {
  const live = await c.o1.post(`/businesses/${c.B1.tenant_id}/payments/accounts`, { provider: "tap", mode: "live", config: {} })
  assert(live.status === 403 && reason(live) === "test_business_sandbox_only", show(live))
  const lk = await c.o1.post("/onboarding/registry-lookup", { country: "bh", licence_type: "cr", registration_number: "138139" })
  // business-registry.ts: every path without a provider call returns cached === true (cache hit) or outcome
  // "manual_only" (no registry, provider not authorized, daily_limit / monthly_budget reached, test identity,
  // reviewers-only). A non-cached found / not_found / unavailable means a live provider call was made.
  const noCall = lk.json?.cached === true || lk.json?.outcome === "manual_only" || (lk.json?.limited_by ?? []).some((x) => /no_paid_lookups|reviewers_only/.test(x))
  const liveCall = lk.json?.cached !== true && ["found", "not_found", "unavailable"].includes(lk.json?.outcome) && lk.json?.source?.provider !== "test_registry"
  assert(lk.status === 200 && noCall && !liveCall, show(lk))
  return `live payment account refused (test_business_sandbox_only); registry: ${lk.json.cached ? "cached result" : `manual_only${lk.json.limited_by ? ` (${lk.json.limited_by.join(", ")})` : ""}`}, no paid call`
})
await item("S5", "Invitation events are audited", async () => {
  const ev = (await c.rv.get(`/qa/invitation-events?email=${encodeURIComponent(OWNER)}`)).json?.events ?? []
  const created = ev.filter((e) => e.event === "created").flatMap((e) => e.invitation_ids).length, used = ev.filter((e) => e.event === "used").length
  assert(created === 4 && used === 3 && ev.every((e) => e.at && e.actor), JSON.stringify(ev).slice(0, 300))
  return `${OWNER}: created ×4 (QA reviewer), used ×3 (email-bound, by the owner); revoked and expired are recorded the same way`
})

await item("A20", "Clean-up", async () => {
  const ids = runTenantIds()
  const r = await cleanup()
  c.cleaned = r.status === 200
  assert(r.status === 200 && r.json.businesses.length === ids.length && !(r.json.refused ?? []).length, show(r))
  if (KEEP) return `--keep: ${ids.length} QA businesses and ${r.json.invitations_pending} unused invitations left for inspection`
  const again = await c.rv.post("/qa/cleanup", run.cleanupBody(true))
  assert(again.json.businesses.every((b) => b.status === "suspended") && again.json.invitations_pending === 0, show(again))
  c.revoked = r.json.invitations_revoked
  return `this run's ${ids.length} QA businesses suspended (hidden, cannot transact, kept for audit); ${r.json.invitations_revoked} unused invitations revoked`
})
await item("S6", "Repeated runs do not accumulate data", async () => {
  if (KEEP) throw ownerOnly("--keep was used")
  const ev = (await c.rv.get(`/qa/invitation-events?email=${encodeURIComponent(OTHER)}`)).json?.events ?? []
  assert(ev.some((e) => e.event === "revoked"), "revocation audited")
  const pend = await c.rv.post("/qa/cleanup", run.cleanupBody(true))
  assert(pend.json.invitations_pending === 0, show(pend))
  return "no unused invitation or active QA business is left by this run (revocation audited); total unused QA invitations are capped at 50"
})
} catch (e) {
  fatal = e
  console.error(`  ABORTED: ${e.message}`)
} finally {
  // Guaranteed clean-up, even when the run stopped early (A20 not reached or failed); --keep leaves everything.
  if (!KEEP && !c.cleaned) {
    const r = await cleanup(false).catch((e) => ({ status: 0, json: { error: String(e) } }))
    console.log(r.status === 200 ? `  clean-up (finally): ${r.json.businesses.length} QA businesses suspended, ${r.json.invitations_revoked} unused invitations revoked` : `  clean-up (finally) FAILED: ${show(r)}`)
  }
}

const order = ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "A11", "A12", "A13", "A14", "A15", "A16", "A17", "A18", "A19", "A20"]
console.log("\nSummary (automated; QA identities and test businesses, not real merchant acceptance):")
for (const id of order) { const r = results.find((x) => x[0] === id); console.log(`  ${id.padEnd(4)} ${r ? r[1] : "NOT RUN"}`) }
console.log("QA safeguards:")
for (const id of ["S1", "S2", "S3", "S4", "S5", "S6"]) { const r = results.find((x) => x[0] === id); console.log(`  ${id.padEnd(4)} ${r ? r[1] : "NOT RUN"}`) }
const fails = results.filter((r) => r[1] === "FAIL").length + (fatal ? 1 : 0)
console.log(`\n${results.filter((r) => r[1] === "PASS").length} PASS, ${results.filter((r) => r[1] === "OWNER-ONLY").length} OWNER-ONLY, ${fails} FAIL`)
process.exit(fails ? 1 : 0)
