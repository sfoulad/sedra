#!/usr/bin/env node
/**
 * Sedra Bookings acceptance suite (WRITES demo data; local by default).
 *   BASE_URL=http://localhost:9000 SECRETS=../../apps/backend/.seed-secrets.json DEV_AUTH_SECRET=... SUPERADMIN_EMAIL=... node booking-acceptance.mjs
 * Uses the QA Shop test business (never a real merchant). Creates its own location, staff, resources and services per run.
 * Owner decision 2026-12-04 (option A, interim until the next Apple build): a staff-assisted booking is never a way round the prohibition of online guest checkout.
 * API credentials, AI connections and devices send customer_id of a customer already linked to the business (guest and contact: 403 staff_only). Signed-in staff may type a
 * contact (guest is its deprecated alias): a verified contact of a linked customer links it, anything else is recorded as staff_recorded with an identical response and can
 * never take an online payment. The suite books for a linked qa-shop customer with customer_id and checks each of those rules.
 * D15 (SEDRA_CUSTOMER_AUTH_V2=qa|1, guest checkout prohibited since 2026-12-04): when the server reports customer_auth_v2 for qa-shop, a guest hold is
 * refused online (401 sign_in_required, on qa-shop and through the marketplace; the staff bookings.hold below is the offline path). The suite then signs in a QA
 * customer (Firebase test number), who holds, pays the deposit, confirms, reschedules and cancels the booking and holds through the marketplace; a signed-out
 * caller cannot confirm, pay, reschedule or cancel that booking (404). That needs
 *   QA_PHONE_NUMBER (e.g. +16505550102; fallback +16505550103) and QA_PHONE_CODE (its code from the Firebase console;
 *   keep it in the Keychain, never in the repository). Not needed when customer_auth_v2 is false (local runs).
 */
import fs from "node:fs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import { guardSecrets } from "./qa-allowlist.mjs"
import crypto from "node:crypto"
import { guestRefusalMismatch, qaCheckoutPolicy, signInQaCustomer } from "./lib/qa-customer.mjs"
import { seededPlatformAdmin } from "./platform-admin-session.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures() // QA_* environment variables in production acceptance, else the SECRETS file (lib/env-fixtures.mjs)
const DEV = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write booking test data to ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
guardSecrets(S, { local }) // permanent QA businesses only; installs the write guard
const T = "qa-shop"
const PK = S.tenants[T].publishable_key
const OTHER = "qa-market" // another permanent QA business (noqat is a real business, owner decision 2026-11-30)
const OTHER_PK = S.tenants[OTHER].publishable_key
const rid = () => crypto.randomBytes(5).toString("hex")
const results = []
let failed = 0

async function http(method, path, { token, pk, body, headers } = {}) {
  const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
  let json = null
  try { json = await res.json() } catch {}
  return { status: res.status, json }
}
async function check(name, fn) {
  try { const r = await fn(); results.push({ name, ok: true, r }); console.log(`  ok   ${name}`) } catch (e) { failed++; results.push({ name, ok: false, error: String(e.message ?? e) }); console.log(`  FAIL ${name}: ${String(e.message ?? e).slice(0, 300)}`) }
}

// Production has no test platform administrator (developer sessions there are confined to test businesses),
// so platform-admin checks run against local/CI servers only. The same build is verified there.
const PLATFORM = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) || process.env.PLATFORM_ADMIN_TESTS === "1"
let skipped = 0
const adminCheck = (name, fn) => (PLATFORM ? check(name, fn) : (skipped++, console.log(`  skip ${name} (platform admin, local only)`), Promise.resolve()))
const assert = (c, m) => { if (!c) throw new Error(m) }
async function signIn(email) {
  // The seeded test platform administrator (CI) comes first; developer sign-in is the local fallback.
  if (email === SUPER) { const seeded = await seededPlatformAdmin(BASE, process.env.SECRETS || "../../apps/backend/.seed-secrets.json", SUPER); if (seeded) return seeded }
  for (let i = 0; i < 8; i++) {
    const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: DEV, email, device_name: "booking-acceptance" } })
    if (r.json?.error?.code !== "rate_limited") return r.json
    await new Promise((res) => setTimeout(res, 10_000))
  }
  throw new Error("sign-in rate limited")
}
let SA
// The API enforces per-credential write limits (30/min); the suite waits instead of hammering.
async function inv(cap, input = {}, extra = {}, token) {
  for (let i = 0; i < 6; i++) {
    const r = await http("POST", `/sedra/app/invoke/${cap}`, { token: token ?? SA, body: { tenant: T, input, ...extra } })
    if (r.json?.error?.code !== "rate_limited") return r
    await new Promise((res) => setTimeout(res, Math.min(65_000, (r.json.error.details?.retry_after_ms ?? 10_000) + 500)))
  }
  throw new Error(`${cap}: stayed rate limited`)
}
const ok = (r, what) => { assert(r.json?.ok, `${what}: ${r.status} ${JSON.stringify(r.json).slice(0, 250)}`); return r.json.data }
const key = () => `bk-${rid()}${rid()}`
const ctx = {}
// Whether the server applies D15 (no guest deposit payment) to qa-shop; false keeps the guest paths exactly as before.
const D15 = (await qaCheckoutPolicy({ base: BASE, publishableKey: PK, regionId: S.tenants[T].region_id })).customer_auth_v2
console.log(`customer_auth_v2 reported by the server: ${D15}`)

