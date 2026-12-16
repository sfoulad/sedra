#!/usr/bin/env node
/**
 * Sedra payments acceptance: merchant gateway accounts (encrypted, write-only credentials, sandbox only),
 * merchant payment ledger, platform billing (sandbox invoices, platform ledger) and ledger separation.
 * Runs on the permanent QA business qa-shop, restores its plan and billing status afterwards and removes the members it
 * invited (noqat, used before, is a real business: owner decision 2026-11-30).
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... SUPERADMIN_EMAIL=... node payments-acceptance.mjs
 */
import fs from "node:fs"
import { guardSecrets } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import crypto from "node:crypto"
import { seededPlatformAdmin } from "./platform-admin-session.mjs"
import { approvalCleanup } from "./lib/approval-cleanup.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures() // QA_* environment variables in production acceptance, else the SECRETS file (lib/env-fixtures.mjs)
{
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
  if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") {
    console.error(`Refusing to run write tests against ${BASE}. Set ALLOW_DEMO_MUTATIONS=1 to confirm this is the development environment with demo data only.`)
    process.exit(2)
  }
  guardSecrets(S, { local })
}
const DEV = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const T = "qa-shop"
const PK = S.tenants[T].publishable_key
let failed = 0
let total = 0
const rid = () => crypto.randomBytes(6).toString("hex")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function http(method, path, { token, pk, body } = {}) {
  for (let i = 0; i < 6; i++) {
    const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}) }, body: body ? JSON.stringify(body) : undefined })
    let json = null
    try { json = await res.json() } catch {}
    if (json?.error?.code === "rate_limited") { await sleep(10_000); continue }
    return { status: res.status, json }
  }
  throw new Error(`${path} stayed rate limited`)
}
async function signIn(email) {
  // The seeded test platform administrator (CI) comes first; developer sign-in is the local fallback.
  if (email === SUPER) { const seeded = await seededPlatformAdmin(BASE, process.env.SECRETS || "../../apps/backend/.seed-secrets.json", SUPER); if (seeded) return seeded.access_token }
  const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: DEV, email, device_name: "payments-acceptance" } })
  if (!r.json?.access_token) throw new Error(`sign-in failed ${JSON.stringify(r.json)}`)
  return r.json.access_token
}
async function check(name, fn) {
  total++
  try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) }
}

// Production has no test platform administrator (developer sessions there are confined to test businesses),
// so platform-admin checks run against local/CI servers only. The same build is verified there.
const PLATFORM = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) || process.env.PLATFORM_ADMIN_TESTS === "1"
let skipped = 0
const adminCheck = (name, fn) => (PLATFORM ? check(name, fn) : (skipped++, console.log(`  skip ${name} (platform admin, local only)`), Promise.resolve()))
const assert = (c, m) => { if (!c) throw new Error(m) }
const MONEY = /^-?\d+\.\d{3}$/
const FROM = new Date(Date.now() - 360 * 864e5).toISOString()
const ctx = {}
const A = (p = "") => `/sedra/app/businesses/${T}/payments/accounts${p}`
const SECRET = `sk_test_${rid()}${rid()}`
const SECRET2 = `sk_test_${rid()}${rid()}`

