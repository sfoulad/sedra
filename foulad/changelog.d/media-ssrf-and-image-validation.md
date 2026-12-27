media: validate uploaded images on every path and harden address checks for imports

- `media.import_url` checks the destination address of every request and redirect against a complete list of
  non-public ranges (IPv4 and IPv6, including IPv4 carried inside IPv6), allows only global unicast IPv6, and
  connects to the address it checked.
- Every path that stores an image (upload link, `media.import_url`, business images, the platform library and profile
  photos) validates the file's own bytes against its declared type, accepts PNG, JPEG, WebP and AVIF only, refuses files
  with embedded markup, truncated or corrupt files and oversized dimensions, and stores re-encoded files without
  metadata. Profile photos are limited to 1024 px a side.
- New refusal reasons under `invalid_input`: `type_mismatch`, `svg_not_allowed`, `active_content_detected`,
  `corrupt_image`, `dimensions_too_large`, `empty_file`; GIF and TIFF now give `unsupported_type`.
