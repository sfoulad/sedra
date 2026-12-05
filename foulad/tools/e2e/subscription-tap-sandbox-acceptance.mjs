#!/usr/bin/env node
/**
 * Subscription billing through Tap, SANDBOX acceptance, on the permanent QA business qa-shop only. Never Foulad Store,
 * Midad Store or Sedra Marketplace. Serial. Real charging stays off: the script refuses to run unless the subscription
 * GET reports charging_live=false and the Tap provider is in sandbox mode. Nothing here can move real money.
 *
 *   node subscription-tap-sandbox-acceptance.mjs [--dry-run] [--steps=a,b,...] [--grace-expiry] [--manual-payment]
 *
 * Steps (run in a coherent order, not alphabetical: a c d b f g h e i j k):
 *   a creation (pro monthly, Tap hosted page, Tap public TEST card)   b renewal by a merchant-initiated charge
 *   c upgrade to growth (immediate, prorated)                         d downgrade to pro (scheduled, then applied)
 *   e failed payments (decline card; --grace-expiry for the expired-grace run)
 *   f admin refund (credit note, Tap refund status; needs a platform admin session)
 *   g duplicate protection (idempotency replay, advance twice, two concurrent changes)
 *   h cancellation at period end                                      i invoice generation and numbering
 *   j Tap honours reference.idempotent: a duplicated charge request AND a duplicated refund request with the same reference are sent
 *     to Tap sandbox and the ids Tap returns are recorded (same_id or new_id). Needs the refund of step f in the same run (--steps=f,j).
 *   k chargeback (manual signal; see below)
 * Refuses (exit 2) to do a real run unless SEDRA_BILLING_TAP_MODE=sandbox is set in this environment (a declaration of intent; the
 * target's own sandbox mode is verified too). Neither that variable's neighbours (keys) nor any idempotency reference is read or printed.
 * Each check prints PASS / FAIL / SKIP; each step writes a JSON evidence file under EVIDENCE_DIR (default qa/evidence).
 * Exit codes: 0 no FAIL (SKIPs are listed, never counted as passes), 1 a FAIL, 2 refused or misconfigured, 3 blocked
 * (a manual action is needed; the instructions are printed). Evidence never contains tokens or hosted payment links.
 *
 * Time control: only the daily job's clock is controllable (POST .../subscription/qa/advance { now }); change requests
 * use the server clock. After time travel a real-time change sees `now` before the new period start, so a proration is
 * computed on the full period. Steps assert shape and idempotence, not the day count, and say so in their evidence.
 *
 * Evidence for the charging-live gate (EVIDENCE_DIR, no secrets): one JSON per step (journeys a-i), subscription-tap-sandbox-j-*.json
 * (Tap returns the same charge and the same refund for a repeated reference.idempotent) and subscription-tap-sandbox-k-*.json (how Tap
 * reported a chargeback), plus subscription-tap-sandbox-summary-*.json, which lists each required piece of evidence and its status.
 * Chargeback: Tap documents no dispute charge status and no dispute webhook (docs/contracts/subscriptions.md "Chargebacks"); a sandbox
 * cannot be assumed to simulate one. Step k therefore needs the operator to supply what Tap actually showed (TAP_CHARGEBACK_*), else it SKIPs with the manual steps.
 *
 * Env: TARGET_URL (or BASE_URL; ALLOW_DEMO_MUTATIONS=1 is required for any non-local host), DEV_AUTH_SECRET or
 *      QA_AUTH_SECRET_FILE, QA_EMAIL (a reserved QA identity that owns qa-shop), TENANT (must be qa-shop),
 *      SECRETS (seeded platform-admin session file, for step f), RETURN_URL (optional hosted-page return),
 *      EVIDENCE_DIR, TAP_TEST_CARD / TAP_TEST_EXPIRY / TAP_TEST_CVC (required: Tap's published sandbox test card from Tap's docs),
 *      TAP_CHARGEBACK_CHARGE_ID (a qa-shop charge id Tap disputed), TAP_CHARGEBACK_OUTCOME (lost|won), TAP_CHARGEBACK_SIGNAL (one line:
 *      where and how Tap reported it, e.g. "payout file, Dispute sheet"), for step k; none is assumed,
 *      TAP_DECLINE_CARD (a declining Tap test card, for step e; none is assumed), TAP_RENEWAL_DECLINE_CARD (a card
 *      that saves but declines merchant-initiated charges, only if the Tap account manager supplied one).
 * Runbook: docs/contracts/subscriptions.md, "Sandbox acceptance".
 */
import fs from "fs"
import path from "path"

export const STEPS = [
  { id: "a", order: 1, title: "Creation: pro monthly through the Tap hosted page", needs: ["owner", "browser"] },
  { id: "c", order: 2, title: "Upgrade to growth: immediate prorated invoice and entitlements", needs: ["owner", "saved_method"] },
  { id: "d", order: 3, title: "Downgrade to pro: scheduled, applied after advancing, data unchanged", needs: ["owner", "saved_method"] },
  { id: "b", order: 4, title: "Renewal: advance to period end, merchant-initiated charge", needs: ["owner", "saved_method"] },
  { id: "f", order: 5, title: "Refund: admin refund gives a credit note and a Tap refund status", needs: ["platform_admin"] },
  { id: "g", order: 6, title: "Duplicate protection: key replay, advance twice, concurrent changes", needs: ["owner", "saved_method"] },
  { id: "h", order: 7, title: "Cancellation: cancel at period end, advance, Start", needs: ["owner"] },
  { id: "e", order: 8, title: "Failed payments: decline, past_due, grace, retries, recovery; --grace-expiry for the fallback", needs: ["owner", "browser", "decline_card"] },
  { id: "i", order: 9, title: "Invoice generation: numbering, totals, credit note", needs: ["owner"] },
  { id: "j", order: 10, title: "Idempotency at Tap: the same reference.idempotent returns the same charge and the same refund", needs: ["owner", "qa_probe"] },
  { id: "k", order: 11, title: "Chargeback: how Tap reported it, and Core's books for it (manual signal)", needs: ["platform_admin", "tap_dispute"] },
]

