# Website Studio contract (Sedra default theme)

Status: PROPOSED FOR APPLE (2026-12-02). For Sedra Apple Build 17, Website Studio (TRACKER D17). Additive: nothing here
changes an existing field, endpoint or error; Builds 12 to 16 keep working unchanged. Apple reviews and accepts or amends
this document before Build 17 depends on it; until then treat every name below as a proposal. Machine-readable version:
`website.schema` with `part: "studio"` (or `all`) returns `studio`; `website.generation_schema` returns `preset` and a
`studio` summary for the Sedra theme.

Goal: a Studio that edits the website visually (select a region on the preview, change it, reorder, hide, duplicate, switch
theme) without guessing where a value lives, and without ever losing content.

## 1. Addressing: every region has a stable id and a schema path

The storefront renders two attributes on every editable region of the `sedra` theme, in preview and in the published page
(other themes do not render them, so their output is byte-identical to before):

| Attribute | Meaning |
| --- | --- |
| `data-sedra-id` | Stable id of the region. Survives reordering, hiding, edits and theme switches. |
| `data-sedra-path` | JSON pointer of the region's value in the website configuration (`website.get` draft). |

Path syntax: a JSON pointer where a segment starting with `@` selects the array item whose `id` equals the rest of the
segment (so a path survives reordering); a numeric segment is a plain index. Ids:

| Region | `data-sedra-id` | `data-sedra-path` |
| --- | --- | --- |
| Section | `<section id>` | `/home/sections/@<id>` (pages: `/pages/@<slug>/sections/@<id>`) |
| Section element | `<section id>:<field>` (`title`, `subtitle`, `eyebrow`, `cta`) | `/home/sections/@<id>/<field>` |
| Feature item | `<section id>:item-<n>` | `/home/sections/@<id>/items/<n>` |
| Header | `header` | `/navigation/header` |
| Logo | `header.logo` | `/branding/logo_url` (the value may be unset; the logo then shows the business name) |
| Announcement bar | `announcement` | `/announcement` |
| Footer | `footer` | `/footer` |

Section and navigation item ids are assigned by Core on the first save (`withIds`) and never change; a duplicated section
gets a new id. Sections of old drafts without an id are addressed by position (`home-<index>`, `/home/sections/<index>`)
until the next save assigns ids. A section with nothing to show (an empty product list) renders no region.

## 2. Schema coverage

All of it lives in the one website configuration (`website.get` / `website.update_draft`, whole top-level keys with
`if_revision`; 409 `revision_conflict` when the draft changed). New keys are optional and ignored by older clients.

**Tokens** (`/branding`): colours `/branding/colors` (`primary`, `accent`, `background`, `surface`, `text`, `muted`; contrast
is enforced when the page renders, the stored palette is never altered), type (`font_latin`, `font_arabic`,
`heading_font`, `type_scale` compact | comfortable | large), `radius` (`<n>px`; the theme derives its radius scale from this
one value), **new** `spacing` (compact | comfortable | spacious: the gap between sections), `motion` (none | subtle |
expressive; visitors who prefer reduced motion never see animation), `button_style`, `header` (style, sticky), and **new**
`art` (retail | cafe | beauty | services | fashion: the artwork set for the hero illustration, product placeholders and
empty states).

**Sections** (`/home/sections`, page sections): order is the array order; every section accepts `id`, `anchor`, `style`
(background, align, spacing, width, animation) and **new** `hidden` (`true` hides the section on the storefront and keeps it
in the configuration). Layout variants are the existing per-section fields (`hero.layout` center | split | overlay,
`product_collection.layout` grid | carousel, `gallery.layout`); on the Sedra theme a hero without an image shows the artwork,
and `layout: "center"` opts out of it. Section types: `hero`, `announcement`, `product_collection`, `service_list`,
`booking_cta`, `text`, `image_banner`, `locations`, `contact`, `faq`, `gallery`, `features`, `split`, `category_grid`,
`testimonials`, `cta_band`.

