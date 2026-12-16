#!/usr/bin/env node
/**
 * Re-issues the production QA credentials the suites read (see lib/env-fixtures.mjs), through the app API as a
 * confined QA identity. Runs only in GitHub Actions (foulad-production-qa-credentials.yml, environment
 * production-qa, owner approval); it never prints a value.
 *
 *   BASE_URL=https://api.sedra.one DEV_AUTH_SECRET=<QA secret> MODE=plan|issue OUT=<mode-600 file> node qa-credentials-reissue.mjs
 *
 * Steps:
 * 1. Sign in BOOTSTRAP_EMAIL (default superadmin@foulad-os.test). Abort unless the session is not a platform admin
 *    and every business it sees is a test business.
 * 2. Optionally (QA_CI_EMAIL) invite a dedicated reserved-address QA identity as owner of the QA businesses and use
 *    it from then on; if the invitation needs an approval it stays with the bootstrap identity and says so.
 * 3. Read the storefront keys of the permanent QA businesses qa-shop, qa-market (and qa-sedra-app-1, optional, only
 *    when the QA identity owns it) via GET .../storefront-key (owners). noqat and arab-backup are real businesses
 *    (owner decision 2026-11-30): never read, issued on or revoked from here.
 * 4. MODE=issue: issue "QA operator (production acceptance, issued <date>)" on qa-shop as manager, preset operator
 *    (every scope except payments:sensitive), 90 days. Optional ISSUE_FINANCE=1 / ISSUE_ISOLATION=1 (viewer on
 *    qa-sedra-app-1; only when the QA identity owns it) for the MCP gateway tests.
 * 5. List revocation candidates (every other active client on those QA businesses): id, name, business, created.
 *    Never revokes: that is a separate, later run (MODE=revoke with REVOKE_IDS) after the new credentials pass.
 * Values go only to OUT (JSON, mode 600), which the workflow encrypts for the owner and then shreds. OUT is rewritten
 * after every key read and every credential issued, so a run that stops half-way still hands the owner every
 * credential it created (none is left that nobody holds).
 */
import fs from "node:fs"
import { PERMANENT_QA_BUSINESSES, QA_PARTNER, assertWritable, installWriteGuard } from "./qa-allowlist.mjs"

const BASE = String(process.env.BASE_URL || "").replace(/\/$/, "")
const SECRET = process.env.DEV_AUTH_SECRET
const MODE = process.env.MODE || "plan"
const BOOT = process.env.BOOTSTRAP_EMAIL || "superadmin@foulad-os.test"
const QA_CI = process.env.QA_CI_EMAIL || ""
const BUSINESSES = [...PERMANENT_QA_BUSINESSES] // qa-shop, qa-market, qa-sedra-app-1 (optional)
const TEST_EMAIL = /@(?:[a-z0-9-]+\.)*(?:test|example|localhost|example\.com|example\.net|example\.org)$/
const today = new Date().toISOString().slice(0, 10)
const die = (m) => { console.log(`STOP: ${m}`); process.exit(1) }
if (!BASE || !SECRET) die("BASE_URL and DEV_AUTH_SECRET are required")
if (!["plan", "issue", "revoke"].includes(MODE)) die(`unknown MODE ${MODE}`)
if (MODE !== "plan" && !process.env.OUT) die("OUT is required")
installWriteGuard({ base: BASE }) // refuses any write that names a business outside the permanent QA list

async function http(method, path, { token, body } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const j = await r.json().catch(() => null)
    if (r.status === 429 && i < 6) { await new Promise((res) => setTimeout(res, Math.min(65_000, (j?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json: j }
  }
}
const reason = (r) => `${r.status} ${r.json?.error?.details?.reason ?? r.json?.error?.code ?? ""}`.trim()

async function signIn(email) {
  if (!TEST_EMAIL.test(email)) die("the sign-in address is not a reserved test address") // never echoed: logs are public
  const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email, device_name: "qa-credentials-reissue" } })
  if (!r.json?.access_token) die(`sign-in of ${email} refused (${reason(r)})`)
  const tok = r.json.access_token
  const me = await http("GET", "/sedra/app/me", { token: tok })
  if (me.status !== 200) die(`GET /me ${reason(me)}`)
  if (me.json.experience === "super_admin") die(`${email} is a platform administrator; refusing`)
  const real = (me.json.businesses ?? []).filter((b) => b.is_test_business !== true)
  if (real.length) die(`${email} sees ${real.length} non-test business(es); refusing`)
  return { tok, businesses: new Map((me.json.businesses ?? []).map((b) => [b.handle, b])) }
}

