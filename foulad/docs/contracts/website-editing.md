# Website editing contract (MCP and Sedra app AI)

Status: 2026-12-02 (owner decisions, lane E). Additive; people editing by hand are unchanged. The same capabilities serve
MCP API clients (`website_update_draft`, `website_validate_draft`, `website_schema`, `website_preview_link`,
`website_publish`) and the Sedra app's on-device AI (the person's own session calling `website.validate_draft` and
`website.update_draft` or `POST website/draft` with `assisted_by`). Machine-readable version: `website.schema` returns
`editing_contract` (`part: "contract"` for just that).

Target experience: merchant request, AI prepares the complete website in the draft, validation, preview, the merchant
approves publication once, published.

## Flow

1. `website.schema` and `website.get` (note `draft_revision`).
2. `website.update_draft` (one call may set branding, navigation, footer, announcement, seo, home and pages). The draft is
   never live. No per-change approval.
3. `website.validate_draft` or `update_draft` with `dry_run`: the same outcome.
4. `website.preview_link` (private, 24 hours).
5. `website.publish`: AI creates a `pending_approval` request; a person approves it once in the Sedra app.

## Who owns which key

| Key | AI may change it in the draft | Source of truth |
| --- | --- | --- |
| `announcement`, `seo` (title, description), `home`, `pages` | yes (content) | draft |
| `branding` colours, fonts, radius, button style, type scale, motion, header, gradient | yes (merged one level deep; send only what changes) | draft |
| `navigation`, `footer` | yes | draft |
| `theme_id` | yes (a draft; live only when published) | draft |
| `branding.store_name`, `branding.logo_url`, `branding.favicon_url`, `contact`, `social` | no: `profile_owned_key`; use `business.profile.update` | central business profile (D10) |
| legal identity (legal name, commercial registration, registered address) | never by AI | business profile, owner only |
| publication (`website.publish`, `website.rollback`, scheduled publish) | request only | approval by a person |

Precedence (as implemented by the business profile, `docs/contracts/business-profile.md`): when the site is rendered, wherever
the profile has a value it wins: `trading_name` over `branding.store_name`, `logo` and `favicon` over `branding.logo_url` and
`favicon_url`, `contact` (phone, WhatsApp, email, address, opening hours) over the draft's `contact`, and `social` over the draft's
`social`. Where the profile has no value the draft's value is the fallback (it is never migrated or erased, and stays editable by
people). The draft does not store a second copy for AI to maintain. `{{profile tokens}}` in texts are resolved by the renderer,
but AI-written texts may not contain template syntax (`unsafe_template`). `business.profile.update` keeps D10's rules: an
assistant's change to public fields is a proposal approved by a manager or owner; legal identity is owner-only and never AI.

## Content rules on every write path (2026-12-25)

The content safety, media and link rules below apply to every writer and every write: the app draft routes, the
capabilities (app, Website Studio, assistants, integrations, direct API), templates, `media.replace_in_draft`, publish
and schedule. `assisted_by` only adds the AI rules; it never removes one. Text, links and images that are already
published (and, on an edit, already in the draft) stay usable. A refusal is 400 `invalid_input` (publish and schedule:
409 `conflict`) with `details.reason = draft_validation_failed`, `details.issues` and a `user_message`.

## Validation outcome

Exactly one shape, from `website.validate_draft` and the `update_draft` dry run: `valid` (true when `issues` is empty),
`issues` (errors, JSON pointers, `code`, `message`), `warnings` (same shape), `normalized_patch` (send it unchanged),
`limits` (the recommendations), `draft_revision`, `revision_matches`. A write with issues is refused with 400
`invalid_input`, `details.reason = draft_validation_failed`, `details.issues`. Warnings never block and are returned.

### Mandatory (errors)