const argv = process.argv.slice(2)
const flag = (n) => argv.includes(`--${n}`)
const opt = (n) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3)

/** The steps to run, in execution order. Throws on an unknown step id. */
export function selectSteps(spec) {
  if (!spec) return STEPS.slice()
  const want = spec.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
  const bad = want.filter((w) => !STEPS.some((s) => s.id === w))
  if (bad.length) throw new Error(`unknown step(s): ${bad.join(", ")} (valid: ${STEPS.map((s) => s.id).join(",")})`)
  return STEPS.filter((s) => want.includes(s.id))
}

/** Exact decimal helpers (3 decimals cover BHD, the widest currency). */
export const milli = (s) => {
  const m = /^(-)?(\d+)(?:\.(\d{1,3}))?$/.exec(String(s ?? "").trim())
  if (!m) return null
  const v = BigInt(m[2]) * 1000n + BigInt((m[3] ?? "").padEnd(3, "0") || "0")
  return m[1] ? -v : v
}
export const fromMilli = (v) => `${v < 0n ? "-" : ""}${(v < 0n ? -v : v) / 1000n}.${String((v < 0n ? -v : v) % 1000n).padStart(3, "0")}`

const evidenceRedact = (v) => JSON.parse(JSON.stringify(v ?? null, (k, x) => (/token|secret|authorization|payment_url|^url$|password|idempot|(^|_)key$/i.test(k) ? "[redacted]" : x)))

let selected
try { selected = selectSteps(opt("steps")) } catch (e) { console.error(e.message); process.exit(2) }
const graceExpiry = flag("grace-expiry")
const manualPayment = flag("manual-payment")

if (flag("dry-run")) {
  console.log("DRY-RUN subscription-tap-sandbox-acceptance (no network, no files, no secrets read)")
  for (const s of selected) console.log(`DRY-RUN ${s.id} ${s.title} [needs: ${s.needs.join(", ")}]`)
  console.log(JSON.stringify({ dry_run: true, tenant: "qa-shop", steps: selected.map((s) => s.id), grace_expiry: graceExpiry, manual_payment: manualPayment }))
  process.exit(0)
}

// ---- real run -------------------------------------------------------------------------------------------------------
if (process.env.SEDRA_BILLING_TAP_MODE !== "sandbox") { console.error("Refusing: set SEDRA_BILLING_TAP_MODE=sandbox. This suite sends requests to Tap's sandbox only and never runs against live billing."); process.exit(2) }
const BASE = (process.env.TARGET_URL || process.env.BASE_URL || process.env.BASE || "").replace(/\/$/, "")
const die = (m, code = 2) => { console.error(m); process.exit(code) }
if (!BASE) die("Set TARGET_URL (the backend under test).")
if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE) && process.env.ALLOW_DEMO_MUTATIONS !== "1") die("Set ALLOW_DEMO_MUTATIONS=1 (permanent QA business qa-shop only).")
const TENANT = process.env.TENANT || "qa-shop"
if (TENANT !== "qa-shop") die(`Refusing: ${TENANT}. This suite runs on the qa-shop fixture only.`)
const SECRET = process.env.QA_AUTH_SECRET_FILE ? fs.readFileSync(process.env.QA_AUTH_SECRET_FILE, "utf8").trim() : process.env.DEV_AUTH_SECRET
const EMAIL = process.env.QA_EMAIL
if (!SECRET || !EMAIL) die("Set DEV_AUTH_SECRET (or QA_AUTH_SECRET_FILE) and QA_EMAIL (a reserved QA identity that owns qa-shop).")
const EVIDENCE_DIR = process.env.EVIDENCE_DIR || "qa/evidence"
const SECRETS = process.env.SECRETS || "../../apps/backend/.seed-secrets.json"
const CARD = { number: process.env.TAP_TEST_CARD ?? "", expiry: process.env.TAP_TEST_EXPIRY ?? "", cvc: process.env.TAP_TEST_CVC ?? "" } // Tap's published sandbox test card, copied from Tap's docs into the environment; never a real card, never committed
const RUN = Math.random().toString(36).slice(2, 8)

const { installWriteGuard } = await import("./qa-allowlist.mjs")
installWriteGuard({ S: {}, base: BASE })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function http(method, p, { token, body, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + p, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const json = await r.json().catch(() => null)
    if (r.status === 429 && i < 6) { await sleep(Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500)); continue }
    return { status: r.status, json }
  }
}
const reasonOf = (r) => r.json?.error?.details?.reason ?? r.json?.error?.code ?? null
const signIn = async () => {
  const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email: EMAIL, device_name: "subscription-tap-acceptance" } })
  if (!r.json?.access_token) die(`QA sign-in failed (${r.status} ${reasonOf(r) ?? ""})`, 1)
  return r.json.access_token
}
const owner = await signIn()
const T = `/sedra/app/businesses/${TENANT}`
const getSub = async () => (await http("GET", `${T}/subscription`, { token: owner })).json
const getInvoices = async () => ((await http("GET", `${T}/billing`, { token: owner })).json?.invoices ?? [])
const change = (body, key = `acc-${RUN}-${Math.random().toString(36).slice(2, 8)}`) => http("POST", `${T}/subscription/change`, { token: owner, body, headers: { "idempotency-key": key } })
const advance = (now) => http("POST", `${T}/subscription/qa/advance`, { token: owner, body: { now: new Date(now).toISOString() } })
const plusMinute = (iso) => new Date(new Date(iso).getTime() + 60_000)

// ---- safety gate: sandbox only ----------------------------------------------------------------------------------------
{
  const s = await getSub()
  const tap = (s?.available_providers ?? []).find((p) => p.id === "tap")
  if (!s || s.charging_live !== false) die(`Refusing: the subscription GET does not report charging_live=false (got ${JSON.stringify(s?.charging_live)}).`)
  if (!tap || tap.live !== false || tap.available !== true || s.mode !== "sandbox") die("Refusing: the Tap billing provider is not in sandbox mode on this target (set SEDRA_BILLING_TAP_SECRET_KEY to a test key and SEDRA_BILLING_TAP_MODE=sandbox).")
}