// A customer already linked to qa-shop: the identified customer every staff booking below is made for (owner 2026-12-04, no guest bookings).
// D15 on: the Firebase test-number customer (signing in at the business links them). D15 off (local): an email customer who links themselves.
const jwtActorId = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).actor_id
async function linkedCustomer() {
  if (ctx.cust) return ctx.cust
  if (D15) {
    ctx.qa = ctx.qa ?? (await signInQaCustomer({ base: BASE, publishableKey: PK }))
    // The cached session (QA_SESSION_CACHE) may belong to an account re-created after customer-accounts deleted the old one, which is
    // not yet linked to qa-shop (staff holds with its customer_id would answer 409 customer_identification_required). Link it the way
    // a signed-in customer does (idempotent); no new phone sign-in.
    const link = await http("POST", "/store/sedra/customers/link", { token: ctx.qa.token, pk: PK })
    assert(link.status === 200 && link.json?.linked === true, `link QA customer to ${T}: ${link.status} ${JSON.stringify(link.json).slice(0, 200)}`)
    ctx.cust = ctx.qa.customer_id
  } else {
    const email = `booking-cust-${rid()}@example.com`, password = `Bk-${rid()}-pass1!`
    const reg = await http("POST", "/auth/customer/emailpass/register", { body: { email, password } })
    assert(reg.status === 200, `register customer ${reg.status}`)
    // The registration token has no customer yet: create the customer record, then sign in (same as acceptance.mjs).
    const cu = await http("POST", "/store/customers", { token: reg.json.token, pk: PK, body: { email, first_name: "Booking", last_name: "Customer" } })
    assert(cu.status === 200, `create customer ${cu.status} ${JSON.stringify(cu.json).slice(0, 200)}`)
    const login = await http("POST", "/auth/customer/emailpass", { body: { email, password } })
    assert(login.status === 200 && login.json?.token, `customer login ${login.status}`)
    const link = await http("POST", "/store/sedra/customers/link", { token: login.json.token, pk: PK })
    assert(link.status === 200 && link.json.linked === true, `link customer ${link.status}`)
    ctx.cust = jwtActorId(login.json.token)
  }
  assert(ctx.cust, "a linked customer")
  return ctx.cust
}

// Next local date (Asia/Bahrain) that is a working day (Sat-Thu), at least 2 days out so min-notice never interferes.
function nextWorkday(tz, offsetDays = 2) {
  for (let i = offsetDays; i < offsetDays + 10; i++) {
    const d = new Date(Date.now() + i * 864e5)
    const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d)
    const wd = new Date(ymd + "T12:00:00Z").getUTCDay()
    if (wd !== 5) return ymd
  }
}
const at = (ymd, hhmm, offset) => new Date(`${ymd}T${hhmm}:00${offset}`).toISOString()

console.log(`Sedra Bookings acceptance against ${BASE}`)

await check("setup: super admin, reservations module, location with a lunch break, staff, resources, services", async () => {
  SA = (await signIn(SUPER)).access_token
  const en = await http("POST", `/sedra/app/businesses/${T}/modules/reservations`, { token: SA, body: { enabled: true } })
  assert(en.status === 200, `enable reservations ${en.status} ${JSON.stringify(en.json)}`)
  const loc = ok(await inv("bookings.locations.upsert", { name: `QA Branch ${rid()}`, timezone: "Asia/Bahrain" }, { idempotency_key: key() }), "location")
  ctx.loc = loc.id
  const hours = [0, 1, 2, 3, 4, 6].flatMap((weekday) => [{ weekday, start_time: "09:00", end_time: "13:00" }, { weekday, start_time: "14:00", end_time: "18:00" }])
  ok(await inv("bookings.schedule.set", { owner_type: "location", owner_id: ctx.loc, hours }, { idempotency_key: key() }), "location hours")
  ctx.staffA = ok(await inv("bookings.staff.upsert", { display_name: "QA Stylist A", location_ids: [ctx.loc] }, { idempotency_key: key() }), "staff A").id
  ctx.staffB = ok(await inv("bookings.staff.upsert", { display_name: "QA Stylist B", location_ids: [ctx.loc] }, { idempotency_key: key() }), "staff B").id
  for (const s of [ctx.staffA, ctx.staffB]) ok(await inv("bookings.schedule.set", { owner_type: "staff", owner_id: s, location_id: ctx.loc, hours }, { idempotency_key: key() }), "staff hours")
  ctx.chair = ok(await inv("bookings.resources.upsert", { location_id: ctx.loc, name: "Chair 1", type: `chair-${rid()}`, capacity: 1 }, { idempotency_key: key() }), "chair")
  ctx.room = ok(await inv("bookings.resources.upsert", { location_id: ctx.loc, name: "Room", type: `room-${rid()}`, capacity: 2 }, { idempotency_key: key() }), "room")
  ctx.cut = ok(await inv("bookings.services.upsert", {
    name: "QA Haircut", name_ar: "قص شعر", price: "12.500", currency_code: "bhd", duration_min: 60, prep_min: 10, cleanup_min: 10, slot_interval_min: 30, min_notice_min: 0,
    location_ids: [ctx.loc], resource_requirements: [{ type: ctx.chair.type, quantity: 1 }],
    deposit: { type: "percent", value: 20 }, cancellation_policy: { free_until_hours: 24, fee_type: "deposit" }, reschedule_policy: { allowed_until_hours: 12 },
  }, { idempotency_key: key() }), "haircut")
  ctx.massage = ok(await inv("bookings.services.upsert", {
    name: "QA Massage", price: "20", duration_min: 30, slot_interval_min: 30, min_notice_min: 0, location_ids: [ctx.loc], resource_requirements: [{ type: ctx.room.type, quantity: 1 }],
  }, { idempotency_key: key() }), "massage")
  ctx.day = nextWorkday("Asia/Bahrain")
  await linkedCustomer()
  return { day: ctx.day, customer_linked: true }
})

