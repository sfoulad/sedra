# Website Studio: artwork and media (ChatGPT, Claude, Sedra)

Additive to `website-studio.md`. No new endpoint, no migration, no image generation and no paid service: images the
merchant already has, or made in their assistant conversation, go through the existing media pipeline (content check,
optimisation, 480/960/1600 px WebP sizes, per-business storage and allowance).

## Flow

Get the image into the library, show it, let the person choose, then `website.media.assign` to the DRAFT. Compare with
`website.media.slots` (draft `url` and `published_url`). Publishing stays `website.publish`, approved by a person.

| Capability | Role | What it does |
| --- | --- | --- |
| `media.import_attachment` | operator | `{ file: { download_url, file_id, mime_type?, file_name? }, alt?, title?, ai_generated? }` |
| `media.crop` | operator | `{ id, x, y, width, height }` as fractions; makes a new image, keeps the original |
| `website.media.slots` | viewer | slots with current and published image, alternative text, recommended crop, `draft_revision` |
| `website.media.assign` | manager | `{ slot, asset_id, alt?: { en, ar }, if_revision, merchant_selected: true }`; `dry_run` returns before and after |

Slots: hero and image banner (`image_url`, `image_mobile_url`), split (`image_url`), gallery (`images/<n>/url`, one past
the end appends) and `/seo/image_url`. Hero and banner images are the website's backgrounds. Logo and favicon stay with
the business profile. Category grids have no image field. Errors: `unknown_slot`, `alt_required`, `revision_conflict`,
`draft_validation_failed`, `unsupported_type`, `type_mismatch`, `too_large`, `crop_too_small`.

`merchant_selected` is the assistant's statement that the person chose the image. Core cannot verify a click; the
human-approved publish is the control that keeps anything from going live unseen.

The Website Studio view has an Images tab (`widget/website-studio/panels/media.js`): choose a slot, compare published,
draft and choice, crop, give both descriptions, then "Use this image". Its file picker appears only where the host
offers file upload (ChatGPT); elsewhere it says to upload in the Sedra app.

## Handing over a file, per client

| Client | Path | Status |
| --- | --- | --- |
| ChatGPT | The tool lists `_meta["openai/fileParams"]: ["file"]`; ChatGPT passes uploaded or conversation files as `{ download_url, file_id, ... }` | Server and gateway tested with that shape. Needs a real ChatGPT test, in particular for images ChatGPT generated itself |
| Claude | Claude does not pass chat files to this connector. Its file transfer extension (`io.modelcontextprotocol/files`, beta) needs a Connectors Directory listing, approved file hosts and MCP revision 2026-07-28 | Not implemented |
| Claude, with code execution that may reach `api.sedra.one` | `media.upload_url.create`, then `PUT` the bytes | Server tested; depends on the person's network settings in Claude |
| Any client | The person saves the image and uploads it in the Sedra app, then the assistant picks it with `media.search` | Available |

Sources: https://developers.openai.com/apps-sdk/reference and https://claude.com/docs/connectors/building/files
(read 2026-12-25).

## Acceptance still needed (real clients, synthetic QA business)

English and Arabic: connect, save an image from the conversation, choose, preview, compare, assign, approve, publish.
Check that products, stock, bookings, checkout and sign-in are unchanged.

## Activation

The four capabilities above are part of Website Studio: off unless the business is listed in `WEBSITE_STUDIO_QA_BUSINESSES` and is a synthetic test business; otherwise `forbidden` with reason `website_studio_disabled`. The upload checks apply to every business, except that GIF and TIFF are refused only where the Studio is on.
