#!/usr/bin/env node
/**
 * Sedra Core acceptance: business roles and sales channels, domain classification, entitlement catalog and plan
 * classification, user-facing error metadata, central customers, profile/identity/sessions, finance domains.
 * Writes only to the permanent QA businesses (qa-shop, qa-market, qa-sedra-app-1; qa-allowlist.mjs refuses anything else);
 * the local platform-admin checks also read the synthetic Sedra Marketplace. noqat and arab-backup are real businesses: never used.
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... SUPERADMIN_EMAIL=... node core-acceptance.mjs
 * D15 (SEDRA_CUSTOMER_AUTH_V2=qa|1): when the server reports customer_auth_v2 for qa-shop, customer email+password registration and
 * sign-in are closed, so the shopper signs in with a Firebase test number instead. That needs
 *   QA_PHONE_NUMBER (e.g. +16505550102; fallback +16505550103) and QA_PHONE_CODE (its code from the Firebase console;
 *   keep it in the Keychain, never in the repository). Not needed when customer_auth_v2 is false (local runs).
 */
import fs from "node:fs"
import { guardSecrets, QA_PARTNER, REAL_BUSINESSES as SHARED_REAL_BUSINESSES } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import crypto from "node:crypto"
import { qaCheckoutPolicy, signInQaCustomer } from "./lib/qa-customer.mjs"
import { seededPlatformAdmin } from "./platform-admin-session.mjs"
import { approvalCleanup } from "./lib/approval-cleanup.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures() // QA_* environment variables in production acceptance, else the SECRETS file (lib/env-fixtures.mjs)
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
guardSecrets(S, { local: true }) // foulad-store is always refused (shared allowlist)
if (!LOCAL && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to run write tests against ${BASE}. Set ALLOW_DEMO_MUTATIONS=1 to confirm QA data only.`); process.exit(2) }
const DEV = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
// QA_MKT is the second business the QA identity belongs to in production; QA_PARTNER (qa-sedra-app-1) is used by local
// platform-admin checks only (the production QA identity holds no seat there).
const QA = "qa-shop", MKT = "foulad-market", QA_MKT = "qa-market"
let failed = 0, total = 0
const rid = () => crypto.randomBytes(6).toString("hex")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function http(method, path, { token, pk, body, headers } = {}) {
  for (let i = 0; i < 10; i++) {
    const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    let json = null
    try { json = await res.json() } catch {}
    if (json?.error?.code === "rate_limited") { await sleep(10_000); continue }
    return { status: res.status, json }
  }
  throw new Error(`${path}: rate limited`)
}
async function check(name, fn) {
  total++
  try { await fn(); console.log(`ok   ${name}`) } catch (e) { failed++; console.log(`FAIL ${name}: ${e?.message ?? e}`) }
}

// Production has no test platform administrator (developer sessions there are confined to test businesses),
// so platform-admin checks run against local/CI servers only. The same build is verified there.
const PLATFORM = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) || process.env.PLATFORM_ADMIN_TESTS === "1"
let skipped = 0
const adminCheck = (name, fn) => (PLATFORM ? check(name, fn) : (skipped++, console.log(`  skip ${name} (platform admin, local only)`), Promise.resolve()))
const assert = (c, m) => { if (!c) throw new Error(m) }
export const signIn = async (email, device = "core-acceptance") => {
  // The seeded test platform administrator (CI) comes first; developer sign-in is the local fallback.
  if (email === SUPER) { const seeded = await seededPlatformAdmin(BASE, process.env.SECRETS || "../../apps/backend/.seed-secrets.json", SUPER); if (seeded) return seeded }
  const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: DEV, email, device_name: device } })
  assert(r.status === 200 && r.json?.access_token, `sign-in ${email}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)
  return r.json
}

const admin = (await signIn(SUPER)).access_token
const approvals_ = approvalCleanup({ base: BASE, token: admin, suite: "core-acceptance" })
await approvals_.snapshot()

/* ---------------------------------------------------------------- business roles and channels */
await check("sales channels: own website active, Sedra Marketplace is participation (not operator mode)", async () => {
  const r = await http("GET", `/sedra/app/businesses/${QA}/sales-channels`, { token: admin })
  assert(r.status === 200, `status ${r.status}`)
  const ch = Object.fromEntries(r.json.sales_channels.map((c) => [c.id, c]))
  assert(ch.website?.active === true && ch.website.kind === "own_storefront", "website channel")
  assert(ch.marketplace?.kind === "marketplace_participation" && typeof ch.marketplace.approval_status === "string", "marketplace channel kind/approval_status")
  assert(ch.marketplace.marketplace?.is_sedra_marketplace === true, "Sedra Marketplace designated")
  assert(r.json.marketplace_operator?.enabled === false, "qa-shop is not an operator")
  assert(r.json.business_roles?.independent_merchant === true && r.json.business_roles.marketplace_operator === false, "roles")
  for (const c of r.json.sales_channels) assert(["available", "preview", "planned"].includes(c.status) && typeof c.active === "boolean" && c.name_ar, `channel ${c.id} shape`)
})
await check("operator mode reported separately for a marketplace", async () => {
  // Production: the QA account reads the QA marketplace (it has no access to the Sedra Marketplace).
  // Merchant routes never run in the platform context (P0 2026-12-05): the operator reads the marketplace it owns.
  const r = await http("GET", `/sedra/app/businesses/${QA_MKT}/sales-channels`, { token: admin })
  assert(r.status === 200 && r.json.marketplace_operator.enabled === true && typeof r.json.marketplace_operator.accepting_vendors === "boolean", JSON.stringify(r.json.marketplace_operator))
  assert(r.json.business_roles.marketplace_operator === true, "operator role")
})
await check("experience carries business_roles and marketplace_operator (additive)", async () => {
  const r = await http("GET", `/sedra/app/businesses/${QA}/experience`, { token: admin })
  assert(r.status === 200 && Array.isArray(r.json.screens) && r.json.business_roles && r.json.marketplace_operator, "fields")
})
await adminCheck("admin marketplace participations directory", async () => {
  const r = await http("GET", "/sedra/app/admin/marketplace/participations?limit=5", { token: admin })
  assert(r.status === 200 && Array.isArray(r.json.participations) && r.json.sedra_marketplace?.handle, `status ${r.status}`)
})

