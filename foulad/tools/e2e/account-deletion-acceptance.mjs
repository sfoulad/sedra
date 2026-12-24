#!/usr/bin/env node
/**
 * Sedra account deletion acceptance (foulad/docs/account-deletion.md). SYNTHETIC accounts only, all created by this run:
 * no account, email or business id can be passed in. Before every deletion request the signed-in account is read back and
 * refused unless it is one of this run's qa-sedra-suite-del-* identities with no business the run did not create.
 *
 *   BASE_URL=... DEV_AUTH_SECRET=... ALLOW_DEMO_MUTATIONS=1 node account-deletion-acceptance.mjs
 *
 * Environment (credentials come from the environment only and are never printed):
 *   BASE_URL                    https://api.sedra.one or localhost only; default http://localhost:9000
 *   DEV_AUTH_SECRET             the QA secret on production, the development secret locally (lib/dev-secret.mjs)
 *   ALLOW_DEMO_MUTATIONS=1      required for a non-local target
 *   ALLOW_QA_BUSINESS_CREATE=1  owner approval to create ONE test business (co-owner and sole-owner checks). It is
 *                               suspended at the end; its synthetic creator stays (the only owner cannot be deleted).
 *   SEDRA_PLATFORM_ADMIN_TOKEN  Core Admin bearer token of a platform administrator: one read of jobs.status
 *   QA_PK_QA_SHOP (or SECRETS), QA_PHONE_NUMBER, QA_PHONE_CODE
 *                               only used for the shopper when customer email codes are closed (D15)
 *
 * The completion job is never enabled and no setting is changed. A check that cannot be made safely is SKIPPED with its
 * reason. Exit: 0 no failures (skips allowed), 1 a check failed, 2 refused to run.
 */
import crypto from "node:crypto"
import { devSecret } from "./lib/dev-secret.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import { suiteEmail, runRecord } from "./lib/qa-suite.mjs"
import { signInQaCustomer } from "./lib/qa-customer.mjs"
import { isLocalBase } from "./qa-allowlist.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const refuse = (m) => { console.error(`Refusing to run: ${m}`); process.exit(2) }
// Checked before any secret, token or code is read or sent: only production or this machine may receive them.
if (BASE !== "https://api.sedra.one" && !isLocalBase(BASE)) refuse("BASE_URL must be https://api.sedra.one or localhost")
if (!isLocalBase(BASE) && process.env.ALLOW_DEMO_MUTATIONS !== "1") refuse("set ALLOW_DEMO_MUTATIONS=1 (synthetic accounts only)")
let SECRET
try { SECRET = devSecret(BASE) } catch (e) { refuse(e.message) }
const CREATE_BUSINESS = process.env.ALLOW_QA_BUSINESS_CREATE === "1"
const ADMIN_TOKEN = process.env.SEDRA_PLATFORM_ADMIN_TOKEN

const rid = () => crypto.randomBytes(4).toString("hex")
const RUN = rid()
const run = runRecord()
const identity = (who) => run.identity(suiteEmail("del", who, RUN))
const OWN = new RegExp(`^qa-sedra-suite-del-[a-z]+-${RUN}@example\\.com$`)

let passed = 0, failed = 0
const skipped = []
const assert = (c, m) => { if (!c) throw new Error(m) }
class Skip extends Error {}
async function check(name, fn) {
  try { const note = await fn(); passed++; console.log(`  ok    ${name}${note ? ` (${note})` : ""}`) }
  catch (e) {
    if (e instanceof Skip) { skip(name, e.message); return }
    failed++; console.log(`  FAIL  ${name}: ${e.message}`)
  }
}
function skip(name, why) { skipped.push(name); console.log(`  SKIP  ${name}: ${why}`) }