await check("availability: real slots only, none overlapping the 13:00-14:00 break, Bahrain time zone", async () => {
  const r = ok(await inv("bookings.availability.search", { service_id: ctx.cut.id, location_id: ctx.loc, from_date: ctx.day, days: 1 }), "availability")
  assert(r.timezone === "Asia/Bahrain" && r.slots.length > 0, JSON.stringify(r).slice(0, 200))
  const first = r.slots[0]
  assert(first.starts_at === at(ctx.day, "09:30", "+03:00"), `first slot ${first.starts_at} (09:00 open + 10 min prep, 30-min grid → 09:30)`)
  const breakS = new Date(at(ctx.day, "13:00", "+03:00")).getTime(), breakE = new Date(at(ctx.day, "14:00", "+03:00")).getTime()
  for (const s of r.slots) {
    const bs = new Date(s.starts_at).getTime() - 10 * 60000, be = new Date(s.ends_at).getTime() + 10 * 60000
    assert(be <= breakS || bs >= breakE, `slot ${s.starts_at} overlaps the break`)
  }
  ctx.slot = r.slots.find((s) => s.starts_at === at(ctx.day, "10:00", "+03:00")).starts_at
  return { slots: r.slots.length }
})

await check("double booking prevented: 10 concurrent holds on one exclusive chair → exactly 1 succeeds", async () => {
  const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) => inv("bookings.hold", { service_id: ctx.cut.id, location_id: ctx.loc, starts_at: ctx.slot, customer_id: ctx.cust }, { idempotency_key: key() })))
  const wins = attempts.filter((a) => a.json?.ok)
  assert(wins.length === 1, `winners ${wins.length}; statuses ${attempts.map((a) => a.status).join(",")}`)
  assert(attempts.filter((a) => !a.json?.ok).every((a) => a.json?.error?.code === "conflict"), "losers get conflict")
  ctx.concurrentWinner = wins[0].json.data.booking
  const again = ok(await inv("bookings.availability.search", { service_id: ctx.cut.id, location_id: ctx.loc, from_date: ctx.day, days: 1 }), "availability")
  assert(!again.slots.some((s) => s.starts_at === ctx.slot), "held slot no longer offered")
})

await check("shared capacity: 10 concurrent holds on a 2-person room → exactly 2 succeed", async () => {
  const start = at(ctx.day, "15:00", "+03:00")
  const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) => inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start, customer_id: ctx.cust }, { idempotency_key: key() })))
  const wins = attempts.filter((a) => a.json?.ok).length
  assert(wins === 2, `winners ${wins}`)
})

await check("idempotent hold: same key replays, never double-books", async () => {
  const k = key(), start = at(ctx.day, "11:30", "+03:00")
  const a = ok(await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start, customer_id: ctx.cust }, { idempotency_key: k }), "first")
  const b = await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start, customer_id: ctx.cust }, { idempotency_key: k })
  assert(b.json.status === "replayed" && b.json.data.booking.id === a.booking.id, JSON.stringify(b.json).slice(0, 200))
})