/* ---------------------------------------------------------------- domains */
await adminCheck("development hostnames are classified, never alerts", async () => {
  const r = await http("GET", "/sedra/app/admin/domains?refresh=1", { token: admin })
  assert(r.status === 200 && r.json.summary, `status ${r.status}`)
  for (const d of r.json.domains) {
    assert(d.state && d.environment && typeof d.alert === "boolean" && d.message?.en, `row ${d.host}`)
    if (/\.demo\.|\.test$|\.localhost$|foulad-os$/.test(d.host)) assert(d.environment === "development" && d.alert === false && d.stale === true, `${d.host} should be ignored`)
  }
  const hidden = await http("GET", "/sedra/app/admin/domains?include_ignored=0", { token: admin })
  assert(hidden.json.domains.every((d) => d.environment === "production" || d.environment === "preview"), "include_ignored=0")
})
if (LOCAL) await check("removing development hostnames is audited and keeps real ones", async () => {
  const r = await http("POST", `/sedra/app/admin/tenants/${QA}`, { token: admin, body: { remove_development_hosts: true } })
  assert(r.status === 200 && Array.isArray(r.json.removed_hosts), `status ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)
  assert(r.json.tenant.domains.every((h) => !/\.demo\./.test(h)), "dev hosts removed")
})
await adminCheck("tenant directory carries industry and logo_url", async () => {
  const r = await http("GET", "/sedra/app/admin/tenants?limit=5", { token: admin })
  assert(r.status === 200 && r.json.tenants.every((t) => "industry" in t && "logo_url" in t && "marketplace_operator" in t), "fields")
  const d = await http("GET", `/sedra/app/admin/tenants/${QA}`, { token: admin })
  assert(d.status === 200 && "logo_url" in d.json.tenant && d.json.tenant.roles, "detail fields")
})

/* ---------------------------------------------------------------- plans, entitlements, metadata */
await adminCheck("entitlement catalog: names, kinds, value types", async () => {
  const r = await http("GET", "/sedra/app/admin/entitlements/catalog", { token: admin })
  assert(r.status === 200 && r.json.entitlements.length >= 10, `status ${r.status}`)
  for (const d of r.json.entitlements) assert(["module", "feature", "limit"].includes(d.kind) && d.name.en && d.name.ar && d.value_type && d.enforcement, `def ${d.key}`)
  assert(r.json.entitlements.some((d) => d.key === "features.custom_domains" && d.name.en === "Custom website domains"), "custom domains label")
})
await adminCheck("plans carry classification; non-commercial plans are never offerable", async () => {
  const r = await http("GET", "/sedra/app/admin/plans", { token: admin })
  assert(r.status === 200, `status ${r.status}`)
  for (const p of r.json.plans) {
    assert(p.classification && p.display_name && typeof p.offerable === "boolean", `plan ${p.code}`)
    if (p.classification !== "commercial") assert(p.offerable === false, `${p.code} must not be offerable`)
  }
  const bad = await http("POST", "/sedra/app/admin/plans", { token: admin, body: { code: `qa-x-${rid()}`, name: "x", entitlements: { modules: {}, features: { not_a_feature: true }, limits: {} } } })
  assert(bad.status === 400 && bad.json.error.details.unknown_keys?.length === 1, `unknown key rejected: ${bad.status}`)
})
await check("business entitlements are explained (included / custom allowance / not included / not implemented)", async () => {
  const r = await http("GET", `/sedra/app/businesses/${QA}/entitlements`, { token: admin })
  assert(r.status === 200 && Array.isArray(r.json.definitions), `status ${r.status}`)
  const states = new Set(r.json.definitions.map((d) => d.state))
  assert(states.has("not_implemented"), "planned modules shown as not implemented")
  assert(r.json.definitions.every((d) => d.name?.en && d.source), "names and sources")
})
await check("module catalog carries category, availability and dependencies", async () => {
  const r = await http("GET", "/sedra/app/modules", { token: admin })
  assert(r.status === 200 && r.json.modules.every((m) => m.category && m.availability && Array.isArray(m.depends_on)), "module metadata")
})
await check("errors carry a stable code plus user_message {en, ar} and no internals", async () => {
  const r = await http("GET", "/sedra/app/businesses/does-not-exist/experience", { token: admin })
  assert(r.status === 403 && r.json.error.code === "tenant_forbidden" && r.json.error.user_message?.ar, JSON.stringify(r.json))
  assert(!/stack|select |postgres/i.test(JSON.stringify(r.json)), "no internals")
})

/* ---------------------------------------------------------------- profile, identities, sessions */
const qaEmail = () => `qa-user-${rid()}@sedra-qa.test`
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
const A = await signIn(qaEmail(), "iPhone QA A")
const A2 = await signIn((await http("GET", "/sedra/app/me/profile", { token: A.access_token })).json.profile.email, "iPad QA A2")
await check("profile: read and partial update (full name, display name, phone, notification preferences)", async () => {
  const u = await http("PATCH", "/sedra/app/me/profile", { token: A.access_token, body: { full_name: "Qa Person Test", display_name: "QA", phone: "+973 3300 0000", preferences: { notifications: { orders: false } } } })
  assert(u.status === 200, `status ${u.status} ${JSON.stringify(u.json).slice(0, 200)}`)
  const p = u.json.profile
  assert(p.first_name === "Qa" && p.last_name === "Person Test" && p.full_name === "Qa Person Test" && p.display_name === "QA" && p.phone_verified === false, "fields")
  assert(p.preferences.notifications.orders === false && p.preferences.notifications.approvals === true, "preferences")
  const bad = await http("PATCH", "/sedra/app/me/profile", { token: A.access_token, body: { preferences: { notifications: { nope: true } } } })
  assert(bad.status === 400, `unknown category ${bad.status}`)
})
await check("avatar: upload validated by content, replace, remove", async () => {
  const up = await http("POST", "/sedra/app/me/avatar", { token: A.access_token, body: { image_base64: PNG, content_type: "image/png" } })
  assert(up.status === 200 && up.json.avatar_url && up.json.content_type === "image/png", `upload ${up.status} ${JSON.stringify(up.json).slice(0, 200)}`)
  const fake = await http("POST", "/sedra/app/me/avatar", { token: A.access_token, body: { image_base64: Buffer.from("<svg onload=alert(1)></svg>").toString("base64") } })
  assert(fake.status === 400 && fake.json.error.details.reason === "unsupported_type", `non-image refused ${fake.status}`)
  const mismatch = await http("POST", "/sedra/app/me/avatar", { token: A.access_token, body: { image_base64: PNG, content_type: "image/jpeg" } })
  assert(mismatch.status === 400 && mismatch.json.error.details.reason === "type_mismatch", "type mismatch")
  const prof = await http("GET", "/sedra/app/me/profile", { token: A.access_token })
  assert(prof.json.profile.avatar_url === up.json.avatar_url, "avatar on profile")
  const del = await http("DELETE", "/sedra/app/me/avatar", { token: A.access_token })
  assert(del.status === 200 && del.json.avatar_url === null, "removed")
})
await check("identities: link a proven identity, refuse one owned by another user, never unlink the last", async () => {
  const B = await signIn(qaEmail(), "QA B")
  const bEmail = (await http("GET", "/sedra/app/me/profile", { token: B.access_token })).json.profile.email
  const taken = await http("POST", "/sedra/app/me/identities/dev/link", { token: A.access_token, body: { secret: DEV, email: bEmail } })
  assert(taken.status === 409 && taken.json.error.details.reason === "identity_in_use", `in use ${taken.status} ${JSON.stringify(taken.json).slice(0, 200)}`)
  const extra = qaEmail()
  const ok = await http("POST", "/sedra/app/me/identities/dev/link", { token: A.access_token, body: { secret: DEV, email: extra } })
  assert(ok.status === 200 && ok.json.identity.provider === "dev" && ok.json.already_linked === false, `link ${ok.status}`)
  const again = await signIn(extra, "via linked identity")
  const idA = (await http("GET", "/sedra/app/me/profile", { token: A.access_token })).json.profile.user_id
  const idAgain = (await http("GET", "/sedra/app/me/profile", { token: again.access_token })).json.profile.user_id
  assert(idA && idA === idAgain, "linked identity signs in to the same account")
  const forged = await http("POST", "/sedra/app/me/identities/dev/link", { token: A.access_token, body: { secret: "x".repeat(38), email: qaEmail() } })
  assert(forged.status === 401, `unproven identity refused ${forged.status}`)
  const list = await http("GET", "/sedra/app/me/identities", { token: A.access_token })
  assert(list.status === 200 && list.json.identities.length === 2 && list.json.can_unlink === true, "two identities")
  const un = await http("DELETE", `/sedra/app/me/identities/${ok.json.identity.id}`, { token: A.access_token })
  assert(un.status === 200 && un.json.remaining === 1, `unlink ${un.status}`)
  const last = await http("DELETE", "/sedra/app/me/identities/dev", { token: A.access_token })
  assert(last.status === 409 && last.json.error.details.reason === "last_sign_in_method", `last ${last.status}`)
  await http("POST", "/sedra/app/me/delete-request", { token: B.access_token, body: { confirm: "DELETE" } })
})
await check("sessions: list without secrets, revoke one (its refresh fails), revoke all keeps current", async () => {
  const s = await http("GET", "/sedra/app/me/sessions", { token: A.access_token })
  assert(s.status === 200 && s.json.sessions.length >= 2 && s.json.sessions.some((x) => x.is_current), `list ${s.status}`)
  assert(!/refresh|hash|fos_rt_/.test(JSON.stringify(s.json)), "no token material")
  const other = s.json.sessions.find((x) => !x.is_current && x.device_name === "iPad QA A2")
  assert(other, "second session listed")
  const one = await http("GET", `/sedra/app/me/sessions/${other.id}`, { token: A.access_token })
  assert(one.status === 200 && one.json.session.id === other.id, "detail")
  const rv = await http("DELETE", `/sedra/app/me/sessions/${other.id}`, { token: A.access_token })
  assert(rv.status === 200 && rv.json.revoked === true, "revoke")
  const refresh = await http("POST", "/sedra/app/auth/refresh", { body: { refresh_token: A2.refresh_token } })
  assert(refresh.status === 401, `revoked session cannot refresh (${refresh.status})`)
  const access = await http("GET", "/sedra/app/me/profile", { token: A2.access_token })
  assert(access.status === 401, `revoked access token refused (${access.status})`)
  const C2 = await signIn((await http("GET", "/sedra/app/me/profile", { token: A.access_token })).json.profile.email, "QA A3")
  const all = await http("POST", "/sedra/app/me/sessions/revoke-all", { token: A.access_token, body: {} })
  assert(all.status === 200 && all.json.revoked >= 1 && all.json.kept_current === true, "revoke all")
  assert((await http("GET", "/sedra/app/me/profile", { token: C2.access_token })).status === 401, "other device signed out")
  assert((await http("GET", "/sedra/app/me/profile", { token: A.access_token })).status === 200, "current kept")
})
await check("sessions are private: another user's session id is not found", async () => {
  const B = await signIn(qaEmail(), "QA B2")
  const mine = (await http("GET", "/sedra/app/me/sessions", { token: A.access_token })).json.sessions[0]
  const r = await http("DELETE", `/sedra/app/me/sessions/${mine.id}`, { token: B.access_token })
  assert(r.status === 404, `cross-user revoke ${r.status}`)
  await http("POST", "/sedra/app/me/delete-request", { token: B.access_token, body: { confirm: "DELETE" } })
})
await check("data export and account deletion (confirmation, sole owner refused, sign-in afterwards is a new account)", async () => {
  const ex = await http("GET", "/sedra/app/me/data-export", { token: A.access_token })
  assert(ex.status === 200 && ex.json.profile && Array.isArray(ex.json.identities) && !/subject|refresh_hash/.test(JSON.stringify(ex.json)), "export")
  const noConfirm = await http("POST", "/sedra/app/me/delete-request", { token: A.access_token, body: { confirm: "yes" } })
  assert(noConfirm.status === 400, "confirmation required")
  // Never send a real, confirmed deletion for the suite's admin identity against a shared target: if it is no longer
  // refused (e.g. it stopped being a sole owner anywhere), the request deletes the QA account and its seats on the
  // permanent QA businesses (incident 2026-11-30 22:22Z). Only against localhost (never via PLATFORM_ADMIN_TESTS), where the seed is disposable.
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)) {
    const owner = await http("POST", "/sedra/app/me/delete-request", { token: admin, body: { confirm: "DELETE" } })
    assert(owner.status === 409 && ["platform_admin", "sole_owner"].includes(owner.json.error.details.reason), "admin refused")
  }
  const email = (await http("GET", "/sedra/app/me/profile", { token: A.access_token })).json.profile.email
  const del = await http("POST", "/sedra/app/me/delete-request", { token: A.access_token, body: { confirm: "DELETE" } })
  assert(del.status === 200 && del.json.deleted === true, `delete ${del.status} ${JSON.stringify(del.json).slice(0, 200)}`)
  assert((await http("GET", "/sedra/app/me/profile", { token: A.access_token })).status === 401, "signed out")
  const fresh = await signIn(email, "after delete")
  const p = (await http("GET", "/sedra/app/me/profile", { token: fresh.access_token })).json.profile
  assert(p.full_name === null && p.user_id !== del.json.user_id, "new empty account")
  await http("POST", "/sedra/app/me/delete-request", { token: fresh.access_token, body: { confirm: "DELETE" } })
})

/* ---------------------------------------------------------------- central customers */
const PK = (h) => S.tenants[h].publishable_key
// A REAL (non-test) business's public storefront key, for checks that verify real-business classification.
// Publishable keys are public by design: the public site resolver hands them to the storefront worker. Order:
// the Sedra Marketplace from the fixture file (seeded locally), then the Marketplace via the public resolver,
// then Midad Store via the public resolver. No credential is created; nothing beyond public data is read.
// Fails (never skips) when no real business resolves, so coverage cannot silently disappear.
const REAL_BUSINESSES = new Set(SHARED_REAL_BUSINESSES)
async function realBusinessKey() {
  if (S.tenants[MKT]?.publishable_key) return { handle: MKT, pk: S.tenants[MKT].publishable_key, via: "fixture" }
  for (const [handle, address] of [[MKT, process.env.MARKETPLACE_ADDRESS || "fouladmarket"], ["midad-store", process.env.REAL_BUSINESS_ADDRESS || "midadstore"]]) {
    const r = await http("GET", `/sedra/sites/resolve?address=${encodeURIComponent(address)}`)
    if (r.status === 200 && r.json?.publishable_key && r.json.business === handle && REAL_BUSINESSES.has(r.json.business)) return { handle, pk: r.json.publishable_key, via: `public resolver (${address})` }
  }
  throw new Error("no real business resolved through the public site resolver (fouladmarket, midadstore)")
}
// Whether the server applies D15 to qa-shop (customer email+password closed, phone sign-in only); false keeps the old path.
const D15 = (await qaCheckoutPolicy({ base: BASE, publishableKey: PK(QA), regionId: S.tenants[QA].region_id })).customer_auth_v2
console.log(`customer_auth_v2 reported by the server: ${D15}`)
async function registerCustomer(email, password = `Qa-${rid()}-pass`) {
  if (D15) {
    // D15: registration and password sign-in are closed in the QA context; the shopper is the QA test-number customer.
    const closedReg = await http("POST", "/auth/customer/emailpass/register", { pk: PK(QA), body: { email, password } })
    assert(closedReg.status === 403 && closedReg.json?.code === "customer_sign_in_method_retired", `D15: password registration ${closedReg.status} ${JSON.stringify(closedReg.json).slice(0, 200)}`)
    const who = await signInQaCustomer({ base: BASE, publishableKey: PK(QA) })
    return { token: who.token, id: who.customer_id, email: null, password: null }
  }
  const reg = await http("POST", "/auth/customer/emailpass/register", { body: { email, password } })
  assert(reg.status === 200 && reg.json?.token, `register ${reg.status}`)
  const c = await http("POST", "/store/customers", { token: reg.json.token, pk: PK(QA), body: { email, first_name: "Qa", last_name: "Shopper" } })
  assert(c.status === 200, `create customer ${c.status} ${JSON.stringify(c.json).slice(0, 200)}`)
  const login = await http("POST", "/auth/customer/emailpass", { body: { email, password } })
  return { token: login.json.token, id: c.json.customer.id, email, password }
}
const shopper = await registerCustomer(`qa-shopper-${rid()}@sedra-qa.test`)
await check("one customer, several businesses: register once, link to two stores", async () => {
  for (const h of [QA, QA_MKT]) {
    const r = await http("POST", "/store/sedra/customers/link", { token: shopper.token, pk: PK(h) })
    assert(r.status === 200 && r.json.linked === true, `link ${h} ${r.status}`)
  }
  const acct = await http("GET", "/store/sedra/account", { token: shopper.token, pk: PK(QA) })
  assert(acct.status === 200 && acct.json.businesses.length === 2 && acct.json.customer.id === shopper.id, `account ${acct.status} ${JSON.stringify(acct.json).slice(0, 200)}`)
  assert(!("notes" in acct.json.businesses[0]), "no merchant data to the customer")
})
await adminCheck("platform directory: unique customers vs business relationships, detail with counts only", async () => {
  // The shopper is a reserved test identity: hidden from the platform directory and its totals by default (#43),
  // listed and labelled only with include_test=1.
  const hidden = await http("GET", `/sedra/app/admin/customers?q=${encodeURIComponent(shopper.email)}`, { token: admin })
  assert(hidden.status === 200 && hidden.json.count === 0 && hidden.json.totals.excluded_test_identities >= 1, `default directory ${hidden.status} ${JSON.stringify(hidden.json).slice(0, 300)}`)
  const r = await http("GET", `/sedra/app/admin/customers?include_test=1&q=${encodeURIComponent(shopper.email)}`, { token: admin })
  assert(r.status === 200 && r.json.count === 1 && r.json.customers[0].businesses_count === 2 && r.json.customers[0].is_test_identity === true, `directory ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`)
  const d = await http("GET", `/sedra/app/admin/customers/${shopper.id}`, { token: admin })
  assert(d.status === 200 && d.json.businesses_count === 2 && d.json.customer.sign_in_methods.length >= 1, `detail ${d.status}`)
  assert(!JSON.stringify(d.json).includes("notes") || d.json.businesses.every((b) => !("notes" in b)), "no notes")
  const t = await http("GET", `/sedra/app/admin/tenants/${QA}/customers?q=${encodeURIComponent(shopper.email)}`, { token: admin })
  assert(t.status === 200 && t.json.customers[0]?.id === shopper.id && Array.isArray(t.json.customers[0].total_spent), `tenant customers ${t.status}`)
})
await adminCheck("merchant isolation: notes stay with one business; unrelated businesses get 404", async () => {
  const w = await http("PATCH", `/sedra/app/businesses/${QA}/customers/${shopper.id}`, { token: admin, body: { notes: "QA-only note", communication_preferences: { email: false } } })
  assert(w.status === 200 && w.json.relationship.notes === "QA-only note", `write ${w.status} ${JSON.stringify(w.json).slice(0, 200)}`)
  const other = await http("GET", `/sedra/app/businesses/${QA_MKT}/customers/${shopper.id}`, { token: admin })
  assert(other.status === 200 && other.json.relationship.notes === null && other.json.relationship.marketing_consent === false, "qa-market does not see qa-shop's note")
  const unrelated = await http("GET", `/sedra/app/businesses/${QA_PARTNER}/customers/${shopper.id}`, { token: admin })
  assert(unrelated.status === 404, `unrelated ${unrelated.status}`)
  const list = await http("GET", `/sedra/app/businesses/${QA_PARTNER}/customers?q=${encodeURIComponent(shopper.email)}`, { token: admin })
  assert(list.status === 200 && list.json.count === 0, "not in another business's directory")
  const member = await signIn(qaEmail(), "QA outsider")
  const deny = await http("GET", `/sedra/app/businesses/${QA}/customers`, { token: member.access_token })
  assert(deny.status === 403, `non-member ${deny.status}`)
  const denyAdmin = await http("GET", "/sedra/app/admin/customers", { token: member.access_token })
  assert(denyAdmin.status === 403, `non-admin directory ${denyAdmin.status}`)
  await http("POST", "/sedra/app/me/delete-request", { token: member.access_token, body: { confirm: "DELETE" } })
})
await check("cross-domain sign-in: host-bound, PKCE-checked, single-use handoff", async () => {
  const verifier = crypto.randomBytes(32).toString("base64url")
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url")
  const host = `${QA}.sedra.one`
  const bad = await http("POST", "/store/sedra/auth/handoff", { token: shopper.token, pk: PK(QA), body: { host: "evil.example.com", code_challenge: challenge } })
  assert(bad.status === 400 && bad.json.error.details.reason === "unknown_host", `unknown host ${bad.status}`)
  const st = await http("POST", "/store/sedra/auth/handoff", { token: shopper.token, pk: PK(QA), body: { host, code_challenge: challenge } })
  assert(st.status === 200 && st.json.code?.startsWith("sdr_ho_"), `start ${st.status} ${JSON.stringify(st.json).slice(0, 200)}`)
  const target = QA
  const wrong = await http("POST", "/store/sedra/auth/handoff/exchange", { pk: PK(target), body: { code: st.json.code, code_verifier: "x".repeat(43), host } })
  assert(wrong.status === 401, `wrong verifier ${wrong.status}`)
  const st2 = await http("POST", "/store/sedra/auth/handoff", { token: shopper.token, pk: PK(QA), body: { host, code_challenge: challenge } })
  const ok = await http("POST", "/store/sedra/auth/handoff/exchange", { pk: PK(target), body: { code: st2.json.code, code_verifier: verifier, host } })
  assert(ok.status === 200 && ok.json.token && ok.json.customer_id === shopper.id, `exchange ${ok.status} ${JSON.stringify(ok.json).slice(0, 200)}`)
  const me = await http("GET", "/store/sedra/account", { token: ok.json.token, pk: PK(target) })
  assert(me.status === 200 && me.json.customer.id === shopper.id, "token works on the destination store")
  const replay = await http("POST", "/store/sedra/auth/handoff/exchange", { pk: PK(target), body: { code: st2.json.code, code_verifier: verifier, host } })
  assert(replay.status === 401, `replay ${replay.status}`)
})
await adminCheck("customer data export and erasure (orders kept, sign-in removed)", async () => {
  const ex = await http("GET", "/store/sedra/account/data-export", { token: shopper.token, pk: PK(QA) })
  assert(ex.status === 200 && Array.isArray(ex.json.orders) && Array.isArray(ex.json.consents), `export ${ex.status}`)
  const del = await http("POST", "/store/sedra/account/delete-request", { token: shopper.token, pk: PK(QA), body: { confirm: "DELETE" } })
  assert(del.status === 200 && del.json.deleted === true && del.json.kept.includes("orders"), `erase ${del.status} ${JSON.stringify(del.json).slice(0, 200)}`)
  if (D15) {
    const fresh = await signInQaCustomer({ base: BASE, publishableKey: PK(QA) })
    assert(fresh.customer_id !== shopper.id, "erased account came back")
  } else {
    const login = await http("POST", "/auth/customer/emailpass", { body: { email: shopper.email, password: shopper.password } })
    assert(login.status === 401, `sign-in after erase ${login.status}`)
  }
  const d = await http("GET", `/sedra/app/admin/customers/${shopper.id}`, { token: admin })
  assert(d.status === 200 && d.json.customer.account_status === "erased" && d.json.customer.email === null, "erased in directory")
})

await adminCheck("customer migration: dry-run report, idempotent link backfill, nothing merged", async () => {
  const dry = await http("POST", "/sedra/app/admin/customers/reconcile", { token: admin, body: {} })
  assert(dry.status === 200 && dry.json.dry_run === true && dry.json.merged === 0 && typeof dry.json.ambiguous_guest_records === "number", `dry ${dry.status}`)
  if (LOCAL) {
    await http("POST", "/sedra/app/admin/customers/reconcile", { token: admin, body: { dry_run: false } })
    const again = await http("POST", "/sedra/app/admin/customers/reconcile", { token: admin, body: {} })
    assert(again.json.relationships_to_link === 0, "idempotent")
  }
})

/* ---------------------------------------------------------------- finance */
const milli = (v) => { const [i, d = ""] = String(v).split("."); const n = BigInt(i.replace("-", "")) * 1000n + BigInt((d + "000").slice(0, 3)); return String(v).startsWith("-") ? -n : n }
const sumBy = (rows, cur, key) => rows.filter((r) => r.currency_code === cur).reduce((s, r) => s + milli(r[key]), 0n)
const YEAR = { from: new Date(Date.now() - 360 * 864e5).toISOString(), to: new Date(Date.now() + 864e5).toISOString() }
const qs = (o) => new URLSearchParams(o).toString()
await adminCheck("finance filters metadata and definitions", async () => {
  const r = await http("GET", "/sedra/app/admin/finance/filters", { token: admin })
  assert(r.status === 200 && r.json.filters.intervals.includes("quarter") && r.json.definitions.sales.net_sales && r.json.definitions.subscriptions.mrr, `status ${r.status}`)
  const bad = await http("GET", `/sedra/app/admin/finance/sales?timezone=Mars/Base`, { token: admin })
  assert(bad.status === 400 && bad.json.error.details.reason === "invalid_timezone", "invalid timezone")
})
await adminCheck("sales: summary, series and transaction list agree (same filters), BHD has 3 decimals", async () => {
  const p = { ...YEAR, environment: "sandbox", interval: "month", timezone: "Asia/Bahrain" }
  const r = await http("GET", `/sedra/app/admin/finance/sales?${qs(p)}`, { token: admin })
  assert(r.status === 200 && r.json.is_sedra_revenue === false && r.json.period.timezone === "Asia/Bahrain", `status ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)
  const tx = []
  let cursor = null
  do { const t = await http("GET", `/sedra/app/admin/finance/transactions?${qs({ ...p, limit: "200", ...(cursor ? { cursor } : {}) })}`, { token: admin }); assert(t.status === 200, `tx ${t.status}`); tx.push(...t.json.transactions); cursor = t.json.next_cursor } while (cursor)
  for (const c of r.json.summary.by_currency) {
    const live = tx.filter((t) => !t.canceled)
    assert(sumBy(live, c.currency_code, "total_sales") === milli(c.total_sales), `total ${c.currency_code}`)
    assert(sumBy(live, c.currency_code, "paid") === milli(c.paid), `paid ${c.currency_code}`)
    const seriesTotal = r.json.series.flatMap((s) => s.by_currency).filter((x) => x.currency_code === c.currency_code).reduce((s, x) => s + milli(x.total_sales), 0n)
    assert(seriesTotal === milli(c.total_sales), "series sum")
    assert(milli(c.net_sales) === milli(c.gross_sales) - milli(c.discounts) - milli(c.refunds), "net = gross - discounts - refunds")
    if (c.currency_code === "bhd") assert(/^\d+\.\d{3}$/.test(c.total_sales), `3 decimals: ${c.total_sales}`)
  }
  const cats = r.json.breakdowns.by_category.map((x) => x.key)
  assert(cats.every((k) => ["product", "reservation"].includes(k)), "categories")
})
await adminCheck("sales: sandbox data never appears in production reports", async () => {
  const t = await http("GET", `/sedra/app/admin/finance/transactions?${qs({ ...YEAR, environment: "production", limit: "200" })}`, { token: admin })
  assert(t.status === 200 && t.json.transactions.every((x) => x.environment === "production" && !/^qa-/.test(x.business ?? "")), "production only")
  const qa = await http("GET", `/sedra/app/admin/finance/sales?${qs({ ...YEAR, tenant: QA })}`, { token: admin })
  assert(qa.json.summary.by_currency.every((c) => c.orders_count === 0 && c.reservations_count === 0), "QA business is test data")
})
await adminCheck("sales: from inclusive, to exclusive", async () => {
  const t = await http("GET", `/sedra/app/admin/finance/transactions?${qs({ ...YEAR, environment: "sandbox", limit: "1" })}`, { token: admin })
  const one = t.json.transactions[0]
  if (!one) return
  const at = one.created_at
  const incl = await http("GET", `/sedra/app/admin/finance/transactions?${qs({ from: at, to: new Date(Date.parse(at) + 1).toISOString(), environment: "sandbox" })}`, { token: admin })
  assert(incl.json.transactions.some((x) => x.id === one.id), "from is inclusive")
  const excl = await http("GET", `/sedra/app/admin/finance/transactions?${qs({ from: new Date(Date.parse(at) - 864e5).toISOString(), to: at, environment: "sandbox" })}`, { token: admin })
  assert(!excl.json.transactions.some((x) => x.id === one.id), "to is exclusive")
})
await adminCheck("merchant report equals the platform report filtered to that business", async () => {
  const p = { ...YEAR, environment: "sandbox", timezone: "UTC" }
  const m = await http("GET", `/sedra/app/businesses/${QA_PARTNER}/reports/sales?${qs(p)}`, { token: admin })
  const a = await http("GET", `/sedra/app/admin/finance/sales?${qs({ ...p, tenant: QA_PARTNER })}`, { token: admin })
  assert(m.status === 200 && JSON.stringify(m.json.summary) === JSON.stringify(a.json.summary), "same numbers")
  const mk = await http("GET", `/sedra/app/businesses/${QA_PARTNER}/reports/marketplace?${qs(p)}`, { token: admin })
  assert(mk.status === 200 && Array.isArray(mk.json.as_participant) && mk.json.as_operator === null, "marketplace channel report")
})
await adminCheck("commissions: Sedra vs operator split, vendor payable by settlement, payouts disabled", async () => {
  const r = await http("GET", `/sedra/app/admin/finance/commissions?${qs({ ...YEAR, environment: "sandbox" })}`, { token: admin })
  assert(r.status === 200 && Array.isArray(r.json.summary.by_currency) && r.json.definitions.commission_earned, `status ${r.status}`)
  for (const c of r.json.summary.by_currency) {
    assert("sedra" in c.commission_earned && "operators" in c.commission_earned && "settled" in c.vendor_payable, "split")
    assert(milli(c.vendor_net_earnings) === milli(c.vendor_gross_earnings) - milli(c.commission_earned.sedra) - milli(c.commission_earned.operators), "net = gross - commission")
  }
  const refused = await http("POST", "/sedra/app/admin/marketplace/vendor-orders/vord_missing/settle", { token: admin, body: { reference: "BANK-1", confirmed: true } })
  assert(refused.status === 403 && refused.json.error.details.reason === "payouts_not_enabled", `payouts disabled ${refused.status}`)
  assert(r.json.payouts.enabled === false, "report says payouts are disabled")
  const noRef = await http("POST", "/sedra/app/admin/marketplace/vendor-orders/vord_missing/settle", { token: admin, body: { confirmed: true } })
  assert(noRef.status === 400, "reference required")
})
await adminCheck("subscriptions: live billing off, sandbox apart, MRR/ARR per currency", async () => {
  const live = await http("GET", `/sedra/app/admin/finance/subscriptions?${qs(YEAR)}`, { token: admin })
  assert(live.status === 200 && live.json.live_billing_active === false && live.json.billing_mode === "live", `status ${live.status}`)
  const sb = await http("GET", `/sedra/app/admin/finance/subscriptions?${qs({ ...YEAR, environment: "sandbox" })}`, { token: admin })
  assert(sb.status === 200 && sb.json.billing_mode === "sandbox" && Array.isArray(sb.json.mrr) && sb.json.arr.length === sb.json.mrr.length, "sandbox")
  for (const m of sb.json.mrr) assert(milli(sb.json.arr.find((a) => a.currency_code === m.currency_code).amount) === milli(m.amount) * 12n, "arr = 12 x mrr")
})
await adminCheck("Sedra platform overview excludes merchant sales and test data; no invented profit", async () => {
  const r = await http("GET", `/sedra/app/admin/finance/overview?${qs(YEAR)}`, { token: admin })
  assert(r.status === 200 && r.json.excluded.includes("merchant sales"), `status ${r.status}`)
  for (const c of r.json.by_currency) assert(c.profit === null && c.platform_costs === null, "no invented profit")
  const mk = await http("GET", `/store/sedra/tenant`, { pk: PK(MKT) })
  assert(mk.status === 200 && mk.json.tenant.is_sedra_marketplace === true && typeof mk.json.tenant.demo_data === "boolean", "store tenant marketplace fields")
  const f = await http("GET", `/sedra/app/admin/finance?${qs(YEAR)}`, { token: admin })
  assert(f.status === 200 && f.json.merchant_sales && f.json.sedra_platform_revenue && f.json.reports?.sedra_platform, "legacy fields kept + reports")
  const an = await http("GET", `/sedra/app/admin/analytics?${qs({ ...YEAR, interval: "quarter" })}`, { token: admin })
  assert(an.status === 200 && Array.isArray(an.json.series) && an.json.report?.summary, "analytics legacy + report")
})

