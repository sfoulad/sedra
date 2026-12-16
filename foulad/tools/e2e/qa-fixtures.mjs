#!/usr/bin/env node
/**
 * Creates the "qa-shop" and "qa-market" test fixtures through the admin API (for environments where the seed script cannot
 * run, such as production) and records its keys in the secrets file used by the suites. Idempotent: existing
 * parts are reused; credentials are issued only when missing from the secrets file. Never writes to real
 * businesses (Foulad Store, Midad Store, the Sedra Marketplace, noqat, arab-backup): every business it writes to is a
 * permanent QA business (qa-allowlist.mjs; the write guard refuses anything else). Flags only the QA fixtures it creates
 * (qa-shop, qa-market). qa-sedra-app-1 belongs to Sedra-App: this script never writes to it.
 *
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... SUPERADMIN_EMAIL=... node qa-fixtures.mjs
 */
import fs from "node:fs"
import { FORMER_SUITE_BUSINESSES, QA_FIXTURE_BUSINESSES, assertWritable, installWriteGuard, isRealBusiness } from "./qa-allowlist.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
// Writes (creates QA businesses, issues keys): a non-local target needs ALLOW_DEMO_MUTATIONS=1.
if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write QA fixtures to ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
const FILE = process.env.SECRETS || new URL("../../apps/backend/.seed-secrets.json", import.meta.url).pathname
const S = JSON.parse(fs.readFileSync(FILE, "utf8"))
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
installWriteGuard({ S, base: BASE }) // writes reach the permanent QA businesses only
const H = "qa-shop"
const save = () => fs.writeFileSync(FILE, JSON.stringify(S, null, 2) + "\n", { mode: 0o600 })