| Operation | How the Studio does it |
| --- | --- |
| Reorder | Send the whole `/home/sections` array in the new order. |
| Duplicate | Insert a copy of the section (without its `id`) after the original; Core assigns the new id. |
| Hide or show | Set or clear `hidden`. |
| Delete | Remove the item. |
| Add | Insert a section of an allowed type. The source is `website.generation_schema` (target site), `allowed_sections` per theme; `studio` does not repeat it. |
| Edit text or media | Set the value at the element's `data-sedra-path`. |

**Default photographs** (owner decision 2026-12-02): the Sedra theme's starter draft carries a hero photograph and two banner
photographs per industry preset, as ordinary media references: `image_url` (wide desktop crop, 16:7) and the new optional
`image_mobile_url` (portrait phone crop) on `hero` and `image_banner`. The files are platform-owned WebP under
`https://media.sedra.one/media/platform/sedra-theme/<preset>-<hero|banner-1|banner-2>-<d|m>-w<width>.webp` (desktop 480, 960,
1600; mobile 480, 960); `website.schema` `studio.media.default_images` lists them with the replaceable paths. A merchant's own
image always wins; a hero without an image shows the in-house artwork. Sources and licences:
`docs/evidence/sedra-theme/LICENSES.md`. Product photos are the merchant's own; a product without one shows a neutral
placeholder. Banner text is minimal and editable (`title`, `subtitle`); photographs are decorative (empty alt) until a
merchant sets `alt` / `image_alt`.

**Digits** (owner decision 2026-12-02): `numerals` is a business setting, not a website key. Western digits (0-9) are the
default on English and Arabic pages; `arab` (Arabic-Indic) is an option set by the owner through `business.profile.update`
(`numerals`: `latin` | `arab` | null) and sent to storefronts as `tenant.numerals`. BHD keeps three decimals and the decimal
point stays ASCII in both modes. A theme switch never changes it.

**Pages** (`/pages`): `slug` (unique), `title`, `sections` (same types), optional `seo`; up to 30 pages of 30 sections.
**Navigation** (`/navigation/header`, `/navigation/footer`): items with an id, a localized `label` and an `href` (relative
path, https URL, `mailto:` or `tel:`); 12 header and 20 footer items. **Media**: https URLs from the media library
(`media.search`, `media.import_url`, `media.upload_url_create`; `media.replace_in_draft` swaps an image everywhere); media
fields are `branding.logo_url`, `favicon_url`, `seo.image_url`, and the image of `hero`, `image_banner`, `split`, `gallery`.
Products show the merchant's own photos; a product without one shows the theme's neutral placeholder.

Profile-owned keys (business name, logo, favicon, contact, social) keep their existing rule: edited through
`business.profile.update`, refused for AI in the draft (`profile_owned_key`).

Added 2026-12-02 (additive, optional): `branding.appearance` (`light` | `dark` | `system`; absent = light),
`branding.logo_dark` (https media URL; the regular logo is used on a light plate when absent) and
`catalog.unavailable_products` (`hide` | `end` | `show`; absent = show). Contract, defaults and the "absent = previous
behaviour" rule: `docs/app-api.md`, "Website settings: appearance, logo_dark, unavailable_products".

## 3. Theme switching preserves content