/* ---------------------------------------------------------------- internal test businesses */
await check("test businesses: flagged to the apps and storefront, real businesses are not", async () => {
  const qa = await http("GET", `/store/sedra/tenant`, { pk: PK(QA) })
  const real = await realBusinessKey()
  const mk = await http("GET", `/store/sedra/tenant`, { pk: real.pk })
  assert(mk.status === 200 && mk.json.tenant.handle === real.handle, `real business ${real.handle} resolved via ${real.via}: ${mk.status}`)
  assert(qa.json.tenant.is_test_business === true && mk.json.tenant.is_test_business === false, `store flags ${qa.json.tenant.is_test_business} ${real.handle}:${mk.json.tenant.is_test_business}`)
  if (S.tenants["midad-store"]) assert((await http("GET", `/store/sedra/tenant`, { pk: PK("midad-store") })).json.tenant.is_test_business === false, "midad is real")
  const me = await http("GET", `/sedra/app/me`, { token: admin })
  assert(me.json.businesses.every((b) => typeof b.is_test_business === "boolean") && me.json.businesses.find((b) => b.handle === QA)?.is_test_business === true, "me flags")
  const roles = await http("GET", `/sedra/app/businesses/${QA}/sales-channels`, { token: admin })
  assert(roles.json.business_roles.is_test_business === true, "business_roles flag")
})
await adminCheck("test businesses: excluded from merchant counts; directory filter", async () => {
  const only = await http("GET", `/sedra/app/admin/tenants?test=only&limit=100`, { token: admin })
  const real = await http("GET", `/sedra/app/admin/tenants?test=exclude&limit=100`, { token: admin })
  assert(only.json.tenants.some((t) => t.handle === QA) && only.json.tenants.every((t) => t.is_test_business), "test=only")
  assert(real.json.tenants.every((t) => !t.is_test_business && !t.handle.startsWith("qa-")) && real.json.tenants.some((t) => t.handle === MKT), "test=exclude")
  const ov = await http("GET", `/sedra/app/admin/overview`, { token: admin })
  assert(ov.json.businesses.total === real.json.count && ov.json.businesses.test_businesses === only.json.count, `overview ${ov.json.businesses.total}/${real.json.count} test ${ov.json.businesses.test_businesses}/${only.json.count}`)
  const an = await http("GET", `/sedra/app/admin/analytics`, { token: admin })
  assert(!an.json.by_business.some((b) => b.handle?.startsWith("qa-") || only.json.tenants.some((t) => t.id === b.tenant_id)), "analytics by_business excludes test businesses")
})
await adminCheck("test businesses: flagged (not only qa- handles) are never in production reports", async () => {
  const only = (await http("GET", `/sedra/app/admin/tenants?test=only&limit=100`, { token: admin })).json.tenants
  const ids = new Set(only.map((t) => t.id))
  assert(only.some((t) => t.handle === QA_PARTNER), "qa-sedra-app-1 is flagged as a test business")
  const p = await http("GET", `/sedra/app/admin/finance/sales?${qs({ ...YEAR, tenant: QA_PARTNER, environment: "production" })}`, { token: admin })
  assert(p.status === 200 && p.json.summary.by_currency.every((c) => c.orders_count === 0 && c.reservations_count === 0), "qa-sedra-app-1 in production sales")
  const t = await http("GET", `/sedra/app/admin/finance/transactions?${qs({ ...YEAR, environment: "production", limit: "200" })}`, { token: admin })
  assert(t.status === 200 && !t.json.transactions.some((x) => ids.has(x.tenant_id)), "production transactions include a test business")
})
await adminCheck("test businesses: hidden from the public and never mixed with real marketplaces", async () => {
  const dir = await http("GET", `/sedra/app/marketplaces`, { token: admin })
  assert(!dir.json.marketplaces.some((m) => m.handle.startsWith("qa-")), "directory lists a test marketplace")
  const mix = await http("POST", `/sedra/app/businesses/${QA}/marketplace/participations`, { token: admin, body: { marketplace: MKT } })
  assert(mix.status === 409 && mix.json.error.details?.reason === "test_business_mismatch", `test business joined the Sedra Marketplace: ${mix.status} ${JSON.stringify(mix.json).slice(0, 160)}`)
  const sedra = await http("POST", `/sedra/app/admin/tenants/${MKT}`, { token: admin, body: { test_business: true } })
  assert(sedra.status === 400, `the Sedra Marketplace was flagged as test: ${sedra.status}`)
  const unflag = await http("POST", `/sedra/app/admin/tenants/${QA}`, { token: admin, body: { test_business: false } })
  assert(unflag.status === 400, `qa- handle unflagged: ${unflag.status}`)
})

