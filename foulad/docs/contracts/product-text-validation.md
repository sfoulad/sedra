# Product text validation (D12, `marketing.product_description_draft@1`)

Core side of the Sedra app's on-device product description draft. The device model (or an assistant, or a person) drafts text; Core validates it without saving, the way `website.validate_draft` does for the website. Numbers and Arabic come from Core data and templates; the model only drafts English text.

## Capability

`catalog.products.validate_text` through `POST /sedra/app/invoke/catalog.products.validate_text` (and MCP `catalog_products_validate_text`). Read-only, scope `catalog:read`, minimum role operator, vendor-aware, no approval, no cost, no model call.

Input (strict): `{ id?, title?, title_ar?, description?, description_ar? }`. At least one text. `id` is a product of this business; it only adds `changes`. A product of another business is `not_found`.

Output: `{ valid, issues[], warnings[], limits, changes, product_id, normalized_patch }`.

- `issues` (mandatory, refuse the text): plain text only (`unsafe_markup`, `unsafe_url`, `unsafe_css`, `unsafe_template`, `unsafe_character`, `forbidden_key`), `too_long` (title 200, description 5000), `required` (empty title), `nothing_to_validate`.
- `warnings` (advisory): `short_description`, `long_for_mobile`, `all_caps`, `repeated_punctuation`, `contains_link`, `contains_contact_details`, `same_as_title`, `empty_description`, `not_arabic`, `not_english`, `no_change`.
- `changes`: per field `true` when the normalized text differs from the product's current text (`null` without `id`).
- `normalized_patch`: trimmed, NFC, tidy line breaks, `null` when not valid. With `id` it is exactly the input of `catalog.products.update`; without `id` it carries the texts only (for a new product).
- Pointers are JSON pointers to the field (`/description`).

Never saves and never publishes: the person confirms on screen and the app calls `catalog.products.update`. The Sedra brand spelling is not a check here: a merchant may use the sidr word in their own product text.
