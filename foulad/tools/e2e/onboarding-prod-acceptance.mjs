#!/usr/bin/env node
/**
 * Production-safe onboarding & verification acceptance. Uses only reserved test identities (example.com emails,
 * fictional +1 NXX 555-01XX numbers) and QA businesses; never edits the database, never needs platform admin.
 * Proves: deployed contracts, safe defaults (invitation-only, phone required, merchant SMS provider off, Sijilat
 * manual-only), routing, phone rules, eligibility refusals, drafts, error reasons, privacy of documents, admin
 * isolation and the public badge. The full lifecycle (provisioning, review, expiry, commercial lock) runs locally
 * in onboarding-acceptance.mjs because it needs platform admin and date changes.
 *   BASE_URL=https://api.sedra.one SECRETS=... DEV_AUTH_SECRET=... ALLOW_DEMO_MUTATIONS=1 node onboarding-prod-acceptance.mjs
 * D15 (SEDRA_CUSTOMER_AUTH_V2=qa|1): when the server reports customer_auth_v2 for qa-shop's carts, guest checkout is refused
 * (401 sign_in_required) and the commercial-lock check completes the cart as a signed-in QA customer. That needs
 *   QA_PHONE_NUMBER (a Firebase test number, e.g. +16505550102; fallback +16505550103) and QA_PHONE_CODE (its code from the
 *   Firebase console; keep it in the Keychain, never in the repository). Not needed when customer_auth_v2 is false (local runs).
 */