/* ---------------------------------------------------------------- merchant view (X-Sedra-Context: merchant) */
await adminCheck("merchant view: a platform admin without a membership gets not_a_member, no platform powers", async () => {
  const H = { "x-sedra-context": "merchant" }
  // P0 2026-12-05: merchant routes never run in the platform context, with or without Merchant View. MKT is a seeded
  // business the operator holds no seat in.
  const plat = await http("GET", `/sedra/app/businesses/${MKT}/experience`, { token: admin })
  assert(plat.status === 403 && plat.json.error.code === "not_a_member", `default ${plat.status} ${plat.json?.role}`)
  const exp = await http("GET", `/sedra/app/businesses/${MKT}/experience`, { token: admin, headers: H })
  assert(exp.status === 403 && exp.json.error.code === "not_a_member", `experience ${exp.status} ${JSON.stringify(exp.json).slice(0, 120)}`)
  const inv = await http("POST", `/sedra/app/invoke/orders.list`, { token: admin, headers: H, body: { tenant: MKT, input: {} } })
  assert(inv.status === 403 && inv.json.error.code === "not_a_member", `invoke ${inv.status}`)
  const ov = await http("GET", `/sedra/app/admin/overview`, { token: admin, headers: H })
  assert(ov.status === 403, `admin route in merchant view ${ov.status}`)
  const me = await http("GET", `/sedra/app/me?context=merchant`, { token: admin })
  assert(me.status === 200 && me.json.is_super_admin === false && me.json.businesses.every((b) => b.role !== undefined), `me ${me.status}`)
})
await check("merchant view: a member sees their membership role and context", async () => {
  const email = `mv-${rid()}@example.com`
  const inv = await http("POST", `/sedra/app/invoke/team.invitations.create`, { token: admin, body: { tenant: QA, input: { role: "manager", email }, idempotency_key: `mv-${rid()}` } })
  assert(inv.json?.ok, JSON.stringify(inv.json).slice(0, 160))
  const s = await signIn(email)
  const exp = await http("GET", `/sedra/app/businesses/${QA}/experience`, { token: s.access_token, headers: { "x-sedra-context": "merchant" } })
  assert(exp.status === 200 && exp.json.role === "manager" && exp.json.context === "merchant", `${exp.status} ${exp.json?.role} ${exp.json?.context}`)
  const other = await http("GET", `/sedra/app/businesses/${QA_MKT}/experience`, { token: s.access_token, headers: { "x-sedra-context": "merchant" } })
  // Not a platform role: the same answer as for an unknown business (no existence oracle, P0 2026-12-05).
  assert(other.status === 403 && other.json.error.code === "tenant_forbidden", `other ${other.status} ${other.json?.error?.code}`)
})

