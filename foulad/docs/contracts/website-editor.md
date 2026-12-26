# Website editor contract (Core half of the Website Studio interactive experience)

Status: additive (2026-12-25). Nothing here changes an existing field, endpoint or error. The widget UIs for the editor, design
controls and comparison call what is described here. Machine-readable: `website.schema` with `part: "editor"` (and `design`).

All capabilities below edit the website DRAFT. None publishes: publication, rollback and scheduling stay approvals a person gives
(`website.publish`, `website.rollback`, `website.schedule_publish`). Each is available on the app route, the agent API and MCP with
identical validation: they build a patch of whole top-level draft keys and send it through the one validator (`validateDraft`, with
strict accessibility for everyone) and the one draft write (`updateDraft`). Writes need the `storefront:write` scope and the manager role;
reads need viewer. Every write accepts `idempotency_key` and (via the agent API / MCP) `dry_run`.

| Capability | App route | MCP tool | Class |
| --- | --- | --- | --- |
| `website.edit` | `POST website/edit` | `website_edit` | draft edit, direct, dry_run |
| `website.design.apply` | `POST website/design` | `website_design_apply` | draft edit, direct, dry_run |
| `website.contrast_check` | `POST website/design/check` | `website_contrast_check` | read-only |
| `website.draft.history` | `GET website/draft/history` | `website_draft_history` | read-only |
| `website.draft.undo`, `website.draft.redo` | `POST website/draft/undo`, `.../redo` | `website_draft_undo`, `website_draft_redo` | draft edit, direct, dry_run |
| `website.compare` | `GET website/compare?from=&to=` | `website_compare` | read-only |
| `website.changes.accept` | `POST website/changes/accept` | `website_changes_accept` | marks reviewed; no draft change |
| `website.changes.discard` | `POST website/changes/discard` | `website_changes_discard` | draft edit, direct, dry_run |

## website.edit

Input: `{ if_revision (required), operations: [..1-20], assisted_by? }`. Operations apply in order, all or nothing.

| op | fields | notes |
| --- | --- | --- |
| `section.add` | `type`, `fields?`, `page?` (slug, default home), `index?` or `after_id?` | the new section id is returned in `results[].id`. Promotional banner = `image_banner` or `cta_band`. |
| `section.remove` | `id` | |
| `section.move` | `id` and one of `to_index`, `direction` (`up`/`down`) with `steps?`, `after_id` | index-based move is the accessible alternative to drag and drop; out of range is `invalid_move`. |
| `section.duplicate` | `id` | inserted after the original; new id; the anchor is dropped (anchors are unique link targets). |
| `section.update` | `id`, `fields` | headings, descriptions, layout, `product_ids`, `category_id`, ...; `null` clears an optional field; `type` and `id` cannot be changed (`section_type_immutable`). Values are judged by the section schema. |
| `section.style` | `id`, `style` | approved `background`, `align`, `spacing`, `width`, `animation`; merged; `null` clears. |
| `section.visibility` | `id`, `hidden` | |
| `navigation.set` | `which` (`header`/`footer`), `items` | replaces the list; ids of kept items are preserved when sent. |
| `footer.update` | `fields` (`text`, `show_locations`) | |
| `announcement.set` | `text` (localized or null) | |

Result: `{ results: [{ op, index, id?, scope?, from_index?, to_index? }], draft_revision, previous_revision, warnings, validation_warnings, history: { can_undo, can_redo }, changes_keys }`.
A structural problem (unknown section, bad move) or a validation problem is `400 invalid_input`, `details.reason: draft_validation_failed`,
`details.issues[]` (`pointer`, `code`, `message`; operation problems point at `/operations/<n>`). Operation codes: `section_not_found`, `scope_not_found`,
`invalid_move`, `operation_invalid`, `section_type_immutable`.

## Concurrency

`if_revision` (from `website.get` `draft_revision`, or the previous result's `draft_revision`) is required on `website.edit`, `website.design.apply` and
`website.changes.discard`. A stale revision is `409 conflict`, `details.reason: revision_conflict`, `details.current_revision`. The draft write is a compare-and-swap on the
stored draft document, so two editors that read the same revision cannot both win: the loser gets the same 409 and nothing is overwritten.

## Undo and redo

`website.draft.history` returns `{ can_undo, can_redo, limit: 20, entries: [{ id, at, op, label, keys, by, applied }], draft_revision, published_version }`.
The stack (at most 20 changes and 400 KB) is stored per draft on the server and is not part of `website.get`. `website.draft.undo` / `redo` move a cursor and write the
restored top-level keys through the same validator and write; they never touch the published website, its versions or schedules. A new edit drops the redo entries.
Errors (409): `nothing_to_undo`, `nothing_to_redo`, `history_stale` (the draft was changed outside the stack, for example by `website.discard_draft`, a rollback or `media.replace_in_draft`),
`history_theme_change` (the entry included a theme switch). Every write operation changes `draft_revision`.

## Comparison, accept and discard

`website.compare { from?: "published", to?: "draft" }`, each of `draft`, `published` or `version:N`. Result: `{ from, to, has_changes, total, truncated, counts, summary: { en, ar }, changes[] }`
(at most 500 listed). Each change: `{ id, kind, change, scope, label, summary: { en, ar }, fields?, token_group?, keys?: [{ key, from, to }], actionable, accepted }`.

| change id | meaning |
| --- | --- |
| `section:<id>` | section added, removed or edited (`fields` lists what) |
| `visibility:<id>` | shown or hidden |
| `order:home`, `order:page:<slug>` | section order |
| `page:<slug>` | page added, removed or its title and search settings edited |
| `tokens:<group>` | design tokens by group: `colors`, `typography`, `shape`, `spacing`, `motion`, `header`, `appearance`, `identity` (values before and after) |
| `setting:<key>` | `announcement`, `seo`, `contact`, `social`, `footer`, `catalog` |
| `navigation:header`, `navigation:footer` | links |
| `theme` | informational, `actionable: false` |

`website.changes.accept { change_ids, if_revision? }` marks changes of the published-to-draft comparison as reviewed. It changes nothing in the draft and publishes nothing; the mark is
dropped automatically when that change is edited again. `website.changes.discard { change_ids, base?: "published" | "version:N", if_revision }` reverts only those changes in the DRAFT
(a removed section returns at its place, a reorder is reverted, a token group goes back, an added section or page is removed), through the validator, recorded in the history (undoable).
`409 change_not_found` (`400 invalid_input`, `details.reason: change_not_found`) for an id that is not part of the comparison. `website.discard_draft` still discards everything.

## Mandatory storefront components

Sign-in and registration, the cart, checkout and the customer consent shown at checkout and registration are rendered by storefront code; no section, token or navigation value can remove or
hide them (`website.contrast_check` returns them as `mandatory.intrinsic`). Legal notices are guarded by Core: a page whose slug is a policy (terms, privacy, refund, returns, shipping, cookies, legal,
warranty, exchange) cannot be removed or have all its sections hidden, and a footer link to one cannot be removed: `mandatory_component_removed`, `mandatory_component_hidden`, on every draft write through the validator (not yet on the app `POST website/draft` route without AI `assisted_by`, `website.apply_template` and `media.replace_in_draft`, which the security-fix branch routes through it)
and on publish (also rollback, republish and scheduled publish): `409 conflict`, `details.reason: publish_safeguards_failed`, `details.issues`. The set is the exported constant `MANDATORY_STOREFRONT` (`website-mandatory.ts`).
