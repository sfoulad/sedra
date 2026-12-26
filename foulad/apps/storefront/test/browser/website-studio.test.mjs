/**
 * The Website Studio view (apps/mcp-gateway/widget/website-studio) in a real browser, inside a stand-in MCP Apps host
 * with the CSP the MCP Apps specification builds from the resource's metadata. Pages are the real Worker output
 * (offline fixtures). Every other network request is refused.
 *
 *   CHROME_PATH=/usr/bin/google-chrome node --test test/browser/website-studio.test.mjs
 */
import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { chromium } from "playwright"
import { storefront } from "../helpers/harness.mjs"
import { sedraSite } from "../evidence/sedra-store.mjs"
import { buildStudio } from "../../../mcp-gateway/scripts/build-studio-widget.mjs"

const SHOTS = process.env.SHOT_DIR
const DOMAINS = "https://media.sedra.one https://sedra.one https://fonts.googleapis.com https://fonts.gstatic.com"
const CSP = `default-src 'none'; script-src 'unsafe-inline' ${DOMAINS}; style-src 'unsafe-inline' ${DOMAINS}; img-src data: ${DOMAINS}; font-src ${DOMAINS}; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'`
const widget = buildStudio().html.replace('<meta charset="utf-8">', `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">`)

let browser
const pages = {}
let SITE
before(async () => {
  const fx = await sedraSite("retail", { reservations: true })
  SITE = { ...JSON.parse(JSON.stringify(fx.site)), theme: { id: "sedra", layout: "grid", defaults: { colors: fx.site.config.branding.colors, radius: "12px", font_latin: "Figtree", font_arabic: "Tajawal" } } }
  for (const source of ["draft", "published"]) for (const locale of ["en", "ar"]) {
    const sf = await storefront()
    sf.backend.site = { ...SITE, mode: source === "draft" ? "preview" : "published" }
    pages[`${source}:${locale}`] = (await sf.get(`/?lang=${locale}${source === "draft" ? "&preview=rp_abc123-token0000" : ""}`)).html
  }
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {})
})
after(() => browser?.close())

/** A host page: it frames the view, answers the MCP Apps handshake and serves the tool calls. */
async function open({ locale = "en-US", fail = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 900, height: 1400 } })
  const page = await context.newPage()
  const calls = []
  const asked = []
  await page.route("**/*", (route) => {
    const url = route.request().url()
    if (url === "https://host.test/") return route.fulfill({ contentType: "text/html", body: "<!doctype html><body style='margin:0'><iframe id='view' style='width:900px;height:1400px;border:0' sandbox='allow-scripts allow-same-origin'></iframe></body>" })
    asked.push(url)
    return route.abort()
  })
  await page.exposeFunction("toolCall", ({ name, arguments: args }) => {
    calls.push({ name, args })
    const ok = (data) => ({ structuredContent: { ok: true, status: "success", data } })
    if (name === "website_get") return ok({ draft: SITE.config, draft_revision: "r1" })
    if (name === "website_preview_link") return ok({ preview_url: "https://sedra.one/qa-shop/?preview=shared" })
    if (name === "website_preview_render") return ok(fail ? { status: "unavailable", reason: "not_served", html: null } : { status: "ok", html: pages[`${args.source}:${args.locale}`] })
    return { structuredContent: { ok: false, status: "error", error: { code: "not_found", message: "unknown" } } }
  })
  await page.goto("https://host.test/")
  const modes = []
  await page.exposeFunction("hostMode", (m) => modes.push(m))
  await page.evaluate(({ html, locale }) => {
    const view = document.getElementById("view")
    window.addEventListener("message", async (e) => {
      const m = e.data
      if (e.source !== view.contentWindow || !m || !m.method) return
      const reply = (result) => view.contentWindow.postMessage({ jsonrpc: "2.0", id: m.id, result }, "*")
      if (m.method === "ui/initialize") reply({ protocolVersion: "2026-01-26", hostInfo: { name: "test", version: "1" }, hostCapabilities: {}, hostContext: { locale, availableDisplayModes: ["inline", "fullscreen"], displayMode: "inline" } })
      else if (m.method === "tools/call") reply(await window.toolCall(m.params))
      else if (m.method === "ui/request-display-mode") { await window.hostMode(m.params.mode); reply({ mode: m.params.mode }) }
    })
    view.srcdoc = html
  }, { html: widget, locale })
  const view = () => page.frames().find((f) => f.parentFrame() === page.mainFrame())
  await page.waitForSelector("#view")
  await page.frameLocator("#view").locator(fail ? ".fallback" : ".checks h2").waitFor({ timeout: 20000 })
  const ui = page.frameLocator("#view")
  const settle = async () => { await ui.locator(".checks h2").waitFor({ timeout: 20000 }) }
  const set = async (what) => { await ui.locator(`[data-set="${what}"]`).click(); await settle() }
  /** The drawn page: its real viewport width and what it holds. */
  const drawn = () => view().evaluate(() => {
    const f = document.querySelector(".device iframe"), d = f.contentDocument
    return { sandbox: f.getAttribute("sandbox"), width: d.documentElement.clientWidth, frameWidth: f.contentWindow.innerWidth, dir: d.documentElement.dir, body: d.body.innerHTML, scripts: d.scripts.length, hrefs: [...d.querySelectorAll("a[href]")].filter((a) => !a.getAttribute("href").startsWith("#")).length, enabled: d.querySelectorAll("button:not([disabled]),input:not([disabled])").length, banner: !!d.querySelector(".bar.preview"), styled: d.defaultView.getComputedStyle(d.body).margin }
  })
  return { page, ui, view, set, settle, drawn, calls, modes, asked, close: () => context.close() }
}