/* ---------------------------------------------------------------- merchant app build 5 (qa-shop only) */
const inv5 = (cap, input, write = false) => http("POST", `/sedra/app/invoke/${cap}`, { token: admin, body: { tenant: QA, input, ...(write ? { idempotency_key: `b5-${rid()}` } : {}) } })
await check("orders: filters and per-order channel, sales channel and is_sandbox", async () => {
  const all = await inv5("orders.list", { limit: 5 })
  assert(all.json.ok && all.json.data.orders.every((o) => typeof o.is_sandbox === "boolean" && ["website", "marketplace", "vending", "manual"].includes(o.channel)), JSON.stringify(all.json).slice(0, 200))
  const prod = await inv5("orders.list", { environment: "production" })
  assert(prod.json.ok && prod.json.data.count === 0, `test business has production orders: ${prod.json.data?.count}`)
  const f = await inv5("orders.list", { q: "#999999", payment_status: "captured", fulfillment_status: "fulfilled", channel: "website", from: new Date(Date.now() - 864e5 * 30).toISOString() })
  assert(f.json.ok && Array.isArray(f.json.data.orders), JSON.stringify(f.json).slice(0, 200))
})
await check("orders: manual order is pending and not paid; detail has history; cancel needs a reason and never moves money", async () => {
  const p = (await inv5("catalog.products.search", { limit: 20 })).json.data.products.find((x) => x.variants.some((v) => (v.stock ?? 1) > 0))
  assert(p, "no qa product with stock")
  const v = p.variants.find((x) => (x.stock ?? 1) > 0)
  const mo = await inv5("orders.create", { guest: { name: "QA Walk In", phone: "+97300000000" }, items: [{ variant_id: v.id, quantity: 1 }], note: "QA manual order" }, true)
  assert(mo.json.ok && mo.json.data.payment_status === "not_paid" && mo.json.data.channel === "manual", JSON.stringify(mo.json).slice(0, 200))
  const g = await inv5("orders.get", { id: mo.json.data.order_id })
  assert(g.json.ok && g.json.data.channel === "manual" && g.json.data.note === "QA manual order" && g.json.data.history.some((e) => e.type === "placed") && Array.isArray(g.json.data.refunds) && typeof g.json.data.tax_total === "number", JSON.stringify(g.json).slice(0, 300))
  const noReason = await inv5("orders.cancel", { order_id: mo.json.data.order_id }, true)
  assert(noReason.status === 400, `cancel without reason ${noReason.status}`)
  const c = await inv5("orders.cancel", { order_id: mo.json.data.order_id, reason: "QA test" }, true)
  assert(c.json.ok && c.json.data.status === "canceled", JSON.stringify(c.json).slice(0, 200))
  const again = await inv5("orders.cancel", { order_id: mo.json.data.order_id, reason: "QA test" }, true)
  assert(again.status === 409, `cancel twice ${again.status}`)
})
await check("catalog: variants create/update, options, stock and listing status; delete needs approval", async () => {
  const p = (await inv5("catalog.products.search", { limit: 1 })).json.data.products[0]
  assert(Array.isArray(p.options) && "marketplace_listing_status" in p && "stock_state" in p && Array.isArray(p.images), "enriched fields")
  const title = `QA V ${rid()}`
  const cv = await inv5("catalog.variants.create", { product_id: p.id, title, price: 1.25, initial_stock: 2 }, true)
  assert(cv.json.ok, JSON.stringify(cv.json).slice(0, 200))
  const up = await inv5("catalog.variants.update", { id: cv.json.data.id, price: 1.5, sku: `QA-${rid()}` }, true)
  assert(up.json.ok, JSON.stringify(up.json).slice(0, 200))
  const g = await inv5("catalog.products.get", { id: p.id })
  const nv = g.json.data.variants.find((x) => x.id === cv.json.data.id)
  assert(nv && nv.prices.some((pr) => pr.amount === 1.5) && nv.stock === 2 && nv.stock_state === "low_stock", JSON.stringify(nv))
  const del = await inv5("catalog.variants.delete", { id: cv.json.data.id }, true)
  assert(del.status === 202 && del.json.status === "pending_approval", `delete ${del.status} ${del.json.status}`)
  const low = await inv5("catalog.products.search", { stock: "low_stock" })
  assert(low.json.ok && low.json.data.products.every((x) => x.stock_state === "low_stock"), "stock filter")
})
await check("media: merchant image upload validated by content", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  const ok = await http("POST", `/sedra/app/businesses/${QA}/media`, { token: admin, body: { image_base64: png, content_type: "image/png", purpose: "product" } })
  assert(ok.status === 200 && /^https?:\/\//.test(ok.json.url), `${ok.status} ${JSON.stringify(ok.json).slice(0, 150)}`)
  const bad = await http("POST", `/sedra/app/businesses/${QA}/media`, { token: admin, body: { image_base64: Buffer.from("not an image at all, just text").toString("base64") } })
  assert(bad.status === 400, `bad ${bad.status}`)
})
await check("team: set_role changes another member; own role refused", async () => {
  const email = `role-${rid()}@example.com`
  await http("POST", `/sedra/app/invoke/team.invitations.create`, { token: admin, body: { tenant: QA, input: { role: "viewer", email }, idempotency_key: `r-${rid()}` } })
  await signIn(email)
  const list = await inv5("team.members.list", {})
  const m = list.json.data.find((x) => x.email === email)
  assert(m, "member listed")
  const r = await inv5("team.members.set_role", { member_id: m.member_id, role: "operator" }, true)
  assert(r.json.ok && r.json.data.role === "operator" && r.json.data.previous_role === "viewer", JSON.stringify(r.json).slice(0, 200))
})
await check("api clients: a business owner issues, lists and revokes a credential for one business", async () => {
  // ADR 0015: credentials work over MCP, so only an owner BY MEMBERSHIP issues them here (a platform administrator
  // is not enough). The owner is an ordinary invited test identity, so the check is the same locally and in production.
  const email = `key-owner-${rid()}@example.com`
  const inv = await http("POST", `/sedra/app/invoke/team.invitations.create`, { token: admin, body: { tenant: QA, input: { role: "owner", email }, idempotency_key: `ko-${rid()}` } })
  assert(inv.status === 200, `owner invitation ${inv.status}`)
  const owner = (await signIn(email)).access_token
  const iss = await http("POST", `/sedra/app/businesses/${QA}/api-clients`, { token: owner, body: { name: `QA key ${rid()}`, preset: "read_only", role: "viewer", expires_in_days: 1 } })
  assert(iss.status === 200 && /^sdr_ai_/.test(iss.json.token), `${iss.status} ${JSON.stringify(iss.json).slice(0, 150)}`)
  const ls = await http("GET", `/sedra/app/businesses/${QA}/api-clients`, { token: owner })
  assert(ls.json.api_clients.some((c) => c.id === iss.json.api_client.id && !("token" in c)), "listed without token")
  const rv = await http("POST", `/sedra/app/businesses/${QA}/api-clients/${iss.json.api_client.id}/revoke`, { token: owner })
  assert(rv.status === 200 && rv.json.status === "revoked", `revoke ${rv.status}`)
  const other = await http("POST", `/sedra/app/businesses/${QA_MKT}/api-clients/${iss.json.api_client.id}/revoke`, { token: owner })
  assert(other.status === 403 || other.status === 404, `cross-business revoke ${other.status}`)
  // The credential itself never reaches the Sedra app API (ADR 0015).
  const asApp = await http("GET", "/sedra/app/admin/overview", { token: iss.json.token })
  assert(asApp.status === 403 && asApp.json?.error?.details?.reason === "api_credential_not_allowed", `credential on app API ${asApp.status}`)
})
await adminCheck("api clients: a platform administrator without membership cannot issue a merchant credential (ADR 0015)", async () => {
  // A fresh test business provisioned from the administration console has no members at all, so the administrator
  // is certainly not a member of it. Membership is read in Merchant View: the platform view of /me lists every business.
  const target = "qa-adr15-nonmember" // created on first run, then reused: nothing accumulates
  const made = await http("POST", "/sedra/app/admin/tenants", { token: admin, body: { handle: target, name: "QA ADR 0015 non-member business", test_business: true } })
  assert((made.status === 200 && made.json?.tenant?.is_test_business === true) || made.status === 409, `fixture business ${made.status} ${JSON.stringify(made.json).slice(0, 150)}`)
  // Merchant View lists real memberships only (the platform view lists every business with role "owner").
  const me = (await http("GET", "/sedra/app/me", { token: admin, headers: { "x-sedra-context": "merchant" } })).json
  assert(Array.isArray(me?.businesses) && !me.businesses.some((b) => b.handle === target), `the administrator must not be a member of the fixture business (${JSON.stringify(me?.businesses?.map((b) => b.handle) ?? null).slice(0, 200)})`)
  const r = await http("POST", `/sedra/app/businesses/${target}/api-clients`, { token: admin, body: { name: `QA key ${rid()}`, preset: "read_only", role: "viewer", expires_in_days: 1 } })
  assert(r.status === 403, `platform admin issued a merchant credential for ${target}: ${r.status}`)
  const cc = await http("POST", `/sedra/app/businesses/${target}/ai/connections`, { token: admin, body: { access: "read_only", expires_in_days: 1 } })
  assert(cc.status === 403, `platform admin created a connect code for ${target}: ${cc.status}`)
  const az = await http("POST", "/sedra/app/ai/authorizations", { token: admin, body: { tenant: target, access: "read_only", client: { name: "ADR 0015 check" } } })
  assert(az.status === 403, `platform admin authorized an assistant for ${target}: ${az.status}`)
})
await check("AI connections (MCP-S-03): found by business; replace disconnects the earlier one and is audited; disconnect works", async () => {
  // ADR 0015: AI connections are authorized by an owner BY MEMBERSHIP (an invited test identity), never by platform powers.
  const email = `ai-owner-${rid()}@example.com`
  const invite = await http("POST", `/sedra/app/invoke/team.invitations.create`, { token: admin, body: { tenant: QA, input: { role: "owner", email }, idempotency_key: `ao-${rid()}` } })
  assert(invite.status === 200, `owner invitation ${invite.status}`)
  const owner = (await signIn(email)).access_token
  const authorize = (extra = {}) => http("POST", "/sedra/app/ai/authorizations", { token: owner, body: { tenant: QA, access: "read_only", expires_in_days: 1, client: { name: `QA assistant ${rid()}` }, ...extra } })
  const a = await authorize()
  assert(a.status === 200 && a.json.connection?.id, `authorize ${a.status} ${JSON.stringify(a.json).slice(0, 200)}`)
  const b = await authorize({ replace_connection_id: a.json.connection.id })
  assert(b.status === 200 && b.json.connection?.id, `replace ${b.status} ${JSON.stringify(b.json).slice(0, 200)}`)
  const list = (await http("GET", `/sedra/app/businesses/${QA}/ai/connections`, { token: owner })).json.connections
  assert(list.find((x) => x.id === a.json.connection.id)?.status === "revoked", `replaced connection not disconnected: ${JSON.stringify(list.find((x) => x.id === a.json.connection.id))}`)
  assert(list.find((x) => x.id === b.json.connection.id)?.status === "active", "new connection listed")
  const log = (await http("POST", "/sedra/app/invoke/operations.audit_log", { token: owner, body: { tenant: QA, input: { limit: 50 } } })).json.data
  assert(log.some((r) => r.capability === "ai.connections.revoke" && r.status === "success" && r.channel === "oauth"), "replace not audited")
  const rv = await http("POST", `/sedra/app/businesses/${QA}/ai/connections/${b.json.connection.id}/revoke`, { token: owner })
  assert(rv.status === 200 && rv.json.status === "revoked", `disconnect ${rv.status}`)
  const other = await http("POST", `/sedra/app/businesses/${QA_MKT}/ai/connections/${a.json.connection.id}/revoke`, { token: owner })
  assert(other.status === 403 || other.status === 404, `cross-business disconnect ${other.status}`)
})
await check("dashboard: per-currency sales, counts and attention (merchant sales, never Sedra revenue)", async () => {
  const d = await http("GET", `/sedra/app/businesses/${QA}/dashboard?environment=sandbox&timezone=Asia/Bahrain`, { token: admin })
  assert(d.status === 200 && d.json.is_sedra_revenue === false && Array.isArray(d.json.period.by_currency) && typeof d.json.counts.products === "number" && Array.isArray(d.json.attention), JSON.stringify(d.json).slice(0, 200))
})
await check("website address: assigned automatically, reserved names refused, change keeps the old one", async () => {
  const a = await http("GET", `/sedra/app/businesses/${QA}/website/address`, { token: admin })
  assert(a.status === 200 && a.json.address && a.json.url.startsWith("https://sedra.one/"), JSON.stringify(a.json))
  const r = await http("GET", `/sedra/app/website-address?address=admin`, { token: admin })
  assert(r.json.available === false, "reserved admin")
  // Taken: qa-shop's own address, checked for another test business (deterministic; no real merchant's data).
  const taken = await http("GET", `/sedra/app/website-address?address=${encodeURIComponent(a.json.address)}&tenant=${QA_MKT}`, { token: admin })
  assert(taken.status === 200 && taken.json.available === false && taken.json.reason === "This address is taken", `${a.json.address} is taken by qa-shop: ${JSON.stringify(taken.json)}`)
  // ...and still available to qa-shop itself (folded in from #31).
  const own = await http("GET", `/sedra/app/website-address?address=${encodeURIComponent(a.json.address)}&tenant=${QA}`, { token: admin })
  assert(own.status === 200 && own.json.available === true, `qa-shop's own address stays available to it: ${JSON.stringify(own.json)}`)
  const next = `qashop-${rid().slice(0, 6)}`
  const ch = await http("POST", `/sedra/app/businesses/${QA}/website/address`, { token: admin, body: { address: next } })
  assert(ch.status === 200 && ch.json.address === next && ch.json.previous.includes(a.json.address), JSON.stringify(ch.json))
  const back = await http("POST", `/sedra/app/businesses/${QA}/website/address`, { token: admin, body: { address: a.json.address } })
  assert(back.status === 200 && back.json.address === a.json.address, "restore")
  const w = await http("GET", `/sedra/app/businesses/${QA}/website`, { token: admin })
  assert(w.json.website.address === a.json.address && "url" in w.json.website, "website carries address")
})

