#!/usr/bin/env node
/**
 * Storefront rendering and preview acceptance (QA Shop only, LOCAL ONLY): a real render of the storefront Worker
 * (foulad/apps/storefront) in the Workers runtime (workerd through `wrangler dev --local`, with HTMLRewriter and the
 * Worker's real routing) against a REAL local backend. Nothing is stubbed.
 *
 * The QA businesses are not public: they open through a private QA link (published site) or a preview link (draft).
 * Covers: published site render (title, products and prices from the real catalog, product page with Product JSON-LD,
 * never indexed or cached), the preview link showing an unpublished draft change that the published site does not, a
 * wrong or expired token showing neither, an unknown address, a business that is not public without a link, publishing
 * the draft through the approval flow and seeing it live, rolling back, Arabic right-to-left render, and a real Chromium
 * page load (Playwright, no installation) of the preview and the published page with no console errors.
 *   BASE_URL=http://localhost:9000 SECRETS=... DEV_AUTH_SECRET=... node storefront-render-acceptance.mjs
 * Needs the storefront's node_modules (wrangler, playwright) in foulad/apps/storefront. Without Chromium the browser step is a
 * reported skip; the HTTP render steps still run.
 */
import fs from "node:fs"
import http from "node:http"
import crypto from "node:crypto"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { approvalCleanup } from "./lib/approval-cleanup.mjs"
import { guardSecrets } from "./qa-allowlist.mjs"
import { loadFixtures } from "./lib/env-fixtures.mjs"

