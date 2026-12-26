# Media and AI artwork (Website Studio)

How artwork reaches a business's website: hero banners, campaign artwork, category and seasonal designs, product
backgrounds and illustrations. One policy, enforced on the server for every client (Sedra Apple, Website Studio,
ChatGPT, Claude, direct API clients, MCP). Risk R3 (uploads, tenant isolation, website content).

## Flow

1. **Generate elsewhere.** Sedra does not generate images and calls no paid image service. The merchant's assistant makes the
   picture in its own product (ChatGPT, Claude, other).
2. **Authorised upload.** The assistant calls `media.upload_url.create` (optional `purpose`, `crop` hint) and PUTs the raw
   bytes to the returned single-use HTTPS link (15 minutes, bound to the business and the issuing client, signed).
   File bytes never appear in tool arguments or results. Widgets and assistants receive nothing but that link.
3. **Candidate.** An image that enters the library through an API client (the upload link or `media.import_url`) keeps its
   source (`upload | import | ai`) and carries the reserved tag `sedra:assistant`; its `staging` shows
   `state: "candidate"`. It is in the library (`media.search` with `candidates_only: true`) and **cannot be placed
   on the website** by any write path (`media_not_selected`).
4. **Selection.** `media.assign_to_draft` (manager) places one library image at one image place of the DRAFT with alt text in
   English and Arabic and an optional crop. From an assistant it only creates an approval request; the merchant's approval
   in the Sedra app is the recorded selection (audit row `media.assign_to_draft.selection` with selector, approval id and
   alt text). A person with the manager role can call it directly (same audit row). `media.replace_in_draft` is a selection
   too and follows the same rules. Nothing here publishes.
5. **Publish** stays the existing approval (`website.publish`).

## Contracts (additive)

| Capability | Change |
|---|---|
| `media.upload_url.create` | input was `{}`; now optional `purpose` (hero, banner, campaign, category, seasonal, background, illustration, product, other) and `crop` `{x,y,w,h}` fractions. Output adds `result_state`, `next_step`. |
| `media.assign_to_draft` | new. Input `asset_id`, `path` (Website Studio path, e.g. `/home/sections/@sec_ab12/image_url`), `alt {en, ar}` (both required), optional `crop`, `purpose`, `if_revision`. Assistant calls become approval requests (`assistant_approval`). Output `assigned`, `placed_asset_id`, `url`, `draft_revision`, `published: false`. |
| `media.replace_in_draft` | new optional input `alt {en, ar}`; the image needs alt in both languages (else `alt_required`); an assistant call becomes an approval request. |
| `media.search` | new `candidates_only`; `missing_alt` now means English or Arabic missing. |
| `media.update` | alt text must be plain text; tags starting with `sedra:` are reserved (`reserved_tag`). |
| asset view | adds `staging {state, source, purpose, crop_hint, derived_from, created_by}` and `responsive {widths, srcset, sizes, width, height}`. `tags` never lists reserved tags. |

Error reasons (HTTP 400 unless noted): `empty_file`, `too_large`, `unsupported_type`, `svg_not_allowed`, `type_mismatch`,
`active_content_detected`, `corrupt_image`, `dimensions_too_large`, `alt_required`, `alt_too_long`, `alt_not_plain_text`,
`invalid_target`, `crop_too_small`, `reserved_tag`, `media_not_selected`, `url_not_in_media_library` (issue codes inside
`draft_validation_failed`), `url_not_allowed`, `https_only`, `download_failed`, `already_used` (409).

## Validation (every entry point: app route, upload link, `media.import_url`)

- **Type from content.** Magic bytes decide: PNG, JPEG, WebP, AVIF only. The declared type (Content-Type header, import
  response header) must agree (`type_mismatch`); `application/octet-stream` or none is accepted. GIF, TIFF, HEIC, PDF and
  text are refused.
- **SVG: refused outright.** Choice and reason: a sanitiser for an XML dialect with scripts, `foreignObject`, event handlers,
  external references, `<use>`, DOCTYPE and entity expansion is a permanent attack surface, and artwork needs no vector
  format. Nothing is parsed, so nothing can be bypassed. The media Worker has no SVG key for merchants either.
