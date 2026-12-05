#!/usr/bin/env node
/**
 * D6 campaign opportunities: the qa-shop production check (QA Shop only; docs/contracts/campaign-opportunities.md).
 *
 * D6's exit criterion on qa-shop, with Living Office off:
 *   1. one opportunity and one notification (per recipient) for an upcoming calendar occurrence;
 *   2. no duplicate day-before (D-1) reminder;
 *   3. out-of-stock products are never proposed.
 *
 * The job (sedra-campaign-opportunities, on by default; kill switch SEDRA_DISABLE_CAMPAIGNS) builds opportunities once per UTC day per
 * process, at its first 15-minute tick after a deploy or restart, and sends the D-1 reminder at 10:00 business
 * time. A business event created after that build is not picked up until the next day, so the order is:
 *
 *   1. BEFORE the deploy (or any restart of the job's process), as late as possible on a day after 10:00 Bahrain time:
 *        node campaign-opportunities-acceptance.mjs seed
 *      Creates ONE qa-shop business event for tomorrow (key m_qa_d6_<yyyymmdd>, lead 3 days). Its D-1 reminder time
 *      (today 10:00 Bahrain) is already past, so the first tick sends the opening notification and the reminder.
 *   2. AFTER the deploy and the first tick (wait up to 20 minutes with --wait):
 *        node campaign-opportunities-acceptance.mjs check --wait 20
 *   3. When done (always run it):
 *        node campaign-opportunities-acceptance.mjs cleanup
 *      Dismisses the seeded event's opportunity, deletes the seeded event and removes the state file.
 *
 * The check also covers Sedra's own upcoming occurrence (Bahrain National Day, 16 Dec 2026) the same way: exactly one
 * opportunity, one opening notification, no premature or duplicate reminder (the reminder is due 15 Dec 10:00 Bahrain
 * time; before that none may exist, after it exactly one while the opportunity is open).
 *
 * Checks (all on qa-shop, read-only except seed and cleanup):
 *   - Living Office is on by default (owner directive 2026-12-05): office.feed is listed and answers, not feature_disabled; campaign opportunities themselves work independently of the office and the workspace;
 *   - one opportunity per occurrence (no duplicate occurrence_id, none twice for event + date);
 *   - every line cites evidence that exists; at most 8 products;
 *   - no proposed product is out of stock (against inventory.levels.list) and the QA sold-out fixture is never proposed;
 *   - the QA owner's inbox holds exactly one "open" notification per opportunity and at most one "reminder";
 *   - the reminder count agrees with the opportunity's notified_d1_at and with the clock (none before it is due).
 *
 *   BASE_URL=https://api.sedra.one SECRETS=/root/.config/sedra/qa-prod-qaonly.json DEV_AUTH_SECRET=... \
 *   ALLOW_DEMO_MUTATIONS=1 node campaign-opportunities-acceptance.mjs <seed|check|cleanup> [--wait <minutes>]
 *
 * It only ever names qa-shop (guardSecrets refuses any other business); notifications and approvals of QA
 * businesses reach QA sessions only. Secrets are never printed. Exit: 0 passed, 1 a check failed, 2 refused.
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { guardSecrets } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"

const MODE = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "check"
const WAIT_MIN = Number(process.argv.includes("--wait") ? process.argv[process.argv.indexOf("--wait") + 1] : 0) || 0
if (!["seed", "check", "cleanup"].includes(MODE)) { console.error("Usage: campaign-opportunities-acceptance.mjs <seed|check|cleanup> [--wait <minutes>]"); process.exit(2) }

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const T = "qa-shop"
const STATE = process.env.STATE_FILE || path.join(os.tmpdir(), "sedra-d6-qa-shop-state.json")
const S = await loadFixtures()
{
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
  if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to run against ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
  guardSecrets(S, { local: true })
}
const rid = () => crypto.randomBytes(5).toString("hex")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const assert = (c, m) => { if (!c) throw new Error(m) }
const short = (o, n = 260) => (typeof o === "string" ? o : JSON.stringify(o) ?? "").slice(0, n)
let failed = 0
async function check(name, fn) {
  try { const note = await fn(); console.log(`  ok   ${name}${note ? ` (${note})` : ""}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) }
}

async function http(method, p, { token, body } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + p, { method, headers: { "content-type": "application/json", "user-agent": "sedra-d6-acceptance", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const json = await r.json().catch(() => null)
    if (r.status === 429 && i < 6) { await sleep(Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500)); continue }
    return { status: r.status, json }
  }
}
async function signIn(email) {
  for (let i = 0; i < 6; i++) {
    const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: process.env.DEV_AUTH_SECRET, email, device_name: "d6-acceptance" } })
    if (r.json?.access_token) return r.json.access_token
    await sleep(8_000)
  }
  throw new Error("QA owner sign-in failed (check DEV_AUTH_SECRET and SUPERADMIN_EMAIL)")
}
if (!process.env.DEV_AUTH_SECRET || process.env.DEV_AUTH_SECRET.length < 32) { console.error("DEV_AUTH_SECRET (the QA test credential) is required"); process.exit(2) }
const owner = await signIn(process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test")
const inv = (cap, input = {}, write = false) => http("POST", `/sedra/app/invoke/${cap}`, { token: owner, body: { tenant: T, input, ...(write ? { idempotency_key: `d6-${rid()}` } : {}) } })

// Defence in depth: the business must be a QA business before anything is written to it.
const me = await http("GET", "/sedra/app/me", { token: owner })
const biz = (me.json?.businesses ?? []).find((b) => b.handle === T)
if (biz?.role !== "owner" && biz?.role !== "manager") { console.error(`The QA identity is not a manager or owner of ${T}`); process.exit(2) }
const TENANT_ID = biz.tenant_id
{
  const opts = await http("GET", "/sedra/app/ai/authorization-options?client_name=D6", { token: owner })
  if ((opts.json?.businesses ?? []).find((b) => b.tenant_id === TENANT_ID)?.is_test_business !== true) { console.error(`${T} is not reported as a test business; refusing`); process.exit(2) }
}

/** Business-local date (YYYY-MM-DD) and hour in a timezone. */
const localParts = (d, tz) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) }
}
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)
const prefs = async () => (await inv("calendar.preferences.get")).json?.data
const tzOf = async () => (await prefs())?.timezone ?? "Asia/Bahrain"

