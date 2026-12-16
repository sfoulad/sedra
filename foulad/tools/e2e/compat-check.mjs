#!/usr/bin/env node
/**
 * API backward-compatibility check for the endpoints Sedra's own apps and storefronts consume.
 *
 * compat-baseline.json records, per endpoint, every field path and the JSON types seen. This check fails when
 * a recorded field disappears from an object that is present, or when a field's type changes (for example a
 * number becoming a decimal string). New fields are always allowed. Values are never compared.
 *
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... SUPERADMIN_EMAIL=... node compat-check.mjs           (check)
 *   ... node compat-check.mjs --write                                                                    (re-record)
 *
 * Re-recording is a deliberate, reviewed change: a removed or retyped field breaks apps already installed on
 * testers' and customers' devices. Add a new field instead, and announce removals before they happen.
 */
import fs from "node:fs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import { installWriteGuard, isLocalBase, isPermanentQaBusiness } from "./qa-allowlist.mjs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { seededPlatformAdmin } from "./platform-admin-session.mjs"
import { devSecret, signInHint } from "./lib/dev-secret.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BASELINE = path.join(HERE, "compat-baseline.json")
const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures({ defaultFile: path.join(HERE, "../../apps/backend/.seed-secrets.json") }) // see lib/env-fixtures.mjs
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
installWriteGuard({ S, base: BASE }) // refuses any session request naming a real business on a non-local target
const WRITE = process.argv.includes("--write")
// Production has no test platform administrator: developer sessions there see test businesses only. So against
// production the check reads the QA businesses and skips platform-admin endpoints (checked locally, same build).
const PLATFORM = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) || process.env.PLATFORM_ADMIN_TESTS === "1"
// Read-only (GET and read capabilities). It never writes; the baseline was recorded on these stable businesses.
// Real businesses (qa-allowlist.mjs): at most public, unauthenticated storefront GETs, never in a QA session. So a
// non-local target always reads the QA businesses with the session, even with PLATFORM_ADMIN_TESTS=1, and the real
// business is only reached through its public publishable key (GET /store/sedra/*) and the public site resolver.
const LOCAL_TARGET = isLocalBase(BASE)
// Merchant routes never run in the platform context (P0 2026-12-05): the suite reads the QA businesses its operator
// owns, locally as on production.
const T = process.env.COMPAT_TENANT || "qa-shop"
if (!LOCAL_TARGET && !isPermanentQaBusiness(T)) { console.error(`Refusing: COMPAT_TENANT ${T} is not a permanent QA business`); process.exit(2) }
// Publishable keys are public; Midad Store is a real business and is not in test secrets.
const PUBLIC_PK = { "midad-store": "pk_7228499889dc4775b091c98dfcd9703734b05a3dbd98a913745ae95db545c40e" }
// Public storefront reads always use a real business's public key (test businesses are hidden from the public).
// Locally the production key does not exist, so a seeded key is used.
const LOCAL_BASE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
const PK = LOCAL_BASE ? (S.tenants[T]?.publishable_key ?? S.tenants["qa-shop"].publishable_key) : PUBLIC_PK["midad-store"]
const MKT = "qa-market"
// Reservation reads use a QA business with reservations enabled (read only); real businesses may switch modules off.
const BOOKING_T = process.env.COMPAT_BOOKING_TENANT || "qa-shop"

async function http(p, { token, pk, method = "GET", body } = {}) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(BASE + p, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const json = await r.json().catch(() => null)
    if (json?.error?.code === "rate_limited") { await new Promise((res) => setTimeout(res, 10_000)); continue }
    return { status: r.status, json }
  }
  throw new Error(`${p} stayed rate limited`)
}
// The seeded test platform administrator (CI) comes first; developer sign-in is the local fallback.
const sign = (await seededPlatformAdmin(BASE, process.env.SECRETS || path.join(HERE, "../../apps/backend/.seed-secrets.json"), SUPER)) ?? await fetch(BASE + "/sedra/app/auth/dev", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: devSecret(BASE), email: SUPER, device_name: "compat-check" }) }).then((r) => r.json())
if (!sign.access_token) { console.error("sign-in failed", sign?.error?.code ?? "", sign?.error?.message ?? "", signInHint(sign?.error?.code === "unauthenticated" ? 401 : 0, sign)); process.exit(1) }
const tok = sign.access_token