await check("staff identification (option A): app-style guest -> staff_recorded, identical to an unmatched contact; unlinked customer and no identity refused; no online payment", async () => {
  const start = at(ctx.day, "15:30", "+03:00"), start2 = at(ctx.day, "16:00", "+03:00")
  const refused = async (extra, what) => {
    const r = await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start, ...extra }, { idempotency_key: key() })
    assert(r.status === 409 && r.json.error.code === "conflict" && r.json.error.details.reason === "customer_identification_required" && r.json.error.user_message?.en && r.json.error.user_message?.ar, `${what}: ${r.status} ${JSON.stringify(r.json).slice(0, 250)}`)
  }
  // Signed-in staff with nothing typed: the contact rule of orders.create answers (400 staff_identification_required).
  const none = await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start }, { idempotency_key: key() })
  assert(none.status === 400 && none.json.error.details.reason === "staff_identification_required", `no customer: ${none.status} ${JSON.stringify(none.json).slice(0, 200)}`)
  await refused({ customer_id: "cus_01JXXXXXXXXXXXXXXXXXXXXXXX" }, "a customer not linked to this business")
  const noContact = await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start, guest: { name: "Walk In" } }, { idempotency_key: key() })
  assert(noContact.status === 400 && noContact.json.error.details.reason === "staff_identification_required", `a name alone is not an identity: ${noContact.status} ${JSON.stringify(noContact.json).slice(0, 200)}`)
  // The shipped app sends guest {name, phone}; a typed contact that matches nobody here is recorded, never linked, and the answer does not reveal which.
  const shape = (b) => JSON.stringify({ status: b.status, customer_keys: Object.keys(b.customer ?? {}).sort(), identity: b.identity, keys: Object.keys(b).sort() })
  const g = ok(await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start, guest: { name: "Walk In", phone: "+97333123456" } }, { idempotency_key: key() }), "app-style guest").booking
  const c = ok(await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start2, contact: { name: "Walk In", phone: "+97333999999" } }, { idempotency_key: key() }), "unmatched contact").booking
  assert(g.identity === "staff_recorded" && c.identity === "staff_recorded", `staff_recorded: ${g.identity} / ${c.identity}`)
  assert(shape(g) === shape(c), `identical response shape: ${shape(g)} vs ${shape(c)}`)
  ctx.recorded = g.id
  // A staff_recorded booking never takes an online payment, and a shopper route cannot reach it.
  const noPay = await http("POST", `/store/sedra/booking/bookings/${g.id}/payment`, { pk: PK, token: ctx.qa?.token, body: { provider_id: "pp_sedra_sandbox", data: { scenario: "success" } } })
  assert(noPay.status === 404 || (noPay.status === 409 && /staff_recorded_no_online_payment/.test(JSON.stringify(noPay.json))), `shopper payment on a staff_recorded booking: ${noPay.status} ${JSON.stringify(noPay.json).slice(0, 200)}`)
  const view = await http("GET", `/store/sedra/booking/bookings/${g.id}`, { pk: PK, token: ctx.qa?.token })
  assert(view.status === 404, `shopper read of a staff_recorded booking: ${view.status}`)
  // A hold of a linked customer is accepted (and released by expiry; the slot is not used by other checks).
  const okHold = ok(await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: at(ctx.day, "16:30", "+03:00"), customer_id: ctx.cust }, { idempotency_key: key() }), "linked customer hold").booking
  assert(okHold.customer?.customer_id === ctx.cust && okHold.identity === "customer", JSON.stringify(okHold.customer))
})

await check("public API: services, locations, staff (names only) and availability; nothing private leaks", async () => {
  const sv = await http("GET", "/store/sedra/booking/services", { pk: PK })
  assert(sv.status === 200 && sv.json.services.some((s) => s.id === ctx.cut.id && s.price === "12.500"), JSON.stringify(sv.json).slice(0, 200))
  const st = await http("GET", `/store/sedra/booking/staff?service_id=${ctx.cut.id}&location_id=${ctx.loc}`, { pk: PK })
  assert(st.status === 200 && st.json.staff.length === 2 && !JSON.stringify(st.json).includes("user_id") && !JSON.stringify(st.json).includes("weekday"), JSON.stringify(st.json))
  const av = await http("GET", `/store/sedra/booking/availability?service_id=${ctx.cut.id}&location_id=${ctx.loc}&from_date=${ctx.day}&days=1`, { pk: PK })
  assert(av.status === 200 && av.json.dates[0].date === ctx.day, JSON.stringify(av.json).slice(0, 200))
  const txt = JSON.stringify(av.json)
  assert(!/guest|customer|email|phone|Concurrent/.test(txt), "availability exposes no bookings or customers")
  const other = await http("GET", `/store/sedra/booking/availability?service_id=${ctx.cut.id}&location_id=${ctx.loc}`, { pk: OTHER_PK })
  assert(other.status === 404, `other business key -> ${other.status}`)
})