async function http(method, path, { token, pk, body, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const json = await r.json().catch(() => null)
    if (r.status === 429 && i < 8) { await new Promise((res) => setTimeout(res, Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json }
  }
}
// Status and reason code only: response bodies can carry tokens and personal data.
const reason = (r) => r.json?.error?.details?.reason ?? r.json?.error?.code ?? null
const show = (r) => `HTTP ${r.status}${reason(r) ? ` ${reason(r)}` : ""}`
const is = (r, status, why, what) => assert(r.status === status && (!why || reason(r) === why), `${what}: expected ${status}${why ? ` ${why}` : ""}, got ${show(r)}`)

async function signIn(email) {
  assert(OWN.test(email) || email === "qa-sedra-reviewer@example.com", "not an identity of this run")
  const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email } })
  assert(r.status === 200 && r.json?.access_token, `developer sign-in: ${show(r)}`)
  return { email, token: r.json.access_token, refresh: r.json.refresh_token }
}
const get = (a, p) => http("GET", `/sedra/app${p}`, { token: a.token })
const post = (a, p, body, headers) => http("POST", `/sedra/app${p}`, { token: a.token, body: body ?? {}, headers })
const invoke = (a, cap, tenant, input) => post(a, `/invoke/${cap}`, { tenant, input, idempotency_key: `qa-${rid()}` })

/** Throws unless the signed-in account is provably synthetic and this run's own. Returns GET /me. */
async function assertSynthetic(a) {
  const r = await get(a, "/me")
  assert(r.status === 200, `GET /me: ${show(r)}`)
  const email = String(r.json?.user?.email ?? "").toLowerCase()
  assert(OWN.test(email) && email === a.email, "REFUSED: the account is not marked synthetic for this run")
  assert(!r.json.platform_admin && !r.json.user.platform_admin && !r.json.platform_role, "REFUSED: platform administrator")
  assert((r.json.businesses ?? []).every((b) => run.tenantIds.includes(b.tenant_id)), "REFUSED: the account belongs to a business this run did not create")
  return r.json
}
/** The only way this script asks for a deletion. */
async function requestDeletion(a, extra = {}) {
  await assertSynthetic(a)
  return post(a, "/me/delete-request", { confirm: "DELETE", ...extra })
}
async function preview(a) {
  const r = await get(a, "/me/delete-request")
  is(r, 200, null, "delete preview")
  return r.json
}
const MARKER = "GET /me names the reason account_deleted"
async function assertGone(a, userId, tenantId) {
  const me = await get(a, "/me")
  is(me, 401, null, "GET /me after deletion")
  is(await http("POST", "/sedra/app/auth/refresh", { body: { refresh_token: a.refresh } }), 401, null, "refresh after deletion")
  if (tenantId) is(await get(a, `/businesses/${tenantId}/dashboard`), 401, null, "business data after deletion")
  // Signing in again with the same identity must never reach the deleted account. Core makes a new, empty one.
  const again = await signIn(a.email)
  const fresh = await assertSynthetic(again)
  assert(fresh.user.id !== userId, "sign-in reached the deleted account")
  assert(!(fresh.businesses ?? []).length, "the new account after deletion has businesses")
  is(await requestDeletion(again), 200, null, "removing the new empty account")
  // A finished deletion revoked every session before the deletion marker is looked at, so the reason is usually the generic one.
  // account_deleted shows only while a deletion is interrupted, which this script does not provoke.
  if (reason(me) !== "account_deleted" && !skipped.includes(MARKER)) skip(MARKER, `a finished deletion answers 401 ${reason(me)} (session revoked); the marker reason needs an interrupted deletion, not provoked here`)
  return `old session /me: 401 ${reason(me)}; same email signs in as a new empty account, removed again`
}

console.log(`Account deletion acceptance (synthetic accounts only) against ${BASE}, run ${RUN}`)

/* ---------------- no business needed ---------------- */

await check("delete preview: deletable, no linked shopper, nothing changed", async () => {
  const a = await signIn(identity("plain"))
  const before = await assertSynthetic(a)
  const p = await preview(a)
  assert(p.can_delete === true && p.blockers.length === 0 && p.shopper_account.linked === false && p.erased.length && p.retained.length, "unexpected preview")
  is(await get(a, "/me"), 200, null, "GET /me after preview")
  is(await post(a, "/me/delete-request", { confirm: "delete" }), 400, "confirmation_required", "wrong confirmation word")
  const d = await requestDeletion(a)
  is(d, 200, null, "delete")
  assert(d.json.deleted === true && d.json.user_id === before.user.id && d.json.shopper_account === "none", "unexpected delete response")
  return assertGone(a, before.user.id, null)
})

/* ---------------- linked shopper ---------------- */