`website.apply_template` gains two optional inputs: `mode` (`replace`, the default and the first-setup behaviour, or
`switch`) and `industry` (the Sedra preset to use; default: the business's industry).

`mode: "switch"` keeps every section, page, navigation item, text, SEO value, contact detail, social link and media value
exactly as they are and changes only the design tokens (colours, type, radius, spacing, artwork) to the target theme's
(`keep_colors: true` also keeps the colours). A section the target theme does not support is kept and reported in
`warnings` (never dropped silently); tokens that belong to another theme's design system (`art`, `spacing`) are cleared
when switching away. Nothing is published: it is a draft change like any other. `website.preview_link` with `theme_id`
shows another theme without changing the draft. The Sedra theme supports every section type, so switching to it never
loses a section.

## 4. Industry presets (Sedra theme)

`retail`, `cafe` (cafe and food), `beauty` (beauty and salon), `services`, `fashion`. A preset chooses the artwork set, one
accent colour on the shared neutral base, short generic navigation copy in English and Arabic, and the order of the home
sections. Industries map to presets (`electronics`, `bookstore`, `grocery`, `home_garden`, `arts_crafts`, `general_retail`
to retail; `restaurant`, `cafe` to cafe; `beauty_salon`, `barber`, `spa_wellness` to beauty; `fashion` to fashion; `fitness`,
`personal_training`, `consulting`, `clinic`, `education`, `services_other` to services; a business with no industry, or an
unknown one, to retail).

Real data only. A section appears only when the business has what it needs: products for collections, two categories for
the category grid, delivery, pickup and payment facts for features (the same true statements `website.apply_template` has
always used), the reservations module for services and bookings, a phone, WhatsApp or email for the contact band. The
preset writes no testimonials, reviews, counters, prices, product names or policy claims. Fictional sample content exists
only in the storefront's preview fixtures and is never saved to a draft or published.

## 5. A new business starts with a draft

When a business is created (self-service onboarding), Core builds a professional website draft from the Sedra theme and
the business's industry preset (`createStarterDraft`: `professionalDraft` then `updateDraft`, the same machinery as
`website.apply_template`). It is marked `draft_changed_by: { type: "system", id: "onboarding", assisted_by: "template" }`.
It is never published: `website.publish` stays a person's decision (an approval when an assistant asks). It is idempotent
and never overwrites work: a website that has a published version or any recorded draft change is left alone, and a failure
never blocks creating the business. Existing businesses are not changed; a new website row (no website yet) starts on the
Sedra theme instead of retail, services or hybrid.

## 6. Theme catalogue

Policy: [ADR 0020](../adr/0020-single-sedra-theme.md) (one Sedra theme for new websites; other themes are retired for
choosing). Section 3 describes the mechanics and applies to the Sedra theme and to a site's own current theme.

`sedra` is a released theme (version 1, "Sedra" / «سيدرا») in the catalogue, listed first with `is_default: true` by
`website.themes.list`; the earlier themes keep their order in `website.schema` and keep working (`website.themes.list` marks them `retired: true`, and `selectable: true` only for Sedra and the site's
current theme). Manifest defaults gain two
optional keys, `spacing` and `art`.

## 7. Proposed for Apple: what Build 17 needs from this

1. Read `studio` from `website.schema` (`part: "studio"`) once per session; do not hard-code ids or paths.
2. Use `data-sedra-id` / `data-sedra-path` in the preview web view to select regions and map a tap to the pointer to edit.
3. Save whole top-level keys with `if_revision`; handle 409 by re-reading and re-applying.
4. Use `mode: "switch"` for theme changes after first setup; show the returned `warnings`.
5. Decide whether the preview web view needs an extra message channel (selection events); Core and the storefront ship no
   client JavaScript (ADR 0006), so selection must be implemented in the app's web view, reading the attributes.

Open questions for Apple are listed in the PR description of the Core change.

## 8. Additions requested by Apple (2026-12-03, additive)

- `website.themes.list` and `website.themes.get`: each theme carries `studio: true|false`, true when its storefront renders
  `data-sedra-id` / `data-sedra-path` (today `sedra` only). `studio.addressing.studio_themes` lists the same ids.
- `studio.sections.fields`: per section type, every field with `type` (`text`, `enum`, `string`, `number`, `boolean`,
  `array`, `object`, ...), `localized` (true means `{en, ar}`), `optional`, `values` for enums and `item` for arrays and
  objects. Derived from the live section schemas.
- `studio.profile_owned.paths`: the website paths that belong to the business profile (`/branding/store_name`,
  `/branding/logo_url`, `/branding/favicon_url`, `/contact`, `/social`), from the same lists that refuse a draft write with
  `profile_owned_key`.
