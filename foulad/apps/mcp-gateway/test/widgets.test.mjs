/** MCP Apps hosting: negotiated, additive, strict CSP, no tenant exposure. Offline, pure. */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { WIDGET_MIME, WIDGET_TOOLS, WIDGET_CALLABLE_TOOLS, challengeResponse, clientSupportsApps, readWidget, sha256Hex, widgetMode, widgetResources, widgetsEnabled, withWidgetMeta } from "../src/widgets.ts"
import { toMcpTool } from "../src/tools.ts"

const HTML = "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'\"><body>card</body>"
const ASSET = { uri: "ui://sedra/card-v1.html", name: "Sedra card", html: HTML, sha256: "x" }
const PREVIEW = { uri: "ui://sedra/website-studio-preview-v1.html", name: "Website Studio preview", html: HTML, sha256: "x" }
const UI = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }
const tool = (name) => toMcpTool({ name: name.replace("_", "."), title: name, description: "d", action: "read", scope: "s", min_role: "viewer", tenant_scoped: true, requires_approval: false, requires_idempotency_key: false, supports_dry_run: false, returns_untrusted_content: false, input_schema: { type: "object", properties: {} }, usable: true })

test("negotiation: only a client that declared the UI extension with the HTML profile gets widgets", () => {
  assert.equal(clientSupportsApps(UI), true)
  for (const caps of [undefined, {}, { extensions: {} }, { extensions: { "io.modelcontextprotocol/ui": {} } }, { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html"] } } }]) assert.equal(clientSupportsApps(caps), false)
  assert.equal(widgetsEnabled("negotiated", UI, [ASSET]), true)
  assert.equal(widgetsEnabled("negotiated", {}, [ASSET]), false)
  assert.equal(widgetsEnabled("always", {}, [ASSET]), true)
  assert.equal(widgetsEnabled("off", UI, [ASSET]), false)
  assert.equal(widgetsEnabled("negotiated", UI, []), false, "no embedded bundle: inert")
  assert.equal(widgetMode(undefined), "negotiated")
  assert.equal(widgetMode("garbage"), "negotiated")
})

test("tool metadata only on the allowlisted read tools; every other tool is the same object (byte-identical list)", () => {
  assert.deepEqual(Object.keys(WIDGET_TOOLS).sort(), ["approvals_list", "reports_inventory", "reports_sales_summary", "website_preview_link", "website_preview_report"])
  for (const n of Object.keys(WIDGET_TOOLS).filter((x) => x !== "website_preview_link")) {
    const t = withWidgetMeta(tool(n), [ASSET, PREVIEW])
    const uri = WIDGET_TOOLS[n].uri
    assert.equal(t._meta.ui.resourceUri, uri)
    assert.equal(t._meta["openai/outputTemplate"], uri)
    assert.ok(t._meta["openai/toolInvocation/invoking"].length <= 64 && t._meta["openai/toolInvocation/invoked"].length <= 64)
    assert.equal(t.annotations.readOnlyHint, true)
  }
  const other = tool("catalog_products")
  assert.equal(withWidgetMeta(other, [ASSET]), other)
  assert.equal(JSON.stringify(withWidgetMeta(other, [ASSET])), JSON.stringify(other))
  const gated = tool("approvals_list")
  assert.equal(withWidgetMeta(gated, []), gated, "no bundle embedded: no metadata")
})

test("the only write-class tool carrying widget metadata is hidden from the widget (visibility model); the widget may call read tools only", () => {
  for (const n of Object.keys(WIDGET_TOOLS)) assert.match(n, /^(approvals_list|reports_|website_preview_(report|link)$)/)
  assert.deepEqual(WIDGET_TOOLS.website_preview_link.visibility, ["model"], "website_preview_link mints a token: never callable from the widget")
  assert.deepEqual(WIDGET_CALLABLE_TOOLS, ["website_preview_report"])
  const link = withWidgetMeta(tool("website_preview_link"), [PREVIEW])
  assert.deepEqual(link._meta.ui.visibility, ["model"])
})

test("resources/list and read: mime type, pinned bytes, strict empty CSP, no host strings", async () => {
  const list = widgetResources([ASSET])
  assert.deepEqual(list.map((r) => [r.uri, r.mimeType]), [["ui://sedra/card-v1.html", WIDGET_MIME]])
  const r = readWidget(ASSET.uri, [ASSET])
  assert.equal(r.contents[0].text, HTML)
  assert.equal(r.contents[0].mimeType, "text/html;profile=mcp-app")
  assert.deepEqual(r.contents[0]._meta.ui.csp, { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] })
  assert.equal(r.contents[0]._meta.ui.domain, undefined)
  assert.equal(readWidget(ASSET.uri, [ASSET], "https://mcp.sedra.one").contents[0]._meta.ui.domain, "https://mcp.sedra.one")
  assert.doesNotMatch(JSON.stringify(r.contents[0]._meta), /https?:\/\//)
  assert.equal(readWidget("ui://sedra/other.html", [ASSET]), null)
  assert.equal(readWidget("sedra://business", [ASSET]), null, "business resources are never widget reads")
  assert.match(await sha256Hex(HTML), /^[0-9a-f]{64}$/)
})

test("a widget resource carries no tenant or credential data (the bytes are the embedded constant)", () => {
  const a = readWidget(ASSET.uri, [ASSET]).contents[0]
  assert.deepEqual(Object.keys(a).sort(), ["_meta", "mimeType", "text", "uri"])
})

test("the committed bundle slot is empty until the plugin bundle is embedded, and a bundle that matches its recorded sha256 is accepted", async () => {
  const src = readFileSync(new URL("../src/widget-assets.ts", import.meta.url), "utf8")
  const all = [...src.matchAll(/sha256: "([0-9a-f]{64})", html: ("(?:[^"\\]|\\.)*")/g)]
  for (const m of all) assert.equal(await sha256Hex(JSON.parse(m[2])), m[1], "embedded HTML must match its recorded sha256")
  if (!all.length) assert.match(src, /WIDGET_ASSETS: WidgetAsset\[\] = \[\]/)
})

test("embed script: records the sha256 and refuses a widget that loads external scripts", () => {
  const dir = mkdtempSync(join(tmpdir(), "w-"))
  const ok = join(dir, "ok.html"), bad = join(dir, "bad.html")
  writeFileSync(ok, HTML); writeFileSync(bad, '<script src="https://cdn.example/x.js"></script>')
  const script = new URL("../scripts/embed-widget.mjs", import.meta.url).pathname
  const original = readFileSync(new URL("../src/widget-assets.ts", import.meta.url), "utf8")
  try {
    assert.throws(() => execFileSync("node", [script, bad], { stdio: "pipe" }))
    const out = execFileSync("node", [script, ok], { encoding: "utf8" })
    assert.match(out, /sha256 [0-9a-f]{64}/)
  } finally {
    writeFileSync(new URL("../src/widget-assets.ts", import.meta.url), original)
  }
})

test("/.well-known/openai-apps-challenge serves the configured token and nothing otherwise", async () => {
  const u = "https://mcp.sedra.one/.well-known/openai-apps-challenge"
  const r = challengeResponse(new Request(u), "tok123")
  assert.equal(await r.text(), "tok123")
  assert.equal(challengeResponse(new Request(u), undefined), null)
  assert.equal(challengeResponse(new Request(u, { method: "POST" }), "tok123"), null)
  assert.equal(challengeResponse(new Request("https://mcp.sedra.one/other"), "tok123"), null)
})
