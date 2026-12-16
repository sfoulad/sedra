#!/usr/bin/env node
/**
 * Sedra Address Intelligence acceptance (QA Shop and test identities only).
 * Country schemas, Bahrain block lookup against known public places (open government data), validation for
 * delivery, map-pin confirmation and the anonymous building cache, the customer address book (additive),
 * structured cart delivery addresses with policy enforcement, the immutable order snapshot, merchant delivery
 * location with directions, secure expiring location sharing, MCP masking and tenant isolation.
 *   BASE_URL=... SECRETS=... DEV_AUTH_SECRET=... node address-acceptance.mjs
 * D15 (SEDRA_CUSTOMER_AUTH_V2=qa|1): when the server reports customer_auth_v2 for qa-shop's carts, customer email codes are
 * closed, so the shopper signs in with a Firebase test number (and checks out signed in, as before). That needs
 *   QA_PHONE_NUMBER (e.g. +16505550102; fallback +16505550103) and QA_PHONE_CODE (its code from the Firebase console;
 *   keep it in the Keychain, never in the repository). Not needed when customer_auth_v2 is false (local runs).
 */
import fs from "node:fs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import { guardSecrets, QA_PARTNER } from "./qa-allowlist.mjs"
import crypto from "node:crypto"
import { confirmCheckout, qaCheckoutPolicy, signInQaCustomer } from "./lib/qa-customer.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures() // QA_* environment variables in production acceptance, else the SECRETS file (lib/env-fixtures.mjs)
const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write against ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
guardSecrets(S, { local }) // permanent QA businesses only; installs the write guard
const PK = S.tenants["qa-shop"].publishable_key
const SECRET = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const rid = () => crypto.randomBytes(5).toString("hex")
let failed = 0, total = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
async function check(name, fn) { total++; try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) } }
async function http(method, path, { token, pk, body, dev, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(dev ? { "x-sedra-dev-secret": SECRET } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const j = await r.json().catch(() => null)
    if (r.status === 429 && i < 8) { await new Promise((res) => setTimeout(res, Math.min(65_000, (j?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json: j }
  }
}
const show = (r) => `${r.status} ${JSON.stringify(r.json).slice(0, 300)}`
const dist = (a, b, c, d) => { const R = 6371000, p1 = a * Math.PI / 180, p2 = c * Math.PI / 180, dp = p2 - p1, dl = (d - b) * Math.PI / 180; return 2 * R * Math.asin(Math.sqrt(Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2)) }
// Known public places with official coordinates (iGA open data, www.data.gov.bh).
const PLACES = [
  { name: "Bahrain National Museum", block: "322", lat: 26.2410574, lng: 50.59763493 },
  { name: "Bab Al Bahrain", block: "304", lat: 26.23314445, lng: 50.57596809 },
  { name: "Seef Mall (Seef)", block: "428", lat: 26.2315304, lng: 50.53767993 },
  { name: "Salmaniya public school", block: "311", lat: 26.22172733, lng: 50.57133202 },
]
const evidence = []
console.log(`Address intelligence acceptance against ${BASE}`)
const adminTok = (await http("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email: SUPER } })).json.access_token
const IS_ADMIN = (await http("GET", "/sedra/app/me", { token: adminTok })).json?.is_super_admin === true
const pol = (key, value) => IS_ADMIN ? http("POST", "/sedra/app/admin/onboarding/policy", { token: adminTok, body: { key, value, reason: "address acceptance" } }) : null
await pol("delivery_address_enforcement", "warn")
let skipped = 0
const adminOnly = async (name, fn) => { if (IS_ADMIN) return check(name, fn); skipped++; console.log(`  skip ${name} (platform admin, local only)`) }
// Restock above what earlier runs' unpaid test orders already reserve, so "available" never reaches zero.
async function stockWithHeadroom(path, token, tenant, variantId, loc, base) {
  const rows = (await http("POST", `${path}/inventory.levels.list`, { token, body: { tenant, input: {} } })).json?.data ?? []
  const row = rows.find((r) => r.variant_id === variantId && r.location_id === loc)
  return (row?.reserved_quantity ?? 0) + base
}
const ctx = {}
// Whether the server applies D15 (signed-in checkout, no customer email sign-in) to qa-shop's carts; false keeps the old paths.
const D15 = (await qaCheckoutPolicy({ base: BASE, publishableKey: PK, regionId: S.tenants["qa-shop"].region_id })).customer_auth_v2
console.log(`customer_auth_v2 reported by the server: ${D15}`)
const uniqueBuilding = () => String(800 + crypto.randomInt(0, 9000))

// Central account calls (/sedra/customer/account/*) carry qa-shop's publishable key: in D15 qa mode that is what puts
// them in the QA context (qa-context.ts), as the storefront does with the QA link, so a phone-only QA customer passes step-up.
await check("schemas: Bahrain needs building, road, block, recipient and contact number for delivery; other countries fall back", async () => {
  const r = await http("GET", "/sedra/address/schemas/bh")
  const req = r.json.schema.fields.filter((f) => f.required_for.includes("delivery")).map((f) => f.key).sort()
  assert(JSON.stringify(req) === JSON.stringify(["block", "building", "phone", "recipient_name", "road"]), req.join(","))
  assert(r.json.schema.require_location_for_delivery === true && r.json.schema.geo_unit === "block", "pin required")
  assert(r.json.schema.fields.find((f) => f.key === "flat").required_for.length === 0, "flat optional")
  const sa = await http("GET", "/sedra/address/schemas/sa")
  assert(sa.json.schema.fields.some((f) => f.key === "address_1"), "international fallback")
})

await check("known public addresses: block lookup returns area and a location near the official coordinates", async () => {
  for (const p of PLACES) {
    const r = await http("POST", "/sedra/address/resolve", { body: { country_code: "bh", block: p.block } })
    assert(r.status === 200 && r.json.status === "area_match" && r.json.location, show(r))
    const d = Math.round(dist(p.lat, p.lng, r.json.location.lat, r.json.location.lng))
    evidence.push({ place: p.name, block: p.block, official: [p.lat, p.lng], returned: [r.json.location.lat, r.json.location.lng], distance_m: d, region: r.json.area.region, accuracy_m: r.json.location.accuracy_m })
    assert(d < 2000, `${p.name}: ${d} m`)
    assert(r.json.requires_pin_confirmation === true && /data\.gov\.bh/.test(r.json.attribution), "pin + attribution")
  }
  assert(evidence.find((e) => e.block === "322").region === "CAPITAL", "governorate identified")
})

await check("lookup errors: bad formats are invalid, unknown blocks are not invented", async () => {
  const bad = await http("POST", "/sedra/address/resolve", { body: { country_code: "bh", block: "12", road: "abc" } })
  assert(bad.json.status === "invalid" && bad.json.errors.some((e) => e.field === "road"), show(bad))
  const none = await http("POST", "/sedra/address/resolve", { body: { country_code: "bh", block: "9999" } })
  assert(none.json.status === "not_found" && none.json.location === null, show(none))
  const ar = await http("POST", "/sedra/address/resolve", { body: { country_code: "bh", block: "٣٢٢" } })
  assert(ar.json.status === "area_match", "Arabic-Indic digits are accepted")
})

await check("validation: delivery needs a confirmed pin; pins outside Bahrain are refused; far pins warn", async () => {
  const base = { country_code: "bh", recipient_name: "QA Receiver", phone: "36123456", building: "1", road: "1", block: "322" }
  const noPin = await http("POST", "/sedra/address/validate", { body: { purpose: "delivery", address: base } })
  assert(!noPin.json.ok && noPin.json.errors.some((e) => e.reason === "location_confirmation_required") && noPin.json.address.phone === "+97336123456", show(noPin))
  const outside = await http("POST", "/sedra/address/validate", { body: { purpose: "delivery", address: { ...base, location: { lat: 25.2, lng: 55.27, confirmed: true } } } })
  assert(outside.json.errors.some((e) => e.reason === "outside_country"), show(outside))
  const far = await http("POST", "/sedra/address/validate", { body: { purpose: "delivery", address: { ...base, location: { lat: 25.9, lng: 50.6, confirmed: true } } } })
  assert(far.json.warnings.some((w) => w.reason === "pin_far_from_block"), show(far))
  const ok = await http("POST", "/sedra/address/validate", { body: { purpose: "delivery", address: { ...base, flat: "12", location: { lat: 26.2412, lng: 50.5978, confirmed: true } } } })
  assert(ok.json.ok && ok.json.address.verification === "pin_confirmed" && ok.json.address.address_text.startsWith("Building 1, Road 1, Block 322"), show(ok))
  const missing = await http("POST", "/sedra/address/validate", { body: { purpose: "delivery", address: { country_code: "bh", block: "322" } } })
  assert(["recipient_name", "phone", "building", "road"].every((f) => missing.json.errors.some((e) => e.field === f && e.reason === "required")), show(missing))
})

// Building cache (v2): fed only by fulfilled or delivered delivery orders, once per customer and building (unit
// tested in address.unit.spec.ts). Anonymous cart submissions never feed it, and single reports are never public.
await check("building cache: anonymous cart submissions never make a building public", async () => {
  const b = { country_code: "bh", building: uniqueBuilding(), road: "2801", block: "428" }
  ctx.b = b
  const pin = { lat: 26.2318, lng: 50.5379, confirmed: true }
  const tn = (await http("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
  for (let i = 0; i < 2; i++) {
    const cart = (await http("POST", "/store/carts", { pk: PK, body: { region_id: tn.region_id } })).json.cart
    const r = await http("POST", `/store/sedra/carts/${cart.id}/delivery-address`, { pk: PK, body: { address: { ...b, recipient_name: "QA Guest", phone: "+97336000001", location: { ...pin, lat: pin.lat + i * 0.0001 } } } })
    assert(r.status === 200 && r.json.ok, show(r))
  }
  const res = await http("POST", "/sedra/address/resolve", { body: b })
  assert(res.json.status === "area_match" && res.json.source === "block_centre" && res.json.requires_pin_confirmation === true, show(res))
})

await check("customer address book: structured, located, ready for delivery; legacy fields kept; reusable across stores", async () => {
  let v
  if (D15) {
    // D15: customer email codes are closed in the QA context; the QA customer signs in by phone (Firebase test number).
    const closed = await http("POST", "/sedra/customer/auth/email/start", { pk: PK, body: { email: `addr-${rid()}@example.com` }, dev: true })
    assert(closed.status === 403 && closed.json?.error?.details?.reason === "customer_sign_in_method_retired", `D15: email sign-in must be closed ${show(closed)}`)
    v = { json: await signInQaCustomer({ base: BASE, publishableKey: PK }) }
  } else {
    const email = `addr-${rid()}@example.com`
    const s = await http("POST", "/sedra/customer/auth/email/start", { body: { email }, dev: true })
    v = await http("POST", "/sedra/customer/auth/email/verify", { body: { email, code: s.json.test_code } })
  }
  ctx.cust = v.json
  const add = await http("POST", "/sedra/customer/account/addresses", { token: v.json.token, pk: PK, body: { label: "Home", country_code: "bh", first_name: "Layla", last_name: "QA", phone: "+97336000002", block: "322", road: "1", building: "9", flat: "3", floor: "1", instructions: "Ring twice", location: { lat: 26.2411, lng: 50.5977, confirmed: true } } })
  assert(add.status === 200, show(add))
  const a = add.json.address
  ctx.addressId = a.id
  assert(a.ready_for_delivery === true && ["pin_confirmed", "community_confirmed"].includes(a.sedra_address.verification) && a.sedra_address.region === "CAPITAL", JSON.stringify(a).slice(0, 300))
  assert(a.block === "322" && a.address_1 && a.lat && a.instructions === "Ring twice", "legacy fields still present")
  ctx.addressId = a.id
  const legacy = await http("POST", "/sedra/customer/account/addresses", { token: v.json.token, pk: PK, body: { country_code: "bh", address_1: "Somewhere in Manama", city: "Manama" } })
  assert(legacy.json.address.ready_for_delivery === false && legacy.json.address.missing_for_delivery.length > 0, "incomplete addresses can be saved but are not ready for delivery")
})

await check("checkout: saved address reused; incomplete Bahrain delivery refused in enforce mode, accepted and flagged in warn", async () => {
  const tn = (await http("GET", "/store/sedra/tenant", { pk: PK })).json.tenant
  const cart = (await http("POST", "/store/carts", { token: ctx.cust.token, pk: PK, body: { region_id: tn.region_id } })).json.cart
  const prods = (await http("GET", `/store/products?region_id=${tn.region_id}&limit=50`, { pk: PK })).json.products
  const variant = prods.filter((p) => p.handle !== "qa-shop-gan-charger-65w").flatMap((p) => p.variants)[0]
  const OP = S.api_clients.operator.token
  const loc = (await http("POST", "/sedra/agent/invoke/inventory.stock_locations.list", { token: OP, body: { tenant: "qa-shop", input: {} } })).json?.data?.[0]?.id
  if (loc) await http("POST", "/sedra/agent/invoke/inventory.levels.set", { token: OP, body: { tenant: "qa-shop", input: { variant_id: variant.id, location_id: loc, stocked_quantity: await stockWithHeadroom("/sedra/agent/invoke", OP, "qa-shop", variant.id, loc, 50) }, idempotency_key: `restock-${rid()}` } })
  await http("POST", `/store/carts/${cart.id}/line-items`, { token: ctx.cust.token, pk: PK, body: { variant_id: variant.id, quantity: 1 } })
  const bad = await http("POST", `/store/sedra/carts/${cart.id}/delivery-address`, { token: ctx.cust.token, pk: PK, body: { address: { country_code: "bh", recipient_name: "Layla QA", phone: "+97336000002", block: "322" } } })
  assert(bad.status === 200 && bad.json.ok === false && bad.json.enforcement === "warn", show(bad))
  const opt = (await http("GET", `/store/shipping-options?cart_id=${cart.id}`, { pk: PK })).json.shipping_options.find((o) => !/-pickup/.test(o.type?.code ?? "") && !o.data?.pickup)
  await http("POST", `/store/carts/${cart.id}/shipping-methods`, { token: ctx.cust.token, pk: PK, body: { option_id: opt.id } })
  const pc = (await http("POST", "/store/payment-collections", { token: ctx.cust.token, pk: PK, body: { cart_id: cart.id } })).json.payment_collection
  // D15: the signed-in customer confirms the revalidated cart; the token goes on the payment session and on completion.
  const ch = D15 ? (await confirmCheckout({ base: BASE, publishableKey: PK, cartId: cart.id, token: ctx.cust.token })).headers : undefined
  if (D15) {
    const guest = await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { pk: PK, body: { provider_id: "pp_offline_sedra", data: { method: "cash_on_delivery" } } })
    assert(guest.status === 401 && guest.json?.code === "sign_in_required", `D15: a guest payment session must be refused with sign_in_required ${show(guest)}`)
  }
  await http("POST", `/store/payment-collections/${pc.id}/payment-sessions`, { token: ctx.cust.token, pk: PK, headers: ch, body: { provider_id: "pp_offline_sedra", data: { method: "cash_on_delivery" } } })
  if (IS_ADMIN) {
    await pol("delivery_address_enforcement", "enforce")
    const refused = await http("POST", `/store/carts/${cart.id}/complete`, { token: ctx.cust.token, pk: PK, headers: ch })
    assert(refused.status === 400 && JSON.stringify(refused.json).includes("delivery_address_incomplete"), show(refused))
    const strict = await http("POST", `/store/sedra/carts/${cart.id}/delivery-address`, { token: ctx.cust.token, pk: PK, body: { address: { country_code: "bh", block: "322" } } })
    assert(strict.status === 400 && strict.json.error.details.reason === "delivery_address_incomplete", show(strict))
  } else skipped++
  const saved = await http("POST", `/store/sedra/carts/${cart.id}/delivery-address`, { token: ctx.cust.token, pk: PK, body: { address_id: ctx.addressId } })
  assert(saved.status === 200 && saved.json.ok && saved.json.address.flat === "3", show(saved))
  const other = await http("POST", `/store/sedra/carts/${cart.id}/delivery-address`, { pk: PK, body: { address_id: ctx.addressId } })
  assert(other.status === 401, "a saved address needs its owner signed in")
  const done = await http("POST", `/store/carts/${cart.id}/complete`, { token: ctx.cust.token, pk: PK, headers: ch })
  assert(done.json?.type === "order" && done.json.order?.id, show(done))
  ctx.order = done.json.order
  await pol("delivery_address_enforcement", "warn")
})

await check("order snapshot is immutable; merchant sees delivery location with free directions links", async () => {
  await new Promise((r) => setTimeout(r, 1500))
  const r = await http("GET", `/sedra/app/businesses/qa-shop/orders/${ctx.order.id}/delivery-location`, { token: adminTok })
  assert(r.status === 200 && r.json.snapshot.immutable && r.json.delivery_address.block === "322" && r.json.delivery_address.flat === "3", show(r))
  assert(/google\.com\/maps\/dir/.test(r.json.delivery_address.directions.google_maps) && r.json.delivery_address.directions.apple_maps && r.json.delivery.status === "pending", "directions + future delivery block")
  ctx.snapshotHash = r.json.snapshot.hash
  await http("POST", `/sedra/customer/account/addresses/${ctx.addressId}`, { token: ctx.cust.token, pk: PK, body: { building: "77" } })
  const again = await http("GET", `/sedra/app/businesses/qa-shop/orders/${ctx.order.id}/delivery-location`, { token: adminTok })
  assert(again.json.snapshot.hash === ctx.snapshotHash && again.json.delivery_address.building === "9", "editing the saved address never changes the order")
})

await check("AI (MCP) sees the location with the contact number masked; other businesses cannot see it", async () => {
  const OP = S.api_clients.operator.token
  const ai = await http("POST", "/sedra/agent/invoke/orders.delivery_location.get", { token: OP, body: { tenant: "qa-shop", input: { order_id: ctx.order.id } } })
  const s = JSON.stringify(ai.json)
  assert(ai.status === 200 && s.includes("322") && !s.includes("36000002") && !s.includes("*") && s.includes('"has_phone":true'), `ai ${s.slice(0, 300)}`)
  assert(s.includes('"redacted":true') && !s.includes("Layla") && !s.includes('"flat":"3"') && s.includes('"precision":"area"') && s.includes('"ready_for_delivery":true') && s.includes('"directions":null'), `AI view is minimum-necessary (no name, phone, flat or precise point) ${s.slice(0, 300)}`)
  const iso = await http("POST", "/sedra/agent/invoke/orders.delivery_location.get", { token: OP, body: { tenant: QA_PARTNER, input: { order_id: ctx.order.id } } })
  assert(iso.status >= 400, `isolation ${show(iso)}`)
  const share = await http("POST", "/sedra/agent/invoke/address.resolve", { token: OP, body: { tenant: "qa-shop", input: { country_code: "bh", block: "322" } } })
  assert(share.status === 200 && share.json.data.status === "area_match", show(share))
})

await check("secure sharing: expiring, revocable links; contact only when chosen; no-store", async () => {
  const sh = await http("POST", `/sedra/app/businesses/qa-shop/orders/${ctx.order.id}/location-shares`, { token: adminTok, body: { hours: 2 } })
  assert(sh.status === 200 && /\/sedra\/sites\/location\/sdr_loc_/.test(sh.json.url), show(sh))
  const path = new URL(sh.json.url).pathname
  const view = await http("GET", path)
  assert(view.status === 200 && view.json.destination.block === "322" && view.json.destination.phone === null && view.json.destination.recipient_name === "Layla" && view.json.destination.directions, show(view))
  const withContact = await http("POST", `/sedra/app/businesses/qa-shop/orders/${ctx.order.id}/location-shares`, { token: adminTok, body: { include_contact: true } })
  const v2 = await http("GET", new URL(withContact.json.url).pathname)
  assert(v2.json.destination.phone === "+97336000002", "contact when chosen")
  await http("POST", `/sedra/app/businesses/qa-shop/orders/${ctx.order.id}/location-shares/${sh.json.id}/revoke`, { token: adminTok })
  const gone = await http("GET", path)
  assert(gone.status === 404, "revoked link stops working")
  const forged = await http("GET", "/sedra/sites/location/sdr_loc_forged")
  assert(forged.status === 404, "unknown tokens fail")
  const ai = await http("POST", "/sedra/agent/invoke/orders.delivery_location.share", { token: S.api_clients.operator.token, body: { tenant: "qa-shop", input: {} } })
  assert(ai.status >= 400, "no AI capability creates share links")
})

await check("branches and booking locations use the same address standard", async () => {
  const OP = S.api_clients.operator.token
  const loc = (await http("POST", "/sedra/agent/invoke/inventory.stock_locations.list", { token: OP, body: { tenant: "qa-shop", input: {} } })).json?.data?.[0]?.id
  const bad = await http("POST", "/sedra/app/invoke/locations.address.set", { token: adminTok, body: { tenant: "qa-shop", input: { location_id: loc, address: { country_code: "bh", block: "322" } }, idempotency_key: `la-${rid()}` } })
  assert(JSON.stringify(bad.json).includes("location_address_incomplete"), show(bad))
  const ok = await http("POST", "/sedra/app/invoke/locations.address.set", { token: adminTok, body: { tenant: "qa-shop", input: { location_id: loc, address: { country_code: "bh", building: "1", road: "383", block: "322", location: { lat: 26.2411, lng: 50.5977, confirmed: true } } }, idempotency_key: `la-${rid()}` } })
  assert(ok.status === 200 && ["pin_confirmed", "community_confirmed"].includes(ok.json.data.address.verification), show(ok))
})

await adminOnly("admin: schemas, block index (with open-data source) and area curation", async () => {
  const b = await http("GET", "/sedra/app/admin/address/blocks?country=bh&q=322", { token: adminTok })
  assert(b.json.blocks[0].code === "322" && b.json.blocks[0].source === "iga_open_data_places" && b.json.count >= 1, show(b))
  const cur = await http("POST", "/sedra/app/admin/address/blocks/322", { token: adminTok, body: { area_name: "Hoora", area_name_ar: "الحورة" } })
  assert(cur.json.block.area_name === "Hoora", show(cur))
  const r = await http("POST", "/sedra/address/resolve", { body: { country_code: "bh", block: "322" } })
  assert(r.json.area.name === "Hoora" && r.json.area.name_ar === "الحورة", "curated area name is returned")
  await http("POST", "/sedra/app/admin/address/blocks/322", { token: adminTok, body: { area_name: null, area_name_ar: null } })
  const notAdmin = await http("GET", "/sedra/app/admin/address/blocks", { token: S.api_clients.operator.token })
  assert(notAdmin.status >= 401, "admin only")
})

console.log("\nKnown public addresses (official coordinates vs. Sedra block lookup):")
for (const e of evidence) console.log(`  ${e.place.padEnd(26)} block ${e.block}  official ${e.official.join(",")}  returned ${e.returned.map((x) => x.toFixed(6)).join(",")}  ${e.distance_m} m  (${e.region}, ±${e.accuracy_m} m)`)
console.log(`\n${total - failed}/${total} passed${skipped ? `, ${skipped} skipped (platform admin, local only)` : ""}`)
process.exit(failed ? 1 : 0)