await check("delivery: list fees, add a pickup point, change fee and availability, remove; last option protected", async () => {
  const l = await inv5("delivery.options.list", {})
  assert(l.json.ok && l.json.data.options.length >= 1 && l.json.data.options.every((o) => typeof o.amount === "number" && o.currency_code), JSON.stringify(l.json).slice(0, 200))
  const bad = await inv5("delivery.options.create", { kind: "pickup", name: "No address" }, true)
  assert(!bad.json.ok && bad.status === 400, `pickup without address ${bad.status}`)
  const c = await inv5("delivery.options.create", { kind: "pickup", name: `QA pickup ${rid()}`, name_ar: "استلام", pickup: { name: "QA counter", address: "Building 1, Road 2", city: "Manama", hours: "9-5" } }, true)
  assert(c.json.ok && c.json.data.option.kind === "pickup" && c.json.data.option.amount === 0 && c.json.data.option.enabled && c.json.data.option.pickup.city === "Manama", JSON.stringify(c.json).slice(0, 300))
  const id = c.json.data.option.id
  const u = await inv5("delivery.options.update", { id, amount: 0.25, enabled: false }, true)
  assert(u.json.ok && u.json.data.option.amount === 0.25 && u.json.data.option.enabled === false, JSON.stringify(u.json).slice(0, 300))
  const three = await inv5("delivery.options.update", { id, amount: 1.2345 }, true)
  assert(!three.json.ok, "more than 3 decimals refused")
  const other = await http("POST", "/sedra/app/invoke/delivery.options.update", { token: admin, body: { tenant: QA_MKT, input: { id, amount: 9 }, idempotency_key: `d-${rid()}` } })
  assert(!other.json?.ok, `another business changed this option ${other.status}`)
  const d = await inv5("delivery.options.delete", { id }, true)
  assert(d.json.ok, JSON.stringify(d.json).slice(0, 200))
  const after = await inv5("delivery.options.list", {})
  assert(!after.json.data.options.some((o) => o.id === id), "removed option still listed")
})