- Colour appearance is `branding.appearance` (`light`, `dark`, `system`). There is no `branding.color_scheme`; the branding
  object is strict, so a write carrying it is refused. Map an earlier `auto` to `system`.
- `website.apply_template` returns `warnings` as an array of strings (theme compatibility sentences). `website.update_draft`
  and `website.validate_draft` return `warnings` as `{pointer, code, message}` objects.

## Tests

`apps/storefront/test/sedra-theme.test.mjs` (goldens EN and AR, ids and paths resolve, hidden sections, presets, contrast,
motion, brand rule), `apps/backend/src/lib/foulad/__tests__/sedra-theme.unit.spec.ts`,
`apps/backend/integration-tests/http/sedra-default-theme.spec.ts`. Visual evidence: `docs/evidence/sedra-theme/`.

## Platform licensed media library (Beta, additive)

A shared platform capability for Website Studio criterion 3. Curated, licensed images owned by the platform (table
`foulad_platform_media`, no `tenant_id`), usable by every business.

- **Read (every business, any role)**: `media.library.search` (`q`, `collection`, `limit`, `offset`) and `media.library.get`.
  Each asset has `url`, `variants`, `srcset`, `title`, `alt`, `tags`, `collection` and a `licence` object (`id`, `url`, `author`,
  `source_url`, `attribution_required`, `attribution_text`, `verified_at`). Use the URL or `srcset` in the website draft as for
  any media-library image. When `attribution_required` is true the site must show `attribution_text`.
- **Write (platform administrators only, not offered to merchants or AI connections)**: `POST /sedra/app/admin/media-library` (downloads an https
  image; licence record required) and `POST /sedra/app/admin/media-library/{id}/retire` (stops offering an asset; sites already using it keep working
  until the business replaces it, because stored files are never deleted).
- **Accepted licences**: CC0-1.0, PDM-1.0, CC-BY-4.0, CC-BY-SA-4.0, SEDRA-ORIGINAL, SEDRA-COMMISSIONED. Anything else is refused
  (`licence_not_accepted`); adding a licence is an owner decision. Attribution licences require `attribution_text`.
- **Storage efficiency**: stored once by sha256, optimised (WebP 480/960/1600) under `media/_platform/library/`; businesses
  reference the URL, so using an image costs them no storage and does not count against their media allowance.
- **Apple**: no new write surface for merchants. Add a "Sedra library" source to the image picker using `media.library.search`;
  fields are additive. There is no HTTP route yet beyond the capability pipeline; Apple should say if it wants a dedicated app route.

## Section editor (`website.editor.apply`, additive)

`{ if_revision, operations: [1..20] }`, applied in order to the draft and saved once, or not at all. Operations:
`add {section, page?, index?}`, `remove {id}`, `move {id, index}`, `duplicate {id}`, `set_hidden {id, hidden}`,
`update {id, set}` (null removes a field; `id`, `type` and `hidden` are refused), `set_navigation {header?, footer?}`,
`set_footer {footer}`, `restore {content}` (the `previous` of an earlier result: undo and redo). A section saved without an
id is addressed as `home-<index>`. Result: `draft_revision`, `changed_keys`, `previous`, `warnings`, `draft` (`home`,
`pages`, `navigation`, `footer`); `dry_run` saves nothing. Refusals: `revision_conflict` (409), and 400 with
`details.reason` `unknown_section`, `unknown_page`, `field_not_editable`, `essential_element` or
`draft_validation_failed` (the same validation as `website.update_draft`).

`essential_element` protects the merchant's legal notices: policy links in the footer and header menu (the storefront's
own test for its Policies group; address and existing labels cannot change, and no other link to that address may sit
before it), policy pages (cannot be removed, renamed or emptied), and text sections headed as a notice. Sign in, cart and checkout are
storefront chrome that no configuration path reaches. `website.update_draft` and the Sedra app's draft route are
unchanged and do not apply this rule; publishing stays a person's approval.