/** Endpoints the Sedra apps, storefronts and integrations read. Keep in step with the apps' dependency lists. */
const APP = (p) => ({ path: `/sedra/app${p}`, auth: "app" })
const STORE = (p) => ({ path: `/store/sedra${p}`, auth: "store" })
const ENDPOINTS = [
  { path: "/sedra/health", auth: "none" },
  APP("/me"), APP("/auth/providers"), APP("/capabilities"), APP("/approvals"), APP("/notifications"), APP("/marketplaces"),
  APP("/modules"), APP("/themes"), APP("/payment-providers"),
  APP("/admin/health"), APP("/admin/overview?days=7"), APP("/admin/tenants"), APP("/admin/applications"), APP("/admin/audit?limit=5"),
  APP("/admin/api-clients"), APP("/admin/analytics"), APP("/admin/finance"), APP("/admin/users?limit=5"), APP("/admin/devices?limit=5"),
  APP("/admin/mcp?days=7"), APP("/admin/domains"), APP("/admin/notifications"), APP("/admin/plans"), APP("/admin/billing"),
  APP(`/admin/tenants/${T}`),
  APP(`/businesses/${T}/modules`), APP(`/businesses/${T}/entitlements`), APP(`/businesses/${T}/experience`), APP(`/businesses/${T}/sales-channels`),
  APP(`/businesses/${T}/website`), APP(`/businesses/${T}/domains`), APP(`/businesses/${T}/payments/accounts`), APP(`/businesses/${T}/payments/summary`),
  APP(`/businesses/${T}/billing`), APP(`/businesses/${T}/marketplace/participations`),
  APP(`/businesses/${T}/website/versions`), APP(`/businesses/${T}/marketplace/listings`),
  APP("/admin/approvals"), { path: "/sedra/app/admin/users/{self}", auth: "app" }, { path: `/sedra/app/businesses/${MKT}/marketplace/operator/participants`, auth: "app", key: "/sedra/app/businesses/{marketplace}/marketplace/operator/participants" },
  // Build 4 (Sedra app) and Sedra Core architecture, customers, profile and finance endpoints.
  APP("/admin/entitlements/catalog"), APP("/admin/billing/invoices?status=open&limit=100"), APP("/admin/marketplace/participations"),
  APP("/admin/customers"), APP(`/admin/tenants/${T}/customers`), APP(`/businesses/${T}/customers`),
  APP("/me/profile"), APP("/me/identities"), APP("/me/sessions"), APP("/me/data-export"),
  { path: "/sedra/app/admin/customers/{customer}", auth: "app" }, { path: "/sedra/app/businesses/{customer_business}/customers/{customer}", auth: "app", key: "/sedra/app/businesses/{tenant}/customers/{customer}" },
  APP("/admin/finance/filters"), APP("/admin/finance/sales"), APP("/admin/finance/transactions"), APP("/admin/finance/subscriptions"),
  APP("/admin/finance/commissions"), APP("/admin/finance/overview"), APP(`/admin/analytics?tenant=${T}&interval=week`),
  APP(`/businesses/${T}/reports/sales`), APP(`/businesses/${T}/reports/transactions`), APP(`/businesses/${T}/reports/marketplace`),
  // Build 5 (merchant experience) and the free website address.
  APP(`/businesses/${T}/website/address`), APP(`/businesses/${T}/dashboard`), APP(`/businesses/${T}/api-clients`), APP("/website-address?address=admin"),
  { path: "/sedra/sites/resolve?address=midadstore", auth: "none" },
  STORE("/tenant"), STORE("/categories"), STORE("/site"), STORE("/payment-providers"), { ...STORE("/booking/services"), pk: "booking" }, { ...STORE("/booking/locations"), pk: "booking" },
  // Read-only capabilities the Sedra app calls through /sedra/app/invoke (tenant: business handle, or none).
  ...[
    ["tenants.list", null], ["tenant.config.get", T], ["team.members.list", T], ["storefront.content.get", T],
    ["reports.sales_summary", T], ["reports.compare_businesses", null], ["reports.inventory", T], ["reports.sales_by_channel", T],
    ["catalog.products.search", T], ["customers.list", T], ["marketplace.vendors.list", MKT], ["marketplace.payouts.summary", MKT],
    ["devices.list", "qa-shop"], ["jobs.status", null], ["bookings.services.list", BOOKING_T], ["bookings.report", BOOKING_T], ["bookings.list", BOOKING_T],
    ["orders.list", T], ["website.get", T],
  ].map(([cap, tenant]) => ({ path: `/sedra/app/invoke/${cap}`, auth: "app", method: "POST", body: { tenant, input: {} }, key: `invoke:${cap}` })),
]

