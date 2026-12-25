/**
 * MCP Apps (extension io.modelcontextprotocol/ui, SEP-1865) hosting: ui:// resources and the tool metadata that points at
 * them. Additive and negotiated: a client sees nothing of this unless it declared the extension at initialize (or the
 * owner set WIDGETS=always for a host that does not declare it; see docs/mcp-protocol.md). Tools never need the widget:
 * every result keeps its full text and structuredContent.
 *
 * Widget HTML is NOT written here. It is built in the plugin repository and embedded at build time into
 * src/widget-assets.ts by scripts/embed-widget.mjs (a string constant plus its sha256). Empty assets mean no widget is
 * listed, so this file is inert until a bundle is embedded. Nothing is fetched at run time and the HTML holds no tenant data.
 */
export const UI_EXTENSION = "io.modelcontextprotocol/ui"
export const WIDGET_MIME = "text/html;profile=mcp-app"

export type WidgetAsset = { uri: string; name: string; html: string; sha256: string; invoking?: string; invoked?: string }
export type WidgetMode = "negotiated" | "always" | "off"

/**
 * Tools that render a widget, keyed by tool name (one constant, not by client). Read-only tools only: write tools that
 * return pending_approval are not attached (decided with the plugin owner for a later version).
 */
export const WIDGET_TOOLS: Record<string, { uri: string; invoking: string; invoked: string }> = {
  approvals_list: { uri: "ui://sedra/card-v1.html", invoking: "Loading approvals", invoked: "Approvals ready" },
  reports_sales_summary: { uri: "ui://sedra/card-v1.html", invoking: "Loading sales summary", invoked: "Sales summary ready" },
  reports_inventory: { uri: "ui://sedra/card-v1.html", invoking: "Loading inventory", invoked: "Inventory ready" },
}

export const widgetMode = (v: string | undefined): WidgetMode => (v === "always" || v === "off" ? v : "negotiated")

/** The client declared MCP Apps with the HTML profile we serve (clientCapabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes). */
export function clientSupportsApps(caps: any): boolean {
  const ext = caps?.extensions?.[UI_EXTENSION]
  return !!ext && Array.isArray(ext.mimeTypes) && ext.mimeTypes.includes(WIDGET_MIME)
}

export const widgetsEnabled = (mode: WidgetMode, caps: any, assets: WidgetAsset[]) =>
  assets.length > 0 && mode !== "off" && (mode === "always" || clientSupportsApps(caps))

/** Adds the widget metadata to allowlisted tools whose widget is embedded. Every other tool is returned untouched (same object). */
export function withWidgetMeta<T extends { name: string }>(tool: T, assets: WidgetAsset[]): T {
  const w = WIDGET_TOOLS[tool.name]
  if (!w || !assets.some((a) => a.uri === w.uri)) return tool
  return {
    ...tool,
    _meta: {
      ui: { resourceUri: w.uri },
      "openai/outputTemplate": w.uri, // ChatGPT compatibility alias of ui.resourceUri
      "openai/toolInvocation/invoking": w.invoking.slice(0, 64),
      "openai/toolInvocation/invoked": w.invoked.slice(0, 64),
    },
  }
}

const widgetCsp = { connectDomains: [] as string[], resourceDomains: [] as string[], frameDomains: [] as string[], baseUriDomains: [] as string[] }
const uiMeta = (domain?: string) => ({ ui: { csp: widgetCsp, prefersBorder: true, ...(domain ? { domain } : {}) } })

export const widgetResources = (assets: WidgetAsset[]) => assets.map((a) => ({ uri: a.uri, name: a.name, mimeType: WIDGET_MIME, description: "Interactive card for Sedra results (optional; results are complete without it)." }))

/** resources/read for a widget URI; null when it is not one of ours. Strict CSP: no external origin of any kind. */
export function readWidget(uri: string, assets: WidgetAsset[], domain?: string) {
  const a = assets.find((x) => x.uri === uri)
  return a ? { contents: [{ uri, mimeType: WIDGET_MIME, text: a.html, _meta: uiMeta(domain) }] } : null
}

/** sha256 hex of a widget's HTML (build script and tests pin it). */
export async function sha256Hex(text: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** GET /.well-known/openai-apps-challenge: the token OpenAI issues at submission, from the optional OPENAI_APPS_CHALLENGE var. */
export function challengeResponse(request: Request, token: string | undefined) {
  if (request.method !== "GET" || new URL(request.url).pathname !== "/.well-known/openai-apps-challenge" || !token) return null
  return new Response(token, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } })
}
