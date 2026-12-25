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

## Emergency disable switch

`SEDRA_WIDGETS_DISABLED` (gateway var, owner-operated): `true` or `1` stops the gateway listing or serving every widget and
attaching any tool UI metadata, for every client and every `WIDGETS` mode, immediately. It is read from the Worker
environment on each request (no code deploy; a var change takes effect on the next version the platform activates).
Tool results do not change: every tool already returns complete text and `structuredContent`, so clients keep full function
in text mode. Any other value (or unset) leaves `WIDGETS` in charge (default `negotiated`). Nothing is set in production or
in `wrangler.jsonc` by the repository; it is documented for the owner. Tests: `test/widgets-website-preview.test.mjs`.

## Website Studio preview widget (`ui://sedra/website-studio-preview-v1.html`)

Source in this repository: `apps/mcp-gateway/widgets/website-studio-preview/` (template, css, js; no dependency, no build
tool). `node scripts/build-widget.mjs` inlines it into one HTML file, pins the inline script and style by sha256 in a meta CSP
and embeds it into `src/widget-assets.ts` (other assets are kept; `--check` fails when the embedded bytes are stale, and a
gateway test does the same). `scripts/embed-widget.mjs` still embeds the plugin repository card and now upserts by URI.

What it shows: the website rendered by the canonical storefront, never by the widget. The frame is
`https://sedra.one/<address>/` (published) or the same URL with the private preview token (draft), page and section anchor
selectable, `lang=en|ar`, device (mobile 390x844, tablet 820x1180, desktop 1440x900), portrait or landscape, at the real
viewport size (the frame has those pixel dimensions; "Fit to width" only scales the display and the page still lays out at the
device width), full screen when the host lists it, English and Arabic widget UI (right-to-left), reduced-motion aware,
keyboard operable. Appearance (light, dark, system) is the business's own setting and is shown, not simulated: there is no
shopper toggle and a CSS filter would be a second renderer.

Tools (names as listed by `tools/list`):

| Tool | Class | Widget | Use |
| --- | --- | --- | --- |
| `website_preview_report` | read, viewer | callable by the widget (`visibility ["model","app"]`) | pages and sections to preview, device viewports, configured appearance, the Sedra preview address, findings and what was not measured, plus a `text` summary |
| `website_preview_link` | write class (creates the private 24-hour token, replaces the previous one) | attached so its result renders the draft; hidden from the widget (`visibility ["model"]`) | additive field `frame_url` (the same preview on the Sedra address; `preview_url` unchanged) |

The widget calls only `website_preview_report` (one read call, when it was opened from a preview link). It never creates or
replaces a token. Flow: the assistant calls `website_preview_report` (published preview and findings) and, for unpublished
work, `website_preview_link` (draft). Previewing writes only the token columns; it never publishes, changes the draft or
revision, creates approvals or orders.

Automated checks (`website.preview_report`, module `lib/foulad/website-preview.ts`, reusing the website validators): contrast
and unreadable text (palette pairs), clipped content (mobile-first text and item limits), horizontal overflow (heuristic: words
wider than the device), missing images (empty slots, missing phone crop), inaccessible controls (buttons, links and images
without a label or alt text in a language), right-to-left (missing Arabic text). They analyse the configuration. The server has
no layout engine and the frame is cross-origin, so nothing is measured in a browser: `coverage[].measured` is always `false`
and `not_measured` states the gap; `broken_layout` has no rule. A real browser measurement is a follow-up.

Security boundary: `_meta.ui.csp.frameDomains = ["https://sedra.one"]` and every other list empty; the meta CSP allows one
frame origin and nothing else (no connect, image, font, style or script origin); the iframe is
`sandbox="allow-same-origin"` with `referrerpolicy="no-referrer"` (no forms, scripts, popups, modals or top navigation, so a
preview cannot submit a cart, checkout or sign-in form). The frame URL is built from a validated address, page slug, anchor and
token only. The one secret the widget holds is the short-lived tenant-bound private preview token, used only in the frame URL.
All data is shown with text nodes; no HTML, markdown or URL from data is interpreted.

Text fallback (clients without widgets, or with the switch on): `website_preview_report` returns `text` and structured findings;
`website_preview_link` returns `frame_url` and `preview_url` for the person to open.

Open points (UNVERIFIED, not solved here): real ChatGPT and Claude rendering of this widget and of a sedra.one frame in their
sandboxes; whether each host honours `_meta.ui.visibility` for widget-origin calls (the widget's own allow-list is the verified
layer); per-host `ui.domain` (OpenAI and Claude formats differ, left unset as above) and the ChatGPT legacy
`openai/widgetCSP` alias; whether the preview cookie survives a third-party frame (each frame URL carries the token and language,
so the first page does not depend on it, but links followed inside the frame may show the published site); custom-domain
businesses preview on their sedra.one address only; a business without an address (the marketplace) has no frame, only the
link.

## Test steps

1. `cd foulad/apps/mcp-gateway && node --test test/widgets.test.mjs test/widgets-website-preview.test.mjs` and `node scripts/build-widget.mjs --check`.
2. `cd foulad/apps/backend && TEST_TYPE=unit NODE_OPTIONS=--experimental-vm-modules npx jest --silent --runInBand --forceExit website-preview mcp-tools-drift mcp-coverage`.
3. Real clients (manual, synthetic QA business only): connect ChatGPT and Claude, call `website_preview_report`, then `website_preview_link`; confirm the frame renders at each device size, in Arabic, and that setting `SEDRA_WIDGETS_DISABLED=true` leaves text results only.

## Not done here

Curated tool profile (G4): design only. A named profile would be selected by server configuration, may only remove tools
from the list `mcpCapabilities` returns, and never changes Core authorization. The mechanism and the tool list are an owner
decision; the capability classification of the capability audit branch is its input.