/* ---------------------------------------------------------------------------------------------- seed */

if (MODE === "seed") {
  const tz = await tzOf()
  const now = new Date(), loc = localParts(now, tz)
  const tomorrow = addDays(loc.date, 1)
  const key = `qa_d6_${tomorrow.replace(/-/g, "")}`
  console.log(`Seed on ${T}: business event for ${tomorrow} (${tz}); now ${loc.date} ${String(loc.hour).padStart(2, "0")}:xx local`)
  if (loc.hour < 10) console.log("  note: it is before 10:00 business time, so the D-1 reminder is not due until 10:00; run the check after that")
  const r = await inv("calendar.events.create", { key, name: { en: "QA D6 opportunity check", ar: "اختبار فرصة D6" }, recurrence: { type: "once", starts_on: tomorrow, ends_on: tomorrow }, lead_days: 3 }, true)
  if (r.status === 409 && r.json?.error?.details?.reason === "duplicate_key") {
    console.log("  event already exists (kept)")
  } else {
    assert(r.status === 200 && r.json?.data?.id, `calendar.events.create ${r.status} ${short(r.json)}`)
    fs.writeFileSync(STATE, JSON.stringify({ tenant: T, event_id: r.json.data.id, event_key: `m_${key}`, starts_on: tomorrow, created_at: now.toISOString() }, null, 1), { mode: 0o600 })
    console.log(`  created event ${r.json.data.id} (key m_${key}); state in ${STATE}`)
  }
  console.log("Next: deploy (or restart the job's process), then `check --wait 20`, then `cleanup`.")
  process.exit(0)
}

/* -------------------------------------------------------------------------------------------- cleanup */

if (MODE === "cleanup") {
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : null
  let left = 0
  const list = await inv("campaigns.opportunities.list", { status: ["open", "converted", "dismissed", "expired"], limit: 100 })
  if (list.status === 200 && state) {
    for (const o of list.json.data?.opportunities ?? []) {
      if (o.event?.key !== state.event_key) continue
      if (o.status === "open") {
        const d = await inv("campaigns.opportunities.dismiss", { id: o.id, reason: "QA D6 check cleanup" }, true)
        console.log(`  dismissed ${o.id}: ${d.status}`)
        if (d.status !== 200) left++
      } else console.log(`  ${o.id} already ${o.status}`)
    }
  } else if (list.status !== 200) console.log(`  opportunities not readable (${list.status}); the feature may not be deployed`)
  if (state?.event_id) {
    const d = await inv("calendar.events.delete", { id: state.event_id }, true)
    console.log(`  deleted event ${state.event_id}: ${d.status}`)
    if (d.status !== 200 && !(d.status === 404)) left++
  } else console.log("  no state file: nothing to delete (a seeded event is keyed m_qa_d6_<date>)")
  if (!left) { try { fs.unlinkSync(STATE) } catch {} }
  console.log(left ? `cleanup incomplete (${left})` : "cleanup done")
  process.exit(left ? 1 : 0)
}

