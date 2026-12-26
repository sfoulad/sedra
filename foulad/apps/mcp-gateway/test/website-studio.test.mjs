/** Website Studio view: hosting rules, negotiation, the committed bundle and the shell's safety rules. Offline, pure. */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { APP_ONLY_TOOLS, STUDIO_TOOLS, STUDIO_URI, readWidget, sessionAssets, sha256Hex, studioOffered, withWidgetMeta } from "../src/widgets.ts"
import { STUDIO_ASSETS } from "../src/studio-widget-asset.ts"
import { assetSource, buildStudio } from "../scripts/build-studio-widget.mjs"

const UI = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }
const CARD = [{ uri: "ui://sedra/card-v1.html", name: "card", html: "x", sha256: "x" }]
const html = STUDIO_ASSETS[0].html

test("the committed bundle is the build of the sources", async () => {
  assert.equal(readFileSync(new URL("../src/studio-widget-asset.ts", import.meta.url), "utf8"), assetSource(), "run node scripts/build-studio-widget.mjs")
  assert.equal(await sha256Hex(html), buildStudio().sha256)
})

test("the studio is served only to a client that declared MCP Apps, even with WIDGETS=always", () => {
  const uris = (mode, caps) => sessionAssets(mode, caps, CARD, STUDIO_ASSETS).map((a) => a.uri)
  assert.deepEqual(uris("negotiated", UI), ["ui://sedra/card-v1.html", STUDIO_URI])
  assert.deepEqual(uris("negotiated", {}), [])
  assert.deepEqual(uris("always", {}), ["ui://sedra/card-v1.html"])
  assert.deepEqual(uris("off", UI), [])
})

test("off by default: offered only when Core marks the view tool usable for this credential", () => {
  assert.equal(studioOffered(undefined), false)
  assert.equal(studioOffered([{ name: "website.get", usable: true }]), false)
  assert.equal(studioOffered([{ name: "website.preview_render", usable: false }]), false)
  assert.equal(studioOffered([{ name: "website.preview_render", usable: true }]), true)
})

test("website tools open the studio; the render tool is for the view only", () => {
  for (const name of Object.keys(STUDIO_TOOLS)) assert.equal(withWidgetMeta({ name }, STUDIO_ASSETS)._meta.ui.resourceUri, STUDIO_URI)
  for (const name of Object.keys(APP_ONLY_TOOLS)) assert.deepEqual(withWidgetMeta({ name }, STUDIO_ASSETS)._meta.ui.visibility, ["app"])
  for (const name of ["website_publish", "website_update_draft", "website_rollback"]) assert.equal(withWidgetMeta({ name }, STUDIO_ASSETS)._meta, undefined)
})

test("tight CSP: picture and font origins of the storefront only; no connect, frame or base origin", () => {
  const { csp } = readWidget(STUDIO_URI, STUDIO_ASSETS).contents[0]._meta.ui
  assert.deepEqual([csp.connectDomains, csp.frameDomains, csp.baseUriDomains], [[], [], []])
  assert.deepEqual(csp.resourceDomains, ["https://media.sedra.one", "https://sedra.one", "https://fonts.googleapis.com", "https://fonts.gstatic.com"])
})

test("no third-party script, no network call, no credential, and the preview frame can run nothing", () => {
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=/i)
  assert.doesNotMatch(html, /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|localStorage|sessionStorage|document\.cookie|\.innerHTML\s*=|\beval\(/)
  assert.match(html, /setAttribute\("sandbox", "allow-same-origin"\)/)
  assert.doesNotMatch(html, /sandbox", "[^"]*allow-(scripts|forms|popups|top-navigation)/)
})

test("the shell's tool allowlist has no publishing, order or payment tool", () => {
  const list = /var STUDIO_CALLS = (\[[^\]]*\])/.exec(html)[1] + /var WRITES = (\{[^}]*\})/.exec(html)[1]
  assert.doesNotMatch(list, /publish|rollback|schedule|orders|payments|refund|inventory|bookings|domains/)
  assert.match(list, /website_preview_render/)
  assert.doesNotMatch(list, /discard|apply_template|media_replace/)
})

test("the artwork panel places an image only from the person's click, with both languages, and publishes nothing", () => {
  const panel = readFileSync(new URL("../widget/website-studio/panels/media.js", import.meta.url), "utf8")
  assert.equal(panel.match(/website_media_assign/g).length, 1)
  assert.match(panel, /merchant_selected: true/)
  assert.match(panel, /function use\(\)[\s\S]*website_media_assign/)
  assert.match(panel, /"data-set": "use", text: t\("use"\), onclick: use/)
  assert.doesNotMatch(panel, /website_publish|innerHTML/)
  const strings = panel.slice(panel.indexOf("var S = {"), panel.indexOf("function cropRect"))
  assert.equal((strings.match(/en: "/g) || []).length, (strings.match(/ar: "/g) || []).length)
})

test("design panel is in the shared view: allowlisted draft tools only, revision sent, English and Arabic", () => {
  const panel = readFileSync(new URL("../widget/website-studio/panels/design.js", import.meta.url), "utf8")
  assert.match(html, /id: "design"/)
  const calls = [...panel.matchAll(/studio\.call\("([a-z_]+)"/g)].map((m) => m[1])
  assert.deepEqual([...new Set(calls)].sort(), ["website_design_get", "website_design_update"])
  assert.match(panel, /if_revision: data\.draft_revision/)
  assert.doesNotMatch(panel, /innerHTML|publish\(|website_publish/)
  for (const [, pair] of panel.matchAll(/\{ (en: "[^}]*) \}/g)) assert.match(pair, /ar: "[^"]*[\u0600-\u06FF]/)
})