test("phone, tablet and desktop are real widths, with rotation, and the page is inert", async () => {
  const h = await open()
  let d = await h.drawn()
  assert.equal(d.sandbox, "allow-same-origin")
  assert.equal(d.frameWidth, 390)
  assert.equal(d.styled, "0px", "the storefront's inline styles apply inside the view's CSP")
  assert.deepEqual([d.scripts, d.hrefs, d.enabled, d.banner], [0, 0, 0, false])
  await h.set("rotate")
  assert.equal((await h.drawn()).frameWidth, 844)
  await h.set("rotate")
  await h.set("device:tablet")
  assert.equal((await h.drawn()).frameWidth, 768)
  await h.set("device:desktop")
  assert.equal((await h.drawn()).frameWidth, 1280)
  assert.deepEqual([...new Set(h.calls.map((c) => c.name))].sort(), ["website_get", "website_preview_render"])
  assert.equal(h.asked.filter((u) => /\/(cart|checkout|account)/.test(u)).length, 0)
  await h.close()
})

test("the draft preview draws the same page as the published one, in English and Arabic", async () => {
  for (const [locale, lang, dir] of [["en-US", "en", "ltr"], ["ar-BH", "ar", "rtl"]]) {
    const h = await open({ locale })
    const draft = await h.drawn()
    await h.set("source:published")
    const published = await h.drawn()
    assert.equal(draft.dir, dir)
    assert.equal(draft.body, published.body, `${lang}: same markup`)
    assert.equal(await h.view().evaluate(() => document.documentElement.dir), dir)
    if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await h.page.screenshot({ path: `${SHOTS}/studio-${lang}.png` }) }
    await h.close()
  }
})

test("full screen is asked of the host; a panel can register and cannot publish", async () => {
  const h = await open()
  await h.ui.locator('[data-set="fullscreen"]').click()
  await h.page.waitForTimeout(300)
  assert.deepEqual(h.modes, ["fullscreen"])
  await h.view().evaluate(() => window.SedraStudio.register({ id: "probe", title: { en: "Probe" }, mount(el, studio) { studio.call("website_publish", {}).catch((e) => { el.textContent = e.code }) } }))
  await h.set("device:tablet")
  await h.ui.locator('[data-tab="probe"]').click()
  await h.ui.locator('[data-panel="probe"]').filter({ hasText: "forbidden" }).waitFor()
  assert.ok(!h.calls.some((c) => c.name === "website_publish"))
  await h.close()
})

