# Intelligent Commerce Engine: implementation spec (D4-D7)

Status: proposed, 2026-12-01. Verified against `foulad/main` 4d0bb1f288. Paths are relative to
`foulad/apps/backend/src` unless they say otherwise.

The engine **extends the existing website engine**; it is not a new builder. Goal: the easiest intelligent commerce
platform. It is mobile-first, ships curated defaults, and makes campaigns light overlays rather than redesigns.

## 1. Rules and compatibility constraints (binding)

**Nothing is automatic.** Without an explicit merchant approval, nothing:
- publishes;
- creates or activates a discount;
- sends a customer message (none is in scope);
- activates a campaign.

**Scheduling is that approval.** The merchant approves one frozen campaign snapshot (content and window), and Core
then runs it on time without the phone. Any edit voids the approval. Core stays authoritative for data,
permissions, schedules, pricing, inventory and publishing state.

**Sedra-Apple Builds 12-15 (strict decode):**
1. `GET /sedra/app/website/schema` keeps these fields with the same names and types:
   - `format_version`, `animations[String]`, `feature_icons[String]`, `fonts{latin[],arabic[]}`, `themes[]`;
   - each theme's `id`, `name`, `modules[String]`, `sections[String]`, and optional `description`, `layout`,
     `defaults{colors,radius,font_latin,font_arabic}`.

   New data goes only in new optional fields or new endpoints. `theme.version` stays an integer (`Int?`).
2. Essential, Editorial and Market MUST appear in `schema.themes` with those fields, so the ThemeChooser
   (module filter, unsupported-section flags, `website.apply_template`) works unchanged.
3. Apps preserve unknown sections and fields, but send `home.sections` and `pages` as whole arrays. Campaign
   overlays therefore live **outside** `SiteConfig`, in their own record.
4. Limits stay as they are: 30 home sections; the existing animation and motion sets; text is always `{en, ar}`;
   preview goes through `/preview-token`; publishing is an approval.
5. Every existing call keeps working (get, draft, diff, discard, publish, rollback, versions, preview-token,
   apply_template), including the `/foulad` aliases. The 7 existing themes must render byte-identically
   (golden test).

**Storefront:**
- no client JavaScript;
- WCAG 2.2 AA, with contrast enforced at render time;
- RTL correct;
- `prefers-reduced-motion` respected.

**Conflicts found:**
- **C1 Specialist roles (resolved, owner decision 2026-12-02).** The earlier draft had Noor on support and Maryam on
  marketing; Core's defaults are now Noor = **Marketing** and Maryam = **Customer Support**
  (`lib/foulad/specialist-identity.ts`, `SPECIALIST_DEFAULTS`), and `website.*`/`promotions.*` approvals route to
  `marketing` (`lib/foulad/office.ts`, `specialistForCapability`). Zain on margins. All logic here uses **keys**:
  campaign work is key `marketing`. Names are display only.
- **C2 Margins.** Sedra stores no cost prices, so `finance` (Zain) can enforce only a merchant-set maximum
  discount, and says "margin unknown". This is Q6.