await check(D15 ? "signed-in booking with deposit: a guest hold is refused; the signed-in QA customer holds → sandbox payment → policy must be accepted → confirmed and deposit captured" : "guest booking with deposit: hold → sandbox payment → policy must be accepted → confirmed and deposit captured", async () => {
  const start = at(ctx.day, "16:00", "+03:00")
  const holdBody = { service_id: ctx.cut.id, location_id: ctx.loc, starts_at: start }
  if (D15) {
    // D15 (guest checkout prohibited, owner 2026-12-04): an online hold without a signed-in customer is refused, guest details or not.
    const guestHold = await http("POST", "/store/sedra/booking/bookings", { pk: PK, body: { ...holdBody, guest: { name: "Guest Payer", email: "guest@example.com" } } })
    assert(!guestRefusalMismatch(guestHold), `D15: guest booking hold refused? ${guestRefusalMismatch(guestHold)}`)
    ctx.qa = await signInQaCustomer({ base: BASE, publishableKey: PK })
  }
  // Signed in (D15) the customer books as themselves and no access token exists; flag off, the guest gets a one-time access token.
  const h = await http("POST", "/store/sedra/booking/bookings", { token: ctx.qa?.token, pk: PK, body: D15 ? holdBody : { ...holdBody, guest: { name: "Guest Payer", email: "guest@example.com" } } })
  assert(h.status === 200 && (D15 || h.json.access_token) && h.json.booking.status === "hold" && h.json.booking.deposit_amount === "2.500", JSON.stringify(h.json).slice(0, 250))
  ctx.guest = { id: h.json.booking.id, token: D15 ? null : h.json.access_token }
  const hdr = ctx.guest.token ? { "x-booking-token": ctx.guest.token } : {}
  const noTok = await http("GET", `/store/sedra/booking/bookings/${ctx.guest.id}`, { pk: PK })
  assert(noTok.status === 404, "booking hidden without token")
  if (D15) {
    // The held booking belongs to the QA customer: a signed-out caller can neither see, confirm nor pay it (404, it never confirms the booking exists).
    const out = await http("POST", `/store/sedra/booking/bookings/${ctx.guest.id}/confirm`, { pk: PK, body: { accept_policy: true } })
    assert(out.status === 404, `D15: signed-out confirm -> ${out.status} ${JSON.stringify(out.json).slice(0, 200)}`)
    const outPay = await http("POST", `/store/sedra/booking/bookings/${ctx.guest.id}/payment`, { pk: PK, body: { provider_id: "pp_sedra_sandbox", data: { scenario: "success" } } })
    assert(outPay.status === 404, `D15: signed-out deposit payment -> ${outPay.status} ${JSON.stringify(outPay.json).slice(0, 200)}`)
  } else {
    const early = await http("POST", `/store/sedra/booking/bookings/${ctx.guest.id}/confirm`, { pk: PK, headers: hdr, body: { accept_policy: true } })
    assert(early.status === 409 && early.json.error.details.reason === "payment_required", `confirm before payment -> ${early.status} ${JSON.stringify(early.json)}`)
  }
  const Q = ctx.qa?.token
  const pay = await http("POST", `/store/sedra/booking/bookings/${ctx.guest.id}/payment`, { token: Q, pk: PK, headers: hdr, body: { provider_id: "pp_sedra_sandbox", data: { scenario: "success" } } })
  assert(pay.status === 200 && pay.json.payment_session.id, JSON.stringify(pay.json).slice(0, 250))
  const noPolicy = await http("POST", `/store/sedra/booking/bookings/${ctx.guest.id}/confirm`, { token: Q, pk: PK, headers: hdr, body: {} })
  assert(noPolicy.status === 400 && noPolicy.json.error.details.reason === "policy_not_accepted", `policy -> ${noPolicy.status}`)
  const c = await http("POST", `/store/sedra/booking/bookings/${ctx.guest.id}/confirm`, { token: Q, pk: PK, headers: hdr, body: { accept_policy: true } })
  assert(c.status === 200 && c.json.booking.status === "confirmed" && c.json.booking.paid_amount === "2.500" && c.json.booking.payment_status === "deposit_paid", JSON.stringify(c.json).slice(0, 300))
})

await check("customer reschedule carries payment; old booking becomes 'rescheduled'", async () => {
  const hdr = ctx.guest.token ? { "x-booking-token": ctx.guest.token } : {}
  // Pick a real free time from availability (earlier steps occupy some slots on purpose).
  const av = ok(await inv("bookings.availability.search", { service_id: ctx.cut.id, location_id: ctx.loc, from_date: ctx.day, days: 2 }), "availability")
  const cur = ok(await inv("bookings.get", { id: ctx.guest.id }), "current").booking.starts_at
  const to = av.slots.map((x) => x.starts_at).find((x) => x !== new Date(cur).toISOString())
  assert(to, "a free slot to move to")
  if (D15) {
    // The booking is the QA customer's: a signed-out caller cannot move it (404) and it stays where it was.
    const out = await http("POST", `/store/sedra/booking/bookings/${ctx.guest.id}/reschedule`, { pk: PK, body: { starts_at: to } })
    assert(out.status === 404, `D15: signed-out reschedule -> ${out.status} ${JSON.stringify(out.json).slice(0, 200)}`)
    assert(new Date(ok(await inv("bookings.get", { id: ctx.guest.id }), "unmoved").booking.starts_at).toISOString() === new Date(cur).toISOString(), "a refused signed-out reschedule moved the booking")
  }
  const r = await http("POST", `/store/sedra/booking/bookings/${ctx.guest.id}/reschedule`, { token: ctx.qa?.token, pk: PK, headers: hdr, body: { starts_at: to } })
  assert(r.status === 200 && r.json.booking.status === "confirmed" && r.json.booking.paid_amount === "2.500" && new Date(r.json.booking.starts_at).toISOString() === to, JSON.stringify(r.json).slice(0, 300))
  const old = ok(await inv("bookings.get", { id: ctx.guest.id }), "old")
  assert(old.booking.status === "rescheduled" && old.booking.rescheduled_to_id === r.json.booking.id, JSON.stringify(old.booking).slice(0, 200))
  ctx.guestNew = r.json.booking.id
})

