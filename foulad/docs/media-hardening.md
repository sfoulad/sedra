# Image validation and import address checks

One validation for every way an image enters a business's library (the single-use upload link and `media.import_url`),
the same for people, Apple, Website Studio and AI assistants. Code: `image-validation.ts`, `public-fetch.ts`,
`media-library.ts` (`ingestImage`, `optimise`, `fetchExternalImage`).

## Files
- Accepted: PNG, JPEG, WebP, AVIF, identified by their own bytes. The declared type (Content-Type of the upload, or of
  the downloaded response) must agree with the bytes (`type_mismatch`).
- Refused with `invalid_input` and `details.reason`: `empty_file`, `too_large` (over 15 MB), `svg_not_allowed`,
  `unsupported_type` (GIF, TIFF, HEIC, anything else), `active_content_detected`, `corrupt_image` (truncated or
  undecodable, including data after the PNG end), `dimensions_too_large` (over 12000 px a side or 50 million pixels).
- SVG is refused entirely rather than sanitised: an SVG is a document that can carry script, external references and
  entity bombs, and storefronts render merchant images in pages that also hold sign-in and checkout. Sanitising would
  keep that surface for no merchant need; raster artwork covers every use.
- Embedded markup or script anywhere in a file is refused. Limitation: the scan reads the encoded bytes, so
  a rare legitimate image whose compressed data happens to contain such a sequence is refused too.
- Stored files are re-encoded (sharp) to JPEG or PNG plus WebP sizes; EXIF, GPS and other metadata are not copied.

## Import from a link (`media.import_url`)
- https only, port 443, no credentials. The host is resolved once, every address must be public, and the connection is
  made to that exact address (no second lookup). Address literals are checked without DNS.
- Refused ranges include loopback, private, link-local and other special-purpose addresses, carrier-grade NAT, `198.18.0.0/15`,
  documentation and multicast ranges, IPv4-mapped IPv6 in dotted and hex form (`::ffff:7f00:1`), NAT64
  (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4, Teredo, `fec0::/10`, unique-local and link-local IPv6; for IPv6 only global unicast (`2000::/3`) is allowed. An address that cannot
  be parsed is refused.
- At most 4 redirects, each re-checked from scratch (scheme, port, credentials, address). No compression is requested
  (no decompression bombs), no cookies or credentials are sent, 15 MB cap by header and by streamed bytes, time limits
  per hop and in total.
- Refusal reasons: `https_only`, `url_not_allowed`, `too_many_redirects`, `too_large`, `download_failed`.

Not covered here: single-use handling of upload links (separate change).

Also validated and re-encoded the same way: the platform library (`addPlatformImage`) and profile photos (`setAvatar`, 1024 px, no metadata kept).