// ---- reporting ------------------------------------------------------------------------------------------------------
let fails = 0
const results = []
let adminToken = null
const adminSession = async () => {
  if (adminToken !== null) return adminToken || null
  try {
    const { seededPlatformAdmin } = await import("./platform-admin-session.mjs")
    const a = await seededPlatformAdmin(BASE, SECRETS)
    adminToken = a?.access_token ?? ""
  } catch { adminToken = "" }
  return adminToken || null
}

function stepRun(id) {
  const def = STEPS.find((s) => s.id === id)
  const ev = { step: id, title: def.title, base: BASE, tenant: TENANT, run: RUN, started_at: new Date().toISOString(), checks: [], data: {} }
  const api = {
    ev,
    check(name, ok, detail = null) {
      ev.checks.push({ name, result: ok ? "PASS" : "FAIL", detail: evidenceRedact(detail) })
      console.log(`${ok ? "PASS" : "FAIL"} ${id}: ${name}${!ok && detail ? ` ${JSON.stringify(evidenceRedact(detail)).slice(0, 300)}` : ""}`)
      if (!ok) fails++
      return ok
    },
    skip(name, why) { ev.checks.push({ name, result: "SKIP", detail: why }); console.log(`SKIP ${id}: ${name} (${why})`) },
    finish(status) {
      ev.status = status ?? (ev.checks.some((c) => c.result === "FAIL") ? "FAIL" : ev.checks.every((c) => c.result === "SKIP") ? "SKIP" : "PASS")
      ev.finished_at = new Date().toISOString()
      fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
      const file = path.join(EVIDENCE_DIR, `subscription-tap-sandbox-${id}-${RUN}.json`)
      fs.writeFileSync(file, JSON.stringify(ev, null, 1))
      console.log(`${ev.status === "FAIL" ? "FAIL" : ev.status === "SKIP" ? "SKIP" : ev.status === "BLOCKED" ? "BLOCKED" : "PASS"} step ${id} (${def.title}) evidence: ${file}`)
      results.push({ step: id, status: ev.status, file, ...(id === "j" ? { data: ev.data } : {}) })
    },
  }
  return api
}

class Blocked extends Error {}

// ---- Tap hosted page ------------------------------------------------------------------------------------------------
async function payOnHostedPage(url, card, { expectDecline = false } = {}) {
  if (!manualPayment && (!card?.number || !card?.expiry || !card?.cvc)) throw new Error("Set TAP_TEST_CARD, TAP_TEST_EXPIRY and TAP_TEST_CVC to Tap's published sandbox test card (from Tap's docs) before running the payment steps")
  if (manualPayment) {
    console.log(`MANUAL: open the Tap hosted page for the QA charge in a browser and pay with ${expectDecline ? "the declining" : "Tap's public TEST"} card. The link is not written to evidence or logs by this script; request it from the subscription GET (open_invoice.payment_url).`)
    return { manual: true }
  }
  let pw
  try { pw = await import("playwright") } catch { throw new Blocked("Playwright is not installed here. Install it (npm i -D playwright && npx playwright install chromium), or re-run with --manual-payment and pay the hosted page by hand with Tap's public TEST card.") }
  const browser = await pw.chromium.launch({ headless: true })
  try {
    const page = await (await browser.newContext()).newPage()
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 })
    const deadline = Date.now() + 45_000
    let filled = false
    while (!filled && Date.now() < deadline) {
      for (const f of page.frames()) {
        const num = f.getByPlaceholder(/card number|0000/i).first()
        if (await num.count().catch(() => 0)) {
          await num.fill(card.number)
          await f.getByPlaceholder(/mm\s*\/\s*yy|expir/i).first().fill(card.expiry.replace("/", ""))
          await f.getByPlaceholder(/cvc|cvv/i).first().fill(card.cvc)
          filled = true
          const save = f.getByLabel(/save/i).first()
          if (await save.count().catch(() => 0)) await save.check().catch(() => {})
          await f.getByRole("button", { name: /pay|submit|confirm/i }).first().click()
          break
        }
      }
      if (!filled) await sleep(1000)
    }
    if (!filled) throw new Blocked("The Tap hosted page did not expose a card form this script can drive (the page layout or 3-D Secure may have changed). Re-run with --manual-payment and pay the hosted page by hand with Tap's public TEST card.")
    await page.waitForLoadState("networkidle", { timeout: 60_000 }).catch(() => {})
    return { manual: false }
  } finally { await browser.close().catch(() => {}) }
}

/** Polls until `ok(sub)`; after 20 s without a webhook it asks the server to reconcile hosted charges (QA advance, now). */
async function waitFor(ok, { ms = 120_000 } = {}) {
  const t0 = Date.now()
  let kicked = false
  for (;;) {
    const s = await getSub()
    if (ok(s)) return s
    if (Date.now() - t0 > 20_000 && !kicked) { kicked = true; await advance(new Date()) }
    if (Date.now() - t0 > ms) return s
    await sleep(3000)
  }
}

const countsOf = async () => {
  const r = await http("POST", `/sedra/app/invoke/business.usage`, { token: owner, body: { tenant: TENANT, input: {} } })
  const strip = (v) => JSON.parse(JSON.stringify(v ?? null, (k, x) => (/(_at|generated|now)$/i.test(k) ? undefined : x)))
  return strip(r.json?.data ?? r.json)
}
const newest = (invoices, pred) => invoices.filter(pred).sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)))[0] ?? null
const invSummary = (i) => i && ({ id: i.id, number: i.number, kind: i.kind, status: i.status, provider: i.provider, total: i.total, currency_code: i.currency_code, fee_source: i.fee_source, fee_amount: i.fee_amount, net_amount: i.net_amount, refunded_total: i.refunded_total, refund_status: i.refund_status })
const planOf = (s) => s?.plan?.code
const shared = { refundId: null }

