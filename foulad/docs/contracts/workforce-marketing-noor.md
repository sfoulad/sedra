# Noor (marketing) intelligence: contract for Sedra Apple

Status: implemented in Core on branch `feat/noor-intelligence`. Specialist key `marketing`, subject keys prefixed `marketing.`. Examples: `noor-notification-examples.json` (real output, regenerate with `WRITE_FIXTURES=1`). Shared mechanics: `workforce-prepared-actions.md`.

## Principles

- Noor prepares, previews and recommends. She never publishes a website, schedules a campaign, activates a discount, edits a product by herself or messages a customer. Every prepared action is a capability the person runs as themselves (`workforce.actions.run`); `requires_approval: true` marks the sensitive ones (`website.publish`, `campaigns.schedule`), which keep their existing approval path.
- Deterministic: no model call, no cost. Suggested text is built only from data the business recorded (product title, categories, option values, store name) and checked with `catalog.products.validate_text` before it is offered. An Arabic product name is never suggested (it would be an invented translation): it is prepared empty and `required`.
- Dates come from the Commerce Calendar (`calendar.upcoming`: Gregorian and nth-weekday rules, ICU Umm al-Qura for Hijri moments), never from a second table. `workforce/marketing-moments.ts` holds only Noor's playbook per calendar event key (announcement greeting of at most 90 characters in en and ar, preparation checklist). A date is `approximate` when the calendar says `tentative` or `computed`/`approximate`; Ramadan, Eid al-Fitr, Eid al-Adha, Gergaoon and Hijri New Year always are. Bahrain National Day is 16-17 December (fixed).
- All skills: classification safe, default on (Beta), `assertLeastPrivilege` honoured (only read capabilities declared). No sensitive, human-approval or human-only capability is declared; writes exist only as prepared actions. Silent when the data or feature is unavailable.
- No overlap: Khalid owns setup readiness (website not customised or never published) and continuity; Sara owns discount impact (share of sales) and customer messages; Ali owns stock and restocking; Maryam support. Noor does not message customers or suppliers.

## The defect (owner device finding 2026-12-10) and its resolution

Cause: the `marketing.product_content_check` notice returned only a title and body. With no `data.target` the notification pipeline fell back to the inbox target, and the app showed "This is a notice only". Resolution (skill version 2.0.0): every opened notice carries

- `data.target`: `{ screen: "catalog.products", id: <product id> }` for one product, `{ screen: "catalog.products", id: null, ids: [...] }` for several (at most 50);
- `data.affected_products`: `[{ id, label, missing: ["image"|"description"|"arabic"] }]`, exactly the products of this notification;
- `data.advice[i]` per product (up to 10 per notification): `what/why/recommend/action`, `target: { screen: "catalog.products", id }`, `supporting` facts, and `prepared` actions;
- `data.batch_preview`: `{ total, products: [{ id, label, missing, suggested_description, suggested_description_ar }], how }`;
- per product, in `episode.data.product`: current title, Arabic title, description, `thumbnail`, first three `images`, `images_count`.

Prepared actions per product (bound server-side like every action; `editable` lists the fields): `improve_product_text` = `catalog.products.update { id, description?, description_ar? }` (editable `description`, `description_ar`, 10 to 5000 characters); `add_arabic_name` = `catalog.products.update { id, title_ar: "" }` (editable and required: the run is refused with `edit_required` until the person writes it); or `complete_product_content` = `memory.assignments.save` task when only a photo is missing (photos are added on the product page). Individual approval is running one action; batch approval is running each listed action id in turn (`prepared_actions[]`, each with its own state). Completion monitoring: the episode resolves when the product is fixed, unpublished or deleted (its unrun actions expire as `condition_cleared`) and is not raised again. At most `max_new_per_run` (default 6, max 10) new products are raised per run so each notification stays reviewable and every action stays tied to its episode; the next ones follow as these are fixed.

Apple requirement (exact): open `catalog.products` with `id` when present. When `ids` is present, filter the Catalog > Products list to those ids; if the app cannot filter, show the unfiltered list and render `affected_products` and `advice[]` (each with its own target and actions) inside the notification detail. The notification must never be notice-only: it always has `advice[]`. Subject keys moved from `product_content:<id>` to `marketing.product_content:<id>`: existing open episodes resolve silently and the still-incomplete products are raised once with the corrected notification (deliberate).

Regression test: `__tests__/noor-skills.unit.spec.ts` ("the known defect ..."): the notice has `data`, a known target screen, the exact ids, per-product targets and actions, and the target survives `enrich`.

## Skills

