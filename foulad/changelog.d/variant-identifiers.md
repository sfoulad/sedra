catalog: variant barcode, EAN, UPC, weight and dimensions, barcode lookup, thumbnail_url

- Core: optional `barcode`, `ean`, `upc`, `weight` (g), `length`/`width`/`height` (cm), `hs_code`, `origin_country` on variant create/update and product create variants; unique per business (`conflict`, `details.reason` `barcode_in_use`); EAN and UPC check digits validated.
- `catalog.products.search` accepts `barcode` and returns `matched_variants`; products and variants carry `thumbnail_url`; `catalog.products.update` accepts `thumbnail: null`. Contract: docs/contracts/variant-identifiers.md.