/**
 * Merchant-authored content (website draft/published config, storefront content and theme) is free-form data
 * whose keys come and go with what the merchant writes: its inner keys are never treated as required fields.
 * The container itself (an object) stays protected.
 */
const MERCHANT_CONTENT = /^\$\.(website\.(draft|published)|tenant\.(content|theme)|data\.(content|theme|draft|published|config)|site\.config)\./
const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v)
/** path -> { types:Set, required:boolean }. Array elements use "[]"; keys of array elements are never required. */
function shape(v, p = "$", out = new Map(), inArray = false) {
  const e = out.get(p) ?? { types: new Set(), required: !inArray }
  e.types.add(typeOf(v))
  out.set(p, e)
  if (Array.isArray(v)) for (const x of v.slice(0, 20)) shape(x, `${p}[]`, out, true)
  else if (v && typeof v === "object") {
    // Maps keyed by data (ids, currencies, dates) are recorded as "{}" so new keys are not schema changes.
    const keys = Object.keys(v)
    const dynamic = keys.length > 0 && (/\.by_[a-z_]+$/.test(p) || keys.every((k) => /^(\d|[a-z]{3}$|[a-z]+_[0-9A-Z]{10,}|[a-z]+\.[a-z])/.test(k)))
    for (const k of keys) shape(v[k], dynamic ? `${p}{}` : `${p}.${k}`, out, inArray || dynamic)
  }
  return out
}
const ser = (m) => Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, { types: [...v.types].sort(), required: v.required }]))

const current = {}
// Platform-admin endpoints (and the customer detail that is found through them) are local-only.
const adminOnly = (ep) => /\/sedra\/app\/admin\//.test(ep.path) || ep.path.includes("{customer}") || ep.key === "invoke:jobs.status"
// Fields only platform admins receive (checked locally).
const ADMIN_FIELDS = new Set(["/sedra/app/me $.pending_applications"])
const skippedKeys = new Set()
const selfId = (await http("/sedra/app/me", { token: tok })).json?.user?.id
// A customer related to the compat business (read-only detail endpoints).
// The production directory hides QA customers (e.g. customers of test businesses only); the detail endpoints do not, so
// the record used for their shape is found with include_test=1 (a real customer first, else a QA one).
const listed = (await http("/sedra/app/admin/customers?limit=50&include_test=1", { token: tok })).json?.customers ?? []
const customerId = (listed.find((c) => c.businesses_count > 0 && !c.is_test_identity) ?? listed.find((c) => c.businesses_count > 0))?.id ?? "cus_none"
const customerBusiness = (await http(`/sedra/app/admin/customers/${customerId}`, { token: tok })).json?.businesses?.[0]?.handle ?? T
for (const ep of ENDPOINTS) {
  if (!PLATFORM && adminOnly(ep)) { skippedKeys.add(ep.key ?? ep.path.replace(new RegExp(T, "g"), "{tenant}")); continue }
  const path = ep.path.replace("{self}", selfId).replace("{customer_business}", customerBusiness).replace("{customer}", customerId)
  const r = await http(path, { ...(ep.auth === "app" ? { token: tok } : ep.auth === "store" ? { pk: ep.pk === "booking" ? S.tenants[BOOKING_T].publishable_key : PK } : {}), method: ep.method, body: ep.body })
  current[ep.key ?? ep.path.replace(new RegExp(T, "g"), "{tenant}")] = { status: r.status, shape: r.status === 200 ? ser(shape(r.json)) : null }
}