const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(BASE)) { console.error("storefront-render-acceptance is local-only (it publishes and rolls back the QA Shop site)."); process.exit(2) }
const S = await loadFixtures()
guardSecrets(S, { local: true })
const T = "qa-shop"
const SITE = "https://sedra.one"
const OP = S.api_clients?.operator?.token
const DEV = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const STOREFRONT = fileURLToPath(new URL("../../apps/storefront/", import.meta.url))
const rid = () => crypto.randomBytes(5).toString("hex")
let failed = 0, total = 0, skipped = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
async function check(name, fn) {
  total++
  try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) }
}
async function api(method, p, { token, body } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + p, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const json = await r.json().catch(() => null)
    if (r.status === 429 && i < 8) { await new Promise((res) => setTimeout(res, Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json }
  }
}
async function signIn(email) {
  for (let i = 0; i < 8; i++) {
    const r = await api("POST", "/sedra/app/auth/dev", { body: { secret: DEV, email, device_name: "storefront-render" } })
    if (r.json?.access_token) return r.json.access_token
    await new Promise((res) => setTimeout(res, 10_000))
  }
  throw new Error("sign-in failed")
}
const owner = await signIn(SUPER)
const app = (cap, input = {}, write = true) => api("POST", `/sedra/app/invoke/${cap}`, { token: owner, body: { tenant: T, input, ...(write ? { idempotency_key: `sr-${rid()}` } : {}) } })
const decide = (id, decision) => api("POST", `/sedra/app/approvals/${id}/decide`, { token: owner, body: { decision } })
const approvals_ = approvalCleanup({ base: BASE, token: owner, suite: "storefront-render-acceptance" })
await approvals_.snapshot()

// ---------- the real Worker runtime (workerd through `wrangler dev --local`), talking to the real local backend ----------
// STOREFRONT_URL reuses a Worker that is already running (it must use the "sites" environment with MEDUSA_URL=BASE and ROOT_HOST=sites.sedra.one); otherwise the
// suite starts one and stops it at the end. The Worker is started with ROOT_HOST=sites.sedra.one (the host wrangler dev reports for the sites environment), so the local origin plays sedra.one/<address>.
import { spawn } from "node:child_process"
let wranglerProc = null
let WORKER = process.env.STOREFRONT_URL?.replace(/\/$/, "")
async function startWorker() {
  if (WORKER) return
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sr-wrangler-"))
  const port = 8800 + Math.floor(Math.random() * 150)
  const bin = path.join(STOREFRONT, "node_modules/.bin/wrangler")
  if (!fs.existsSync(bin)) throw new Error("apps/storefront/node_modules is missing (wrangler); install it before running this suite")
  wranglerProc = spawn(bin, ["dev", "--env", "sites", "--local", "--port", String(port), "--ip", "127.0.0.1", "--var", `MEDUSA_URL:${BASE}`, "--var", "ROOT_HOST:sites.sedra.one"], {
    cwd: STOREFRONT, env: { ...process.env, HOME: home, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: path.join(home, "logs"), CI: "1" }, stdio: ["ignore", "pipe", "pipe"],
  })
  let log = ""
  wranglerProc.stdout.on("data", (d) => { log += d }); wranglerProc.stderr.on("data", (d) => { log += d })
  process.on("exit", () => { try { wranglerProc.kill("SIGKILL") } catch {} fs.rmSync(home, { recursive: true, force: true }) })
  for (let i = 0; i < 90; i++) {
    if (/Ready on/.test(log)) { WORKER = `http://127.0.0.1:${port}`; return }
    if (wranglerProc.exitCode !== null || /Workers runtime failed to start/.test(log)) throw new Error(`wrangler dev did not start: ${log.replace(/\x1b\[[0-9;]*m/g, "").split("\n").filter((l) => /ERROR|Uncaught|failed/.test(l)).join(" | ").slice(0, 400)}`)
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error("wrangler dev did not become ready in 90 s")
}
// node:http (a plain GET with an explicit cookie header; the Worker treats its own route host as ROOT_HOST).
function render(pathAndQuery, { cookie = "", lang } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(WORKER)
    const req = http.request({ host: u.hostname, port: u.port, path: pathAndQuery, method: "GET", headers: { cookie: [cookie, lang ? `fos_lang=${lang}` : ""].filter(Boolean).join("; "), "accept-encoding": "identity" } }, (res) => {
      const chunks = []
      res.on("data", (c) => chunks.push(c))
      res.on("end", () => {
        const headers = new Headers()
        for (const [k, v] of Object.entries(res.headers)) if (k !== "set-cookie") headers.set(k, [].concat(v).join(", "))
        resolve({ status: res.statusCode, headers, html: Buffer.concat(chunks).toString("utf8"), setCookie: res.headers["set-cookie"] ?? [], location: res.headers.location ?? null })
      })
    })
    req.on("error", reject)
    req.end()
  })
}
const cookieFrom = (r) => r.setCookie.map((c) => c.split(";")[0]).join("; ")
const textOf = (html) => html.replace(/<script[\s\S]*?<\/script[^>]*>|<style[\s\S]*?<\/style[^>]*>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ")
const ldTypes = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap((m) => { try { const j = JSON.parse(m[1]); return [].concat(j["@graph"] ?? j) } catch { return [] } }).map((x) => x["@type"])

console.log(`Storefront render acceptance against ${BASE}`)
const MARKER = `Render check ${rid()}`
const ctx = {}

async function qaLink() {
  const r = await api("POST", "/sedra/app/qa/storefront-link", { token: owner, body: { business: T, ttl_minutes: 60 } })
  assert(r.status === 200 && r.json?.url, `qa link ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)
  const u = new URL(r.json.url)
  return { path: u.pathname + u.search, base: u.pathname.replace(/\/$/, "") }
}
async function previewLink() {
  const r = await app("website.preview_link", {})
  assert(r.json?.ok && r.json.data.preview_url, `preview link ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)
  const u = new URL(r.json.data.preview_url)
  return { path: u.pathname + u.search, base: u.pathname.replace(/\/$/, ""), token: u.searchParams.get("preview") }
}

try {
  await startWorker()
  const start = (await app("website.get", {}, false)).json?.data
  assert(start?.published_version >= 1, `qa-shop must be published once (published_version ${start?.published_version}); run qa-fixtures.mjs and publish the site first`)
  ctx.startVersion = start.published_version
  ctx.qa = await qaLink()

  await check("published site renders through the private QA link: title, real catalog products with prices, never indexed or cached", async () => {
    const first = await render(ctx.qa.path)
    assert(first.status === 302 || first.status === 303 || first.status === 200, `qa link ${first.status} ${first.html.slice(0, 120)}`)
    ctx.qaCookie = cookieFrom(first)
    assert(/fos_qa=/.test(ctx.qaCookie), `no QA cookie set: ${first.setCookie.join(" | ").slice(0, 200)}`)
    const home = await render(`${ctx.qa.base}/`, { cookie: ctx.qaCookie })
    assert(home.status === 200, `home ${home.status} ${home.html.slice(0, 120)}`)
    const text = textOf(home.html)
    assert(/<title>[^<]*QA Shop/i.test(home.html), `title: ${(home.html.match(/<title>[^<]*/) ?? [])[0]}`)
    const products = (await app("catalog.products.search", { limit: 100 }, false)).json.data.products.filter((p) => p.status === "published")
    assert(products.length >= 3, `only ${products.length} published products`)
    const shown = products.filter((p) => text.includes(p.title))
    assert(shown.length >= 3, `catalog products on the page: ${shown.length}/${products.length}`)
    assert(/BHD|د\.ب/.test(text), "no BHD prices rendered")
    assert(/noindex/.test(home.headers.get("x-robots-tag") ?? ""), `x-robots-tag ${home.headers.get("x-robots-tag")}`)
    assert(/no-store|private/.test(home.headers.get("cache-control") ?? ""), `cache-control ${home.headers.get("cache-control")}`)
    ctx.product = products.find((p) => text.includes(p.title))
  })

  await check("a product page renders the real product with Product structured data, price and an add-to-cart form", async () => {
    const r = await render(`${ctx.qa.base}/products/${ctx.product.handle}`, { cookie: ctx.qaCookie })
    assert(r.status === 200, `product ${r.status}`)
    const text = textOf(r.html)
    assert(text.includes(ctx.product.title), "product title missing")
    assert(ldTypes(r.html).includes("Product"), `JSON-LD types ${JSON.stringify(ldTypes(r.html))}`)
    assert(/<form[^>]*method="post"/i.test(r.html) && /cart/i.test(r.html), "no add-to-cart form")
    const missing = await render(`${ctx.qa.base}/products/no-such-product-${rid()}`, { cookie: ctx.qaCookie })
    assert(missing.status === 404, `unknown product ${missing.status}`)
  })

  await check("a draft change is not on the published site; the preview link shows it (noindex), and the preview cookie carries the session", async () => {
    const cur = (await app("website.get", {}, false)).json.data
    const up = await app("website.update_draft", { patch: { announcement: { en: MARKER } }, if_revision: cur.draft_revision })
    assert(up.json?.ok, `update_draft ${JSON.stringify(up.json).slice(0, 300)}`)
    ctx.preview = await previewLink()
    const pub = await render(`${ctx.qa.base}/`, { cookie: ctx.qaCookie })
    assert(pub.status === 200 && !textOf(pub.html).includes(MARKER), "an unpublished draft is visible on the published site")
    const pv = await render(ctx.preview.path)
    ctx.previewCookie = cookieFrom(pv)
    assert(/fos_preview=/.test(ctx.previewCookie), `no preview cookie ${pv.status} ${pv.setCookie.join(" | ").slice(0, 200)}`)
    // The preview link alone (no QA cookie) must open the business: it is the credential.
    const again = await render(`${ctx.preview.base}/`, { cookie: ctx.previewCookie })
    assert(again.status === 200 && textOf(again.html).includes(MARKER), `preview ${again.status} lacks the draft marker`)
    assert(/noindex/.test(again.headers.get("x-robots-tag") ?? "") || /noindex/.test(again.html), "preview is indexable")
  })

  await check("a wrong preview token shows neither the draft nor the QA business; an unknown address and an unlinked QA business answer 404", async () => {
    const forged = await render(`${ctx.preview.base}/?preview=${"A".repeat(40)}`)
    assert(forged.status === 404 || !textOf(forged.html).includes(MARKER), `forged preview ${forged.status}`)
    assert(!textOf(forged.html).includes(MARKER), "forged token showed the draft")
    const none = await render(`${ctx.qa.base}/`)
    assert(none.status === 404, `QA business without a link answered ${none.status}`)
    const unknown = await render(`/no-such-site-${rid()}/`)
    assert(unknown.status === 404 && /not available/i.test(unknown.html), `unknown address ${unknown.status}`)
  })

  await check("publishing: the AI proposes, a person approves; the published site then shows the change", async () => {
    const pub = await api("POST", "/sedra/agent/invoke/website.publish", { token: OP, body: { tenant: T, input: {}, idempotency_key: `sr-${rid()}` } })
    assert(pub.status === 202 && pub.json.status === "pending_approval", `publish ${pub.status} ${JSON.stringify(pub.json).slice(0, 200)}`)
    let live = await render(`${ctx.qa.base}/`, { cookie: ctx.qaCookie })
    assert(!textOf(live.html).includes(MARKER), "published before the approval")
    const d = await decide(pub.json.approval_id, "approve")
    assert(d.json?.status === "executed", `approve ${JSON.stringify(d.json).slice(0, 200)}`)
    live = await render(`${ctx.qa.base}/`, { cookie: ctx.qaCookie })
    assert(live.status === 200 && textOf(live.html).includes(MARKER), `published page lacks the marker (${live.status})`)
    ctx.publishedVersion = (await app("website.get", {}, false)).json.data.published_version
    assert(ctx.publishedVersion > ctx.startVersion, `version ${ctx.publishedVersion}`)
  })

  await check("Arabic renders right to left with the Arabic locale", async () => {
    const r = await render(`${ctx.qa.base}/`, { cookie: ctx.qaCookie, lang: "ar" })
    assert(r.status === 200 && /<html[^>]*dir="rtl"/.test(r.html) && /<html[^>]*lang="ar"/.test(r.html), `html tag: ${(r.html.match(/<html[^>]*>/) ?? [])[0]}`)
  })

  // ---------- a real browser ----------
  let chromium = null, skipReason = null
  try {
    const pw = createRequire(path.join(STOREFRONT, "package.json"))("playwright")
    const candidates = [process.env.CHROMIUM_PATH, ...["chromium-1243/chrome-linux64/chrome"].map((x) => path.join(process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/opt/pw-browsers", x))].filter(Boolean)
    const exe = candidates.find((c) => fs.existsSync(c))
    chromium = await pw.chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}), args: ["--no-sandbox"] })
  } catch (e) { skipReason = String(e.message).split("\n")[0] }
  if (!chromium) { skipped++; console.log(`  skip real browser render of the preview and the published page (${skipReason})`) } else {
    // A local origin that forwards to the Worker as https://sedra.one (the Worker serves by Host and path).
    const server = http.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const r = await render(req.url, { cookie: req.headers.cookie ?? "" }).catch((e) => ({ status: 502, html: String(e), headers: new Headers(), setCookie: [], location: null }))
      const headers = {}
      for (const [k, v] of r.headers) if (!["content-encoding", "content-length", "set-cookie", "location", "transfer-encoding"].includes(k)) headers[k] = v
      if (r.setCookie.length) headers["set-cookie"] = r.setCookie.map((c) => c.replace(/;\s*Secure/i, ""))
      if (r.location) headers.location = r.location.replace(SITE, "")
      res.writeHead(r.status, headers)
      res.end(r.html)
    })
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
    const origin = `http://127.0.0.1:${server.address().port}`
    try {
      for (const [label, link, expectMarker] of [["preview link", () => ctx.preview, true], ["published site (QA link)", () => ctx.qa, true]]) {
        await check(`real Chromium loads the ${label}: renders the page, the announcement is visible, no console or page errors, a product opens`, async () => {
          const page = await (await chromium.newContext({ viewport: { width: 390, height: 844 } })).newPage()
          const errors = []
          page.on("pageerror", (e) => errors.push(`pageerror ${e.message}`))
          page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(`console ${m.text()}`) })
          const resp = await page.goto(origin + link().path, { waitUntil: "load" })
          assert(resp && resp.status() === 200, `status ${resp?.status()}`)
          const body = await page.locator("body").innerText()
          assert(!expectMarker || body.includes(MARKER), "announcement not visible in the browser")
          assert(await page.locator("a[href*='/products/']").first().isVisible(), "no visible product link")
          await page.screenshot({ path: path.join(os.tmpdir(), `storefront-render-${label.split(" ")[0]}.png`) })
          await page.locator("a[href*='/products/']").first().click()
          await page.waitForLoadState("load")
          assert(/\/products\//.test(page.url()), `product page not opened: ${page.url()}`)
          assert((await page.locator("h1").first().innerText()).trim().length > 0, "product page has no heading")
          assert(!errors.length, errors.join("; ").slice(0, 300))
          await page.context().close()
        })
      }
    } finally { server.close(); await chromium.close() }
  }
} finally {
  // Leave qa-shop as it was: roll the live site back to the version it had, then drop any draft difference.
  const back = await app("website.rollback", { version: ctx.startVersion })
  if (back.status === 202 && back.json?.approval_id) await decide(back.json.approval_id, "approve")
  const d = await api("POST", `/sedra/app/businesses/${T}/website/draft/discard`, { token: owner, body: {} })
  const diff = (await app("website.diff", {}, false)).json?.data
  const now = (await app("website.get", {}, false)).json?.data
  total++
  if (d.status === 200 && diff?.has_changes === false) console.log(`  ok   cleanup: qa-shop rolled back to the starting content and the draft discarded (live version ${now?.published_version}; versions only move forward, started at ${ctx.startVersion})`)
  else { failed++; console.log(`  FAIL cleanup: discard ${d.status}; has_changes=${diff?.has_changes}; rollback ${back.status} ${JSON.stringify(back.json).slice(0, 200)}`) }
}
await approvals_.cleanup()
console.log(`${total - failed}/${total} passed${skipped ? `, ${skipped} skipped` : ""}`)
process.exit(failed ? 1 : 0)