async function shopper() {
  const email = identity("shopper")
  const s = await http("POST", "/sedra/customer/auth/email/start", { body: { email }, headers: { "x-sedra-dev-secret": SECRET } })
  if (s.status === 200 && s.json?.test_code) {
    const v = await http("POST", "/sedra/customer/auth/email/verify", { body: { email, code: s.json.test_code } })
    assert(v.status === 200 && v.json?.token, `shopper email verify: ${show(v)}`)
    return { token: v.json.token, created: true, profile: () => http("GET", "/sedra/customer/account/profile", { token: v.json.token }) }
  }
  if (reason(s) !== "customer_sign_in_method_retired") throw new Skip(`no synthetic shopper can be signed in: email code ${show(s)}`)
  const S = await loadFixtures().catch(() => null)
  const pk = S?.tenants?.["qa-shop"]?.publishable_key
  if (!pk || !process.env.QA_PHONE_NUMBER || !process.env.QA_PHONE_CODE) throw new Skip("customer email codes are closed; needs QA_PK_QA_SHOP, QA_PHONE_NUMBER and QA_PHONE_CODE")
  assert(/^\+1[2-9]\d{2}55501\d{2}$/.test(process.env.QA_PHONE_NUMBER), "REFUSED: QA_PHONE_NUMBER is not a fictional test number")
  const q = await signInQaCustomer({ base: BASE, publishableKey: pk })
  // The permanent QA test-number account: linked and unlinked by this check, never erased.
  return { token: q.token, created: false, profile: () => http("GET", "/sedra/customer/account/profile", { token: q.token, pk }) }
}

let linked = null
await check("linked shopper: preview offers retain (default) or delete", async () => {
  const sh = await shopper()
  const a = await signIn(identity("linked"))
  const me = await assertSynthetic(a)
  const l = await post(a, "/me/customer-account", { customer_token: sh.token })
  if (reason(l) === "customer_already_linked") throw new Skip("the QA shopper is linked to another merchant account; not touched")
  is(l, 200, null, "link")
  linked = { a, sh, userId: me.user.id }
  const p = await preview(a)
  assert(p.shopper_account.linked === true && p.shopper_account.default === "retain" && p.shopper_account.options.join() === "retain,delete", "unexpected shopper preview")
})
if (linked) {
  await check("shopper deletion without shopper_token is refused and nothing changes", async () => {
    is(await requestDeletion(linked.a, { delete_shopper_account: true }), 403, "shopper_token_required", "delete with shopper, no token")
    await assertSynthetic(linked.a)
    assert((await preview(linked.a)).shopper_account.linked === true, "the link changed")
    is(await linked.sh.profile(), 200, null, "shopper profile")
  })
  await check("default deletion keeps the linked shopper account", async () => {
    const d = await requestDeletion(linked.a)
    is(d, 200, null, "delete")
    assert(d.json.shopper_account === "retained", `shopper_account is ${d.json.shopper_account}`)
    is(await linked.sh.profile(), 200, null, "shopper profile after deletion")
    const note = await assertGone(linked.a, linked.userId, null)
    if (linked.sh.created) is(await http("POST", "/sedra/customer/account/delete", { token: linked.sh.token, body: { confirm: "DELETE" } }), 200, null, "removing this run's synthetic shopper")
    return note
  })
} else {
  skip("shopper deletion without shopper_token is refused", "no linked synthetic shopper")
  skip("default deletion keeps the linked shopper account", "no linked synthetic shopper")
}

/* ---------------- business with a sole owner, then a co-owner ---------------- */