let s = await signIn(BOOT)
console.log(`signed in ${BOOT}: not a platform admin, ${s.businesses.size} test businesses only`)
if (QA_CI && !TEST_EMAIL.test(QA_CI)) die("QA_CI_EMAIL is not a reserved test address; no invitation sent") // the address is not echoed: logs are public
if (QA_CI) {
  for (const h of BUSINESSES.filter((b) => s.businesses.get(b)?.role === "owner")) {
    const r = await http("POST", "/sedra/app/invoke/team.invitations.create", { token: s.tok, body: { tenant: h, input: { email: QA_CI, role: "owner" }, idempotency_key: `qa-ci-${h}-${today}` } })
    console.log(`invite ${QA_CI} as owner of ${h}: ${r.json?.status ?? reason(r)}`)
  }
  const ci = await signIn(QA_CI)
  const owned = BUSINESSES.filter((h) => ci.businesses.get(h)?.role === "owner")
  if (owned.includes("qa-shop")) { s = ci; console.log(`using ${QA_CI} (owner of ${owned.join(", ")})`) }
  else console.log(`${QA_CI} is not yet owner of qa-shop (invitation pending approval?); staying with ${BOOT}`)
}

const out = { tenants: {}, api_clients: {} }
const LIFETIME_DAYS = 90
function writeOut() {
  if (!process.env.OUT) return
  fs.writeFileSync(process.env.OUT, JSON.stringify({
    QA_PK_QA_SHOP: out.tenants["qa-shop"]?.publishable_key, QA_PK_QA_MARKET: out.tenants["qa-market"]?.publishable_key,
    QA_PK_QA_SEDRA_APP_1: out.tenants[QA_PARTNER]?.publishable_key,
    QA_OPERATOR_TOKEN: out.api_clients.operator?.token, QA_FINANCE_TOKEN: out.api_clients.finance?.token, QA_ISOLATION_READONLY_TOKEN: out.api_clients.isolation_readonly?.token,
  }), { mode: 0o600 })
}
for (const h of BUSINESSES) {
  const r = await http("GET", `/sedra/app/businesses/${h}/storefront-key`, { token: s.tok })
  if (r.status === 200 && r.json?.publishable_key) { out.tenants[h] = { publishable_key: r.json.publishable_key }; writeOut(); console.log(`storefront key: ${h} ok`) }
  else console.log(`storefront key: ${h} ${reason(r)}${h === QA_PARTNER ? " (optional)" : ""}`)
}
if (!out.tenants["qa-shop"]) die("qa-shop storefront key not readable (is GET /sedra/app/businesses/:tenant/storefront-key deployed?)")

// Revocation candidates: every active client on the QA businesses (the lost ones among them). Listed, never revoked here.
const candidates = new Map()
for (const h of BUSINESSES) {
  const r = await http("GET", `/sedra/app/businesses/${h}/api-clients?status=active`, { token: s.tok })
  for (const c of r.json?.api_clients ?? []) candidates.set(c.id, { id: c.id, name: c.name, business: h, created_at: c.created_at })
}

const issue = async (key, tenant, role, preset, name) => {
  assertWritable(tenant)
  const r = await http("POST", `/sedra/app/businesses/${tenant}/api-clients`, { token: s.tok, body: { name, kind: "ai_assistant", preset, role, expires_in_days: LIFETIME_DAYS } })
  if (!r.json?.token) die(`issuing ${key} on ${tenant} failed (${reason(r)})`)
  out.api_clients[key] = { id: r.json.api_client.id, name, business: tenant, token: r.json.token }
  writeOut() // before anything else can fail: the owner receives every credential this run created
  console.log(`issued ${key}: ${r.json.api_client.id} "${name}" on ${tenant} (${role}, ${preset})`)
}
if (MODE === "issue") {
  await issue("operator", "qa-shop", "manager", "operator", `QA operator (production acceptance, issued ${today})`)
  if (process.env.ISSUE_FINANCE === "1") await issue("finance", "qa-shop", "manager", "read_only", `QA finance (MCP tests, issued ${today})`)
  if (process.env.ISSUE_ISOLATION === "1") {
    if (s.businesses.get(QA_PARTNER)?.role === "owner") await issue("isolation_readonly", QA_PARTNER, "viewer", "read_only", `QA isolation read-only (issued ${today})`)
    else console.log(`ISSUE_ISOLATION: skipped (the QA identity is not an owner of ${QA_PARTNER}; its owner issues it)`)
  }
}
if (MODE === "revoke") {
  const ids = String(process.env.REVOKE_IDS || "").split(",").map((x) => x.trim()).filter(Boolean)
  for (const id of ids) {
    const c = candidates.get(id)
    if (!c) { console.log(`skip ${id}: not an active client on a QA business`); continue }
    const r = await http("POST", `/sedra/app/businesses/${c.business}/api-clients/${id}/revoke`, { token: s.tok })
    console.log(`revoke ${id} "${c.name}" on ${c.business}: ${r.status === 200 ? "revoked" : reason(r)}`)
  }
}

console.log("\nRevocation candidates (active clients on QA businesses, not issued by this run):")
for (const c of candidates.values()) if (!Object.values(out.api_clients).some((n) => n.id === c.id)) console.log(`  ${c.id}  ${c.business}  ${String(c.created_at).slice(0, 10)}  "${c.name}"`)
writeOut()
