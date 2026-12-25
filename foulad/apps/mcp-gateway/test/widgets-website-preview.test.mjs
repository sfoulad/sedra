/**
 * Website Studio preview widget: registration, CSP, no external origins, tenant binding and the six owner acceptance
 * properties (a) to (f). Offline and pure. The widget's own pure section (between PURE-START and PURE-END) is executed
 * here as shipped, so these tests exercise the real validation code, not a copy.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, mkdtempSync, copyFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { WIDGET_ASSETS } from "../src/widget-assets.ts"
import { widgetsDisabled, WEBSITE_PREVIEW_URI, WIDGET_CALLABLE_TOOLS, WIDGET_FRAME_DOMAINS, WIDGET_TOOLS, readWidget, widgetResources, widgetsEnabled, withWidgetMeta } from "../src/widgets.ts"
import { buildWebsitePreview } from "../scripts/build-widget.mjs"
import { readAssets, upsertAsset } from "../scripts/lib/assets.mjs"
import { toMcpTool } from "../src/tools.ts"

const LINK_PART = ["preview", "sample"].join("-")
const asset = WIDGET_ASSETS.find((a) => a.uri === WEBSITE_PREVIEW_URI)
const SRC = readFileSync(new URL("../widgets/website-studio-preview/widget.js", import.meta.url), "utf8")
const pureSrc = SRC.slice(SRC.indexOf("/*PURE-START*/"), SRC.indexOf("/*PURE-END*/"))
const W = new Function(`${pureSrc}; return { str, viewport, tokenOf, frameUrl, allowedCall, parseResult, READ_TOOLS, FRAME_SANDBOX, PREVIEW_ORIGIN }`)()
const UI = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }
const descriptor = (name, action) => ({ name: name.replace("_", "."), title: name, description: "d", action, scope: "s", min_role: "viewer", tenant_scoped: true, requires_approval: false, requires_idempotency_key: false, supports_dry_run: false, returns_untrusted_content: true, input_schema: { type: "object", properties: {} }, usable: true })

test("registration: the embedded bundle is the widget source, is listed only for clients that negotiate, and is listed with its tools", () => {
  assert.ok(asset, "bundle embedded")
  assert.equal(asset.html, buildWebsitePreview(), "src/widget-assets.ts is stale: run node scripts/build-widget.mjs")
  assert.equal(createHash("sha256").update(asset.html).digest("hex"), asset.sha256)
  assert.equal(widgetsEnabled("negotiated", UI, WIDGET_ASSETS), true)
  assert.equal(widgetsEnabled("negotiated", {}, WIDGET_ASSETS), false)
  assert.deepEqual(widgetResources(WIDGET_ASSETS).filter((r) => r.uri === WEBSITE_PREVIEW_URI).map((r) => r.mimeType), ["text/html;profile=mcp-app"])
  const rep = withWidgetMeta(toMcpTool(descriptor("website_preview_report", "read")), WIDGET_ASSETS)
  assert.equal(rep._meta.ui.resourceUri, WEBSITE_PREVIEW_URI)
  assert.deepEqual(rep._meta.ui.visibility, ["model", "app"])
  const link = withWidgetMeta(toMcpTool(descriptor("website_preview_link", "write")), WIDGET_ASSETS)
  assert.deepEqual(link._meta.ui.visibility, ["model"])
})

test("(e) CSP: resources/read declares the Sedra website origin as the only frame domain; connect, resource and base lists are empty", () => {
  const r = readWidget(WEBSITE_PREVIEW_URI, WIDGET_ASSETS).contents[0]
  assert.deepEqual(r._meta.ui.csp, { connectDomains: [], resourceDomains: [], frameDomains: ["https://sedra.one"], baseUriDomains: [] })
  assert.deepEqual(WIDGET_FRAME_DOMAINS, { [WEBSITE_PREVIEW_URI]: ["https://sedra.one"] })
  assert.equal(r._meta.ui.domain, undefined, "ui.domain stays per-host and unset (docs/mcp-apps-hosting.md TODO)")
  const card = { uri: "ui://sedra/card-v1.html", name: "c", html: "x", sha256: "x" }
  assert.deepEqual(readWidget(card.uri, [card]).contents[0]._meta.ui.csp.frameDomains, [], "the card keeps every list empty")
})

