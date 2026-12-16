#!/usr/bin/env node
/**
 * AI website editing acceptance (QA Shop only; docs/contracts/website-editing.md). The target experience: AI changes
 * branding, navigation and content in the DRAFT in one call (persisted, nothing live), dry run and validate agree, an
 * advisory overrun is a warning, a mandatory violation (bad contrast, external link) is an error, a preview link is
 * created, an AI publish only creates an approval that the owner rejects, and the draft ends back at the published site.
 *   BASE_URL=... SECRETS=/root/.config/sedra/qa-prod-qaonly.json DEV_AUTH_SECRET=... ALLOW_DEMO_MUTATIONS=1 node website-editing-acceptance.mjs
 * Never touches another business (guardSecrets refuses the live store); writes only the qa-shop draft.
 */
import { guardSecrets } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"
import crypto from "node:crypto"
import { approvalCleanup } from "./lib/approval-cleanup.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const S = await loadFixtures()
{
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)
  if (!local && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write against ${BASE} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
  guardSecrets(S, { local: true })
}
const T = "qa-shop"
const OP = S.api_clients.operator.token
const rid = () => crypto.randomBytes(6).toString("hex")
let failed = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
async function check(name, fn) { try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) } }
async function http(method, path, { token, body } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const j = await r.json().catch(() => null)
    if (r.status === 429 && i < 8) { await new Promise((res) => setTimeout(res, Math.min(65_000, (j?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json: j }
  }
}
const ai = (cap, input = {}, { write = false, dry = false } = {}) => http("POST", `/sedra/agent/invoke/${cap}`, { token: OP, body: { tenant: T, input, ...(write || dry ? { idempotency_key: `we-${rid()}` } : {}), ...(dry ? { dry_run: true } : {}) } })
async function signIn(email) {
  for (let i = 0; i < 8; i++) {
    const r = await http("POST", "/sedra/app/auth/dev", { body: { secret: process.env.DEV_AUTH_SECRET, email, device_name: "website-editing" } })
    if (r.json?.access_token) return r.json.access_token
    await new Promise((res) => setTimeout(res, 10_000))
  }
  throw new Error("sign-in failed")
}
const owner = await signIn(process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test")
const approvals_ = approvalCleanup({ base: BASE, token: owner, suite: "website-editing-acceptance" })
await approvals_.snapshot()
const discard = () => http("POST", `/sedra/app/businesses/${T}/website/draft/discard`, { token: owner, body: {} })
const get = async () => (await ai("website.get")).json.data
const codes = (xs) => (xs ?? []).map((x) => x.code)
const unique = Date.now().toString(36)

try {
  const start = await get()
  const published = start.published_version ?? 0

  await check("one update_draft applies branding, navigation and content; persisted in the draft, nothing live", async () => {
    const patch = {
      branding: { colors: { primary: "#0B3D2E" }, radius: "14px", motion: "subtle", header: { style: "light" } },
      navigation: { header: [{ label: { en: "Shop", ar: "تسوق" }, href: "/products" }], footer: [] },
      announcement: { en: `Free delivery ${unique}` },
      seo: { description: { en: "Quality goods, delivered." } },
    }
    const w = await ai("website.update_draft", { patch, if_revision: start.draft_revision }, { write: true })
    assert(w.json?.ok === true, `update ${w.status} ${JSON.stringify(w.json).slice(0, 300)}`)
    const g = await get()
    assert(g.draft.branding.colors.primary === "#0B3D2E" && g.draft.branding.radius === "14px" && g.draft.branding.motion === "subtle", "branding not persisted")
    assert(g.draft.branding.store_name?.en === start.draft.branding.store_name?.en, "profile-owned name changed")
    assert(g.draft.navigation.header[0].href === "/products" && g.draft.announcement.en === `Free delivery ${unique}`, "navigation or content not persisted")
    assert((g.published_version ?? 0) === published, "a draft edit published something")
  })

  await check("dry run and validate_draft give the same outcome", async () => {
    const patch = { announcement: { en: "x".repeat(150) } } // advisory: over the 90-character recommendation, under the schema maximum
    const d = (await ai("website.update_draft", { patch }, { dry: true })).json
    const v = (await ai("website.validate_draft", { patch })).json
    const p = d.data.preview
    assert(p.valid === true && v.data.valid === true, `valid ${p.valid} ${v.data.valid}`)
    assert(p.validation.valid === p.valid, "nested validation contradicts the top level")
    assert(JSON.stringify(p.issues) === JSON.stringify(v.data.issues) && JSON.stringify(p.warnings) === JSON.stringify(v.data.warnings), "dry run and validate differ")
    assert(codes(p.warnings).includes("text_too_long"), `advisory overrun is not a warning: ${JSON.stringify(p.warnings)}`)
  })

  await check("an advisory overrun is saved with a warning", async () => {
    const g = await get()
    const w = await ai("website.update_draft", { patch: { announcement: { en: "y".repeat(150) } }, if_revision: g.draft_revision }, { write: true })
    assert(w.json?.ok === true && codes(w.json.data.validation_warnings).includes("text_too_long"), JSON.stringify(w.json).slice(0, 300))
  })

  for (const [name, patch, code] of [
    ["bad contrast is an error", { branding: { colors: { text: "#CCCCCC" } } }, "contrast_insufficient"],
    ["an external link is an error", { navigation: { header: [{ label: { en: "Out" }, href: "https://evil.example/x" }], footer: [] } }, "link_not_allowed"],
    ["contact details belong to the business profile", { contact: { phone: "+97300000000" } }, "profile_owned_key"],
  ]) {
    await check(`mandatory: ${name} (dry run and write)`, async () => {
      const g = await get()
      const d = (await ai("website.update_draft", { patch }, { dry: true })).json.data.preview
      assert(d.valid === false && codes(d.issues).includes(code), `dry run ${JSON.stringify(d.issues)}`)
      const w = await ai("website.update_draft", { patch, if_revision: g.draft_revision }, { write: true })
      assert(w.status === 400 && w.json.error.details.reason === "draft_validation_failed" && codes(w.json.error.details.issues).includes(code), `write ${w.status} ${JSON.stringify(w.json).slice(0, 200)}`)
      assert((await get()).draft_revision === g.draft_revision, "a refused write changed the draft")
    })
  }

  await check("website.schema publishes the editing contract", async () => {
    const ec = (await ai("website.schema", { part: "contract" })).json.data.editing_contract
    assert(ec.codes.contrast_insufficient.severity === "error" && ec.codes.too_many_items.severity === "warning" && ec.keys.ai_editable_in_draft.includes("branding"), "contract incomplete")
  })

  await check("preview link is created; publish by AI only creates an approval; the owner rejects it", async () => {
    const pv = await ai("website.preview_link", {}, { write: true })
    assert(pv.json?.ok && /preview=/.test(pv.json.data.preview_url ?? "preview="), JSON.stringify(pv.json).slice(0, 200))
    const pub = await ai("website.publish", {}, { write: true })
    assert(pub.status === 202 && pub.json.status === "pending_approval", `publish ${pub.status}`)
    assert((await get()).published_version === start.published_version, "publish happened without approval")
    const rej = await http("POST", `/sedra/app/approvals/${pub.json.approval_id}/decide`, { token: owner, body: { decision: "reject" } })
    assert(rej.json?.status === "rejected", JSON.stringify(rej.json).slice(0, 200))
    assert((await get()).published_version === start.published_version, "rejected publish changed the live site")
  })
} finally {
  // Leave qa-shop as published: the draft goes back to the published site.
  const d = await discard()
  const back = (await ai("website.diff")).json?.data
  if (d.status === 200 && back?.has_changes === false) console.log("  ok   qa-shop draft discarded back to published")
  else { failed++; console.log(`  FAIL cleanup: discard ${d.status}; has_changes=${back?.has_changes}${d.status === 409 ? " (qa-shop was never published: publish it once, then re-run)" : ""}`) }
}
console.log(failed ? `${failed} failed` : "all passed")
await approvals_.cleanup()
process.exit(failed ? 1 : 0)