const BUSINESS_CHECKS = ["sole owner is refused (preview and delete)", "delete an account that has a synthetic co-owner: 200, then refused everywhere", "the remaining owner is refused again as sole owner"]
let biz = null, reviewer = null
if (!CREATE_BUSINESS) {
  for (const n of BUSINESS_CHECKS) skip(n, "needs a test business: set ALLOW_QA_BUSINESS_CREATE=1 (owner approval)")
} else {
  await check("synthetic test business created by this run", async () => {
    const email = identity("owner")
    reviewer = await signIn("qa-sedra-reviewer@example.com")
    const inv = await post(reviewer, "/qa/registration-invitations", { email, count: 1 })
    if (inv.status === 403) throw new Skip(`the QA reviewer may not issue invitations here (${reason(inv)})`)
    is(inv, 200, null, "registration invitation")
    const owner = await signIn(email)
    const phone = `+1${crypto.randomInt(201, 999)}55501${String(crypto.randomInt(0, 100)).padStart(2, "0")}`
    is(await post(owner, "/me/phone", { provider: "dev", secret: SECRET, phone }), 200, null, "fictional phone")
    is(await post(owner, "/onboarding/draft", { personal: { first_name: "QA", last_name: "Deletion" }, business: { name: `QA Sedra Deletion ${RUN}`, country: "bh", industry: "general_retail", activities: ["retail_goods"] } }), 200, null, "draft")
    const p = await post(owner, "/onboarding/provision", { accept_terms: { version: "2026-11-29", accepted: true }, declarations: { information_accurate: true } }, { "idempotency-key": `qa-${rid()}` })
    assert(p.json?.status === "provisioned", `provision: ${show(p)}`)
    const b = run.record(p.json.business)
    biz = { owner, tenantId: b.tenant_id }
    assert(b.is_test_business === true, "the new business is not flagged as a test business")
  })
  if (!biz) for (const n of BUSINESS_CHECKS) skip(n, "no test business")
}
if (biz) {
  const soleOwner = async (a) => {
    const p = await preview(a)
    assert(p.can_delete === false && p.blockers.some((x) => x.reason === "sole_owner" && x.tenant_ids.includes(biz.tenantId)), "preview does not report sole_owner")
    is(await requestDeletion(a), 409, "sole_owner", "sole owner delete")
    await assertSynthetic(a)
    is(await get(a, `/businesses/${biz.tenantId}/dashboard`), 200, null, "dashboard after refusal")
  }
  await check(BUSINESS_CHECKS[0], () => soleOwner(biz.owner))
  await check(BUSINESS_CHECKS[1], async () => {
    const email = identity("coowner")
    is(await invoke(biz.owner, "team.invitations.create", biz.tenantId, { email, role: "owner" }), 200, null, "co-owner invitation")
    const co = await signIn(email)
    const me = await assertSynthetic(co)
    assert(me.businesses.some((b) => b.tenant_id === biz.tenantId && b.role === "owner"), "the co-owner was not seated as owner")
    is(await get(co, `/businesses/${biz.tenantId}/dashboard`), 200, null, "co-owner dashboard before deletion")
    assert((await preview(co)).can_delete === true, "preview blocks a co-owner")
    const d = await requestDeletion(co)
    is(d, 200, null, "delete")
    assert(d.json.deleted === true && d.json.memberships_removed === 1, "unexpected delete response")
    const note = await assertGone(co, me.user.id, biz.tenantId)
    is(await get(biz.owner, `/businesses/${biz.tenantId}/dashboard`), 200, null, "remaining owner dashboard")
    return note
  })
  await check(BUSINESS_CHECKS[2], () => soleOwner(biz.owner))
}
if (run.tenantIds.length) {
  await check("cleanup: the test business of this run is suspended", async () => {
    const r = await post(reviewer, "/qa/cleanup", run.cleanupBody(false))
    assert(r.status === 200 && r.json.businesses.length === run.tenantIds.length && r.json.businesses.every((b) => run.tenantIds.includes(b.tenant_id) && b.status === "suspended"), `cleanup: ${show(r)}; suspend ${run.tenantIds.join()} by hand`)
    return `${run.tenantIds.join()}; its synthetic creator qa-sedra-suite-del-owner-${RUN} remains`
  })
}

/* ---------------- completion job (read only) ---------------- */

await check("job complete-account-deletions reports disabled: true", async () => {
  if (!ADMIN_TOKEN) throw new Skip("SEDRA_PLATFORM_ADMIN_TOKEN is not set (platform administrators only)")
  const r = await http("POST", "/admin/foulad/invoke/jobs.status", { token: ADMIN_TOKEN, body: { input: {} } })
  assert(r.status === 200 && Array.isArray(r.json?.data), `jobs.status: ${show(r)}`)
  const job = r.json.data.find((j) => j.name === "complete-account-deletions")
  if (!job) throw new Skip("the job has not run on this server yet (it runs at :07 and :37)")
  assert(job.details?.disabled === true, `the job does not report disabled (status ${job.status})`)
  return `last finished ${job.last_finished_at}`
})

console.log(`\n${passed} passed, ${failed} failed, ${skipped.length} skipped`)
process.exit(failed ? 1 : 0)