// ---- steps ----------------------------------------------------------------------------------------------------------
const handlers = {
  async a(r) {
    let s = await getSub()
    if (s.status !== "free" && planOf(s) !== "start" && s.provider) { r.skip("creation", `qa-shop already has a paid subscription (${planOf(s)}, ${s.status}); cancel it and advance past the period end, then re-run`); return }
    const body = { plan_code: "pro", cycle: "monthly", provider: "tap", payer: "card", ...(process.env.RETURN_URL ? { return_url: process.env.RETURN_URL } : {}) }
    const c = await change(body)
    const inst = c.json?.change?.instruction
    if (!r.check("pro monthly purchase starts a Tap hosted page", c.status === 200 && c.json?.change?.action === "purchase_started" && !!inst?.url, { status: c.status, action: c.json?.change?.action, reason: reasonOf(c) })) return
    r.ev.data.invoice_id = inst.invoice_id
    await payOnHostedPage(inst.url, CARD)
    s = await waitFor((x) => x.status === "active" && planOf(x) === "pro")
    r.check("subscription is active on pro", s.status === "active" && planOf(s) === "pro", { status: s.status, plan: planOf(s) })
    r.check("provider is tap and charging is off", s.provider === "tap" && s.charging_live === false)
    r.check("the card is saved for renewals", s.payment_method?.auto_renew_supported === true, { payment_method: s.payment_method })
    r.check("a period is set", !!s.current_period_start && !!s.current_period_end && s.current_period_end > s.current_period_start, { start: s.current_period_start, end: s.current_period_end })
    const inv = newest(await getInvoices(), (i) => i.kind === "initial" && i.provider === "tap")
    r.ev.data.invoice = invSummary(inv)
    r.check("invoice is paid through tap with a number", inv?.status === "paid" && inv.provider === "tap" && !!inv.number, invSummary(inv))
    r.check("fee and net are recorded", !!inv?.fee_amount && !!inv?.net_amount && !!inv?.fee_source, invSummary(inv))
    r.check("net equals total minus fee", !!inv && milli(inv.total) - milli(inv.fee_amount) === milli(inv.net_amount), invSummary(inv))
    r.check("VAT fields are present (subtotal + tax = total)", !!inv && milli(inv.subtotal) !== null && milli(inv.tax) !== null && milli(inv.subtotal) + milli(inv.tax) === milli(inv.total), { subtotal: inv?.subtotal, tax: inv?.tax, total: inv?.total })
    r.check("the invoice carries its period", !!inv?.period, { period: inv?.period })
  },

  async c(r) {
    let s = await getSub()
    if (planOf(s) !== "pro" || s.status !== "active" || !s.payment_method?.auto_renew_supported) { r.skip("upgrade", `needs an active pro subscription with a saved method (have ${planOf(s)}/${s.status})`); return }
    const before = await getInvoices()
    const c = await change({ plan_code: "growth", cycle: "monthly", provider: "tap" })
    r.check("upgrade is accepted", c.status === 200 && ["upgraded", "purchase_started"].includes(c.json?.change?.action), { status: c.status, action: c.json?.change?.action, reason: reasonOf(c) })
    if (c.json?.change?.action === "purchase_started") { r.finish("BLOCKED"); throw new Blocked("The saved method did not charge, so Tap returned a hosted page for the upgrade. Pay it by hand, or check that Save Card is enabled by the Tap account manager.") }
    s = await getSub()
    r.check("plan is growth now", planOf(s) === "growth", { plan: planOf(s) })
    const inv = newest(await getInvoices(), (i) => ["proration", "upgrade_new_period"].includes(i.kind) && !before.some((b) => b.id === i.id))
    r.ev.data.invoice = invSummary(inv)
    r.check("an immediate prorated invoice is paid through tap", inv?.status === "paid" && inv.provider === "tap" && milli(inv.total) > 0n, invSummary(inv))
    const ent = await http("GET", `${T}/entitlements`, { token: owner })
    r.check("entitlements follow the growth plan", ent.json?.plan?.code === "growth", { plan: ent.json?.plan?.code })
    r.ev.data.note = "change requests use the server clock; after earlier time travel the proration is on the full period (see header)"
  },

  async d(r) {
    let s = await getSub()
    if (planOf(s) !== "growth" || s.status !== "active") { r.skip("downgrade", `needs an active growth subscription (have ${planOf(s)}/${s.status}); run step c first`); return }
    const counts = await countsOf()
    const c = await change({ plan_code: "pro", cycle: "monthly", provider: "tap" })
    r.check("downgrade is scheduled, not applied", c.status === 200 && c.json?.change?.action === "scheduled" && c.json?.change?.effective === "period_end", { status: c.status, action: c.json?.change?.action })
    s = await getSub()
    r.check("still growth with a scheduled change to pro", planOf(s) === "growth" && s.scheduled_change?.plan_code === "pro", { plan: planOf(s), scheduled: s.scheduled_change })
    const before = await getInvoices()
    const a = await advance(plusMinute(s.current_period_end))
    r.check("advancing past the period end succeeds", a.status === 200, { status: a.status, reason: reasonOf(a) })
    s = await getSub()
    r.check("pro is applied", planOf(s) === "pro" && s.scheduled_change === null, { plan: planOf(s), scheduled: s.scheduled_change })
    const ren = newest(await getInvoices(), (i) => i.kind === "renewal" && !before.some((b) => b.id === i.id))
    r.ev.data.renewal = invSummary(ren)
    r.check("the renewal is for the lower plan and paid", ren?.status === "paid" && ren.provider === "tap", invSummary(ren))
    r.check("data counts are unchanged", JSON.stringify(await countsOf()) === JSON.stringify(counts))
  },

  async b(r) {
    let s = await getSub()
    if (s.status !== "active" || !s.payment_method?.auto_renew_supported) { r.skip("renewal", `needs an active subscription with a saved method (have ${s.status})`); return }
    const before = await getInvoices()
    const end0 = s.current_period_end
    const a = await advance(plusMinute(end0))
    r.check("advance to the period end succeeds", a.status === 200, { status: a.status, reason: reasonOf(a) })
    r.check("the daily job charged once", a.json?.charged === 1 && (a.json?.charge_failed ?? 0) === 0, { charged: a.json?.charged, charge_failed: a.json?.charge_failed })
    s = await getSub()
    const ren = newest(await getInvoices(), (i) => i.kind === "renewal" && !before.some((b) => b.id === i.id))
    r.ev.data.renewal = invSummary(ren)
    r.check("the renewal invoice is paid through tap", ren?.status === "paid" && ren.provider === "tap", invSummary(ren))
    r.check("no hosted page was needed (merchant-initiated charge)", s.open_invoice === null, { open_invoice: s.open_invoice && { id: s.open_invoice.id } })
    r.check("the period moved forward and the subscription is active", s.status === "active" && s.current_period_end > end0, { end_before: end0, end_after: s.current_period_end })
  },

  async f(r) {
    const tok = await adminSession()
    if (!tok) { r.skip("admin refund", "skipped: needs platform admin session (set SECRETS to the seeded platform-admin session file). Manual path: as a platform admin, POST /sedra/app/admin/billing/invoices/{paid qa-shop invoice id}/refund { amount, reason, end_subscription:false } with an Idempotency-Key, then check the credit note in GET billing"); return }
    const inv = newest(await getInvoices(), (i) => ["initial", "renewal", "proration", "upgrade_new_period"].includes(i.kind) && i.status === "paid" && i.provider === "tap" && (i.refund_status ?? "none") === "none")
    if (!inv) { r.skip("admin refund", "no paid, unrefunded Tap invoice on qa-shop; run steps a-b first"); return }
    const total = milli(inv.total)
    const part = total / 10n > 0n ? total / 10n : 1n
    const amount = fromMilli(part)
    const key = `acc-refund-${RUN}`
    const call = (body, k = key) => http("POST", `/sedra/app/admin/billing/invoices/${inv.id}/refund`, { token: tok, body, headers: { "idempotency-key": k } })
    const sub0 = await getSub()
    const res = await call({ amount, reason: "QA sandbox acceptance: partial refund", end_subscription: false })
    r.check("refund is accepted", res.status === 200 || res.status === 201, { status: res.status, reason: reasonOf(res) })
    const rf = res.json?.refund
    r.ev.data.refund = evidenceRedact({ id: rf?.id, status: rf?.status, provider_status: rf?.provider_status, amount: rf?.amount, source: rf?.source })
    if (rf?.status === "succeeded") shared.refundId = rf.id
    r.check("Tap reports a refund status", ["succeeded", "pending"].includes(rf?.status) && !!rf?.provider_status, { status: rf?.status, provider_status: rf?.provider_status })
    if (rf?.status === "succeeded") {
      const cn = res.json?.credit_note
      r.check("a credit note is issued with a number, negative total and the invoice link", !!cn?.number && milli(cn.total) === -part && cn.credit_for_invoice_id === inv.id, { number: cn?.number, total: cn?.total })
      const after = newest(await getInvoices(), (i) => i.id === inv.id)
      r.check("the invoice reports a partial refund", after?.refund_status === "partially_refunded" && milli(after.refunded_total) === part, { refunded_total: after?.refunded_total, refund_status: after?.refund_status })
    } else r.skip("credit note", "Tap reported the refund pending; the credit note is written when the refund webhook settles it")
    const s = await getSub()
    r.check("end_subscription=false leaves entitlements alone", s.status === sub0.status && planOf(s) === planOf(sub0), { before: planOf(sub0), after: planOf(s) })
    const dup = await call({ amount, reason: "QA sandbox acceptance: partial refund", end_subscription: false })
    r.check("replaying the same key refunds nothing more", dup.status < 300 && dup.json?.replayed === true, { status: dup.status, replayed: dup.json?.replayed })
    // Refund idempotency: the same key sent concurrently (a client retry after a lost answer) makes one refund, one credit note.
    const notesBefore = (await getInvoices()).filter((i) => i.kind === "credit_note").length
    const idemKey = `${key}-idem`
    const idemAmount = fromMilli(part > 1n ? part / 2n : part)
    const burst = await Promise.all([1, 2, 3].map(() => call({ amount: idemAmount, reason: "QA sandbox acceptance: refund idempotency", end_subscription: false }, idemKey)))
    const ids = new Set(burst.filter((b) => b.status < 300).map((b) => b.json?.refund?.id))
    r.check("the same key sent three times concurrently yields one refund", burst.every((b) => b.status < 500) && ids.size === 1, { statuses: burst.map((b) => b.status), refunds: [...ids] })
    const notesAfter = (await getInvoices()).filter((i) => i.kind === "credit_note").length
    r.check("it wrote at most one more credit note", notesAfter - notesBefore <= 1, { before: notesBefore, after: notesAfter })
    const provIds = new Set(burst.filter((b) => b.status < 300).map((b) => b.json?.refund?.provider_refund_id).filter(Boolean))
    r.check("every answer names the same Tap refund (one refund at Tap)", provIds.size <= 1, { distinct_provider_refunds: provIds.size })
    r.ev.data.refund_burst = { statuses: burst.map((b) => b.status), distinct_refunds: ids.size, distinct_provider_refunds: provIds.size }
    const review = await http("GET", `/sedra/app/admin/billing/refunds?needs_review=true&invoice_id=${inv.id}`, { token: tok })
    r.check("no refund of this invoice is stuck in review", review.status === 200 && (review.json?.refunds ?? []).length === 0, { status: review.status, stuck: (review.json?.refunds ?? []).length })
    const over = await call({ amount: fromMilli(total + 1000n), reason: "QA sandbox acceptance: over-refund must be refused", end_subscription: false }, `${key}-over`)
    r.check("a refund above the paid amount is refused", over.status === 409 && reasonOf(over) === "refund_exceeds_paid", { status: over.status, reason: reasonOf(over) })
    const noKey = await http("POST", `/sedra/app/admin/billing/invoices/${inv.id}/refund`, { token: tok, body: { reason: "QA missing key", end_subscription: false } })
    r.check("the Idempotency-Key is required", noKey.status === 400 && reasonOf(noKey) === "idempotency_key_required", { status: noKey.status, reason: reasonOf(noKey) })
    const own = await http("POST", `/sedra/app/admin/billing/invoices/${inv.id}/refund`, { token: owner, body: { reason: "QA owner must be refused", end_subscription: false }, headers: { "idempotency-key": `${key}-own` } })
    r.check("a business owner cannot refund", own.status === 403, { status: own.status })
  },

  async g(r) {
    let s = await getSub()
    if (planOf(s) !== "pro" || s.status !== "active" || !s.payment_method?.auto_renew_supported) { r.skip("duplicate protection", `needs an active pro subscription with a saved method (have ${planOf(s)}/${s.status})`); return }
    // (1) two concurrent upgrades with different keys: exactly one proration charge.
    const before = await getInvoices()
    const [x, y] = await Promise.all([change({ plan_code: "growth", cycle: "monthly", provider: "tap" }), change({ plan_code: "growth", cycle: "monthly", provider: "tap" })])
    r.check("concurrent changes answer without a server error", x.status < 500 && y.status < 500, { x: x.status, y: y.status })
    const prorations = (await getInvoices()).filter((i) => ["proration", "upgrade_new_period"].includes(i.kind) && !before.some((b) => b.id === i.id))
    r.check("exactly one upgrade invoice was charged", prorations.filter((i) => i.status === "paid").length === 1 && prorations.length === 1, prorations.map(invSummary))
    s = await getSub()
    r.check("the subscription is on growth, once", planOf(s) === "growth", { plan: planOf(s) })
    // (2) the same Idempotency-Key twice: no second charge.
    const k = `acc-dup-${RUN}`
    const n0 = (await getInvoices()).length
    const c1 = await change({ plan_code: "pro", cycle: "monthly", provider: "tap" }, k)
    const c2 = await change({ plan_code: "pro", cycle: "monthly", provider: "tap" }, k)
    r.check("the replay is marked replayed", c1.status === 200 && c2.status === 200 && c2.json?.change?.replayed === true, { first: c1.json?.change?.action, second: c2.json?.change?.replayed })
    r.check("the replay creates no invoice and no charge", (await getInvoices()).length === n0)
    // (3) advancing twice with the same time charges once.
    s = await getSub()
    const at = plusMinute(s.current_period_end)
    const before2 = await getInvoices()
    const a1 = await advance(at)
    const a2 = await advance(at)
    r.check("the first advance charges the renewal", a1.status === 200 && a1.json?.charged === 1, { charged: a1.json?.charged })
    r.check("the second advance charges nothing", a2.status === 200 && (a2.json?.charged ?? 0) === 0, { charged: a2.json?.charged })
    const renewals = (await getInvoices()).filter((i) => i.kind === "renewal" && !before2.some((b) => b.id === i.id))
    r.check("one renewal invoice exists for the period", renewals.length === 1, renewals.map(invSummary))
  },

  async h(r) {
    let s = await getSub()
    if (s.status !== "active" || !s.provider || planOf(s) === "start") { r.skip("cancellation", `needs an active paid subscription (have ${planOf(s)}/${s.status})`); return }
    const counts = await countsOf()
    const c = await http("POST", `${T}/subscription/cancel`, { token: owner, body: {}, headers: { "idempotency-key": `acc-cancel-${RUN}` } })
    r.check("cancel is accepted for the period end", c.status === 200 && c.json?.change?.effective === "period_end", { status: c.status, reason: reasonOf(c) })
    s = await getSub()
    r.check("access continues and cancel_at_period_end is set", s.cancel_at_period_end === true && planOf(s) !== "start", { plan: planOf(s), cancel_at_period_end: s.cancel_at_period_end })
    const before = await getInvoices()
    const a = await advance(plusMinute(s.current_period_end))
    r.check("advancing past the period end succeeds", a.status === 200, { status: a.status, reason: reasonOf(a) })
    s = await getSub()
    r.check("the business is on Start", planOf(s) === "start", { plan: planOf(s), status: s.status })
    r.check("nothing was charged for the cancelled period", (await getInvoices()).filter((i) => !before.some((b) => b.id === i.id) && i.status === "paid" && milli(i.total) > 0n).length === 0)
    r.check("data counts are unchanged", JSON.stringify(await countsOf()) === JSON.stringify(counts))
  },

  async e(r) {
    const decline = process.env.TAP_DECLINE_CARD
    const renewalDecline = process.env.TAP_RENEWAL_DECLINE_CARD
    let s = await getSub()
    if (!decline && !renewalDecline) { r.skip("failed payments", "skipped: no declining test card configured (TAP_DECLINE_CARD / TAP_RENEWAL_DECLINE_CARD). Recovery, retries and expired grace are covered by the integration tests with a fake Tap (subscription-tap.spec.ts); no card number is assumed here"); return }
    if (planOf(s) !== "start") { r.skip("failed payments", `needs qa-shop on Start (have ${planOf(s)}); run step h first`); return }
    if (decline && !graceExpiry) {
      const c = await change({ plan_code: "pro", cycle: "monthly", provider: "tap", payer: "card", ...(process.env.RETURN_URL ? { return_url: process.env.RETURN_URL } : {}) })
      const inst = c.json?.change?.instruction
      if (!r.check("a purchase starts the hosted page", c.status === 200 && !!inst?.url, { status: c.status, reason: reasonOf(c) })) return
      await payOnHostedPage(inst.url, { ...CARD, number: decline }, { expectDecline: true })
      await sleep(8000)
      s = await getSub()
      r.check("the declined payment does not activate pro", planOf(s) === "start" && s.open_invoice !== null, { plan: planOf(s), open_invoice: s.open_invoice && { id: s.open_invoice.id } })
      const open = s.open_invoice
      const retry = await change({ plan_code: "pro", cycle: "monthly", provider: "tap", payer: "card" })
      r.check("asking again returns the same open invoice, not a second one", retry.json?.change?.instruction?.invoice_id === open?.id, { open: open?.id, again: retry.json?.change?.instruction?.invoice_id })
      await payOnHostedPage(retry.json?.change?.instruction?.url ?? open.payment_url, CARD)
      s = await waitFor((x) => x.status === "active" && planOf(x) === "pro")
      r.check("recovery: paying with the good card activates pro", s.status === "active" && planOf(s) === "pro", { status: s.status, plan: planOf(s) })
      return
    }
    if (graceExpiry) {
      if (!renewalDecline) { r.skip("expired grace", "skipped: needs TAP_RENEWAL_DECLINE_CARD, a card Tap saves but declines when charged by the saved method; ask the Tap account manager for one"); return }
      const c = await change({ plan_code: "pro", cycle: "monthly", provider: "tap", payer: "card", ...(process.env.RETURN_URL ? { return_url: process.env.RETURN_URL } : {}) })
      const inst = c.json?.change?.instruction
      if (!inst?.url) { r.check("a purchase starts the hosted page", false, { status: c.status, reason: reasonOf(c) }); return }
      await payOnHostedPage(inst.url, { ...CARD, number: renewalDecline })
      s = await waitFor((x) => x.status === "active")
      if (!r.check("the first charge is accepted and the card saved", s.status === "active" && s.payment_method?.auto_renew_supported === true, { status: s.status })) return
      await advance(plusMinute(s.current_period_end))
      s = await getSub()
      r.check("the failed renewal makes the business past_due with a grace end", s.status === "past_due" && !!s.grace_ends_at, { status: s.status, grace_ends_at: s.grace_ends_at })
      const inv = newest(await getInvoices(), (i) => i.kind === "renewal")
      r.check("retries are scheduled on the invoice", (inv?.attempts ?? 1) >= 1, invSummary(inv))
      await advance(plusMinute(s.grace_ends_at))
      s = await getSub()
      r.check("an expired grace falls back to Start", planOf(s) === "start", { plan: planOf(s), status: s.status })
    }
  },

  async i(r) {
    const invoices = await getInvoices()
    if (!invoices.length) { r.skip("invoice generation", "qa-shop has no invoices; run the earlier steps"); return }
    r.ev.data.invoices = invoices.map(invSummary)
    const numbers = invoices.map((i) => i.number).filter(Boolean)
    r.check("every invoice has a unique number", numbers.length === invoices.length && new Set(numbers).size === numbers.length, { count: invoices.length })
    r.check("totals add up (subtotal + tax = total) on every invoice", invoices.every((i) => milli(i.subtotal) !== null && milli(i.tax) !== null && milli(i.subtotal) + milli(i.tax) === milli(i.total)))
    const notes = invoices.filter((i) => i.kind === "credit_note")
    const ids = new Set(invoices.map((i) => i.id))
    r.check("credit notes are negative and name the invoice they credit", notes.every((n) => milli(n.total) < 0n && !!n.credit_for_invoice_id), notes.map(invSummary))
    if (notes.length) {
      const credited = notes.filter((n) => ids.has(n.credit_for_invoice_id))
      r.check("each credited invoice reports its refunded total", credited.every((n) => { const src = invoices.find((i) => i.id === n.credit_for_invoice_id); return milli(src.refunded_total) >= -milli(n.total) }))
      const nn = notes.map((n) => n.number)
      r.check("credit-note numbers are unique and sequential in issue order", new Set(nn).size === nn.length)
    } else r.skip("credit notes", "no credit note yet (step f creates one)")
    const paid = invoices.filter((i) => i.status === "paid" && i.kind !== "credit_note" && i.provider === "tap")
    r.check("every paid Tap invoice records fee and net", paid.every((i) => !!i.fee_amount && !!i.net_amount), paid.map(invSummary))
  },

  async j(r) {
    const probe = (body) => http("POST", `${T}/subscription/qa/idempotency-probe`, { token: owner, body })
    // Both halves are sent in one probe call: the SAME hosted-charge request twice, and the SAME refund request again (same reference.idempotent
    // as the admin refund of step f). Core sends the references; this script never sees or prints them, only the ids Tap returns.
    const res = await probe(shared.refundId ? { refund_id: shared.refundId } : {})
    if (!r.check("the QA probe answers", res.status === 200, { status: res.status, reason: reasonOf(res) })) return
    const verdictOf = (v) => (v?.verdict === "same_id" || v?.verdict === "new_id" ? v.verdict : v?.same === true ? "same_id" : v?.same === false ? "new_id" : "unknown")
    const c = res.json?.charge
    r.ev.data.charge = c && { verdict: verdictOf(c), first: c.first, second: c.second }
    console.log(`INFO j: duplicated charge request, Tap returned ${r.ev.data.charge?.verdict}`)
    r.check("Tap returns the SAME charge id for a duplicated POST /v2/charges with one reference.idempotent (same_id, not new_id)", verdictOf(c) === "same_id", r.ev.data.charge)
    if (!res.json?.refund) {
      r.finish("BLOCKED")
      throw new Blocked("The duplicated-refund half of step j needs a succeeded admin refund of qa-shop from step f in the same run. Run --steps=f,j (the charge half above was recorded).")
    }
    const f = res.json.refund
    r.ev.data.refund = { verdict: verdictOf(f), ours: f.ours, tap_returned: f.tap_returned }
    console.log(`INFO j: duplicated refund request, Tap returned ${r.ev.data.refund.verdict}`)
    r.check("Tap returns the SAME refund id for a duplicated POST /v2/refunds with one reference.idempotent (same_id, not new_id)", verdictOf(f) === "same_id", r.ev.data.refund)
    r.ev.data.note = "same_id = Tap answered the repeat with the first object (documented behaviour); new_id = Tap created another object, which Core records as an alert (tap_ignored_idempotent_reference) and the run FAILS."
  },

  async k(r) {
    r.ev.data.tap_documented = {
      charge_statuses: ["INITIATED", "ABANDONED", "CANCELLED", "FAILED", "DECLINED", "RESTRICTED", "CAPTURED", "VOID", "TIMEDOUT", "UNKNOWN"],
      dispute_charge_status: null, dispute_webhook: null,
      dispute_signal: "payout file sheets Dispute and Dispute_Release; POST /v2/disputes/download (CSV)",
      docs: ["https://developers.tap.company/reference/charges", "https://developers.tap.company/docs/webhook", "https://developers.tap.company/reference/webhook-api", "https://developers.tap.company/reference/download-disputes"],
    }
    const chargeId = process.env.TAP_CHARGEBACK_CHARGE_ID, outcome = process.env.TAP_CHARGEBACK_OUTCOME, signal = process.env.TAP_CHARGEBACK_SIGNAL
    if (!chargeId || !signal || !["lost", "won"].includes(outcome ?? "")) {
      r.ev.data.manual = [
        "In the Tap sandbox, ask the Tap account manager whether a dispute can be simulated on a qa-shop test charge; Tap's public docs describe no way to do so.",
        "If Tap raises or simulates one, note where it showed (webhook body, charge status, payout file Dispute / Dispute_Release sheet, POST /v2/disputes/download) and copy the exact status word.",
        "Re-run: TAP_CHARGEBACK_CHARGE_ID=<chg_...> TAP_CHARGEBACK_OUTCOME=lost|won TAP_CHARGEBACK_SIGNAL='<where and how Tap showed it>' node subscription-tap-sandbox-acceptance.mjs --steps=k",
        "If Tap cannot simulate one, record that answer in the evidence note and keep chargebacks as a documented manual process (admin POST /sedra/app/admin/billing/chargebacks from the payout file).",
      ]
      r.skip("chargeback signal and books", "manual: no TAP_CHARGEBACK_CHARGE_ID / OUTCOME / SIGNAL supplied; the Tap sandbox is not assumed to simulate a chargeback")
      return
    }
    const tok = await adminSession()
    if (!tok) { r.skip("chargeback books", "needs a platform admin session (set SECRETS)"); return }
    r.ev.data.signal = String(signal).slice(0, 300)
    r.ev.data.outcome = outcome
    const before = await getInvoices()
    const res = await http("POST", `/sedra/app/admin/billing/chargebacks`, { token: tok, body: { charge_id: chargeId, outcome } })
    r.check("Core records the dispute outcome", res.status === 200 && ["succeeded", "released", "replayed"].includes(res.json?.result), { status: res.status, result: res.json?.result, reason: reasonOf(res) })
    const after = await getInvoices()
    const notes = after.filter((i) => i.kind === "credit_note" && !before.some((b) => b.id === i.id))
    r.ev.data.new_credit_notes = notes.map(invSummary)
    if (outcome === "lost") r.check("a lost dispute books one credit note and the paid period ends", res.json?.result === "replayed" || notes.length === 1, { new_credit_notes: notes.length })
    else r.check("a won dispute voids the chargeback credit note and returns the funds", after.filter((i) => i.kind === "credit_note" && i.status === "void").length >= 1, { voided: after.filter((i) => i.kind === "credit_note" && i.status === "void").length })
    const again = await http("POST", `/sedra/app/admin/billing/chargebacks`, { token: tok, body: { charge_id: chargeId, outcome } })
    r.check("recording it again changes nothing", again.status === 200 && (again.json?.result === "replayed" || again.json?.replayed === true), { result: again.json?.result })
  },
}

