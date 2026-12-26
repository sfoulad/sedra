website: one set of content rules on every write path

- The website content, media and link rules now apply to every writer and write path, including the app draft route,
  publish, schedule and `media.replace_in_draft`. Already published content stays publishable. Refusals use the
  existing `draft_validation_failed` shape with JSON pointers and a `user_message`.
- New codes: `protected_link`, `protected_content`. Published terms, privacy and refund pages and footer links cannot
  be removed; text colours under 3:1 are refused.
- Storefront: cart and checkout link the store's terms, privacy and refund pages (Sedra's terms and privacy when the
  store has none; no refund link without the store's own page).
- `media.replace_in_draft` now needs the manager role and replaces whole image values only.
- Licensed library images can be used in website drafts, as `media.library.search` describes.
