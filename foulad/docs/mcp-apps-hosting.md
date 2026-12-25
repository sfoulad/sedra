# MCP Apps widget hosting (gateway)

The gateway can serve interactive cards (MCP Apps, extension `io.modelcontextprotocol/ui`, SEP-1865, and the ChatGPT
`openai/outputTemplate` alias) for a small allowlist of read tools. It is additive: every tool result stays complete as
text and `structuredContent`, and a client that does not support widgets sees no change at all.

## Interface (plugin repository to gateway)

1. The widget is built and reviewed in the plugin repository (`dist/widget/sedra-card.html`, one self-contained HTML file,
   hash-pinned meta CSP `default-src 'none'`, no external origin).
2. `node scripts/embed-widget.mjs <path> [ui://sedra/card-v1.html]` copies the bytes into `src/widget-assets.ts` with their
   sha256 and refuses HTML that loads external scripts or styles. Nothing is fetched at run time. The committed slot is
   empty: until a bundle is embedded no widget resource is listed and no tool carries widget metadata.
3. A breaking widget change publishes a new URI (`card-v2.html`), updates `WIDGET_TOOLS` in `src/widgets.ts`, and keeps v1 for
   one release (the URI is a cache key).

## What the gateway serves

- `resources/list` adds the `ui://` resources and `resources/read` returns `text/html;profile=mcp-app` with
  `_meta.ui.csp` (all four domain lists empty), `prefersBorder: true`, and `_meta.ui.domain` only when `WIDGET_DOMAIN` is set.
- `tools/list`: `approvals_list`, `reports_sales_summary` and `reports_inventory` (read-only) get `_meta.ui.resourceUri`,
  `openai/outputTemplate` and the two invocation strings (at most 64 characters). Write tools are not attached.
- A widget holds no tenant data and needs an authenticated session. The three tools keep Core's tenant checks.
- `GET /.well-known/openai-apps-challenge` serves `OPENAI_APPS_CHALLENGE` when the owner sets it at submission time.

## Negotiation (decision for the owner)

`WIDGETS` (wrangler var): `negotiated` (default) serves widgets only to a client whose initialize request declared
`capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes` containing `text/html;profile=mcp-app`, as the extension
specification asks. `always` serves them to every client; `off` never. OPEN QUESTION (UNVERIFIED): OpenAI's Apps SDK page
does not say whether ChatGPT declares the extension at initialize. If it does not, `negotiated` hides the cards from
ChatGPT; verify with a real ChatGPT connection (log `clientInfo` and capabilities on initialize) before choosing `always`.
The selection never depends on the client name.

## Not done here

Curated tool profile (G4): design only. A named profile would be selected by server configuration, may only remove tools
from the list `mcpCapabilities` returns, and never changes Core authorization. The mechanism and the tool list are an owner
decision; the capability classification of the capability audit branch is its input.