async function http(method, path, { token, body } = {}) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const json = await r.json().catch(() => null)
    if (json?.error?.code === "rate_limited") { await new Promise((res) => setTimeout(res, 10_000)); continue }
    return { status: r.status, json }
  }
  throw new Error(`${path} rate limited`)
}
const must = (r, what) => { if (r.status !== 200) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`); return r.json }
const tok = must(await http("POST", "/sedra/app/auth/dev", { body: { secret: process.env.DEV_AUTH_SECRET, email: SUPER, device_name: "qa-fixtures" } }), "sign-in").access_token
const inv = (cap, input, key) => http("POST", `/sedra/app/invoke/${cap}`, { token: tok, body: { tenant: H, input, ...(key ? { idempotency_key: key } : {}) } })

// 1. Business
const list = must(await http("GET", `/sedra/app/admin/tenants?q=${H}&test=all`, { token: tok }), "tenants")
let t = (list.tenants ?? list.data ?? []).find((x) => x.handle === H)
if (!t) {
  const r = must(await http("POST", "/sedra/app/admin/tenants", { token: tok, body: { handle: H, name: "QA Shop (automated tests)", mode: "single", default_locale: "en" } }), "create tenant")
  t = r.tenant
  S.tenants = { ...(S.tenants ?? {}), [H]: { tenant_id: t.id, publishable_key: r.publishable_key, region_id: S.tenants?.["midad-store"]?.region_id ?? null } }
  save()
  console.log("created qa-shop")
}
if (!S.tenants?.[H]?.publishable_key) throw new Error("qa-shop exists but its publishable key is not in the secrets file; add it manually")

// 2. Catalog (same items as the seed's fixture)
const CATS = [["power", "Power & Charging", "الطاقة والشحن"], ["audio", "Audio", "الصوتيات"], ["home", "Smart Home", "المنزل الذكي"]]
const PRODUCTS = [
  ["gan-charger-65w", "GaN Charger 65W", "power", 12.5, 40], ["power-bank-20k", "Power Bank 20,000 mAh", "power", 15.75, 25],
  ["usb-c-cable-2m", "USB-C Cable 2 m", "power", 3.25, 120], ["wireless-earbuds", "Wireless Earbuds", "audio", 22.0, 3],
  ["smart-plug", "Smart Plug (UK)", "home", 6.5, 60], ["mini-speaker", "Mini Bluetooth Speaker", "audio", 9.95, 15],
]
const existingCats = must(await inv("catalog.categories.list", {}), "categories").data
const catIds = {}
for (const [key, name, name_ar] of CATS) {
  const found = (existingCats.categories ?? existingCats).find?.((c) => c.name === name)
  catIds[key] = found?.id ?? must(await inv("catalog.categories.create", { name, name_ar, handle: `${H}-${key}` }, `qa-fixture:cat:${key}`), `category ${key}`).data.id
}
const have = new Set((must(await inv("catalog.products.search", { limit: 100 }), "search").data.products ?? []).map((p) => p.handle))
for (const [h, title, cat, price, stock] of PRODUCTS) {
  if (have.has(`${H}-${h}`)) continue
  must(await inv("catalog.products.create", { title, handle: `${H}-${h}`, status: "published", category_ids: [catIds[cat]], description: "Test fixture product.", variants: [{ title: "Default", sku: `QA--${h.toUpperCase()}`, price, initial_stock: stock }] }, `qa-fixture:product:${h}`), `product ${h}`)
}

// 3. Simulated vending machine
if (!S.devices?.["QATM-001"]) {
  const r = must(await http("POST", "/sedra/app/admin/devices", { token: tok, body: { tenant: H, code: "QATM-001", name: "QA vending machine (test)", city: "Manama" } }), "device")
  S.devices = { ...(S.devices ?? {}), "QATM-001": r.token }
  save()
}

// 3b. Brand, promotion and machine stock the platform suite relies on.
must(await inv("storefront.content.update", { theme_tokens: { primary: "#0B1F3A", accent: "#C9A227", background: "#F6F7F9", surface: "#FFFFFF", text: "#0E1726", muted: "#5B6676" } }, `qa-fixture:theme:${Date.now()}`), "theme")
const promo = await inv("promotions.create", { code: "WELCOME10", type: "percentage", value: 10, activate: true }, "qa-fixture:promo:WELCOME10")
// The promotion may already exist (for example from seed:demo); promotions.create reports that as
// invalid_input "already exists" rather than conflict, so accept both.
const promoExists = promo.json?.error?.code === "conflict" || (promo.status === 400 && /^Promotion with code: \S*WELCOME10, already exists\.?$/.test(promo.json?.error?.message ?? ""))
if (promo.status !== 200 && !promoExists) must(promo, "promotion")
{
  const prods = must(await inv("catalog.products.search", { limit: 100 }), "search").data.products ?? []
  const counts = []
  for (const h of ["gan-charger-65w", "usb-c-cable-2m", "smart-plug"]) {
    const p = prods.find((x) => x.handle === `${H}-${h}`)
    const full = p && must(await inv("catalog.products.get", { id: p.id }), "product").data
    if (full?.variants?.[0]?.id) counts.push({ variant_id: full.variants[0].id, quantity: 8 })
  }
  const nonce = Math.random().toString(36).slice(2) + Date.now()
  const r = await fetch(`${BASE}/sedra/devices/reconcile`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${S.devices["QATM-001"]}`, "x-device-timestamp": String(Date.now()), "x-device-nonce": nonce }, body: JSON.stringify({ counts }) })
  if (r.status !== 200) throw new Error(`machine stock ${r.status} ${await r.text()}`)
}

// 4. AI credentials used by the suites
/**
 * ADR 0015: console-issued keys wait for the owner of each business. Locally, a dedicated fixture identity is invited
 * as owner of each QA business and approves the request exactly as an owner would in the Sedra app.
 */