/* ---------------------------------------------------------------------------------------------- check */

console.log(`D6 campaign opportunities on ${T} (${BASE}), tenant ${TENANT_ID}`)
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : null
const tz = await tzOf()

await check("Living Office is on by default (office.feed answers, not feature_disabled)", async () => {
  const r = await inv("office.feed")
  assert(r.json?.error?.details?.reason !== "feature_disabled", `office.feed is switched off (SEDRA_DISABLE_LIVING_OFFICE set?): ${r.status} ${short(r.json)}`)
  assert(r.status === 200, `expected office.feed to answer 200, got ${r.status} ${short(r.json)}`)
  return "office.feed is listed and answers"
})
// Intent kept: campaign opportunities work independently of the office and the workspace (no AI, no per-business approval).

// Wait for the job's first tick after the deploy when asked.
let opps = []
const deadline = Date.now() + WAIT_MIN * 60_000
for (;;) {
  const r = await inv("campaigns.opportunities.list", { status: ["open", "converted", "dismissed", "expired"], limit: 100 })
  if (r.status === 200) { opps = r.json.data?.opportunities ?? []; if (opps.length || Date.now() >= deadline) break }
  else if (r.status === 404 || r.status === 403 || Date.now() >= deadline) { console.log(`  FAIL campaigns.opportunities.list ${r.status}: the capability is not available (deploy needed, and SEDRA_DISABLE_CAMPAIGNS must not be set): ${short(r.json, 160)}`); process.exit(1) }
  console.log(`  waiting for the job's first tick (${opps.length} opportunities so far)...`)
  await sleep(60_000)
}
if (opps.length === 0) { console.log(`  FAIL no opportunity exists on ${T} yet (is SEDRA_DISABLE_CAMPAIGNS unset, and has the job ticked since the deploy?)`); process.exit(1) }
console.log(`  ${opps.length} opportunit${opps.length === 1 ? "y" : "ies"}: ${opps.map((o) => `${o.event?.key}@${o.event?.starts_on}:${o.status}`).join(", ")}`)

// Stock, to check proposals against.
const lv = await inv("inventory.levels.list")
const stock = new Map()
for (const r of lv.json?.data ?? []) stock.set(r.product_id, (stock.get(r.product_id) ?? 0) + Math.max(0, Number(r.available_quantity) || 0))
const soldOut = new Set([...stock].filter(([, q]) => q === 0).map(([id]) => id))

