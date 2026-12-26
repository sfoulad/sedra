media: SSRF-safe imports and one image validation for every upload path

- `media.import_url` resolves the host once and connects to that exact address (no DNS rebinding), re-checks every
  redirect, and refuses IPv4-mapped (dotted and hex), NAT64, 6to4, Teredo, site-local, 198.18.0.0/15 and the other
  special-use ranges. Unparseable addresses are refused.
- Every upload path (upload link, `media.import_url`) checks the file's own bytes against its declared type,
  refuses SVG, GIF and TIFF, files with embedded markup or script, truncated or corrupt files, and images over
  12000 px a side or 50 million pixels. Metadata (EXIF, GPS) is not copied to stored files.
- New refusal reasons under `invalid_input`: `type_mismatch`, `svg_not_allowed`, `active_content_detected`,
  `corrupt_image`, `dimensions_too_large`, `empty_file`; GIF and TIFF now give `unsupported_type`.