const FIXTURE_OWNER = "qa-fixture-owner@example.com"
let fixtureOwnerTok = null
async function consoleIssue(body, label) {
  const r = must(await http("POST", "/sedra/app/admin/api-clients", { token: tok, body: { purpose: `QA fixture: ${label}`, ...body } }), `api client ${label}`)
  for (const t of body.tenants) {
    assertWritable(t.tenant) // the fixture owner is only ever invited into a permanent QA business
    must(await http("POST", "/sedra/app/invoke/team.invitations.create", { token: tok, body: { tenant: t.tenant, input: { role: "owner", email: FIXTURE_OWNER }, idempotency_key: `qa-fix-owner-${t.tenant}-${Date.now()}` } }), `fixture owner of ${t.tenant}`)
    fixtureOwnerTok = must(await http("POST", "/sedra/app/auth/dev", { body: { secret: process.env.DEV_AUTH_SECRET, email: FIXTURE_OWNER, device_name: "qa-fixtures" } }), "fixture owner sign-in").access_token
    must(await http("POST", `/sedra/app/businesses/${t.tenant}/api-clients/${r.api_client.id}/approve`, { token: fixtureOwnerTok, body: {} }), `approve ${label} for ${t.tenant}`)
  }
  return r
}
const issue = async (key, body) => {
  if (S.api_clients?.[key]?.grants === "permanent-qa") return
  // An earlier operator was also seated on noqat (a real business): revoke it before issuing the replacement.
  if (S.api_clients?.[key]?.id) await http("POST", `/sedra/app/admin/api-clients/${S.api_clients[key].id}/revoke`, { token: tok })
  const r = await consoleIssue(body, key)
  S.api_clients = { ...(S.api_clients ?? {}), [key]: { id: r.api_client.id, name: r.api_client.name, token: r.token, grants: "permanent-qa" } }
  save()
}
await issue("operator", { name: "QA operator (QA Shop + QA Marketplace viewer)", kind: "ai_assistant", preset: "operator", tenants: [{ tenant: H, role: "manager" }, { tenant: "qa-market", role: "viewer" }], expires_in_days: 365 })
const READ = ["platform:read", "catalog:read", "inventory:read", "orders:read", "customers:read", "promotions:read", "reports:read", "storefront:read", "operations:read", "bookings:read"]
// The finance assistant may propose refunds, so it is granted on test businesses only (never Midad Store).
if (S.api_clients?.finance && S.api_clients.finance.grants !== "permanent-qa") {
  await http("POST", `/sedra/app/admin/api-clients/${S.api_clients.finance.id}/revoke`, { token: tok })
  delete S.api_clients.finance
  save()
}
if (!S.api_clients?.finance) {
  const r = await consoleIssue({ name: "QA finance assistant (refund proposals)", kind: "ai_assistant", preset: "custom", scopes: [...READ, "payments:sensitive"], tenants: [{ tenant: H, role: "manager" }, { tenant: "qa-market", role: "manager" }], expires_in_days: 365 }, "finance")
  S.api_clients.finance = { id: r.api_client.id, name: r.api_client.name, token: r.token, grants: "permanent-qa" }
  save()
}

