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
export const WEBSITE_PREVIEW_URI = "ui://sedra/website-studio-preview-v1.html"

/** Who may call a tool from a widget (MCP Apps `_meta.ui.visibility`, SEP-1865). Default is both; "model" hides it from the widget. */
export type WidgetVisibility = Array<"model" | "app">

export const WIDGET_TOOLS: Record<string, { uri: string; invoking: string; invoked: string; visibility?: WidgetVisibility }> = {
  approvals_list: { uri: "ui://sedra/card-v1.html", invoking: "Loading approvals", invoked: "Approvals ready" },
  reports_sales_summary: { uri: "ui://sedra/card-v1.html", invoking: "Loading sales summary", invoked: "Sales summary ready" },
  reports_inventory: { uri: "ui://sedra/card-v1.html", invoking: "Loading inventory", invoked: "Inventory ready" },
  // Website Studio preview. The report is read-only and the widget may call it again. website_preview_link creates a
  // private 24-hour preview token (a write-class tool): it is attached only so the model's call renders the frame, and
  // it is hidden from the widget (visibility model), so the widget never mints or replaces a token.
  website_preview_report: { uri: WEBSITE_PREVIEW_URI, invoking: "Preparing website preview", invoked: "Website preview ready", visibility: ["model", "app"] },
  website_preview_link: { uri: WEBSITE_PREVIEW_URI, invoking: "Creating preview link", invoked: "Preview link ready", visibility: ["model"] },
}

/** The only tools a widget may call itself (tools/call from the widget). Read-only; the backend registry test pins that they are reads. */
export const WIDGET_CALLABLE_TOOLS: string[] = Object.entries(WIDGET_TOOLS).filter(([, w]) => w.visibility?.includes("app")).map(([n]) => n)

/**
 * Frame origins per widget (CSP frameDomains). Everything else is empty for every widget: no connect, resource or base
 * origin. The preview widget may frame the Sedra website origin and nothing else (the same constant as the widget's meta CSP).
 */
export const WIDGET_FRAME_DOMAINS: Record<string, string[]> = { [WEBSITE_PREVIEW_URI]: ["https://sedra.one"] }

export const widgetMode = (v: string | undefined): WidgetMode => (v === "always" || v === "off" ? v : "negotiated")

/** The client declared MCP Apps with the HTML profile we serve (clientCapabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes). */
export function clientSupportsApps(caps: any): boolean {
  const ext = caps?.extensions?.[UI_EXTENSION]
  return !!ext && Array.isArray(ext.mimeTypes) && ext.mimeTypes.includes(WIDGET_MIME)
}

/**
 * Emergency disable switch (SEDRA_WIDGETS_DISABLED). Read from the environment on every request: when it is "true" or
 * "1" no widget resource is listed or readable and no tool carries UI metadata, for every client and every WIDGETS mode.
 * Tool results are unchanged (they are complete text and structuredContent). Any other value (or unset) leaves WIDGETS in charge.
 */
export const widgetsDisabled = (v: string | undefined) => /^(true|1)$/i.test((v ?? "").trim())

export const widgetsEnabled = (mode: WidgetMode, caps: any, assets: WidgetAsset[], disabled = false) =>
  !disabled && assets.length > 0 && mode !== "off" && (mode === "always" || clientSupportsApps(caps))

/** Adds the widget metadata to allowlisted tools whose widget is embedded. Every other tool is returned untouched (same object). */
export function withWidgetMeta<T extends { name: string }>(tool: T, assets: WidgetAsset[]): T {
  const w = WIDGET_TOOLS[tool.name]
  if (!w || !assets.some((a) => a.uri === w.uri)) return tool
  return {
    ...tool,
    _meta: {
      ui: { resourceUri: w.uri, ...(w.visibility ? { visibility: w.visibility } : {}) },
      "openai/outputTemplate": w.uri, // ChatGPT compatibility alias of ui.resourceUri
      "openai/toolInvocation/invoking": w.invoking.slice(0, 64),
      "openai/toolInvocation/invoked": w.invoked.slice(0, 64),
    },
  }
}

const widgetCsp = (uri: string) => ({ connectDomains: [] as string[], resourceDomains: [] as string[], frameDomains: [...(WIDGET_FRAME_DOMAINS[uri] ?? [])], baseUriDomains: [] as string[] })
const uiMeta = (uri: string, domain?: string) => ({ ui: { csp: widgetCsp(uri), prefersBorder: true, ...(domain ? { domain } : {}) } })

export const widgetResources = (assets: WidgetAsset[]) => assets.map((a) => ({ uri: a.uri, name: a.name, mimeType: WIDGET_MIME, description: a.uri === WEBSITE_PREVIEW_URI ? "Website Studio preview: the website at real device sizes with automated checks (optional; results are complete without it)." : "Interactive card for Sedra results (optional; results are complete without it)." }))

/** resources/read for a widget URI; null when it is not one of ours. Strict CSP: no external origin of any kind. */
export function readWidget(uri: string, assets: WidgetAsset[], domain?: string) {
  const a = assets.find((x) => x.uri === uri)
  return a ? { contents: [{ uri, mimeType: WIDGET_MIME, text: a.html, _meta: uiMeta(uri, domain) }] } : null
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