- **C3 Office feed.** Apple wants recommendations in the office feed, but `office.*` is flag-gated
  (`capabilities/office.ts:32`, `feature-flags.ts:10-16`) and off in production. Production uses notifications
  (`push.ts:66` `notifyUsers`, the #84 fields in `notification-meta.ts:111-130`, none flag-gated). The feed shows
  the same items once the flag is on.
- **C4 Cloud AI.** Native AI refuses non-test businesses (`native-ai/control.ts:125`). Foulad Store therefore gets
  no cloud AI.
- **C5 Contrast is not enforced today.** `--on-primary` is fixed at `#fff`, and accent text is a fixed `#111`
  (`storefront/src/views.tsx:37,44,52`).
- **C6 Draft validation is incomplete.** `website.update_draft`'s dry run skips the compatibility checks, ids and
  limits (`capabilities/website.ts:25-29` vs `website.ts:153-197`).

## 2. Current engine (what we build on)

- `lib/foulad/website.ts`:
  - `:64-85` `SiteConfig` v2;
  - `:42-60` 16 section types;
  - `:90-107` 7 code-defined themes, all `version: 1`, layout `grid` or `editorial`;
  - `:153` `checkCompat`;
  - `:186` `updateDraft` (`if_revision`);
  - `:216` `publish` (immutable `foulad_website_version`);
  - `:240` `rollback`;
  - `:250` `publicSite`.
- `capabilities/website.ts`:
  - get `:11`, update_draft `:20`, publish `:36` (sensitive), schema `:60-78`, preview_link `:80`,
    rollback `:102` (sensitive), apply_template `:112`.
- App routes: `api/foulad/app/businesses/[tenant]/website/*`. Publish and rollback are owner-only and audited.
- Store route: `api/store/foulad/site/route.ts:7-15` (edge cache 60 s; preview `no-store`).
- Storefront (`apps/storefront/src`): `views.tsx:28-123` (tokens and one `BASE_CSS`), `site.tsx:64-168` (one
  section switch), `index.tsx:41` (CSP `script-src 'none'`).
- Already reusable:
  - `reports.inventory` (`capabilities/commerce-ops.ts:164`);
  - `reports.product_performance` (`capabilities/intelligence.ts:138`);
  - `promotions.*` (`commerce-ops.ts:34-80`; no start/end dates today);
  - `marketing_consent` (`lib/foulad/customers.ts:145`);
  - the RRULE schedules and business time zone (`lib/foulad/office.ts:193-254`).

## 3. Data model

**Layers.** What the storefront renders is resolved in this order:
1. the theme manifest (repo data, `theme_id@theme_version`, immutable);
2. the merchant's `SiteConfig` (the `draft`/`published` columns, unchanged);
3. the active campaign overlay (its own row).

The manifest supplies structural tokens: variants, limits and starter sections. Colours and fonts come from the
merchant's `branding`. A campaign may override only `--accent`, and only if contrast passes. It adds content
at two fixed slots: `top` (announcement) and `after_hero` (a compact banner, then the featured products).

**Expiry and rollback restore customisations by construction.** The overlay never writes to the draft, the
published config or the versions. Tests assert that the draft and published hashes are unchanged across
schedule, activate, expire and cancel.

**Theme manifest** (`lib/foulad/themes/manifests/<id>/<version>.json`, Zod-validated at boot and in CI):
```ts
{ id, version: int, name:{en,ar}, description:{en,ar}, layout:"grid"|"editorial", modules[], sections[],
  defaults:{colors, radius, font_latin, font_arabic, heading_font?, button_style?, type_scale?, motion?},
  variants:{header, hero, product_card, product_collection, category_grid, features, announcement},
  limits:{default_sections_max, banner_max_height_mobile_px:140, announcement_max_chars:90, featured_max_products:8, home_sections_max:30},
  starter_sections: Section[], tags:{industries[], collections[]}, min_storefront_variants:int, released_at }
```
- The 7 current themes become `version: 1` manifests with identical values.
- A newer version is an opt-in action that produces a draft and a diff; it never applies silently.
- `themes/catalogue.json` lists the collections (industry, seasonal, new releases). "Recommended" is
  deterministic: modules fit, industry matches, or a seasonal event falls within 45 days.

**Campaign pack** (`lib/foulad/themes/packs/<id>/<version>.json`): `id`, `version`, `event_keys[]`, `name`, and
overlay defaults:
- `announcement {en,ar}`;
- `banner {title, subtitle?, image_url? (media.sedra.one), cta → /products…}`;
- `accent_options[]` (pre-checked for contrast);
- `featured {title, source: merchant_pick | top_sellers_in_stock | category}`.

Packs contain no prices or claims.

**New models** (generated migrations; every tenant row carries `tenant_id` and is asserted with `TenantScope`):

| Module | Model | Key fields |
|---|---|---|
| `foulad_website` (existing) | `theme_favourite` | `tenant_id`, `user_id`, `theme_id`; unique on all three |
| | `foulad_website.preview_params` (new column) | `{theme_id?, theme_version?, campaign_id?, at?}` |
| `foulad_commerce_calendar` (new) | `calendar_event` (global, synced from `lib/foulad/calendar/events.v1.json`) | `key`, `dataset_version`, `kind`, `name{en,ar}`, `countries[]`, `industries[]`, `recurrence` (gregorian_fixed \| nth_weekday \| hijri \| once), `tier`, `lead_days` (21), `suggested_packs[]` |
| | `calendar_occurrence` (computed for 18 months) | `event_key`, `country`, `year`, `starts_on`, `ends_on`, `timezone`, `status` (confirmed \| tentative \| cancelled), `confidence`, `confirmed_by/at` |
| | `calendar_preference` | `tenant_id`, `countries[]` (default: the business country, then GCC), `hidden_event_keys[]`, `lead_days?`, `max_discount_pct?` |
| `foulad_campaign` (new) | `campaign` | `revision`, `title`, `pack_id@version`, `occurrence_id?`, `overlay`, `starts_at`, `ends_at`, `timezone`, `state`, `snapshot_hash`, `approval_id`, `approved_by/at`, `failure{reason,attempts}` |
| | `campaign_event` (append-only audit) | `campaign_id`, `from`, `to`, `actor_type/id`, `channel`, `reason`, `at` |
| | `campaign_opportunity` | `occurrence_id`, `specialist:"marketing"`, `status` (open \| dismissed \| converted \| expired), `evidence[]`, `proposal`, `notified_open_at`, `notified_d1_at`; unique on (`tenant_id`, `occurrence_id`) |

**Hijri dates** are computed with ICU Umm al-Qura (`Intl`, no API). They are stored `tentative` until a platform
admin confirms them through a private route. A confirmed change sends any linked scheduled campaign back to
`draft` and notifies the merchant; nothing shifts on its own.

**Campaign states:**
```
draft → pending_approval → scheduled → active → expired
scheduled|active → cancelled
scheduled → failed → scheduled (a person retries)
```
- Any edit returns the campaign to `draft`, and an approval older than 24 h expires.
- The scheduler refuses a stale snapshot with 409 `snapshot_changed`.
- An overlapping window for the same business is refused with 409 `campaign_overlap`.
- Activation re-validates up to 3 times, 5 minutes apart. Then the campaign is `failed`: the overlay is hidden and
  a critical notification is sent.

## 4. Endpoints

All app routes are under `/sedra/app/businesses/{tenant}/` with `/foulad` aliases. Writes take `idempotency_key`
and `dry_run`. Errors use the standard envelope with `details.reason`.

| D | Route | Capability (role) |
|---|---|---|
| D4 | `GET website/themes?collection&industry&modules=all\|any&favourites&cursor&limit≤50`, returning summary, `is_favourite`, `recommended`+`reason_code`, `is_new`, and `compatibility{unsupported_sections[],missing_modules[]}` | `website.themes.list` (viewer) |
| D4 | `GET website/themes/{id}?version` | `website.themes.get` (viewer) |
| D4 | `PUT` / `DELETE website/themes/{id}/favourite` | `website.themes.favourite` (viewer) |
| D4 | `POST website/preview-token`, plus the optional `{theme_id?, theme_version?, campaign_id?}`: the current draft rendered with real products | `website.preview_link` (manager, additive) |
| D4 | `GET /sedra/app/website/schema`, plus the optional `themes[].manifest_version`, `tags`, `limits` | `website.schema` (additive) |
| D5 | `GET calendar/upcoming?from&to&country` · `GET`/`PUT calendar/preferences` | `calendar.upcoming` (viewer), `calendar.preferences.*` (viewer/manager) |
| D5 | `GET campaigns` · `GET campaigns/{id}` · `GET .../history` · `POST campaigns` (draft) · `PATCH campaigns/{id}` (`if_revision`) · `POST .../preview-token` | `campaigns.*` (viewer/manager) |
| D5 | `POST campaigns/{id}/schedule {if_revision}` | `campaigns.schedule`: **sensitive**; the app route is owner-only like `website/publish` (Q5) |
| D5 | `POST campaigns/{id}/cancel {reason}` (emergency, immediate) · `POST .../retry` | `campaigns.cancel/retry` (manager; AI can only propose) |
| D6 | `GET campaigns/opportunities` · `POST .../{id}/dismiss` · `POST .../{id}/convert` (to a draft campaign) | `campaigns.opportunities.*` |
| D7 | `GET /sedra/app/website/generation-schema?target=site\|section\|campaign_overlay\|copy&theme_id` | `website.generation_schema` (viewer) |
| D7 | `POST website/validate {patch, theme_id?, if_revision?, assisted_by?}`, returning `valid`, `issues[{pointer,message,code}]`, `warnings`, `limits`, `normalized_patch`, `revision_matches`; it writes nothing | `website.validate_draft` (manager, read) |
| D7 | `POST ai/device-usage {events:[{task, locale, outcome, latency_ms, model}]}` | `ai.device_usage.record` (operator) |

**Store route.** `GET /store/sedra/site` adds two optional fields:
- `site.theme.manifest` (the render subset);
- `site.campaign` (`null` or `{id, overlay, starts_at, ends_at}`).

The campaign is returned only while it is scheduled or active **and** now is inside its window. The check runs at
read time, so the overlay starts and ends on time even if the job is late. Lag is at most the 60 s edge cache.
Each transition bumps the site's version stamp, which the HTML cache in PR #75 will need.

**MCP** gets these read tools from the registry: themes list and get, `calendar.upcoming`, campaigns list and get,
opportunities, `validate_draft`, `generation_schema`. Assistants may create or update draft campaigns; schedule is
an approval for them.

**Notifications.** Two new types: `campaign_opportunity` and `campaign`. Both have sender `marketing`, targets on
the campaign screen, and `actionRefOf` entries so `requires_action` clears when the merchant acts.

## 5. Deliverables (today is Tue 1 Dec 2026; demo Sat 12 Dec)

**Every deliverable must also pass this block:**
- The rendered storefront is checked in **EN and AR** at 375x667, 430x932, 360x800 and 412x915, then 820x1180 and
  1440x900.
- Lighthouse mobile (slow 4G, 4x CPU) on the home page, a product list and a product page:
  - LCP ≤ 2.5 s, CLS ≤ 0.1, TBT ≤ 200 ms;
  - ≤ 500 KB excluding responsive product images;
  - no render-blocking script.
- Tap targets ≥ 44 px; text contrast ≥ 4.5:1; reduced motion respected.
- The 7 legacy themes stay byte-identical.
- Cross-tenant denial tests pass.
- Numbers are measured and reported in the PR.

**Done** means merged, deployed, verified in production on `qa-shop`, and announced to Sedra-Apple.

### D4 Theme Store v1 (Core + Storefront, 2-8 Dec; R3: migrations)

- **Outcome:** a merchant browses three genuinely different premium themes plus the existing seven in the app,
  previews them with their real products, picks and customises one, and publishes or rolls back as today.
- **Scope:**
  - the manifest loader and CI validation;
  - legacy manifests v1;
  - Essential, Editorial and Market in `schema.themes`;
  - the storefront variant vocabulary, mapped to CSS classes so there are no per-theme forks;
  - contrast-derived `--on-primary`, `--on-accent` and `--accent-text` (fixes C5);
  - catalogue list and get, favourites, and preview-token with `theme_id`.

  Schedule and rollback of whole sites reuse the existing versions; scheduled campaign windows are D5.

| | Essential | Editorial | Market |
|---|---|---|---|
| For | Small catalogue, fastest path to buy | The product is the story (abayas, perfume, jewellery) | Many categories, repeat buying (grocery, multi-brand) |
| Mobile first screen | Name, search, 2-column grid; no hero image | One 4:5 image hero ≤ 60vh, then a peeking rail | Sticky search, category chips, dense 2-column grid |
| Type (Latin / Arabic) | Instrument Sans / IBM Plex Sans Arabic | Fraunces + Figtree / Noto Naskh Arabic + IBM Plex Sans Arabic | Readex Pro (one bilingual family) |
| Tokens | `#FFFFFF`/`#16181D`, accent `#0B6E4F`, radius 6, compact | `#F6F5F2`/`#1F1A1C`, accent `#6D2E46`, radius 0, large | `#FFFFFF`/`#101418`, primary `#0F4C3A`, accent `#F2B705` (dark text), radius 12, pill |
| Starters (max) | 4: products, real-fact features, chips, contact | 5: hero, rail, split, category rail, contact | 5: chips, products ×2, features, contact |

- **Acceptance:**
  - Builds 12-14 decode the schema and list and apply all 10 themes;
  - each new theme renders correctly in EN and AR at every viewport;
  - preview with a `theme_id` shows real tenant products and leaves the draft unchanged (same revision);
  - favourites are idempotent;
  - the catalogue pages and filters by module and collection.

### D5 Commerce Calendar and campaign packs (Core + Storefront, 2-10 Dec; R3)

- **Outcome:** the Bahrain National Day (16-17 Dec) and New Year campaigns can be prepared, previewed, approved and
  then run by Core alone, and they end cleanly.
- **Scope:**
  - the calendar module, dataset v1 and occurrence computation, with preferences and the upcoming list;
  - the campaign module with its states, snapshot approval, overlap refusal, emergency cancel, retry and
    audit;
  - the `sedra-campaigns` job (every 5 minutes, behind the new `SEDRA_CAMPAIGNS` flag, unset = off);
  - the read-time overlay in `/store/sedra/site`;
  - storefront slots, where the banner sits below the hero and is at most 140 px tall at 375 px wide;
  - packs `bh-national-day@1` (Arabic-first; Bahrain red `#CE1126`, to verify) and `new-year@1`.
- **GCC seed** (Hijri dates tentative):
  - BH National Day 16-17 Dec; QA 18 Dec;
  - New Year; Valentine's 14 Feb; SA Founding 22 Feb; KW 25-26 Feb;
  - Ramadan about 8 Feb 2027; Gergaoon (15 Ramadan); Eid al-Fitr about 9-10 Mar;
  - Mother's Day 21 Mar (Arab world); Eid al-Adha about 16 May; Hijri New Year about 6 Jun;
  - back to school (ministry calendar, tentative); SA National Day 23 Sep; 11.11;
  - OM National Day (date to verify); Black/White Friday and Cyber Monday (rule); AE National Day 2 Dec;
  - business anniversary.
- **Acceptance:**
  - a scheduled campaign appears at `starts_at` and disappears at `ends_at`, within 60 s, with the job stopped;
  - the draft and published hashes are identical before scheduling and after expiry or cancel;
  - an edit after approval returns the campaign to draft;
  - an overlap gets 409;
  - cancel hides the overlay within 60 s;
  - Hijri occurrences show as tentative;
  - the National Day window runs 16 Dec 00:00 to 18 Dec 00:00 `Asia/Bahrain`.

### D6 Marketing-specialist recommendation, deterministic path (Core, 7-10 Dec; R2)

- **Outcome:** the merchant is told ahead of time that an event is coming, with a ready proposal built from their
  real data, and is reminded the day before if they still need to act. This works **with the Living Office and
  Business Workspace flags off.**
- **Scope:** a daily opportunity job (behind `SEDRA_CAMPAIGNS`). For each occurrence that matches the business's
  preferences inside `lead_days`, it builds the proposal from existing capabilities only:

  | Key | Contribution | Capability |
  |---|---|---|
  | `inventory` | Products in stock; untracked stock reported as such | `reports.inventory` |
  | `sales` | Top sellers in the last 90 days, plus last year's event window if orders exist | `reports.product_performance`, `reports.sales_summary` |
  | `finance` | An offer only under `max_discount_pct`; otherwise none | Preferences, `promotions.list` |
  | `manager` | Priority by tier, days left and readiness | `website.status` |
  | `marketing` | Pack, theme suggestion, ≤ 8 product ids, en/ar copy from the pack, window, objective | Catalogue |

  Then:
  - **one** opportunity notification at creation;
  - a **D-1** reminder at business-local 10:00 if the opportunity is still open or the campaign is unscheduled.
    Dedupe is a conditional `update ... where notified_d1_at is null`;
  - convert and dismiss endpoints.

  Never invent availability, margins, statistics, testimonials or forecasts. No customer messages.
- **Needs the flags on (Q3):** office feed items and the specialist's office state. Cloud-AI copy also needs a test
  business, `SEDRA_NATIVE_AI` and office activation.
- **Acceptance:**
  - with both flags unset, a `qa-shop` occurrence produces exactly one opportunity and one notification;
  - re-runs and parallel workers send no duplicate D-1;
  - every proposal line cites its evidence;
  - an out-of-stock product is never proposed.

### D7 Apple Foundation Models contract, Core side (2-9 Dec; R2)

- **Outcome:** the app can let merchants describe a site or campaign change in natural language and get back a
  **validated, editable draft** using on-device AI, with no Core credits and no executable output.
- **Routing policy:**
  - Deterministic Core always handles calculations, policies, scheduling, validation, pricing and stock, and
    selects what to recommend.
  - On-device AI drafts English copy, SEO, summaries, layout suggestions and structured patches.
  - Cloud AI (native-ai, existing budget) is used only when the business is eligible and the merchant asks;
    never from a schedule.
- **Arabic is not supported by Apple Foundation Models.** Apple Intelligence shipped with iOS 27 on 14 Sep 2026
  in sixteen languages, without Arabic and with no announced date
  ([tbreak, 9 Sep 2026](https://tbreak.com/apple-intelligence-arabic-uae-watch-hypertension/); Apple's 2025 list
  also has no Arabic, [Apple Newsroom](https://www.apple.com/hk/en/newsroom/2025/11/apple-intelligence-expands-to-new-languages-including-traditional-chinese/)).
  Availability also depends on the device and the Apple Intelligence language setting, checked through
  `SystemLanguageModel.availability` and `supportsLocale`
  ([Apple Developer Forums 805378](https://developer.apple.com/forums/thread/805378)).

  Arabic and unsupported devices therefore fall back to the curated en/ar templates in the packs and starters, or
  to the cloud only where eligible (C4, Q4).
- **Scope:**
  - `generation_schema` returns JSON Schemas for guided generation (via `DynamicGenerationSchema` in the app). They
    are derived from `SiteConfig` and `Section` with `z.toJSONSchema`, as `website.schema` already does, and
    narrowed by the manifest: allowed sections, limits, enums, `{en,ar}`, and images only by media id.
  - `validate_draft` runs the full checks on a copy (fixes C6).
  - The app writes through the existing `update_draft` with the additive `draft_changed_by.assisted_by:
    "on_device"`.
  - The device model's tools are read-only: website schema and get, themes list, catalog products and
    categories, inventory availability, calendar upcoming, campaigns get. It never gets customers, orders,
    finance or writes.
  - Telemetry is ledger rows (`native-ai/ledger.ts` pattern) with `provider:"apple_on_device"`, cost 0, counts and
    outcome only, no content, so they are counted separately from cloud rows.
- **Acceptance:**
  - an invalid patch returns JSON-pointer issues and writes nothing;
  - a valid patch saved through `update_draft` yields a draft that publishes only through the existing approval;
  - schemas reject URLs and unknown sections;
  - the telemetry stores no text.

**Dated plan:**
- 2-8 Dec: D4, D5 and D7 in parallel; D6 from 7 Dec.
- 10 Dec: all deployed, with `SEDRA_CAMPAIGNS` on if Q2 is approved.
- 11 Dec: Apple TestFlight.
- **12 Dec demo:** pick a theme → customise → receive the recommendation → preview EN and AR on mobile and
  desktop → schedule through Core.
- Merchant schedules National Day by 15 Dec.
- New Year (31 Dec 00:00 to 2 Jan 00:00) scheduled by 30 Dec.

Commercial-launch work never waits on any of this.

## 6. Next (after 12 Dec)

- Campaign offers: a draft promotion plus a Medusa promotion campaign `starts_at`/`ends_at`, inside the schedule
  approval. Verify the cart enforces the dates.
- Merchant calendar events and the Hijri confirmation route.
- Theme Store collections, recommended, and new releases in the app.
- Mirroring into the office feed and Business Workspace when the flags are on.
- Deterministic post-campaign analysis (window vs the previous period and last year; no predictions).
- Ramadan and Eid packs by 20 Jan.

Prior art applied:
- Shopify OS 2.0 JSON templates and app blocks ([docs](https://shopify.dev/docs/storefronts/themes/os20)) led to
  data-driven sections and declared slots.
- Launchpad's revert at the end of an event ([docs](https://help.shopify.com/manual/apps/apps-by-shopify/launchpad/what-happens))
  led to Sedra requiring an end date, with nothing to revert.
- Sidekick's unpublished drafts ([docs](https://help.shopify.com/manual/ai-powered-tools/sidekick/pulse)) led to
  AI writing only drafts.

No ADR: no constitution rule changes (sedra-architecture: ADRs are for constitution changes).

## 7. Open questions for the owner

1. **Default names (C1).** Decided 2026-12-02: Noor = Marketing, Maryam = Customer Support (permanent defaults).
   Customised names are kept.
2. **Demo business.** May lanes create a draft and a campaign on **Foulad Store** for the 12 Dec demo (scheduling
   by Foulad's own approval; no publishing)? Otherwise we use `qa-shop`. Also: turn on `SEDRA_CAMPAIGNS` in
   production from 10 Dec (no AI cost)?
3. **Living Office and Business Workspace flags.** Stay off (notifications and campaign screens only), or activate
   them for named businesses (possible paid model usage)?
4. **Arabic AI copy for real businesses.** Templates only, or extend native-ai eligibility beyond test businesses
   (ADR 0013)?
5. **Schedule approval.** Owner only, as with website publish in the app, or managers too? And who confirms Hijri
   dates?
6. **Margins.** Add an optional cost price per variant, or keep only the maximum-discount cap?