- **Embedded markup.** Bytes containing script, svg, html, iframe, foreignObject, DOCTYPE or `javascript:` are refused
  (`active_content_detected`); a PNG with data after IEND is refused. Independently, nothing the client sent is ever stored:
  every file is decoded and re-encoded.
- **Limits.** 15 MB, 12000 px per side, 50 megapixels (checked from the header before decoding). Zero bytes, truncated and
  damaged files are `invalid_input`, never a server error.
- **Metadata.** EXIF (including GPS), XMP and ICC are not copied to any stored file (sharp without `withMetadata`; tested).
- **Alt text** (when placed on the website): English and Arabic, 1 to 200 characters, plain text (no `<`, `>`, entities,
  template tokens, control or bidi characters).

## Storage and tenant isolation

- Keys: `media/<business handle>/uploads/<sha256 prefix>-o.<ext>` and `-w480|960|1600.webp`. Content-addressed per business;
  the media Worker allows ingest only under this shape with a token. All reads, updates and deletes filter on the business id;
  another business's id answers `not_found` exactly like a missing id.
- Website content may reference only: the business's own library assets, Sedra platform theme photographs, the business's own
  product photos, or an image the website already shows. Enforced where every website write ends (`updateDraft`: app route,
  `website.update_draft`, `storefront.content.update`, `website.apply_template`, templates, assignment), and in the AI validator.
- Media Worker responses carry `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`,
  from the media origin, never inline on the app origin.

## Import from a link (`media.import_url`) and SSRF

https only, port 443, no credentials. The host is resolved once, every address must be public (IPv4-mapped IPv6 in any form,
NAT64, 6to4, Teredo, ULA, link-local, site-local, 198.18/15, 192.0.0/24 and the documentation ranges are blocked), and the
connection is pinned to the checked address (no second DNS answer is used). Every redirect hop is checked again (max 4).
15 MB and 20 s limits, uncompressed transfer, response Content-Type compared with the bytes. Finding WS-03.

## Responsive sizes and crops

- Widths: 480, 960 and 1600 (WebP) next to the optimised original (longest side at most 2400 px). The storefront derives
  `srcset` from `<base>-o.<ext>` (`apps/storefront/src/image-sizes.ts`); backends and clients get the same list as
  `asset.responsive`. The contract is unchanged: renderers read `<base>-w<width>.webp`.
- **Crop is non-destructive and served by the same path.** Assigning with `crop` makes a copy: the stored original is read
  back, cut with sharp and optimised like an upload (its own library row, source of the original, tags `sedra:derived=<id>` and
  `sedra:crop=x,y,w,h`, own `-o` and `-w` files). The website stores the copy's `-o` URL, so no renderer change is needed
  and the original stays reusable. The same crop of the same image reuses the same row.

## Image processing and runtime

`sharp` (already a backend dependency, loaded on first use) runs in the Medusa backend (Node) only. The media and storefront
Workers do not process images; they serve stored files. No dependency, Cloudflare Images / Image Resizing or generation
service was added.

Limitations: AVIF input is accepted but stored as JPEG or PNG plus WebP; animated images are refused (GIF); the optional
provider seam for generating artwork inside Sedra is **not implemented and disabled** (no code path calls a generation
service; it needs an owner decision on cost and provider).

## Known gaps handed to other work

- Upload-link replay protection is in process memory (WS-08, fixed on `fix/website-studio-security-gaps`).
- `replaceInDraft` still rewrites by substring (WS-04, same branch); this change only adds the selection and alt rules.
- Real-client acceptance (ChatGPT, Claude, Sedra Apple, Website Studio) is a release gate and has not been run (see the PR).

## Behaviour changes (not purely additive)

Assistants now need an approval for `media.replace_in_draft`; it returns `alt_required` without alt text in both languages;
`missing_alt` means English or Arabic missing; GIF and TIFF are refused; alt text must be plain text. Alt text is enforced at
assignment and replacement, not on a raw `website.update_draft` (decision needed).
Fresh image URLs are accepted from: the business's own library (selected), Sedra's licensed platform library, the business's
own product photos, and URLs already in the site. Limitation: the active-content scan reads the encoded bytes, so a rare
legitimate image can be refused by chance.