// The QA owner's inbox for this business.
async function inbox() {
  const out = []
  let cursor = ""
  for (let i = 0; i < 5; i++) {
    const r = await http("GET", `/sedra/app/notifications?tenant_id=${TENANT_ID}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { token: owner })
    out.push(...(r.json?.notifications ?? []).filter((n) => n.type === "campaign_opportunity" || n.data?.type === "campaign_opportunity"))
    cursor = r.json?.next_cursor
    if (!cursor) break
  }
  return out
}
const notes = await inbox()
const byOpp = (id, kind) => notes.filter((n) => n.data?.opportunity_id === id && n.data?.status === kind)

await check("one opportunity per occurrence (no duplicate occurrence, none twice for an event and date)", async () => {
  const occ = opps.map((o) => o.occurrence_id), ev = opps.map((o) => `${o.event?.key}:${o.event?.starts_on}`)
  assert(new Set(occ).size === occ.length, `duplicate occurrence_id: ${occ.join(",")}`)
  assert(new Set(ev).size === ev.length, `duplicate event and date: ${ev.join(",")}`)
  const nd = opps.filter((o) => String(o.event?.key).includes("national_day") && o.event?.country === "BH")
  return `${opps.length} opportunities${nd.length ? `, Bahrain National Day: ${nd.length}` : ""}`
})

await check("every line cites evidence that exists; at most 8 products", async () => {
  for (const o of opps) {
    const ids = new Set((o.evidence ?? []).map((e) => e.id))
    assert(ids.size > 0, `${o.id} has no evidence`)
    for (const l of o.lines ?? []) {
      assert((l.evidence ?? []).length > 0, `${o.id} line ${l.key} cites nothing`)
      for (const e of l.evidence) assert(ids.has(e), `${o.id} line ${l.key} cites unknown evidence ${e}`)
    }
    assert((o.products ?? []).length <= 8, `${o.id} proposes ${o.products.length} products`)
  }
})

await check("out-of-stock products are never proposed (against live inventory levels)", async () => {
  let proposed = 0
  for (const o of opps) for (const p of o.products ?? []) {
    proposed++
    assert(!soldOut.has(p.product_id), `${o.id} proposes ${p.product_id} (${p.title}), which has 0 available`)
    if (p.availability === "in_stock") assert((stock.get(p.product_id) ?? 0) > 0, `${o.id} marks ${p.product_id} in stock but inventory shows ${stock.get(p.product_id) ?? "no levels"}`)
    assert(p.availability === "in_stock" || p.availability === "untracked", `${o.id} product ${p.product_id} availability ${p.availability}`)
  }
  return `${proposed} proposed, ${soldOut.size} sold-out product(s) in the catalogue, none proposed`
})

await check("one opening notification per opportunity (the QA owner's inbox), none duplicated", async () => {
  assert(notes.length > 0, "the inbox holds no campaign_opportunity notification")
  for (const o of opps) {
    const n = byOpp(o.id, "open")
    assert(n.length === 1, `${o.id} (${o.event?.key}): ${n.length} opening notifications`)
    assert(o.notified_open_at, `${o.id}: notified_open_at is not set`)
  }
  return `${opps.length} opportunities, ${notes.filter((n) => n.data?.status === "open").length} opening notifications`
})

await check("no duplicate or premature D-1 reminder (count agrees with notified_d1_at and the clock)", async () => {
  const now = new Date()
  const parts = []
  for (const o of opps) {
    const r = byOpp(o.id, "reminder")
    assert(r.length <= 1, `${o.id} (${o.event?.key}): ${r.length} reminders`)
    const startsOn = o.event?.starts_on
    const dueLocal = `${addDays(startsOn, -1)} 10:00`
    // 10:00 business time on the day before, as UTC: business timezones used here have a fixed offset (Bahrain UTC+3).
    const off = (() => { const l = localParts(now, tz); return Math.round((Date.parse(`${l.date}T${String(l.hour).padStart(2, "0")}:00:00Z`) - Date.parse(now.toISOString().slice(0, 13) + ":00:00Z")) / 3600_000) })()
    const dueUtc = Date.parse(`${addDays(startsOn, -1)}T10:00:00Z`) - off * 3600_000
    if (r.length === 1) { assert(o.notified_d1_at, `${o.id}: a reminder exists but notified_d1_at is empty`); assert(+now >= dueUtc - 60_000, `${o.id}: reminder sent before it was due (${dueLocal})`) }
    else assert(!o.notified_d1_at, `${o.id}: notified_d1_at is set but no reminder is in the inbox`)
    if (o.status === "open" && +now >= dueUtc && +new Date(o.starts_at) > +now) assert(r.length === 1, `${o.id} (${o.event?.key}): the reminder was due at ${dueLocal} and is missing`)
    parts.push(`${o.event?.key}@${startsOn}: ${r.length} reminder${r.length === 1 ? "" : "s"}${r.length === 0 && +now < dueUtc ? ` (due ${dueLocal} ${tz})` : ""}`)
  }
  return parts.join("; ")
})

if (state) {
  await check(`the seeded event ${state.event_key} produced exactly one opportunity, one opening notification and one reminder`, async () => {
    const mine = opps.filter((o) => o.event?.key === state.event_key)
    assert(mine.length === 1, `${mine.length} opportunities for the seeded event`)
    const o = mine[0]
    assert(byOpp(o.id, "open").length === 1, `${byOpp(o.id, "open").length} opening notifications`)
    const l = localParts(new Date(), tz)
    if (l.date === addDays(state.starts_on, -1) && l.hour >= 10) assert(byOpp(o.id, "reminder").length === 1, `${byOpp(o.id, "reminder").length} reminders after 10:00 on the day before`)
    return `opportunity ${o.id}`
  })
} else console.log("  note: no seeded event (state file missing); the D-1 reminder is checked on Sedra's own occurrences only. Run `seed` before the deploy to exercise it now.")

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed")
console.log("Run `cleanup` to dismiss the seeded opportunity and delete the seeded event.")
process.exit(failed ? 1 : 0)
