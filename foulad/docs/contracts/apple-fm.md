# Apple Foundation Models contract, Core side (D7)

Status: implemented on branch `feat/apple-fm-core-contract` (2026-12-01; security review round 1 applied). Spec:
`docs/architecture/intelligent-commerce-engine.md`, D7.
Owner of the app side: Sedra-Apple. Everything here is additive: no existing field, route or behaviour changes.

## What it does

The Sedra app lets a merchant describe a website or campaign change in natural language. The on-device model
(Apple Foundation Models, guided generation through `DynamicGenerationSchema`) produces a structured patch; Core
checks it and returns an editable, validated DRAFT proposal. Nothing is ever published by this flow, no cloud
credits are used, and no executable content is accepted.

**Security model.** `validate` is a quality gate for AI output (it keeps drafts small, on-brand and inside the
business's own data). The security boundary stays where it was: the strict `SiteConfig` schema on every draft write
and the storefront, which escapes all merchant content, renders no client JavaScript and enforces its CSP. Nothing in
this contract widens either.

**Device facts (Sedra-Apple, iOS 27.2 SDK).** The on-device context window is 4,096 tokens in total, string guides
support only constants, anyOf and regex (no maximum length), and tool calling is not self-limiting (one test made 122
calls). Hence: small per-task schemas with `approx_tokens`, lengths enforced by Core, and `max_tool_calls_per_session`.

```
app: GET generation-schema ──▶ device model (calls read-only tools via /invoke) ──▶ POST website/validate
     ──▶ merchant edits / accepts ──▶ POST website/draft {normalized_patch, assisted_by:"on_device"} ──▶ publish = approval (unchanged)
     POST ai/device-usage (counts only)
```

All app routes are under `/sedra/app` (the `/foulad/app` aliases behave identically). Errors use the standard
envelope; branch on `details.reason`.

## Endpoints

| Route | Capability (min role) | Request | Response |
| --- | --- | --- | --- |
| `GET /website/generation-schema?target=site\|section\|campaign_overlay\|copy&section_type&theme_id` | `website.generation_schema` (any signed-in person; not tenant-scoped) | query; `target` defaults to `copy`; `section_type` is required for `section` | `{ generation_version: 1, format_version: 2, target, section_type?, theme: {id, version, manifest_version}, on_device_locales: ["en"], allowed_sections[], limits, schema, instructions: {en}, approx_tokens, token_budget: 1500, validate }`. Unknown theme: 400 `unknown_theme`; 400 `section_type_required` / `section_type_not_generatable` (with `allowed_sections`). |
| `POST /businesses/{t}/website/validate` | `website.validate_draft` (manager; read, writes nothing) | `{ target?: "site" (default) \| "section" \| "campaign_overlay" \| "copy", patch: object, theme_id?, if_revision?, assisted_by?: "on_device" \| "cloud" \| "template" \| "manual" }` | `{ valid, target, theme_id, assisted_by, issues: [{pointer, code, message}], warnings: [{pointer, code, message}], limits, normalized_patch (null unless valid), draft_revision, revision_matches }` |
| `POST /businesses/{t}/website/draft` (existing) | `website.update_draft` (manager) | additive `assisted_by` | unchanged. With `assisted_by` `on_device` or `cloud` the patch is validated in full first and the normalized patch is saved; invalid: 400 `invalid_input`, `details.reason: "draft_validation_failed"`, `details.issues`. `draft_changed_by.assisted_by` records it. **API clients** (AI assistants, integrations) are always validated as AI and recorded as `cloud`, whatever they declare. People without `assisted_by` (or with `manual`/`template`) behave exactly as before. |
| `GET /businesses/{t}/ai/device-tools` | `ai.device_tools.list` (viewer; people only) | none | `{ tools: [{name, capability, title, description, input_schema, returns_untrusted_content, tenant_scoped, invoke: {method: "POST", path: "/sedra/app/invoke/{capability}", body}}], unavailable: [{capability, reason}], max_tool_calls_per_session: 5, policy }` |
| `GET /businesses/{t}/ai/routing?task&locale&device_model&cloud_requested&trigger` | `ai.routing_policy` (viewer; people only) | `task` (below), `locale` en\|ar, `device_model` (availability, default `unknown`), `cloud_requested` (default false), `trigger` person\|schedule | `{ path: "deterministic" \| "on_device" \| "cloud", method: "core" \| "curated_template" \| "apple_foundation_models" \| "native_ai", reason_code, fallback, uses_cloud_credits, task, locale, cloud: {eligible, reason} }` |
| `POST /businesses/{t}/ai/device-usage` | `ai.device_usage.record` (operator; people only; write; scope `platform:write`) | `Idempotency-Key` header (or body `idempotency_key`), **required**; `{ events: [{task, locale, outcome, latency_ms, model, count?, input_tokens?, output_tokens?, unavailable_reason?}] (1-50) }` | `{ recorded, rows, provider: "apple_on_device" }`. Missing key: 400 `idempotency_key_required`. A replay returns the stored result. |
| `GET /businesses/{t}/ai/device-usage?period=YYYY-MM` | `ai.device_usage.summary` (viewer; people only) | query | `{ provider: "apple_on_device", period, total, input_tokens, output_tokens, by_task, by_outcome, by_locale, by_latency, by_model_availability, by_unavailable_reason }` |

Every capability is also callable through `POST /sedra/app/invoke/{capability}`. `website.generation_schema` and
`website.validate_draft` are offered to MCP assistants (read tools); the `ai.*` capabilities are people-only
(documented exemption: the on-device contract belongs to the Sedra app).

## Guided-generation schema

Each target is one small task, so schema plus instructions stay under about 1,500 tokens (`approx_tokens`, about 4
characters per token; tested for every theme, target and section type):

- `site`: a **layout plan** `{ announcement? {en}, sections: [section type, ...] }` (at most the theme's section limit).
  The app then writes each section with `section` and validates the assembled home page with `website/validate`
  target `site`.
- `section`: ONE section type (`section_type`), for example `hero`, `features`, `product_collection`.
- `campaign_overlay`: `{ announcement?, banner? {title, subtitle?, image_media_id?, image_alt?, cta? {label, href: /products|/categories|/collections|/search…}}, featured? {title?, source: merchant_pick|newest_in_stock|category, product_ids? (≤ 8), category_id?}, accent? }`. D5 owns the stored campaign and re-validates when the draft campaign is created. No prices or claims.
- `copy`: `{ announcement?, hero? {eyebrow?, title?, subtitle?, cta_label?} }`.

Derived from the live `SiteConfig` / `Section` schema with `z.toJSONSchema` (as `website.schema` is), then narrowed:
the theme's sections a model may generate (never `testimonials`); English only (`{en}`; Arabic comes from curated
templates or the merchant); no `id`, `anchor` or `style` (layout stays the theme's); images only by media library id
(`image_media_id`, gallery `media_id`, pattern `^med_[0-9A-Za-z]{8,40}$`); links (`href`) store paths or https.
Keyword subset: `type, properties, required, additionalProperties:false, enum, const, items, minItems, maxItems,
minimum, maximum, maxLength, pattern, anyOf, description`. No `$ref`, defaults or formats. `maxLength` is advisory
(the device cannot enforce it); validate enforces every length.

**Mobile-first limits** (`limits` in both responses). They come from the theme manifest (`themes/manifests`, D4):
its `limits` tighten the defaults below, never loosen them. Home sections: at most the manifest's
`default_sections_max` (6 for every current manifest; default 8); `banner_max_height_mobile_px` is passed through. Announcement 90 characters; announcement 90 characters; title 60, subtitle 140, eyebrow 30,
body 1200, text 300 (split 600, feature text 120, feature title 40), button label 24, alt 120, FAQ question 120 and
answer 400, SEO title 60 and description 155; features 4 items, FAQ 6, gallery 6, product ids 8, category and service
ids 8; product and service list `limit` 12, category grid 8.

## validate_draft

Read only: it never creates the website row, never writes the draft, a version or a preview token (tested: the
row's draft and `updated_at` are unchanged). It is a **quality gate**; `SiteConfig` and the storefront remain the
security boundary. API clients are always validated as AI (`assisted_by: "cloud"`). Checks, in order:

1. `revision_matches` (warning `revision_conflict` if not; `update_draft` would answer 409).
2. Size and content safety on the raw patch, bounded before any regular expression runs: patch at most 64 KB
   (`too_large`), strings at most 5,000 characters (`too_long`), depth 12 (`too_deep`); then linear rules:
   `unsafe_markup` (tags, comments, event handlers), `unsafe_url` (`javascript:`, `data:`), `unsafe_css`,
   `unsafe_template`, `unsafe_character` (control characters, bidi overrides U+202A-U+202E and U+2066-U+2069,
   invisible U+200B-U+200D, U+2060, U+FEFF; the marks U+200E, U+200F and U+061C stay allowed) and `forbidden_key`
   (`html`, `css`, `script`, `__proto__`, ...). Worst case tested under 50 ms.
3. AI-assisted site patches may change `announcement`, `seo`, `home`, `pages`, `branding` (merged one level deep: send only
   what changes), `navigation` and `footer` in the draft. `contact`, `social` and, inside `branding`, `store_name`,
   `logo_url` and `favicon_url` belong to the business profile (`profile_owned_key`; change them with
   `business.profile.update`); any other key is `key_not_allowed`. See [website-editing.md](website-editing.md).
4. Media ids resolved from this business's library (`unknown_media`; another business's ids look the same).
5. Full schema (`SiteConfig` merged onto the current draft exactly as `update_draft` merges; `Section`, overlay or
   copy shapes otherwise): Zod codes such as `invalid_union`, `too_big`, `unrecognized_keys`, with JSON pointers.
6. Theme and module compatibility, which publish enforces (`unsupported_section`, `module_inactive`,
   `duplicate_slug`): issues for keys in the patch, warnings for keys it does not touch.
7. Mobile-first recommendations (`text_too_long`, `too_many_items`, `limit_exceeded`, `animation_not_allowed`) are
   ADVISORY warnings for everyone (since 2026-12-02); an authorised merchant's explicit request may exceed them within the
   schema maxima. `section_not_generatable` (no testimonials) stays an error for AI. The on-device generation schema keeps
   the recommended defaults.
8. Image URLs: each is looked up in the business's media library (an original or one of its sizes), or must already
   be an image field of the current website (`url_not_in_media_library`). Products, categories and services only the
   business's, narrowed to a vendor seat (`unknown_reference`).
9. AI-written links: store paths (`/products…`, never `//host`) or the business's own website (verified or active
   domains, its sedra.one address); no `mailto:`, `tel:`, `http:` or other sites (`link_not_allowed`).
10. Accessibility (`contrast_insufficient`): a campaign overlay accent, and the site colours (text and muted text on
    background and surface, button text on primary and accent) must reach 4.5:1: an error when an AI-assisted change sets
    colours, a warning otherwise.

Steps 2, 8 and the link shape and protected-link rules apply to every writer, not only AI (docs/contracts/website-editing.md,
"Content rules on every write path").

`website.update_draft` with `dry_run` returns this same outcome (`valid`, `issues`, `warnings`, `normalized_patch`, ...), and
the write is refused (400 `draft_validation_failed`) on the same `issues`; the old `errors` and `validation` fields remain
as restatements.

Warnings also include `missing_translation`, `duplicate_id` and `multiple_heroes`.
AI-assisted SEO patches keep the merchant's other SEO settings (its image). Site patches replace whole top-level keys,
as in `update_draft`: send the full `home.sections` array.

## Device tools

The tool list maps to existing read capabilities. The app calls each through `POST /sedra/app/invoke/{capability}`
as the signed-in person, so role, scopes, vendor seat, module gates, rate limits and audit apply there too:

`website.schema`, `website.get`, `catalog.products.search`, `catalog.products.get`, `catalog.categories.list`,
`inventory.levels.list`, `delivery.options.list`, `tenant.config.get` (business profile), `media.search`. Planned and
listed with reason `not_available_yet` until they exist: `website.themes.list`, `website.themes.get` (D4),
`calendar.upcoming`, `campaigns.get` (D5).

Never customers, orders, finance, payments, team, bookings or any write: enforced by a deny pattern as well as the
list, and tested. `max_tool_calls_per_session` (5) is the recommended ceiling per on-device session; the app stops
calling tools after it. Withheld tools come back in `unavailable` with `role_too_low`, `vendor_seat`, `missing_scope`,
`missing_permission`, `module_inactive` or `feature_disabled`.

## Routing policy

Deterministic and pure (`lib/foulad/apple-fm/routing.ts`):

| Task | Rule |
| --- | --- |
| `calculation`, `pricing`, `stock`, `scheduling`, `policy`, `validation`, `recommendation_selection` | Always `deterministic` / `core`. |
| `site_draft`, `section_draft`, `campaign_overlay_draft`, `copy`, `seo`, `summary`, `layout_suggestion` in English | `on_device` when the app reports `device_model: available`; otherwise `cloud` if allowed, else templates. |
| Any generative task in Arabic | Never on device. Real businesses: `curated_template` (`arabic_templates_for_real_businesses`, owner decision 3). An eligible test business may use `cloud` on request. |
| `translation` | Templates, or `cloud` if allowed. |

Cloud is allowed only when all hold: the business is eligible for native AI (`native-ai/control.ts` eligibility, so
today only the allow-listed internal test business), it is a test business, a person asked for it, and the trigger is
not a schedule. `fallback` says what to do if the chosen path fails at run time (templates, never the cloud).

`device_model` values mirror `SystemLanguageModel.availability`: `available`, `device_not_eligible`,
`apple_intelligence_not_enabled`, `model_not_ready`, `unsupported_locale`, `unknown`.

## Usage telemetry

- Event fields are closed enums plus numbers: `task` (routing tasks), `locale` (`en`, `ar`), `outcome` (`completed`,
  `validated`, `rejected_by_validation`, `fallback_template`, `fallback_cloud`, `cancelled`, `failed`, `unavailable`),
  `latency_ms` (0-600000, stored only as a bucket: `lt_500ms`, `500ms_1s`, `1s_2s`, `2s_5s`, `5s_10s`, `gte_10s`),
  `model` (availability), `count` (1-20, default 1), optional `input_tokens` and `output_tokens` (0-8192 each; summed)
  and `unavailable_reason` (`deviceNotEligible`, `appleIntelligenceNotEnabled`, `modelNotReady`). Unknown fields are
  refused (400), so no prompt, output or other text can be sent or stored.
- Stored as counters in `foulad_ai_device_usage` (one row per business, UTC day and dimension combination, with token
  sums; `provider = "apple_on_device"`, no cost column), written with one multi-row upsert per request. It follows the
  cloud ledger's store pattern (`native-ai/ledger.ts`) in its own table, so no credit, ceiling or cloud total counts it.
- Scope `platform:write`, a people-only scope: never offered or granted to API clients or AI connections.
- Rate limits: 30 requests per minute per IP on the route, and its own per-person bucket of 20 per minute in the
  pipeline (separate from the person's 30 ordinary writes per minute); at most 50 events per request. The
  idempotency key is required: one UUID per batch, reused on retry.

## Tests

- Unit: `src/lib/foulad/__tests__/apple-fm.unit.spec.ts` (schemas for every theme and target, safety, validate writes
  nothing, pointers, media, references, limits, routing table, telemetry privacy and aggregation, tool scoping).
- Integration (Postgres, app routes): `integration-tests/http/apple-fm-contract.spec.ts`.
- MCP coverage and merchant-only reviews updated (`mcp-coverage.ts`, `mcp-merchant-only.unit.spec.ts`).

## Next

- D4 (manifests merged in #115 and already used here for limits): the themes tools become available automatically once `website.themes.*` exist.
- D5: calendar and campaigns tools become available; the campaign record re-validates overlays with the same checks.
- Sedra-Apple: adopt `generation-schema`, `validate`, `assisted_by` on draft writes, the tool list, routing and telemetry.