if (WRITE && !PLATFORM) { console.error("Record the baseline against a local server (platform-admin endpoints are not readable on production)."); process.exit(2) }
if (WRITE) {
  const old = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, "utf8")).endpoints : {}
  // Merge: keep every recorded path (types are widened, never narrowed) so data-dependent fields stay protected.
  const merged = {}
  for (const [k, v] of Object.entries(current)) {
    const prev = old[k]?.shape ?? {}
    const next = { ...prev }
    for (const [p, s] of Object.entries(v.shape ?? {})) {
      const types = new Set([...(prev[p]?.types ?? []), ...s.types])
      next[p] = { types: [...types].sort(), required: (prev[p]?.required ?? true) && s.required }
    }
    merged[k] = { status: v.status, shape: next }
  }
  fs.writeFileSync(BASELINE, JSON.stringify({ note: "Recorded response shapes. Only widen; see compat-check.mjs.", endpoints: merged }, null, 1) + "\n")
  console.log(`Recorded ${Object.keys(merged).length} endpoints into compat-baseline.json`)
  process.exit(0)
}

const base = JSON.parse(fs.readFileSync(BASELINE, "utf8")).endpoints
let failures = 0, warnings = 0
const fail = (m) => { failures++; console.log(`  FAIL ${m}`) }
for (const [ep, b] of Object.entries(base)) {
  const c = current[ep]
  if (!c && skippedKeys.has(ep)) continue
  if (!c) { fail(`${ep}: endpoint no longer checked (removing a consumed endpoint is a breaking change)`); continue }
  if (b.status === 200 && c.status !== 200) { fail(`${ep}: status ${c.status}, was 200`); continue }
  if (!c.shape) continue
  for (const [p, s] of Object.entries(b.shape)) {
    const now = c.shape[p]
    const parent = p.replace(/(\.[^.[{]+|\[\]|\{\})$/, "")
    if (!now) {
      if (MERCHANT_CONTENT.test(p)) continue
      if (!PLATFORM && ADMIN_FIELDS.has(`${ep} ${p}`)) continue
      // Only a break when the containing object is present now and the field was always present before.
      if (s.required && c.shape[parent]?.types.includes("object") && !p.endsWith("[]") && !p.endsWith("{}")) fail(`${ep}: field ${p} was removed`)
      continue
    }
    const known = s.types.filter((t) => t !== "null")
    for (const t of now.types) {
      if (t === "null" || known.length === 0 || known.includes(t)) continue
      fail(`${ep}: ${p} changed type ${known.join("|")} -> ${t}`)
    }
    if (now.types.includes("null") && !s.types.includes("null") && known.length) { warnings++; console.log(`  warn ${ep}: ${p} is null here (was never null when recorded)`) }
  }
}
const n = Object.keys(base).length
console.log(`\n${failures ? `${failures} breaking change(s)` : "no breaking changes"} across ${n} endpoints${warnings ? `, ${warnings} warning(s)` : ""}`)
console.log(`${failures ? 0 : n - skippedKeys.size}/${n - skippedKeys.size} passed${skippedKeys.size ? `, ${skippedKeys.size} skipped (platform admin, local only)` : ""}`)
process.exit(failures ? 1 : 0)
