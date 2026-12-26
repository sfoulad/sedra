/**
 * The Website Studio "Before and after" panel in a real browser, inside a stand-in MCP Apps host. Both sides are the
 * real Worker output; the change list and the undo are Core's own website-compare logic. Offline: every other network
 * request is refused.
 *
 *   CHROME_PATH=/usr/bin/google-chrome node --test test/browser/website-studio-compare.test.mjs
 */
import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { chromium } from "playwright"
import { storefront } from "../helpers/harness.mjs"
import { sedraSite } from "../evidence/sedra-store.mjs"
import { buildStudio } from "../../../mcp-gateway/scripts/build-studio-widget.mjs"
import { compareSites, revertChange } from "../../../backend/src/lib/foulad/website-compare.ts"

const SHOTS = process.env.SHOT_DIR
const copy = (x) => JSON.parse(JSON.stringify(x))
let browser, BASE, PUBLISHED, DRAFT
before(async () => {
  const fx = await sedraSite("retail", { reservations: true })
  BASE = { ...copy(fx.site), theme: { id: "sedra", layout: "grid", defaults: { colors: fx.site.config.branding.colors, radius: "12px", font_latin: "Figtree", font_arabic: "Tajawal" } } }
  const config = copy(BASE.config)
  config.home.sections.forEach((s, i) => (s.id ??= `sec_${i}`))
  PUBLISHED = { theme_id: "sedra", config }
  DRAFT = copy(PUBLISHED)
  const home = DRAFT.config.home.sections
  home[0].title = { en: "Fresh this week", ar: "طازج هذا الأسبوع" }
  home.splice(1, 0, { id: "sec_new", type: "text", title: { en: "Our story", ar: "قصتنا" }, body: { en: "Since 1990", ar: "منذ ١٩٩٠" } })
  DRAFT.config.branding.colors.accent = "#7a1f1f"
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {})
})
after(() => browser?.close())

async function open({ locale = "en-US" } = {}) {
  const context = await browser.newContext({ viewport: { width: 900, height: 1600 } })
  const page = await context.newPage()
  const calls = []
  const messages = []
  const state = { draft: copy(DRAFT), revision: 1 }
  // The harness serves one site at a time, so the two sides render one after the other.
  let queue = Promise.resolve()
  const render = (source, lang) => (queue = queue.then(() => draw(source, lang)))
  const draw = async (source, lang) => {
    const sf = await storefront()
    sf.backend.site = { ...BASE, mode: source === "draft" ? "preview" : "published", config: (source === "draft" ? state.draft : PUBLISHED).config }
    return (await sf.get(`/?lang=${lang}${source === "draft" ? "&preview=rp_abc123-token0000" : ""}`)).html
  }
  const ok = (data) => ({ structuredContent: { ok: true, status: "success", data } })
  const no = (reason) => ({ structuredContent: { ok: false, status: "error", error: { code: "conflict", message: reason, details: { reason } } } })
  await page.route("**/*", (route) => (route.request().url() === "https://host.test/"
    ? route.fulfill({ contentType: "text/html", body: "<!doctype html><body style='margin:0'><iframe id='view' style='width:900px;height:1600px;border:0' sandbox='allow-scripts allow-same-origin'></iframe></body>" })
    : route.abort()))
  await page.exposeFunction("toolCall", async ({ name, arguments: args }) => {
    calls.push({ name, args })
    const rev = `r${state.revision}`
    if (name === "website_get") return ok({ draft: state.draft.config, draft_revision: rev })
    if (name === "website_versions_list") return ok({ versions: [{ version: 1 }] })
    if (name === "website_preview_render") return ok({ status: "ok", html: await render(args.source, args.locale) })
    if (args.if_revision && args.if_revision !== rev) return no("revision_conflict")
    if (name === "website_diff") return ok({ draft_revision: rev, never_published: false, changes: compareSites(PUBLISHED, state.draft).map((c) => ({ ...c, can_discard: !args.against_version })) })
    if (name === "website_discard_draft") {
      state.draft = revertChange(state.draft, PUBLISHED, args.change_id)
      state.revision++
      return ok({ draft_revision: `r${state.revision}` })
    }
    return no("unexpected")
  })
  await page.exposeFunction("hostMessage", (params) => messages.push(params))
  await page.goto("https://host.test/")
  await page.evaluate(({ html, locale }) => {
    const view = document.getElementById("view")
    window.addEventListener("message", async (e) => {
      const m = e.data
      if (e.source !== view.contentWindow || !m || !m.method) return
      const reply = (result) => view.contentWindow.postMessage({ jsonrpc: "2.0", id: m.id, result }, "*")
      if (m.method === "ui/initialize") reply({ protocolVersion: "2026-01-26", hostContext: { locale } })
      else if (m.method === "tools/call") reply(await window.toolCall(m.params))
      else if (m.method === "ui/message") { await window.hostMessage(m.params); reply({}) }
    })
    view.srcdoc = html
  }, { html: buildStudio().html, locale })
  const ui = page.frameLocator("#view")
  await ui.locator('[data-tab="compare"]').click()
  await ui.locator("[data-change]").first().waitFor({ timeout: 20000 })
  const frame = () => page.frames().find((f) => f.parentFrame() === page.mainFrame())
  /** Both drawn pages: text, width and which sections are outlined. */
  const sides = async () => {
    await ui.locator('[data-side="after"] .device iframe').waitFor()
    await page.waitForTimeout(800)
    return frame().evaluate(() => Object.fromEntries(["before", "after"].map((side) => {
      const f = document.querySelector(`.stage[data-side="${side}"] iframe`), d = f.contentDocument
      const marked = [...d.querySelectorAll("[data-sedra-id]")].filter((n) => d.defaultView.getComputedStyle(n).outlineStyle !== "none").map((n) => n.getAttribute("data-sedra-id"))
      return [side, { text: d.body.textContent, width: f.contentWindow.innerWidth, dir: d.documentElement.dir, scripts: d.scripts.length, marked }]
    })))
  }
  return { page, ui, state, calls, messages, sides, close: () => context.close() }
}