// 4b. QA marketplace with two vendors (the suites never write to the Sedra Marketplace).
{
  const MH = "qa-market"
  const found = (must(await http("GET", `/sedra/app/admin/tenants?q=${MH}&test=all`, { token: tok }), "tenants").tenants ?? []).find((x) => x.handle === MH)
  if (!found) {
    const r = must(await http("POST", "/sedra/app/admin/tenants", { token: tok, body: { handle: MH, name: "QA Marketplace (automated tests)", mode: "marketplace", default_locale: "en", test_business: true } }), "create qa-market")
    S.tenants = { ...(S.tenants ?? {}), [MH]: { tenant_id: r.tenant.id, publishable_key: r.publishable_key, region_id: S.tenants?.[H]?.region_id ?? null } }
    save()
    console.log("created qa-market")
  }
  if (!S.tenants?.[MH]?.publishable_key) throw new Error("qa-market exists but its publishable key is not in the secrets file; add it manually")
  for (const m of ["commerce.physical", "marketplace"]) must(await http("POST", `/sedra/app/businesses/${MH}/modules/${m}`, { token: tok, body: { enabled: true } }), `module ${m}`)
  const VENDORS = [
    ["qa-vendor-a", "QA Vendor A", "owner@qa-vendor-a.example.com", 12, [["vendor-a-mug", "QA Mug", 18.5], ["vendor-a-tote", "QA Tote Bag", 24.0]]],
    ["qa-vendor-b", "QA Vendor B", "owner@qa-vendor-b.example.com", 8, [["vendor-b-coffee", "QA Coffee 250 g", 4.75], ["vendor-b-dates", "QA Dates Box", 3.9]]],
  ]
  S.vendors = S.vendors ?? {}
  for (const [vh, name, email, rate, products] of VENDORS) {
    const owner = must(await http("POST", "/sedra/app/auth/dev", { body: { secret: process.env.DEV_AUTH_SECRET, email, device_name: "qa-fixtures" } }), `sign-in ${vh}`)
    const me = must(await http("GET", "/sedra/app/me", { token: owner.access_token }), "me")
    let seat = me.businesses.find((b) => b.handle === MH && b.vendor)
    if (!seat) {
      const a = await http("POST", "/sedra/app/applications", { token: owner.access_token, body: { kind: "marketplace_vendor", marketplace: MH, business_name: name, category: "Test" } })
      const appId = a.json?.application?.id ?? me.application?.id
      if (!appId) throw new Error(`application ${vh}: ${a.status} ${JSON.stringify(a.json).slice(0, 200)}`)
      must(await http("POST", `/sedra/app/admin/applications/${appId}/decide`, { token: tok, body: { decision: "approve", handle: vh, commission_rate: rate } }), `approve ${vh}`)
      seat = must(await http("GET", "/sedra/app/me", { token: owner.access_token }), "me").businesses.find((b) => b.handle === MH && b.vendor)
    }
    S.vendors[vh] = { vendor_id: seat.vendor.id, owner_email: email }
    save()
    const vinv = (cap, input, key) => http("POST", `/sedra/app/invoke/${cap}`, { token: owner.access_token, body: { tenant: MH, input, ...(key ? { idempotency_key: key } : {}) } })
    const mine = new Set((must(await vinv("catalog.products.search", { limit: 100 }), "vendor search").data.products ?? []).map((p) => p.handle))
    for (const [ph, title, price] of products) {
      if (mine.has(`${MH}-${ph}`)) continue
      must(await vinv("catalog.products.create", { title, handle: `${MH}-${ph}`, status: "published", description: "Test fixture product.", variants: [{ title: "Default", sku: `QAM-${ph.toUpperCase()}`, price, initial_stock: 50 }] }, `qa-fixture:${vh}:${ph}`), `product ${ph}`)
    }
  }
}

// 4c. The QA fixtures this script creates (qa-shop, qa-market) carry the authoritative flag settings.test_business
// (hidden from public and from reports). noqat and arab-backup are REAL businesses (owner decision 2026-11-30): they are
// never flagged, written to or read here. EXTRA_TEST_BUSINESSES no longer exists: the list is fixed.
for (const h of QA_FIXTURE_BUSINESSES.filter((x) => !isRealBusiness(x))) {
  const r = await http("POST", `/sedra/app/admin/tenants/${h}`, { token: tok, body: { test_business: true } })
  if (r.status !== 200) console.log(`could not flag ${h}: ${r.status}`)
}

// 4d. RETIRED: the isolation partner used to be arab-backup (a real business). The partner is now qa-sedra-app-1, which
// belongs to Sedra-App: this script neither writes its catalog nor issues credentials on it. Locally the seed provides
// it (seed-demo.ts); in production the isolation_readonly key is optional and issued by qa-credentials-reissue.mjs
// (ISSUE_ISOLATION=1) only when the QA identity is an owner of qa-sedra-app-1.
{
  // Earlier runs stored credentials and an owner pointing at real businesses: revoke and forget them.
  for (const key of ["isolation_readonly", "midad_readonly"]) {
    if (S.api_clients?.[key]) {
      await http("POST", `/sedra/app/admin/api-clients/${S.api_clients[key].id}/revoke`, { token: tok })
      delete S.api_clients[key]
      save()
    }
  }
  for (const k of ["isolation_owner"]) if (S[k]) { delete S[k]; save() }
  for (const h of ["midad-store", ...FORMER_SUITE_BUSINESSES]) if (S.tenants?.[h]) { delete S.tenants[h]; save() }
}

// 5. The real merchant must never appear in test secrets.
if (S.tenants?.["foulad-store"]) { delete S.tenants["foulad-store"]; save() }
if (S.devices?.["FATM-001"]) { delete S.devices["FATM-001"]; save() }
console.log("qa-shop and qa-market fixtures ready")