test("when the page cannot be drawn there is text and a private preview link", async () => {
  const h = await open({ fail: true })
  await h.ui.locator("button.link").first().click()
  await h.ui.locator(".status", { hasText: "?preview=shared" }).waitFor()
  await h.close()
})

test("scripts are removed by the HTML parser and nothing in a page can run, however it is written", async () => {
  const h = await open()
  const r = await h.view().evaluate(async () => {
    const box = document.createElement("div")
    box.style.width = "390px"
    document.body.appendChild(box)
    const S = "scr" + "ipt"
    const hostile = [
      `<${S}>parent.__ran=1</${S}\t\n bar>`,
      `<scr<${S}>ipt>parent.__ran=2</${S}>`,
      `<img src="x:" onerror="parent.__ran=3"><svg onload="parent.__ran=4"></svg><svg><${S}>parent.__ran=5</${S}></svg>`,
      `<a href="javascript:parent.__ran=6">a</a><iframe srcdoc="<${S}>parent.parent.__ran=7</${S}>"></iframe>`,
      `<meta http-equiv="refresh" content="0;url=https://evil.test/"><form action="/checkout"><button formaction="/cart">b</button></form><img src="/logo.png" srcset="/a.png 1x, //cdn.test/b.png 2x" alt="">`,
    ].join("")
    const f = await window.SedraStudio._internal.frame(box, `<!doctype html><html><body>${hostile}</body></html>`, { device: "mobile", appearance: "light" })
    await new Promise((res) => setTimeout(res, 300))
    const d = f.doc
    return { ran: window.__ran ?? null, scripts: d.querySelectorAll("script,iframe,meta[http-equiv]").length, handlers: [...d.querySelectorAll("*")].flatMap((n) => [...n.attributes].filter((a) => /^on|^(form)?action$/i.test(a.name) || /^javascript:/i.test(a.value))).length, src: d.querySelector("img[srcset]").getAttribute("src"), srcset: d.querySelector("img[srcset]").getAttribute("srcset"), url: f.iframe.contentWindow.location.href }
  })
  assert.deepEqual(r, { ran: null, scripts: 0, handlers: 0, src: "https://sedra.one/logo.png", srcset: "https://sedra.one/a.png 1x, //cdn.test/b.png 2x", url: "about:srcdoc" })
  await h.close()
})

test("a reply id from the host can only reach a handler the view registered", async () => {
  const h = await open()
  for (const id of ["__proto__", "constructor", "toString", 999999]) await h.page.evaluate((id) => document.getElementById("view").contentWindow.postMessage({ jsonrpc: "2.0", id, result: {} }, "*"), id)
  await h.set("device:tablet")
  assert.equal((await h.drawn()).frameWidth, 768)
  await h.close()
})

test("the automatic checks find overflow, low contrast and a missing image", async () => {
  const h = await open()
  const report = await h.view().evaluate(async () => {
    const box = document.createElement("div")
    box.style.width = "390px"
    document.body.appendChild(box)
    const html = '<!doctype html><html><head><style>body{margin:0;background:#fff}</style></head><body><div style="width:900px">wide</div><p style="color:#ddd">faint words</p><img src="data:image/png;base64,AAAA" alt="lost" width="40" height="40"></body></html>'
    const f = await window.SedraStudio._internal.frame(box, html, { device: "mobile", appearance: "light" })
    await new Promise((r) => setTimeout(r, 300))
    return window.SedraStudio._internal.checks(f.doc)
  })
  assert.equal(report.overflow.length, 1)
  assert.match(report.contrast.join(), /faint/)
  assert.match(report.images.join(), /lost/)
  await h.close()
})