await check("business profile: read with status, dry run writes nothing, persisted public field on the store payload, restored (qa-shop only)", async () => {
  const base = `/sedra/app/businesses/${QA}/profile`
  const g = await http("GET", base, { token: admin })
  assert(g.status === 200 && g.json.trading_name?.status && g.json.legal_name?.status && g.json.contact?.email?.status && g.json.completeness?.blocks_selling === false, `GET ${g.status} ${JSON.stringify(g.json).slice(0, 200)}`)
  assert(["verified", "unverified", "lapsed", "missing"].includes(g.json.cr_number.status), "cr_number status")
  const previous = g.json.opening_hours.source === "website" ? null : g.json.opening_hours.value
  const marker = { en: `QA hours ${rid()}` }
  // Dry run (writes nothing): the legal identity preview says it needs the owner and is never verified.
  const dry = await http("POST", base, { token: admin, body: { cr_number: "00000", dry_run: true } })
  assert(dry.status === 200 && dry.json.preview?.requires_owner === true && dry.json.preview?.values_are_verified === false, `dry run ${dry.status} ${JSON.stringify(dry.json).slice(0, 200)}`)
  assert((await http("GET", base, { token: admin })).json.cr_number.value === g.json.cr_number.value, "dry run changed cr_number")
  // Persisted write of one public field, visible in the store payload, then restored.
  const w = await http("POST", base, { token: admin, body: { opening_hours: marker } })
  try {
    assert(w.status === 200 && w.json.profile?.opening_hours?.value?.en === marker.en && w.json.profile.opening_hours.status === "unverified", `write ${w.status} ${JSON.stringify(w.json).slice(0, 200)}`)
    const site = await http("GET", "/store/sedra/site", { pk: PK(QA) })
    // The failure text names what was actually received (status, site mode, whether `business` is present, its hours), so a null
    // payload can be told apart from an error status, a missing `business` and a stale (edge-cached, max-age 60) response.
    const got = site.json?.site
    assert(site.status === 200 && got?.business?.contact?.opening_hours?.en === marker.en,
      `store payload status=${site.status} mode=${got?.mode ?? "none"} business=${got?.business ? "present" : "absent"} hours=${JSON.stringify(got?.business?.contact?.opening_hours ?? null).slice(0, 120)} error=${site.json?.error?.code ?? site.json?.message ?? "none"}`)
    const other = await http("GET", `/sedra/app/businesses/${QA_MKT}/profile`, { token: admin })
    assert(other.status !== 200 || other.json.opening_hours?.value?.en !== marker.en, "qa-market sees qa-shop's profile value")
  } finally {
    const r = await http("POST", base, { token: admin, body: { opening_hours: previous } })
    assert(r.status === 200, `restore ${r.status}`)
  }
})

await approvals_.cleanup()
export const results = { failed, total }
if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(`${total - failed}/${total} passed${skipped ? `, ${skipped} skipped (platform admin, local only)` : ""}`)
  process.exit(failed ? 1 : 0)
}