| Key | Kind | Purpose |
| --- | --- | --- |
| `marketing.product_content_check` | daily monitor | Published products with no photo, no or short description, or no Arabic text; exact list, suggestions, prepared actions. Param `check_translation` (default on): Arabic gaps are judged only when the business already uses Arabic (default language `ar`, or at least one product read has an Arabic name or description); a catalogue with no Arabic at all is left quiet. An Arabic description is built only from the product's Arabic name and Arabic category/option names; without an Arabic name none is prepared (no English text ever goes into an Arabic field). Catalogue `marketing.product_content_check@1`. |
| `marketing.seasonal_campaign_preview` | daily monitor | A Bahrain seasonal moment within `notice_days_before` (default 14) with no draft or scheduled campaign: prepares the draft campaign pack and a draft website announcement (reads `website.get`; no announcement is prepared when the website draft already has one, or the draft cannot be read, and the advice says so). |
| `marketing.campaign_review` | daily monitor | A draft campaign older than `after_hours` (default 6): preview link and the scheduling approval for the exact revision. |
| `marketing.website_draft_review` | daily monitor | Website draft with changes not live, idle for `after_hours` (default 24): preview link and the publishing approval. |
| `marketing.storefront_health` | daily monitor | Live site not republished for `stale_days` (default 90), home page with no hero or no products section, no search description. Task only. |
| `marketing.seasonal_offer_draft` | daily monitor | Only where `max_discount_pct` is set (the proposal carries `offer`): a DRAFT discount code at the smaller of that maximum and the param `suggested_pct` (default 10, at most 90; `activate` false). Margin stated as unknown (no cost prices in Sedra). |
| `marketing.promotion_performance` | daily monitor | Active codes older than `window_days` (default 30) that no order used (`promotions.performance`, per code, no currency summing): prepares turning them off. |
| `marketing.sales_opportunities` | daily monitor | In-stock products whose units rose at least `rise_pct` (default 50) over the 30 days before: task to feature them. Units only, labelled `commerce_estimate`. |
| `marketing.seasonal_outlook` | monthly scheduled | Next 90 days of seasonal moments, Hijri dates marked approximate. Params `time_of_day`, `day_of_month` (default 1). |

Per skill (notification content, supporting data, prepared actions, targets, states). All titles, bodies and labels exist in en and ar.

- Product content: see above. Targets `catalog.products`. Failure: an action that fails stays retryable until it expires (7 days).
- Seasonal campaign preview: advice names the moment, dates (with the approximate note for Hijri), days left, products proposed, offer ceiling if any, website state. `data.moment`, `data.preview_steps` (draft, preview, approve), `data.checklist`. Prepared 1: `campaigns.opportunities.convert { id, title }` when an open proposal exists, else `campaigns.create { title, occurrence_id, pack_id/pack_version | overlay.announcement }` (editable `title`). Prepared 2 (only when the website is live): `website.update_draft { patch: { announcement: { en, ar }, }, assisted_by: "template" }` (DRAFT only; edit the wording in the draft, because the patch is nested and not allow-listed for in-notification editing). A dismissed proposal, an existing draft or a scheduled campaign for the occurrence resolves or suppresses it. Target `campaigns.list`. The D6 job keeps its own creation notification and day-before reminder; Noor's episode adds the prepared drafts at 14 days.
- Campaign review: prepared `campaigns.preview_link { id }` (returns `preview_url`, 24 hours, shows the published site with the overlay) and `campaigns.schedule { id, if_revision }` (`requires_approval: true`; refused with `snapshot_changed` if edited, and an edit raises a fresh item for the new revision). Target `campaigns.list` with the campaign id.
- Website draft review: prepared `website.preview_link {}` and `website.publish { note }` (`requires_approval: true`, the existing publish approval). A site never published is left to Khalid's setup checklist.
- Storefront health: one item per issue (`stale`, `sections:<missing>`, `seo`), each with a task. Target `business.setup`.
- Seasonal offer draft: prepared `promotions.create { code: "<EVENT-KEY>-<YEAR>", type: "percentage", value, activate: false }`; creating never activates it (activation is `promotions.set_status`, a separate act). Target `promotions.list`.
- Promotion performance: prepared `promotions.set_status { id, status: "inactive" }`. A code without a known creation date is never called unused. Target `promotions.list`.
- Sales opportunities: prepared task; target `catalog.products` with the product id.

## Preview and approval flow (seasonal and storefront)

1. Noor opens the moment (seasonal_campaign_preview) with prepared drafts. 2. The person runs the drafts. 3. campaign_review and website_draft_review then offer the private preview links. 4. The person approves scheduling (`campaigns.schedule`) and publishing (`website.publish`) through the existing approval path. Noor never calls a sensitive capability.

## Target screens

Only known screens are used: `catalog.products`, `campaigns.list`, `promotions.list`, `business.setup`, `memory`/`assignments` via tasks. There is no Apple-known website editing screen in `TARGET_SCREENS`; website items use `business.setup` (Business > Setup checklist) and the prepared actions run from the notification. Apple request: a `website` screen (draft, preview, publish) and an `ids` filter on `catalog.products`.

## Core and ERP requests (nothing invented)

- ERP: none; Noor uses no ledger report. Promotion margin is reported as unknown.
- Core gaps (additive, not built): `promotions.list` has no start/end dates, so "expiring promotions" is not covered (only unused active codes, via the new `created_at`); a nested-field editor would let the website announcement be edited in the notification.
- Additive changes made: `title_ar`/`description_ar` on `catalog.products.search|get`; `created_at` on `promotions.list`; `AdviceTarget.ids`.