test("(e) the meta CSP in the HTML pins script and style by hash and allows one frame origin; no other origin appears anywhere", () => {
  const html = asset.html
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1]
  const dirs = Object.fromEntries(csp.split(";").map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]))
  assert.deepEqual(Object.keys(dirs).sort(), ["base-uri", "default-src", "form-action", "frame-src", "script-src", "style-src"])
  assert.deepEqual(dirs["default-src"], ["'none'"])
  assert.deepEqual(dirs["frame-src"], ["https://sedra.one"])
  assert.deepEqual(dirs["base-uri"], ["'none'"]); assert.deepEqual(dirs["form-action"], ["'none'"])
  const js = /<script>([\s\S]*)<\/script>/i.exec(html)[1], css = /<style>([\s\S]*)<\/style>/i.exec(html)[1]
  assert.deepEqual(dirs["script-src"], [`'sha256-${createHash("sha256").update(js).digest("base64")}'`])
  assert.deepEqual(dirs["style-src"], [`'sha256-${createHash("sha256").update(css).digest("base64")}'`])
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*|data:|blob:/)
  const hosts = [...html.matchAll(/https?:\/\/[^\s"'`)<>;]+/g)].map((m) => new URL(m[0]).origin)
  assert.deepEqual([...new Set(hosts)], ["https://sedra.one"], "the only origin in the whole bundle is the Sedra website origin")
  for (const bad of [/<link\b/i, /<img\b/i, /<form\b/i, /<script[^>]+src=/i, /@import/, /(^|[^A-Za-z])url\(/, /<base\b/i, /<object|<embed/i]) assert.doesNotMatch(html, bad)
})

test("(e) the frame is sandboxed without forms, scripts, popups, modals or top navigation, and sends no referrer", () => {
  assert.equal(W.FRAME_SANDBOX, "allow-same-origin")
  for (const tok of ["allow-forms", "allow-scripts", "allow-popups", "allow-top-navigation", "allow-modals", "allow-downloads", "allow-popups-to-escape-sandbox"]) assert.ok(!W.FRAME_SANDBOX.includes(tok))
  assert.match(SRC, /referrerpolicy: "no-referrer"/)
  assert.match(SRC, /sandbox: FRAME_SANDBOX/)
})

test("(e) a frame can only point at the Sedra origin: look-alike hosts, userinfo, other schemes and bad parts are refused", () => {
  assert.equal(W.frameUrl("qa-shop", { lang: "ar", token: LINK_PART }), `https://sedra.one/qa-shop/?lang=ar&preview=${LINK_PART}`)
  assert.equal(W.frameUrl("qa-shop", { page: "about", anchor: "hero" }), "https://sedra.one/qa-shop/pages/about#hero")
  for (const a of ["evil.com", "qa-shop/../x", "a@evil.com", "//evil.com", "javascript:alert(1)", "", null, undefined, "UP", "x"]) assert.equal(W.frameUrl(a, {}), null)
  assert.equal(W.frameUrl("qa-shop", { page: "../x" }), null)
  assert.equal(W.frameUrl("qa-shop", { anchor: "a b" }), null)
  assert.equal(W.frameUrl("qa-shop", { token: "x y z" }), null)
  const ok = `https://sedra.one/qa-shop/?preview=${LINK_PART}`
  assert.equal(W.tokenOf(ok, "qa-shop"), LINK_PART)
  for (const u of [`https://sedra.one.evil.com/qa-shop/?preview=${LINK_PART}`, `https://evil.com/qa-shop/?preview=${LINK_PART}`, `https://sedra.one@evil.com/qa-shop/?preview=${LINK_PART}`, `http://sedra.one/qa-shop/?preview=${LINK_PART}`, `https://sedra.one:444/qa-shop/?preview=${LINK_PART}`, `https://sedra.one/other/?preview=${LINK_PART}`, "https://sedra.one/qa-shop/?preview=short", "javascript:alert(1)", "not a url"]) assert.equal(W.tokenOf(u, "qa-shop"), null, u)
})

test("(a) the widget receives and keeps only minimal data: unknown or credential-like fields are dropped, and no credential API is touched", () => {
  const env = { ok: true, status: "success", access_token: "SECRET", authorization: "Bearer SECRET", data: { coverage: [], target: "draft", address: "qa-shop", frame_url: "https://sedra.one/qa-shop/", api_key: "SECRET", session: "SECRET", findings: [{ category: "x", severity: "warning", device: "all", locale: "all", pointer: "/a", message: "m", cookie: "SECRET" }], pages: [] } }
  const r = W.parseResult(env)
  assert.equal(JSON.stringify(r).includes("SECRET"), false)
  assert.equal(r.address, "qa-shop")
  for (const bad of [/localStorage|sessionStorage|indexedDB|document\.cookie/, /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|Worker\s*\(/, /authorization|bearer|access_token|api[_-]?key/i]) assert.doesNotMatch(SRC, bad)
  const globals = /function readGlobals\(\)[^\n]*/.exec(SRC)[0]
  const openai = [...globals.matchAll(/\bo\.(\w+)/g)].map((m) => m[1])
  assert.deepEqual([...new Set(openai)].sort(), ["locale", "toolOutput"], "only locale and toolOutput are read from the ChatGPT globals")
})

test("(b) tools/call from the widget: a documented allow-list of read tools; nothing else is reachable", () => {
  assert.deepEqual(W.READ_TOOLS, ["website_preview_report"])
  assert.deepEqual(WIDGET_CALLABLE_TOOLS, W.READ_TOOLS, "gateway constant and widget allow-list agree")
  for (const n of ["website_preview_link", "website_update_draft", "website_publish", "website_rollback", "payments_record", "orders_cancel", "approvals_list", "catalog_products_delete", "media_delete"]) assert.equal(W.allowedCall(n), false, n)
  const calls = [...SRC.matchAll(/callTool\(\s*"([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual([...new Set(calls)], ["website_preview_report"])
  const methods = new Set([...SRC.matchAll(/(?:request|send)\(\s*(?:\{\s*method:\s*)?"([^"]+)"/g)].map((m) => m[1]))
  assert.deepEqual([...methods].sort(), ["tools/call", "ui/initialize", "ui/notifications/initialized", "ui/notifications/size-changed", "ui/open-link", "ui/request-display-mode"].sort())
  assert.doesNotMatch(SRC, /ui\/message|ui\/update-model-context/, "the widget never sends a follow-up message to the model")
})

test("(c) tenant binding: the widget forwards only the tenant the model's own call named, in a strict shape, and never invents one", () => {
  assert.match(SRC, /tool-input[\s\S]{0,200}arguments\.tenant[\s\S]{0,120}\^\[A-Za-z0-9_\.-\]\{1,64\}\$/)
  const uses = [...SRC.matchAll(/tenant/g)].length
  assert.ok(uses >= 3)
  assert.doesNotMatch(SRC, /tenant\s*[:=]\s*["'`]/, "no literal tenant value")
  assert.doesNotMatch(SRC, /X-Sedra|x-sedra/i, "no context or header spoofing")
})

test("(d) the widget cannot publish or run money operations: no publish, approval, payment, order or write tool name appears in it", () => {
  assert.doesNotMatch(SRC, /website_(publish|republish|rollback|unpublish|update_draft|apply_template|discard)|payments_|orders_|approvals_|finance_|refund|catalog_|inventory_|media_|checkout|idempotency_key/)
  for (const name of Object.keys(WIDGET_TOOLS)) if (WIDGET_CALLABLE_TOOLS.includes(name)) assert.match(name, /_report$/)
})

test("(f) untrusted text is never interpreted: no HTML sinks, text nodes only, control and bidi characters removed", () => {
  for (const sink of [/innerHTML|outerHTML|insertAdjacentHTML|srcdoc|document\.write|\beval\s*\(|new Function|\bFunction\s*\(|setAttribute\(\s*["']on|createContextualFragment|DOMParser|marked|markdown/i]) assert.doesNotMatch(SRC, sink)
  assert.match(SRC, /el\.textContent = v/)
  assert.equal(W.str("a\u202eb\u0000c\u200fd"), "abcd")
  assert.equal(W.str('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>', "kept as inert text, rendered by textContent")
  assert.equal(W.str("x".repeat(500), 10).length, 11)
  const r = W.parseResult({ ok: true, status: "success", data: { coverage: [], pages: [{ slug: "../x", title: { en: "<b>t</b>" }, sections: [{ type: "<script>", anchor: "a b" }] }], findings: [{ message: "[x](javascript:alert(1))", severity: "bogus" }], address: "evil.com/x", frame_url: "javascript:alert(1)", appearance: "pink" } })
  assert.equal(r.address, null); assert.equal(r.pages[0].slug, null); assert.equal(r.pages[0].sections[0].anchor, null)
  assert.equal(r.findings[0].severity, "warning"); assert.equal(r.appearance, "light")
  assert.equal(W.frameUrl(r.address, {}), null, "a hostile address yields no frame")
})

test("devices: real viewport sizes per device and orientation, and Arabic right-to-left is applied to the widget", () => {
  assert.deepEqual(W.viewport("mobile", "portrait"), { width: 390, height: 844 })
  assert.deepEqual(W.viewport("mobile", "landscape"), { width: 844, height: 390 })
  assert.deepEqual(W.viewport("tablet", "portrait"), { width: 820, height: 1180 })
  assert.deepEqual(W.viewport("tablet", "landscape"), { width: 1180, height: 820 })
  assert.deepEqual(W.viewport("desktop", "landscape"), { width: 1440, height: 900 })
  assert.equal(W.viewport("watch", "portrait"), null)
  assert.match(SRC, /document\.documentElement\.dir = state\.ui === "ar" \? "rtl" : "ltr"/)
  assert.match(SRC, /frame\.style\.width = vp\.width/)
  assert.match(asset.html, /prefers-reduced-motion:reduce/)
  const en = /const T = \{\s*en: \{([^\n]*)\},\s*\n\s*ar: \{([^\n]*)\},/.exec(SRC)
  const keys = (s) => [...s.matchAll(/(\w+): "/g)].map((m) => m[1]).sort()
  assert.deepEqual(keys(en[2]), keys(en[1]), "every English string has an Arabic one")
  assert.doesNotMatch(SRC + asset.html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, "no emojis")
})

test("keyboard: controls are native buttons and selects with labels, focus is visible", () => {
  assert.match(SRC, /h\("button"/); assert.match(SRC, /h\("select", \{ "aria-label"/)
  assert.match(asset.html, /:focus-visible\{outline:3px/)
  assert.doesNotMatch(SRC, /onclick|tabindex:\s*"[1-9]/)
})

test("embedding keeps the other assets byte for byte and refuses nothing it did not change", () => {
  const dir = mkdtempSync(join(tmpdir(), "assets-"))
  const f = join(dir, "widget-assets.ts")
  copyFileSync(new URL("../src/widget-assets.ts", import.meta.url), f)
  const before = readAssets(f)
  upsertAsset({ uri: "ui://sedra/card-v1.html", name: "Sedra card", html: "<!doctype html><body>card</body>" }, f)
  const after = readAssets(f)
  assert.deepEqual(after.map((a) => a.uri).sort(), ["ui://sedra/card-v1.html", WEBSITE_PREVIEW_URI])
  assert.equal(after.find((a) => a.uri === WEBSITE_PREVIEW_URI).html, before.find((a) => a.uri === WEBSITE_PREVIEW_URI).html)
})

test("emergency switch SEDRA_WIDGETS_DISABLED: on means nothing is advertised or served, off means negotiated behaviour", () => {
  for (const v of ["true", "TRUE", "1", " true "]) assert.equal(widgetsDisabled(v), true, v)
  for (const v of [undefined, "", "false", "0", "no", "yes", "off"]) assert.equal(widgetsDisabled(v), false, String(v))
  const caps = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }
  for (const mode of ["negotiated", "always"]) assert.equal(widgetsEnabled(mode, caps, WIDGET_ASSETS, true), false, `${mode} + switch on`)
  assert.equal(widgetsEnabled("negotiated", caps, WIDGET_ASSETS, widgetsDisabled("false")), true, "switch off: negotiated")
  assert.equal(widgetsEnabled("negotiated", {}, WIDGET_ASSETS, false), false, "switch off: a client that did not declare the extension still gets none")
  // Everything the gateway advertises goes through one gate (widgetsOn), which reads the variable on each request.
  const idx = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8")
  assert.match(idx, /widgetsDisabled\(this\.env\.SEDRA_WIDGETS_DISABLED\)/)
  const gated = [...idx.matchAll(/WIDGET_ASSETS/g)].length
  assert.equal([...idx.matchAll(/widgetsOn\(\)/g)].length >= 3, true, "tools/list, resources/list and resources/read all ask widgetsOn()")
  assert.ok(gated >= 4)
  assert.doesNotMatch(idx, /SEDRA_WIDGETS_DISABLED[^\n]*(cache|static|const\s+\w+\s*=\s*widgetsDisabled)/, "never cached at module load")
})

test("text fallback: with the switch on a tool is the same object (no ui metadata) and the report carries its own text summary", () => {
  const t = toMcpTool(descriptor("website_preview_report", "read"))
  assert.equal(withWidgetMeta(t, []), t)
  assert.equal(JSON.stringify(t).includes("ui://"), false)
})