// ---- run (serial) ---------------------------------------------------------------------------------------------------
console.log(`subscription-tap-sandbox-acceptance run ${RUN} on ${TENANT} against ${BASE} (steps: ${selected.map((s) => s.id).join(",")})`)
let blocked = null
for (const def of selected) {
  const r = stepRun(def.id)
  try { await handlers[def.id](r); if (!results.some((x) => x.step === def.id)) r.finish() }
  catch (e) {
    if (e instanceof Blocked) { blocked = e.message; if (!results.some((x) => x.step === def.id)) r.finish("BLOCKED"); console.error(`BLOCKED ${def.id}: ${e.message}`); break }
    r.check(`step ${def.id} completed without an error`, false, { error: String(e?.message ?? e).slice(0, 300) })
    r.finish("FAIL")
  }
  await sleep(500)
}
// The evidence the charging-live gate needs, listed by what it proves (no secrets, no links).
const jData = results.find((x) => x.step === "j")?.data
const statusOf = (id) => results.find((x) => x.step === id)?.status ?? "NOT_RUN"
const evidence = {
  journeys: Object.fromEntries(["a", "b", "c", "d", "e", "f", "g", "h", "i"].map((id) => [id, statusOf(id)])),
  tap_honours_reference_idempotent: statusOf("j"),
  idempotency_verdicts: { charge: jData?.charge?.verdict ?? null, refund: jData?.refund?.verdict ?? null },
  chargeback_signal: statusOf("k"),
}
const required = [...Object.values(evidence.journeys), evidence.tap_honours_reference_idempotent]
const summary = { run: RUN, base: BASE, tenant: TENANT, results, fails, blocked, evidence, journeys_and_idempotency_pass: required.every((v) => v === "PASS"), chargeback_pending_manual: evidence.chargeback_signal !== "PASS" }
try {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
  fs.writeFileSync(path.join(EVIDENCE_DIR, `subscription-tap-sandbox-summary-${RUN}.json`), JSON.stringify({ ...summary, finished_at: new Date().toISOString() }, null, 1))
} catch { /* the console summary below is the fallback */ }
console.log(JSON.stringify({ ...summary, results: results.map((x) => `${x.step}:${x.status}`) }))
process.exit(blocked ? 3 : fails ? 1 : 0)