import fs from "node:fs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import crypto from "node:crypto"
import { qaCheckoutPolicy, signInQaCustomer } from "./lib/qa-customer.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures() // QA_* environment variables in production acceptance, else the SECRETS file (lib/env-fixtures.mjs)
if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error("Set ALLOW_DEMO_MUTATIONS=1 for remote runs (test identities only)."); process.exit(2) }
const SECRET = process.env.DEV_AUTH_SECRET
const QA_PK = S.tenants["qa-shop"].publishable_key
const rid = () => crypto.randomBytes(5).toString("hex")
const num = () => `+1${crypto.randomInt(201, 999)}55501${String(crypto.randomInt(0, 100)).padStart(2, "0")}`
let failed = 0, total = 0, skipped = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
// A check may return { skipped: "<reason>" }: reported as SKIP, never counted as passed.
async function check(name, fn) {
  total++
  try {
    const r = await fn()
    if (r && r.skipped) { total--; skipped++; console.log(`  SKIP ${name}: ${r.skipped}`) } else console.log(`  ok   ${name}`)
  } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) }
}
// Zero-spend rule: a cold registry cache makes the backend call Edge (paid). Remote runs skip that check unless the
// operator opts in explicitly; local runs (no Edge key) keep it.
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
const PAID_CALLS_OK = LOCAL || process.env.ALLOW_PAID_EDGE_CALL === "1"
async function http(method, path, { token, body, pk, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const j = await r.json().catch(() => null)
    if (r.status === 429 && i < 6) { await new Promise((res) => setTimeout(res, Math.min(65_000, (j?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json: j }
  }
}
const reason = (r) => r.json?.error?.details?.reason ?? r.json?.error?.code
const show = (r) => `${r.status} ${JSON.stringify(r.json).slice(0, 300)}`
const signIn = async (email) => (await http("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email } })).json?.access_token
const app = (t) => ({ get: (p) => http("GET", `/sedra/app${p}`, { token: t }), post: (p, b, h) => http("POST", `/sedra/app${p}`, { token: t, body: b ?? {}, headers: h }) })
const ctx = {}
console.log(`Onboarding production acceptance against ${BASE}`)

await check("contracts are live: public countries with Bahrain licence types and activities", async () => {
  const r = await http("GET", "/sedra/app/onboarding/countries")
  assert(r.status === 200 && r.json.countries[0].code === "bh" && r.json.registration_mode === "invitation_only", show(r))
  assert(["cr", "sijili", "other_licence"].every((k) => r.json.countries[0].licence_types.some((l) => l.key === k)), "licence types")
  const legacy = await http("GET", "/foulad/app/onboarding/countries")
  assert(legacy.status === 200, "legacy /foulad path")
})

await check("routing: a new account is never a dead end; existing /me fields unchanged", async () => {
  ctx.email = `onb-prod-${rid()}@example.com`
  ctx.tok = await signIn(ctx.email)
  const me = await app(ctx.tok).get("/me")
  assert(me.status === 200 && me.json.status === "no_access" && me.json.experience === "applicant" && Array.isArray(me.json.businesses), show(me))
  assert(me.json.routing.route === "verify_phone" && me.json.routing.reasons.includes("phone_verification_required") && me.json.routing.reasons.includes("registration_invitation_required"), JSON.stringify(me.json.routing))
})

await check("merchant SMS verification is OFF in production (no Firebase merchant provider)", async () => {
  const r = await app(ctx.tok).post("/me/phone", { provider: "firebase", id_token: "x".repeat(40) })
  assert(r.status === 409 && reason(r) === "provider_not_configured", show(r))
  const p = await app(ctx.tok).get("/me/phone")
  assert(p.json.providers.length === 0 && p.json.test_numbers_only === true, show(p))
})

await check("phone rules: fictional test numbers only for the test provider; masked; one owner per number", async () => {
  const real = await app(ctx.tok).post("/me/phone", { provider: "dev", secret: SECRET, phone: "+97336123456" })
  assert(real.status === 403 && reason(real) === "test_numbers_only", show(real))
  ctx.phone = num()
  const ok = await app(ctx.tok).post("/me/phone", { provider: "dev", secret: SECRET, phone: ctx.phone })
  assert(ok.status === 200 && ok.json.phone.verified && !JSON.stringify(ok.json).includes(ctx.phone), show(ok))
  const other = await signIn(`onb-prod-${rid()}@example.com`)
  const dup = await app(other).post("/me/phone", { provider: "dev", secret: SECRET, phone: ctx.phone })
  assert(dup.status === 409 && reason(dup) === "phone_in_use", show(dup))
})

await check("test-provider phone sign-in is confined like developer sign-in (no admin, no real businesses)", async () => {
  const s = await http("POST", "/sedra/app/auth/phone", { body: { provider: "dev", secret: SECRET, phone: ctx.phone } })
  assert(s.json?.access_token, show(s))
  const me = await app(s.json.access_token).get("/me")
  assert(me.json.user.id && me.json.is_super_admin === false && me.json.businesses.every((b) => b.is_test_business), show(me))
})

await check("invitation-only registration: no business without an invitation; nothing is created", async () => {
  const d = await app(ctx.tok).post("/onboarding/draft", { personal: { first_name: "QA" }, business: { name: `QA Prod Draft ${rid()}`, country: "bh", activities: ["retail_goods"] } })
  assert(d.status === 200 && d.json.application.status === "draft", show(d))
  const g = await app(ctx.tok).get("/onboarding")
  assert(g.json.application.data.business.country === "bh" && g.json.eligibility.reasons.includes("registration_invitation_required") && !g.json.eligibility.reasons.includes("phone_verification_required"), JSON.stringify(g.json.eligibility.reasons))
  assert(g.json.eligibility.free_plan === null || g.json.eligibility.free_plan.card_required === false, "no card")
  ctx.freePlan = g.json.eligibility.free_plan
  ctx.reasons = g.json.eligibility.reasons
  const p = await app(ctx.tok).post("/onboarding/provision", { accept_terms: { version: "2026-11-29", accepted: true } }, { "idempotency-key": `prod-${rid()}` })
  assert(p.status === 403 && reason(p) === "registration_invitation_required", show(p))
  const nokey = await app(ctx.tok).post("/onboarding/provision", { accept_terms: { version: "2026-11-29", accepted: true } })
  assert(nokey.status === 400 && nokey.json.error.code === "idempotency_key_required", show(nokey))
  const me = await app(ctx.tok).get("/me")
  assert(me.json.businesses.length === 0 && me.json.routing.route === "onboarding_resume", me.json.routing.route)
  const inv = await app(ctx.tok).post("/onboarding/invitation", { code: "SDR-R-000000000000" })
  assert(inv.status === 404 && reason(inv) === "invalid_code", show(inv))
  const team = await app(ctx.tok).post("/invitations/redeem", { code: "SDR-ZZZZ-ZZZZ" })
  assert(team.status === 404 && reason(team) === "invalid_code", show(team))
  const ab = await app(ctx.tok).post("/onboarding/draft/abandon")
  assert(ab.json.abandoned === true, "draft cleaned up")
})

await check("registry: no invented results; Edge (within the QA budget) or manual review; key never exposed", async () => {
  // Uses only the approved reference CR (cached after the first live call). The client cannot tell whether the
  // cache is warm without calling, so remote runs skip this unless ALLOW_PAID_EDGE_CALL=1 (default off).
  if (!PAID_CALLS_OK) { ctx.registry = { skipped: "paid Edge call not allowed" }; return { skipped: "may call the paid Edge registry on a cold cache; set ALLOW_PAID_EDGE_CALL=1 to run it" } }
  const r = await app(ctx.tok).post("/onboarding/registry-lookup", { country: "bh", licence_type: "cr", registration_number: "138139" })
  const s = JSON.stringify(r.json)
  assert(r.status === 200 && !/sk_(live|test)_/.test(s) && !s.includes("api.edge.bh"), `no key or endpoint leaked ${s.slice(0, 200)}`)
  assert((r.json.source.provider === "edge_bh" && ["found", "not_found"].includes(r.json.outcome)) || (r.json.outcome === "manual_only" && r.json.records.length === 0 && r.json.source.url === "https://www.sijilat.bh/"), show(r))
  ctx.registry = { provider: r.json.source.provider, outcome: r.json.outcome, cached: r.json.cached }
})

await check("verification on a QA business: lifecycle state, dynamic requirements, incomplete submission refused", async () => {
  const st = await signIn("superadmin@foulad-os.test")
  ctx.st = st
  const v = await app(st).get("/businesses/qa-shop/verification")
  assert(v.status === 200 && v.json.fee.amount === "0" && v.json.commercial.reason === "test_business" && Array.isArray(v.json.history), show(v))
  const s = await app(st).post("/businesses/qa-shop/verification/submit")
  assert(s.status === 400 && reason(s) === "verification_incomplete", show(s))
  const setup = await app(st).get("/businesses/qa-shop/setup")
  assert(setup.status === 200 && Array.isArray(setup.json.items) && setup.json.items.some((i) => i.key === "business_verification"), show(setup))
  const ai = await http("POST", "/sedra/agent/invoke/business.verification.status", { token: S.api_clients.operator.token, body: { tenant: "qa-shop", input: {} } })
  assert(ai.status === 200 && !JSON.stringify(ai.json).includes("verification-documents"), show(ai))
})

await check("privacy and isolation: documents behind signed links, admin routes Platform Admin only, other businesses closed", async () => {
  const d = await http("GET", "/sedra/app/verification-documents/forged.token")
  assert(d.status === 404, show(d))
  for (const p of ["/admin/verifications", "/admin/onboarding/policy", "/admin/onboarding/compatibility"]) {
    const r = await app(ctx.st).get(p)
    assert(r.status === 403, `${p} ${r.status}`)
  }
  const other = await app(ctx.tok).get("/businesses/qa-shop/verification")
  assert(other.status === 403 || other.status === 404, show(other))
  const badge = await http("GET", "/store/sedra/verification", { pk: QA_PK })
  assert(badge.status === 200 && badge.json.verification.verified === false && badge.json.verification.badge === null, show(badge))
})

await check("existing businesses keep selling: QA business checkout gate open (no verification needed)", async () => {
  const tn = (await http("GET", "/store/sedra/tenant", { pk: QA_PK })).json.tenant
  const cart = (await http("POST", "/store/carts", { pk: QA_PK, body: { region_id: tn.region_id } })).json.cart
  const done = await http("POST", `/store/carts/${cart.id}/complete`, { pk: QA_PK })
  assert(!JSON.stringify(done.json).includes("business_not_verified"), `commercial lock must not block existing businesses ${show(done)}`)
  // D15: the same question as a signed-in QA customer, and the guest is refused. The commercial lock runs before the
  // sign-in rule, so the guest answer above still proves the lock is open.
  if ((await qaCheckoutPolicy({ base: BASE, publishableKey: QA_PK, regionId: tn.region_id })).customer_auth_v2) {
    assert(done.status === 401 && done.json?.code === "sign_in_required" && done.json?.error?.details?.reason === "sign_in_required", `D15: guest completion must be refused with sign_in_required ${show(done)}`)
    const who = await signInQaCustomer({ base: BASE, publishableKey: QA_PK })
    const mine = (await http("POST", "/store/carts", { token: who.token, pk: QA_PK, body: { region_id: tn.region_id } })).json.cart
    assert(mine.customer_id === who.customer_id, "cart created with the QA customer's token is attached to the customer")
    const signed = await http("POST", `/store/carts/${mine.id}/complete`, { token: who.token, pk: QA_PK })
    assert(!JSON.stringify(signed.json).includes("business_not_verified") && signed.json?.code !== "sign_in_required", `signed-in QA customer: commercial lock open and signed in ${show(signed)}`)
  }
})

console.log(`registry: ${JSON.stringify(ctx.registry)}`)
console.log(`\nfree plan offered: ${JSON.stringify(ctx.freePlan)}; eligibility reasons for an invited-less test account: ${JSON.stringify(ctx.reasons)}`)
console.log(`${total - failed}/${total} passed${skipped ? ` (${skipped} skipped)` : ""}`)
process.exit(failed ? 1 : 0)