const names = (h) => h.calls.map((c) => c.name)

test("published and draft side by side and as a slider, phone and desktop, with changed sections outlined", async () => {
  const h = await open()
  let s = await h.sides()
  assert.match(s.after.text, /Fresh this week/)
  assert.doesNotMatch(s.before.text, /Fresh this week/)
  assert.deepEqual([s.before.width, s.after.width, s.after.scripts], [390, 390, 0])
  assert.deepEqual(s.after.marked, [PUBLISHED.config.home.sections[0].id, "sec_new"])
  assert.deepEqual(s.before.marked, [PUBLISHED.config.home.sections[0].id])
  assert.equal(await h.ui.locator("[data-change]").count(), 3)
  assert.equal(await h.ui.locator(".cmp-dot").count(), 2)
  if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await h.page.screenshot({ path: `${SHOTS}/compare-side-en.png` }) }
  await h.ui.locator('[data-compare="device:desktop"]').click()
  s = await h.sides()
  assert.deepEqual([s.before.width, s.after.width], [1280, 1280])
  await h.ui.locator('[data-compare="mode:slider"]').click()
  await h.sides()
  await h.ui.locator("input[type=range]").fill("20")
  assert.match(await h.ui.locator('.stage[data-side="after"]').getAttribute("style"), /inset\(0(px)? 0(px)? 0(px)? 20%\)/)
  // Leaving the tab and coming back keeps the outlines.
  await h.ui.locator('[data-tab="preview"]').click()
  await h.ui.locator('[data-tab="compare"]').click()
  assert.deepEqual((await h.sides()).after.marked, [PUBLISHED.config.home.sections[0].id, "sec_new"])
  assert.equal(names(h).filter((n) => /publish|rollback/.test(n)).length, 0)
  await h.close()
})

test("accept writes nothing; discard and refine ask the assistant", async () => {
  const h = await open()
  await h.ui.locator('[data-change="token:colors.accent"] [data-action="accept"]').click()
  await h.ui.locator('[data-change="token:colors.accent"] [data-action="accept"][aria-pressed="true"]').waitFor()
  assert.equal(h.state.revision, 1)
  await h.ui.locator('[data-change="section:home:sec_new"] [data-action="discard"]').click()
  await h.ui.locator(".status", { hasText: "assistant" }).waitFor()
  assert.match(h.messages[0].content[0].text, /website_discard_draft with change_id section:home:sec_new and if_revision r1/)
  assert.equal(names(h).includes("website_discard_draft"), false)
  assert.equal(h.state.revision, 1)
  const hero = `section:home:${PUBLISHED.config.home.sections[0].id}`
  await h.ui.locator(`[data-change="${hero}"] [data-action="refine"]`).click()
  await h.ui.locator("textarea").fill("Shorter title")
  await h.ui.locator('[data-action="send"]').click()
  await h.ui.locator("textarea").waitFor({ state: "detached" })
  assert.match(h.messages[1].content[0].text, /Shorter title[\s\S]*do not publish/)
  await h.close()
})

test("a stale accept or discard is refused and nothing is lost", async () => {
  const h = await open()
  // Another client (Sedra Apple or a second assistant) edits after this view read the draft.
  h.state.draft.config.announcement = { en: "From the phone" }
  h.state.revision++
  await h.ui.locator('[data-change="token:colors.accent"] [data-action="discard"]').click()
  await h.ui.locator(".status.error").waitFor()
  assert.equal(h.state.draft.config.branding.colors.accent, "#7a1f1f")
  assert.equal(h.state.draft.config.announcement.en, "From the phone")
  await h.ui.locator('[data-change="setting:announcement"]').waitFor()
  assert.equal(h.messages.length, 0)
  await h.close()
})

test("Arabic: the panel and both pages are right to left", async () => {
  const h = await open({ locale: "ar-BH" })
  const s = await h.sides()
  assert.deepEqual([s.before.dir, s.after.dir], ["rtl", "rtl"])
  assert.match(s.after.text, /طازج هذا الأسبوع/)
  assert.match(await h.ui.locator('[data-change="token:colors.accent"]').textContent(), /لون التمييز/)
  if (SHOTS) await h.page.screenshot({ path: `${SHOTS}/compare-side-ar.png` })
  await h.close()
})