console.log(`Sedra payments acceptance against ${BASE}`)
ctx.sa = await signIn(SUPER)
const approvals_ = approvalCleanup({ base: BASE, token: ctx.sa, suite: "payments-acceptance" })
await approvals_.snapshot()
async function member(role) {
  const tok = await signIn(`pay-${role}-${rid()}@example.com`)
  const uid = (await http("GET", "/sedra/app/me", { token: tok })).json.user.id
  if (PLATFORM) {
    const r = await http("POST", `/sedra/app/admin/users/${uid}/memberships`, { token: ctx.sa, body: { tenant: T, role } })
    if (r.status !== 200) throw new Error(`membership ${role}: ${JSON.stringify(r.json)}`)
    return { tok, uid }
  }
  // Production: the QA owner invites the account; signing in again admits it (verified email).
  const email = (await http("GET", "/sedra/app/me", { token: tok })).json.user.email
  const inv = await http("POST", "/sedra/app/invoke/team.invitations.create", { token: ctx.sa, body: { tenant: T, input: { role, email }, idempotency_key: `pay-${rid()}` } })
  if (inv.status !== 200) throw new Error(`invite ${role}: ${JSON.stringify(inv.json)}`)
  return { tok: await signIn(email), uid }
}
// Everything below runs in try/finally: the members this run invites, and the QA business's plan, are always restored.
try {
ctx.manager = await member("manager")
ctx.viewer = await member("viewer")

// Clean slate: remove leftover QA accounts from earlier runs.
for (const a of (await http("GET", A(), { token: ctx.sa })).json?.accounts ?? []) {
  if (a.provider === "tap" && a.mode === "sandbox") await http("POST", A(`/${a.id}/remove`), { token: ctx.sa })
}

await check("catalog: sandbox available; Tap, BENEFIT, CrediMax planned; no split payments; no internal fields", async () => {
  const r = (await http("GET", "/sedra/app/payment-providers", { token: ctx.viewer.tok })).json
  const by = Object.fromEntries(r.providers.map((p) => [p.id, p]))
  assert(by.sedra_sandbox?.integration === "available" && !by.sedra_sandbox.needs_account, "sandbox")
  for (const id of ["tap", "benefit", "credimax"]) assert(by[id]?.integration === "planned" && by[id].needs_account && by[id].fields.some((f) => f.secret), id)
  assert(r.providers.every((p) => p.supports.split_payments === false), "split payments must not be assumed")
  const s = JSON.stringify(r)
  assert(!s.includes("medusa_provider_id") && !s.includes("sandbox_pattern"), "internal fields leaked")
})

await check("owner connects a Tap sandbox account; secret values are never returned", async () => {
  const r = await http("POST", A(), { token: ctx.sa, body: { provider: "tap", mode: "sandbox", display_name: "Tap test", config: { secret_key: SECRET, publishable_key: `pk_test_${rid()}${rid()}` } } })
  assert(r.status === 200, JSON.stringify(r.json))
  const a = r.json.account
  ctx.acc = a.id
  assert(a.status === "configured" && a.integration === "planned" && a.mode === "sandbox", JSON.stringify(a))
  assert(a.secrets.secret_key?.set === true && /^[0-9a-f]{8}$/.test(a.secrets.secret_key.fingerprint), "secret metadata")
  assert(!JSON.stringify(r.json).includes(SECRET) && !("secret_box" in a) && !("secret_key" in a.config), "secret leaked in response")
  ctx.fp = a.secrets.secret_key.fingerprint
})

await check("live mode is refused (live processing not authorized)", async () => {
  const r = await http("POST", A(), { token: ctx.sa, body: { provider: "benefit", mode: "live", config: {} } })
  // QA Shop is a test business: it is refused as sandbox-only (S4) before the general live gate applies.
  assert(r.status === 403 && ["test_business_sandbox_only", "live_payments_not_authorized"].includes(r.json.error.details?.reason), JSON.stringify(r.json))
})

await check("live credentials in a sandbox account, unknown fields and duplicates are refused", async () => {
  const live = await http("POST", A(), { token: ctx.sa, body: { provider: "credimax", mode: "sandbox", config: { merchant_id: "TEST123", api_password: "x".repeat(20), bogus: "1" } } })
  assert(live.status === 400 && live.json.error.details?.fields?.includes("bogus"), JSON.stringify(live.json))
  const dup = await http("POST", A(), { token: ctx.sa, body: { provider: "tap", mode: "sandbox", config: { secret_key: SECRET } } })
  assert(dup.status === 409, `duplicate ${dup.status}`)
  const lk = await http("POST", A(`/${ctx.acc}`), { token: ctx.sa, body: { config: { secret_key: `sk_live_${rid()}${rid()}` } } })
  assert(lk.status === 400 && lk.json.error.details?.reason === "live_credential_in_sandbox", JSON.stringify(lk.json))
})

await check("roles: managers read (no values), managers cannot connect, viewers cannot read", async () => {
  const l = await http("GET", A(), { token: ctx.manager.tok })
  assert(l.status === 200 && l.json.accounts.some((a) => a.id === ctx.acc) && !JSON.stringify(l.json).includes(SECRET), JSON.stringify(l.json).slice(0, 200))
  const c = await http("POST", A(), { token: ctx.manager.tok, body: { provider: "benefit", mode: "sandbox", config: {} } })
  assert(c.status === 403, `manager create ${c.status}`)
  assert((await http("GET", A(), { token: ctx.viewer.tok })).status === 403, "viewer read")
  assert((await http("POST", A(`/${ctx.acc}/remove`), { token: ctx.manager.tok })).status === 403, "manager remove")
})

await check("verify checks with the provider (made-up keys fail, pending verification shown); enable is refused", async () => {
  const v = await http("POST", A(`/${ctx.acc}/verify`), { token: ctx.sa })
  assert(v.status === 200 && v.json.verified === false && v.json.reason === "provider_rejected" && v.json.account.implementation === "implemented_pending_verification" && v.json.account.pending_requirements.length > 0, JSON.stringify(v.json).slice(0, 300))
  assert(!JSON.stringify(v.json).includes(SECRET), "verify echoed a secret")
  const e = await http("POST", A(`/${ctx.acc}/enable`), { token: ctx.sa })
  assert(e.status === 409 && e.json.error.details?.reason === "not_verified", JSON.stringify(e.json))
})

await check("rotating a secret changes its fingerprint; history has no values", async () => {
  const r = await http("POST", A(`/${ctx.acc}`), { token: ctx.sa, body: { config: { secret_key: SECRET2 } } })
  assert(r.status === 200 && r.json.account.secrets.secret_key.fingerprint !== ctx.fp && r.json.account.secrets.publishable_key === undefined, JSON.stringify(r.json))
  const ev = (await http("GET", A(`/${ctx.acc}/events`), { token: ctx.sa })).json
  const kinds = ev.events.map((x) => x.kind)
  assert(kinds.includes("created") && kinds.includes("credentials_changed") && kinds.includes("verify_failed"), kinds.join(","))
  const s = JSON.stringify(ev)
  assert(!s.includes(SECRET) && !s.includes(SECRET2), "history leaked a secret")
})

await check("MCP tool payments.accounts.list returns no config or credentials", async () => {
  const r = await http("POST", "/sedra/app/invoke/payments.accounts.list", { token: ctx.manager.tok, body: { tenant: T, input: {} } })
  assert(r.status === 200, JSON.stringify(r.json))
  const s = JSON.stringify(r.json)
  assert(s.includes(ctx.acc) && !s.includes(SECRET2) && !s.includes("publishable_key\":\"pk_"), s.slice(0, 200))
})

await check("storefront lists only providers this business offers", async () => {
  const r = await http("GET", "/store/sedra/payment-providers", { pk: PK })
  assert(r.status === 200 && r.json.payment_providers.map((p) => p.id).join() === "pp_sedra_sandbox", JSON.stringify(r.json))
})

await check("remove erases credentials and hides the account", async () => {
  const r = await http("POST", A(`/${ctx.acc}/remove`), { token: ctx.sa })
  assert(r.status === 200 && r.json.removed === true, JSON.stringify(r.json))
  const l = (await http("GET", A(), { token: ctx.sa })).json
  assert(!l.accounts.some((a) => a.id === ctx.acc), "still listed")
  assert((await http("POST", A(`/${ctx.acc}/verify`), { token: ctx.sa })).status === 404, "removed account still usable")
})

await check("merchant payment ledger: decimal amounts, merchant money (not Sedra revenue)", async () => {
  for (const h of [T, "qa-market"]) {
    const s = await http("GET", `/sedra/app/businesses/${h}/payments/summary?from=${FROM}`, { token: ctx.sa })
    assert(s.status === 200 && /not Sedra revenue/i.test(s.json.description), JSON.stringify(s.json).slice(0, 200))
    for (const r of s.json.by_currency_and_provider) assert([r.authorized, r.captured, r.refunded, r.net].every((v) => MONEY.test(v)), JSON.stringify(r))
    const t = await http("GET", `/sedra/app/businesses/${h}/payments/transactions?from=${FROM}&limit=3`, { token: ctx.sa })
    assert(t.status === 200 && Array.isArray(t.json.items) && t.json.items.every((i) => MONEY.test(i.amount) && ["order", "booking"].includes(i.source)), JSON.stringify(t.json).slice(0, 200))
  }
  assert((await http("GET", `/sedra/app/businesses/${T}/payments/summary`, { token: ctx.viewer.tok })).status === 403, "viewer")
})

// ---- Platform billing (sandbox) ----
const before = (await http("GET", "/sedra/app/admin/billing", { token: ctx.sa })).json?.accounts?.find((a) => a.handle === T)
ctx.restore = { plan_code: before?.plan_code, status: before?.status, cycle: before?.cycle }
await adminCheck("a complimentary business cannot be invoiced", async () => {
  await http("POST", `/sedra/app/admin/billing/accounts/${T}`, { token: ctx.sa, body: { status: "complimentary" } })
  const r = await http("POST", "/sedra/app/admin/billing/invoices", { token: ctx.sa, body: { tenant_id: T, period: "2040-01" } })
  assert(r.status === 409 && r.json.error.details?.reason === "complimentary", JSON.stringify(r.json))
})

await adminCheck("billing: priced plan, idempotent draft invoice, issue, sandbox payment, platform ledger", async () => {
  const plans = (await http("GET", "/sedra/app/admin/plans", { token: ctx.sa })).json.plans
  const dev = plans.find((p) => p.code === "development")
  if (!plans.some((p) => p.code === "qa-priced" && p.status === "active")) {
    const c = await http("POST", "/sedra/app/admin/plans", { token: ctx.sa, body: { code: "qa-priced", name: "QA priced (test only)", description: "Test plan for automated billing checks.", entitlements: dev.entitlements, prices: { bhd: { monthly: "12.500", yearly: "125.000" } } } })
    assert(c.status === 200, JSON.stringify(c.json))
  }
  const u = await http("POST", `/sedra/app/admin/billing/accounts/${T}`, { token: ctx.sa, body: { plan_code: "qa-priced", status: "trialing", cycle: "monthly" } })
  assert(u.status === 200, JSON.stringify(u.json))
  let inv
  for (let i = 0; i < 10 && !inv; i++) {
    const period = `${2040 + Math.floor(Math.random() * 59)}-${String(1 + Math.floor(Math.random() * 12)).padStart(2, "0")}`
    const r = await http("POST", "/sedra/app/admin/billing/invoices", { token: ctx.sa, body: { tenant_id: T, period } })
    assert(r.status === 200, JSON.stringify(r.json))
    if (!r.json.replayed) inv = r.json.invoice
  }
  assert(inv && inv.status === "draft" && inv.total === "12.500" && inv.mode === "sandbox" && inv.number.startsWith("SDR-T"), JSON.stringify(inv))
  const again = await http("POST", "/sedra/app/admin/billing/invoices", { token: ctx.sa, body: { tenant_id: T, period: inv.period } })
  assert(again.json.replayed === true && again.json.invoice.id === inv.id, "not idempotent")
  const hidden = (await http("GET", `/sedra/app/businesses/${T}/billing`, { token: ctx.manager.tok })).json
  assert(!hidden.invoices.some((x) => x.id === inv.id), "drafts must not be visible to the business")
  const issued = await http("POST", `/sedra/app/admin/billing/invoices/${inv.id}/issue`, { token: ctx.sa, body: {} })
  assert(issued.json.invoice.status === "open" && issued.json.invoice.due_at, JSON.stringify(issued.json))
  const bank = await http("POST", `/sedra/app/admin/billing/invoices/${inv.id}/mark-paid`, { token: ctx.sa, body: { method: "bank_transfer" } })
  assert(bank.status === 409 && bank.json.error.details?.reason === "sandbox_only", JSON.stringify(bank.json))
  const f0 = (await http("GET", `/sedra/app/admin/finance?from=${FROM}`, { token: ctx.sa })).json.sedra_platform_revenue
  const paid = await http("POST", `/sedra/app/admin/billing/invoices/${inv.id}/mark-paid`, { token: ctx.sa, body: { method: "sandbox", reference: `qa-${rid()}` } })
  assert(paid.json.invoice.status === "paid", JSON.stringify(paid.json))
  const f1 = (await http("GET", `/sedra/app/admin/finance?from=${FROM}`, { token: ctx.sa })).json.sedra_platform_revenue
  const sum = (rows) => Number(rows.find((r) => r.currency_code === "bhd")?.amount ?? 0)
  assert(Math.abs(sum(f1.sandbox_test) - sum(f0.sandbox_test) - 12.5) < 1e-9, `sandbox ledger ${JSON.stringify(f0.sandbox_test)} -> ${JSON.stringify(f1.sandbox_test)}`)
  assert(JSON.stringify(f1.by_currency) === JSON.stringify(f0.by_currency), "sandbox payment must not count as Sedra revenue")
  const v = await http("POST", `/sedra/app/admin/billing/invoices/${inv.id}/void`, { token: ctx.sa })
  assert(v.status === 409, "paid invoices cannot be voided")
  ctx.inv = inv.id
})

await adminCheck("business sees its Sedra subscription and issued invoices (managers; not viewers or other businesses)", async () => {
  const b = await http("GET", `/sedra/app/businesses/${T}/billing`, { token: ctx.manager.tok })
  assert(b.status === 200 && b.json.plan?.code === "qa-priced" && b.json.plan.price === "12.500" && b.json.account.status === "active" && b.json.account.mode === "sandbox", JSON.stringify(b.json).slice(0, 300))
  assert(b.json.invoices.some((x) => x.id === ctx.inv && x.status === "paid"), "invoice not listed")
  assert((await http("GET", `/sedra/app/businesses/${T}/billing/invoices/${ctx.inv}`, { token: ctx.manager.tok })).json.invoice?.id === ctx.inv, "invoice detail")
  assert((await http("GET", `/sedra/app/businesses/${T}/billing`, { token: ctx.viewer.tok })).status === 403, "viewer")
  assert((await http("GET", `/sedra/app/businesses/qa-market/billing/invoices/${ctx.inv}`, { token: ctx.sa })).status === 404, "cross-business invoice")
  assert((await http("GET", "/sedra/app/admin/billing", { token: ctx.manager.tok })).status === 403, "admin billing is platform-only")
})

await adminCheck("draft invoice can be voided and the period invoiced again", async () => {
  const period = `${2040 + Math.floor(Math.random() * 59)}-${String(1 + Math.floor(Math.random() * 12)).padStart(2, "0")}`
  const a = (await http("POST", "/sedra/app/admin/billing/invoices", { token: ctx.sa, body: { tenant_id: T, period } })).json
  if (a.replayed) return
  const v = await http("POST", `/sedra/app/admin/billing/invoices/${a.invoice.id}/void`, { token: ctx.sa })
  assert(v.json.invoice.status === "void", JSON.stringify(v.json))
  const b = (await http("POST", "/sedra/app/admin/billing/invoices", { token: ctx.sa, body: { tenant_id: T, period } })).json
  assert(!b.replayed && b.invoice.id !== a.invoice.id, JSON.stringify(b))
  await http("POST", `/sedra/app/admin/billing/invoices/${b.invoice.id}/void`, { token: ctx.sa })
})

await check("agent tools: billing.get and payments.summary", async () => {
  const b = await http("POST", "/sedra/app/invoke/billing.get", { token: ctx.manager.tok, body: { tenant: T, input: {} } })
  // The qa-priced plan is assigned by the platform-admin billing check, which runs only locally (or with PLATFORM_ADMIN_TESTS=1).
  assert(b.status === 200 && b.json.capability === "billing.get" && (!PLATFORM || JSON.stringify(b.json).includes("qa-priced")), JSON.stringify(b.json).slice(0, 200))
  const s = await http("POST", "/sedra/app/invoke/payments.summary", { token: ctx.manager.tok, body: { tenant: T, input: {} } })
  assert(s.status === 200, JSON.stringify(s.json).slice(0, 200))
})

} finally {
  // Restore the QA business (only once its billing state was read).
  if (ctx.restore) await http("POST", `/sedra/app/admin/billing/accounts/${T}`, { token: ctx.sa, body: { ...(ctx.restore.plan_code && ctx.restore.plan_code !== "none" ? { plan_code: ctx.restore.plan_code } : { plan_code: "development" }), status: ctx.restore.status ?? "complimentary", cycle: ctx.restore.cycle ?? "monthly" } }).catch(() => null)
  // Remove the members this run added (production: through the owner's team capability), so runs never accumulate them.
  const added = [ctx.manager, ctx.viewer].filter(Boolean)
  if (PLATFORM) for (const m of added) await http("POST", `/sedra/app/admin/users/${m.uid}/memberships`, { token: ctx.sa, body: { tenant: T, remove: true } }).catch(() => null)
  else if (added.length) {
    const list = (await http("POST", "/sedra/app/invoke/team.members.list", { token: ctx.sa, body: { tenant: T, input: {} } }).catch(() => null))?.json?.data ?? []
    for (const m of added) {
      const row = list.find?.((x) => x.user_id === m.uid)
      if (row) await http("POST", "/sedra/app/invoke/team.members.remove", { token: ctx.sa, body: { tenant: T, input: { member_id: row.member_id }, idempotency_key: `pay-rm-${rid()}` } }).catch(() => null)
    }
  }
}

console.log(`\n${total - failed}/${total} passed${skipped ? `, ${skipped} skipped (platform admin, local only)` : ""}`)
await approvals_.cleanup()
process.exit(failed ? 1 : 0)