| Area | Rule | Codes |
| --- | --- | --- |
| Content safety | No HTML, CSS, scripts, templates, executable URLs, control or invisible characters; no invented testimonials | `unsafe_markup`, `unsafe_url`, `unsafe_css`, `unsafe_template`, `unsafe_character`, `forbidden_key`, `section_not_generatable` |
| Links (everyone) | No `//host`, backslash or user name in an address; sign-in, account, cart and checkout links stay on this store | `link_not_allowed`, `protected_link` |
| Legal notices | Published terms, privacy and refund pages and footer links are never removed, hidden or left without text (AI also keeps their addresses) | `protected_content` |
| Readability | `text` and `muted` at least 3:1 on `background` and `surface`, for every writer | `contrast_insufficient` |
| Links (AI) | Store paths or the business's own domains (https, no port); no other sites, `mailto:` or `tel:` | `link_not_allowed` |
| Media | Images only from the media library (use `image_media_id` / `media_id`) | `unknown_media`, `url_not_in_media_library` |
| Schema and technical | Every field, type and maximum in `website.schema`; theme and module compatibility; patch at most 64 KB, strings 5,000 characters, depth 12 | `invalid_type`, `invalid_union`, `too_big`, `too_small`, `unrecognized_keys`, `invalid_format`, `invalid_value`, `custom`, `unsupported_section`, `module_inactive`, `unknown_theme`, `theme_retired`, `too_large`, `too_long`, `too_deep`, `invalid_json` |
| References | Products, categories and services of this business (and the vendor seat) | `unknown_reference` |
| Accessibility | Text contrast at least 4.5:1: `text` and `muted` on `background`, `text` on `surface`, button text on `primary` and `accent`. Error when an AI change sets colours; warning otherwise | `contrast_insufficient` |
| Data integrity | Unique page slugs; `if_revision` (a stale one answers 409 on write, warning on validate) | `duplicate_slug`, `revision_conflict` |
| Ownership (AI) | Only the keys in the table above | `key_not_allowed`, `profile_owned_key` |

### Advisory (warnings for everyone)

Mobile-first recommendations. An authorised merchant's explicit request may exceed them within the schema maxima. The
on-device generation schema (`website.generation_schema`) keeps these as its defaults.

| Recommendation | Default | Code |
| --- | --- | --- |
| Home (and page) sections | 8 (theme manifests may lower it) | `too_many_items` |
| Announcement | 90 characters (schema maximum 200) | `text_too_long` |
| Title, subtitle, eyebrow, body, button label, alt, FAQ, SEO texts | 60, 140, 30, 1200, 24, 120, 120/400, 60/155 | `text_too_long` |
| Featured products, categories, services; product, service and category-grid `limit` (carousel) | 8, 8, 8; 12, 12, 8 | `too_many_items`, `limit_exceeded` |
| Features, FAQ, gallery items | 4, 6, 6 | `too_many_items` |
| Animations | `none`, `fade`, `rise`; `zoom`, `slide`, `stagger` are supported but heavy | `animation_not_allowed` |
| Mobile banner height | 140 px (informative; the storefront enforces it) | (none) |
| More than one hero, one-language texts, repeated section ids | | `multiple_heroes`, `missing_translation`, `duplicate_id` |

## Media fields

In a patch, send `image_media_id` for `image_url` (hero, split, image_banner, seo.image) and `media_id` for a gallery image;
Core resolves them from the business's library. Stored fields: `image_url`, `logo_url`, `favicon_url`, `seo.image_url`,
`images[].url`. Another business's ids look the same as unknown ids.

## Deprecated: `storefront.content.update`

It no longer writes the live tenant content or theme colours. Its fields (`announcement`, `hero_title`, `hero_subtitle`,
`seo_description`, `theme_tokens`) are mapped onto the draft (`announcement`, the first hero section, `seo.description`,
`branding.colors`) and validated exactly like `update_draft`. Same input; the response keeps `content` and `theme_colors`
(now the draft's values) and adds `applies_to: "draft"`, `published: false`, `draft_revision`, `warnings`. It goes live only
through `website.publish`. `storefront.content.get` still returns the live (published) values.