await check("customer cancellation inside the free window refunds the deposit in full", async () => {
  const hdr = ctx.guest.token ? { "x-booking-token": ctx.guest.token } : {}
  // The token belongs to the original guest record and is carried to the rescheduled booking.
  if (D15) {
    // The booking is the QA customer's: a signed-out caller cannot cancel it (404) and it stays confirmed.
    const out = await http("POST", `/store/sedra/booking/bookings/${ctx.guestNew}/cancel`, { pk: PK, body: { confirm: true } })
    assert(out.status === 404, `D15: signed-out cancellation -> ${out.status} ${JSON.stringify(out.json).slice(0, 200)}`)
    assert(ok(await inv("bookings.get", { id: ctx.guestNew }), "still confirmed").booking.status === "confirmed", "a refused signed-out cancellation changed the booking")
  }
  const terms = await http("POST", `/store/sedra/booking/bookings/${ctx.guestNew}/cancel`, { token: ctx.qa?.token, pk: PK, headers: hdr, body: {} })
  assert(terms.status === 200 && terms.json.confirmed === false && terms.json.terms.in_free_window === true && terms.json.terms.refund === "2.500", JSON.stringify(terms.json))
  const c = await http("POST", `/store/sedra/booking/bookings/${ctx.guestNew}/cancel`, { token: ctx.qa?.token, pk: PK, headers: hdr, body: { confirm: true } })
  assert(c.status === 200 && c.json.booking.status === "cancelled" && c.json.booking.payment_status === "refunded" && c.json.booking.cancellation.refunded === "2.500", JSON.stringify(c.json).slice(0, 300))
})

await check("lifecycle: confirm (pay at location) → check in → start → complete; invalid transition refused", async () => {
  const start = at(ctx.day, "09:30", "+03:00")
  const h = ok(await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start, customer_id: ctx.cust }, { idempotency_key: key() }), "hold").booking
  assert(h.payment_mode === "pay_at_location", h.payment_mode)
  for (const step of ["bookings.confirm", "bookings.check_in", "bookings.start", "bookings.complete"]) ok(await inv(step, { id: h.id }, { idempotency_key: key() }), step)
  const bad = await inv("bookings.no_show", { id: h.id }, { idempotency_key: key() })
  assert(bad.status === 409 && bad.json.error.details.from === "completed", `completed -> no_show: ${bad.status}`)
  const g = ok(await inv("bookings.get", { id: h.id }), "get")
  assert(g.history.filter((e) => e.type === "status").map((e) => e.to_status).join(">") === "confirmed>checked_in>in_progress>completed", JSON.stringify(g.history.map((e) => e.to_status)))
  ctx.completed = h.id
})

await check("hold expiry releases the slot", async () => {
  const start = at(ctx.day, "12:00", "+03:00")
  const h = ok(await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start, customer_id: ctx.cust, hold_minutes: 2 }, { idempotency_key: key() }), "hold").booking
  assert(h.hold_expires_at, "hold has an expiry")
  if (!local) return { skipped: "time travel only available locally" }
  // Locally: move the deadline into the past, then confirm must fail with hold_expired and the slot must be free again.
  const { createRequire } = await import("node:module")
  const pg = createRequire(new URL("../../apps/backend/package.json", import.meta.url))("pg")
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL || "postgres://foulad:foulad_dev_only@127.0.0.1:55432/foulad_os" })
  await db.connect(); await db.query(`update foulad_booking set hold_expires_at = now() - interval '1 minute' where id = $1`, [h.id]); await db.end()
  const c = await inv("bookings.confirm", { id: h.id }, { idempotency_key: key() })
  // Two actors can expire an overdue hold: confirm itself (409 reason hold_expired) or the production server's own
  // sedra-booking-holds job (every minute), which can run between the back-dating above and this call; the hold is then
  // already "expired" and confirm answers 409 "Booking is expired" without a reason. Either way the contract is the same:
  // confirm is refused with 409, the hold ends expired and the slot is free (asserted below). The exact hold_expired
  // reason is covered deterministically by src/lib/foulad/__tests__/booking-hold-expiry.unit.spec.ts.
  const err = c.json?.error ?? {}
  const refused = c.status === 409 && (err.details?.reason === "hold_expired" || err.message === "Booking is expired")
  assert(refused, `${c.status} ${JSON.stringify(c.json).slice(0, 200)}`)
  const g = ok(await inv("bookings.get", { id: h.id }), "get")
  assert(g.booking.status === "expired", g.booking.status)
  const again = ok(await inv("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: start, customer_id: ctx.cust }, { idempotency_key: key() }), "rehold")
  assert(again.booking.status === "hold", "slot reusable after expiry")
})

await check("time zones: a Dubai location's 09:00 opening is 05:00 UTC", async () => {
  const loc = ok(await inv("bookings.locations.upsert", { name: `QA Dubai ${rid()}`, timezone: "Asia/Dubai" }, { idempotency_key: key() }), "dubai").id
  ok(await inv("bookings.schedule.set", { owner_type: "location", owner_id: loc, hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: "09:00", end_time: "12:00" })) }, { idempotency_key: key() }), "hours")
  const st = ok(await inv("bookings.staff.upsert", { display_name: "QA Dubai", location_ids: [loc] }, { idempotency_key: key() }), "staff").id
  ok(await inv("bookings.schedule.set", { owner_type: "staff", owner_id: st, location_id: loc, hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: "09:00", end_time: "12:00" })) }, { idempotency_key: key() }), "staff hours")
  const sv = ok(await inv("bookings.services.upsert", { name: "QA Dubai service", price: 5, duration_min: 30, slot_interval_min: 30, min_notice_min: 0, location_ids: [loc] }, { idempotency_key: key() }), "service")
  const r = ok(await inv("bookings.availability.search", { service_id: sv.id, location_id: loc, from_date: ctx.day, days: 1 }), "availability")
  assert(r.timezone === "Asia/Dubai" && r.slots[0].starts_at === at(ctx.day, "05:00", "Z"), `first ${r.slots[0]?.starts_at}`)
})

await check("calendar and report reflect bookings and separate collected from outstanding money", async () => {
  const cal = ok(await inv("bookings.calendar", { view: "day", date: ctx.day, location_id: ctx.loc }), "calendar")
  assert(cal.timezone === "Asia/Bahrain" && cal.bookings.length >= 3 && cal.bookings.every((b) => b.location_id === ctx.loc), `calendar ${cal.bookings.length}`)
  const week = ok(await inv("bookings.calendar", { view: "week", date: ctx.day }), "week")
  assert(week.from <= ctx.day && ctx.day < week.to, JSON.stringify({ from: week.from, to: week.to }))
  const rep = ok(await inv("bookings.report", { from: new Date(Date.now() - 864e5).toISOString(), to: new Date(Date.now() + 15 * 864e5).toISOString(), location_id: ctx.loc }), "report")
  assert(rep.counts.completed >= 1 && rep.counts.cancelled >= 1 && rep.money.length && rep.staff_utilization.some((s) => s.booked_minutes > 0), JSON.stringify(rep).slice(0, 300))
})

await adminCheck("AI credential: can search and hold, cannot cancel directly; cancel_request needs approval; module gate applies", async () => {
  const issued = await http("POST", "/sedra/app/admin/api-clients", { token: SA, body: { name: `QA booking AI ${rid()}`, kind: "ai_assistant", purpose: "Booking acceptance: AI assistant", preset: "operator", tenants: [{ tenant: T, role: "manager" }], expires_in_days: 1 } })
  assert(issued.status === 200 && issued.json.api_client.status === "pending_activation", JSON.stringify(issued.json).slice(0, 200))
  // ADR 0015: a console-issued key works only after the business's real owner approves it.
  const ownerEmail = `booking-owner-${rid()}@example.com`
  const invite = await http("POST", "/sedra/app/invoke/team.invitations.create", { token: SA, body: { tenant: T, input: { role: "owner", email: ownerEmail }, idempotency_key: key() } })
  assert(invite.status === 200, `owner invitation ${invite.status}`)
  const ownerTok = (await signIn(ownerEmail)).access_token
  const approved = await http("POST", `/sedra/app/businesses/${T}/api-clients/${issued.json.api_client.id}/approve`, { token: ownerTok, body: {} })
  assert(approved.status === 200 && approved.json.status === "active", `owner approval ${approved.status}`)
  const AI = issued.json.token
  const agent = (cap, input, extra = {}) => http("POST", `/sedra/agent/invoke/${cap}`, { token: AI, body: { tenant: T, input, ...extra } })
  const s = await agent("bookings.availability.search", { service_id: ctx.massage.id, location_id: ctx.loc, from_date: ctx.day, days: 1 })
  assert(s.json.ok && s.json.data.slots.length > 0, `AI search ${s.status}`)
  // Owner decision 2026-12-04 (option A): an API credential or an AI assistant sends customer_id only; guest and contact are staff only (403 staff_only).
  for (const extra of [{ guest: { name: "AI guest", phone: "+97333123456" } }, { contact: { phone: "+97333123456" } }]) {
    const t = await agent("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: at(ctx.day, "17:30", "+03:00"), ...extra }, { idempotency_key: key() })
    assert(t.status === 403 && t.json.error.details.reason === "staff_only", `AI ${Object.keys(extra)[0]} hold must be refused with staff_only: ${t.status} ${JSON.stringify(t.json).slice(0, 200)}`)
  }
  const noId = await agent("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: at(ctx.day, "17:30", "+03:00") }, { idempotency_key: key() })
  assert(noId.status === 409 && noId.json.error.details.reason === "customer_identification_required", `AI hold without a customer: ${noId.status}`)
  const h = await agent("bookings.hold", { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: at(ctx.day, "17:30", "+03:00"), customer_id: ctx.cust }, { idempotency_key: key() })
  assert(h.json.ok, `AI hold ${JSON.stringify(h.json).slice(0, 200)}`)
  const aiView = h.json.data.booking.customer
  assert(aiView.customer_id === ctx.cust && aiView.name === undefined, `AI booking view shows the customer id only ${JSON.stringify(aiView)}`)
  const asPerson = ok(await inv("bookings.get", { id: h.json.data.booking.id }), "person get")
  assert(asPerson.booking.customer.customer_id === ctx.cust, "people see the same linked customer")
  ok(await inv("bookings.confirm", { id: h.json.data.booking.id }, { idempotency_key: key() }), "confirm")
  const direct = await agent("bookings.cancel", { id: h.json.data.booking.id }, { idempotency_key: key() })
  assert(direct.status === 403, `AI direct cancel -> ${direct.status}`)
  const req = await agent("bookings.cancel_request", { id: h.json.data.booking.id, reason: "customer asked by phone" }, { idempotency_key: key() })
  assert(req.status === 202 && req.json.status === "pending_approval", `cancel_request -> ${req.status}`)
  const still = ok(await inv("bookings.get", { id: h.json.data.booking.id }), "get")
  assert(still.booking.status === "confirmed", "nothing changed before approval")
  const off = await http("POST", `/sedra/app/businesses/${T}/modules/reservations`, { token: SA, body: { enabled: false } })
  assert(off.status === 200, `disable ${off.status}`)
  const gated = await agent("bookings.list", {})
  assert(gated.status === 403 && gated.json.error.details.module === "reservations", `gate -> ${gated.status}`)
  const on = await http("POST", `/sedra/app/businesses/${T}/modules/reservations`, { token: SA, body: { enabled: true } })
  assert(on.status === 200, "re-enable")
  await http("POST", `/sedra/app/admin/api-clients/${issued.json.api_client.id}/revoke`, { token: SA })
})

await check("another business cannot read or act on these bookings", async () => {
  const other = await http("POST", "/sedra/app/invoke/bookings.get", { token: SA, body: { tenant: OTHER, input: { id: ctx.completed } } })
  assert(other.status === 404 || other.status === 403, `cross-tenant get -> ${other.status}`)
})

await check("marketplace: a published service books through the marketplace against the business's own availability", async () => {
  const MKTT = "qa-market"
  const MPK = S.tenants[MKTT].publishable_key
  // QA Shop joins the QA marketplace and publishes the massage service (operator approves).
  let ap = await http("POST", `/sedra/app/businesses/${T}/marketplace/participations`, { token: SA, body: { marketplace: MKTT } })
  const pid = ap.json.participation?.id ?? ap.json.error?.details?.participation_id
  assert(pid, `apply ${ap.status} ${JSON.stringify(ap.json).slice(0, 160)}`)
  const cur = (await http("GET", `/sedra/app/businesses/${T}/marketplace/participations`, { token: SA })).json.participations.find((x) => x.id === pid)
  if (cur.status === "pending") assert((await http("POST", `/sedra/app/businesses/${MKTT}/marketplace/operator/participants/${pid}/decide`, { token: SA, body: { approve: true } })).status === 200, "approve")
  const sub = await http("POST", `/sedra/app/businesses/${T}/marketplace/listings`, { token: SA, body: { participation_id: pid, kind: "service", item_id: ctx.massage.id } })
  assert(sub.status === 200, `submit ${sub.status} ${JSON.stringify(sub.json).slice(0, 160)}`)
  if (sub.json.listing.status === "pending_review") assert((await http("POST", `/sedra/app/businesses/${MKTT}/marketplace/operator/listings/${sub.json.listing.id}/moderate`, { token: SA, body: { approve: true } })).json.listing.status === "published", "publish")
  const list = (await http("GET", "/store/sedra/booking/services", { pk: MPK })).json
  assert(list.services.some((s) => s.id === ctx.massage.id && s.business_id), JSON.stringify(list).slice(0, 200))
  const av = (await http("GET", `/store/sedra/booking/availability?service_id=${ctx.massage.id}&location_id=${ctx.loc}&from_date=${ctx.day}&days=1`, { pk: MPK })).json
  const slot = av.dates[0].slots.find((x) => x.staff.length >= 1)
  assert(slot, "marketplace sees the business's real availability")
  // Take every remaining unit at that time through the marketplace...
  const mHold = { service_id: ctx.massage.id, location_id: ctx.loc, starts_at: slot.starts_at }
  if (D15) {
    // A guest cannot hold through the marketplace either; the signed-in QA customer can (both businesses are test businesses).
    const guestHold = await http("POST", "/store/sedra/booking/bookings", { pk: MPK, body: { ...mHold, guest: { name: "Marketplace guest" } } })
    assert(!guestRefusalMismatch(guestHold), `D15: marketplace guest hold refused? ${guestRefusalMismatch(guestHold)}`)
  }
  const h = await http("POST", "/store/sedra/booking/bookings", { token: D15 ? ctx.qa.token : undefined, pk: MPK, body: D15 ? mHold : { ...mHold, guest: { name: "Marketplace guest" } } })
  assert(h.status === 200 && h.json.booking.status === "hold", `marketplace hold ${h.status} ${JSON.stringify(h.json).slice(0, 160)}`)
  const g = ok(await inv("bookings.get", { id: h.json.booking.id }), "get")
  assert(g.booking.channel === "marketplace", g.booking.channel)
  // ...and the business's own website now sees one fewer staff member at that time (shared availability).
  const ownAv = (await http("GET", `/store/sedra/booking/availability?service_id=${ctx.massage.id}&location_id=${ctx.loc}&from_date=${ctx.day}&days=1`, { pk: PK })).json
  const same = ownAv.dates[0].slots.find((x) => x.starts_at === slot.starts_at)
  assert(!same || same.staff.length < slot.staff.length, "the marketplace booking is visible to the website's availability")
  await http("POST", `/sedra/app/businesses/${T}/marketplace/participations/${pid}/withdraw`, { token: SA })
  const after = (await http("GET", "/store/sedra/booking/services", { pk: MPK }))
  assert(after.status === 404 || !after.json.services?.some((s) => s.id === ctx.massage.id), "service removed from the marketplace after withdrawal")
})

console.log(`\n${results.length - failed}/${results.length} passed${skipped ? `, ${skipped} skipped (platform admin, local only)` : ""}`)
if (process.env.REPORT) fs.writeFileSync(process.env.REPORT, JSON.stringify({ base_url: BASE, at: new Date().toISOString(), passed: results.length - failed, failed, results }, null, 2))
process.exit(failed ? 1 : 0)
