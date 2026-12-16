# Variant identifiers, barcode lookup and product thumbnails

Audit rows BFA-P-07, BFA-P-08 (and the thumbnail part of BFA-P-03). All changes are additive and optional.

## Storage decision

Medusa's `barcode`, `ean`, `upc` (and `sku`) columns carry unique indexes across ALL businesses. Two shops that resell the
same retail item share an EAN, so using those columns would refuse a legitimate code and reveal that another business holds
it. Core therefore stores barcode, ean and upc in the variant `metadata` and keeps them unique per business in code
(serialised per business by a lock). Weight, dimensions, HS code and origin use Medusa's own columns. Variants created
elsewhere with a native barcode/ean/upc are still read and found.

## Inputs (strict schemas: Apple must ship after Core deploys)

On `catalog.variants.create`, each `catalog.products.create` `variants[]` item and `catalog.variants.update` (update
accepts `null` to clear any of them):

| Field | Rule |
| --- | --- |
| `barcode` | free text, 1 to 64 printable characters; unique per business |
| `ean` | 8 or 13 digits with a valid GS1 check digit; unique per business |
| `upc` | 12 digits (UPC-A) with a valid check digit; unique per business |
| `weight` | grams, 0 to 10,000,000 |
| `length`, `width`, `height` | centimetres, 0 to 100,000 |
| `hs_code` | 4 to 10 digits, optionally dotted or spaced, for example `0902.10` |
| `origin_country` | ISO 3166-1 alpha-2, stored upper case |

A code is unique across the three identifier fields of a business (a scanned code is one namespace). One variant may hold
the same code in two fields. Codes are compared case-insensitively. The same code in another business is allowed and never
consulted.

Error: HTTP 409, `error.code` `conflict`, `error.details.reason` `barcode_in_use`, `details.field` (`barcode`, `ean` or
`upc`), `details.variant_id` and `details.product_id` of the holder in the same business (null when the clash is inside one
request or the caller is a vendor seat). Invalid formats are the normal `invalid_input` validation error.

## Read fields (search, get; additive)

Per variant: `barcode`, `ean`, `upc`, `weight`, `length`, `width`, `height`, `hs_code`, `origin_country` (null when unset)
and `thumbnail_url`. Per product: `thumbnail_url`.

## Barcode lookup

`catalog.products.search` accepts `barcode` (exact, case-insensitive, any of the three fields, this business only, vendor
seats see their own products). Each returned product carries `matched_variants: [{ variant_id, field }]`; the product's
`variants` list holds the full variants. No new capability, route or MCP tool: the app route and MCP schema derive from the
same input.

## Thumbnails

`thumbnail` was already returned by list and detail reads. New: `thumbnail_url` is the product thumbnail, else the first
image by rank, else null (variants: the variant's own image, else the product's `thumbnail_url`). `thumbnail` keeps its
meaning. `catalog.products.update` now accepts `thumbnail: null` to remove it.

## Enforcement limits (read before relying on uniqueness)

- **Code only, no database constraint.** Per-business uniqueness is checked in `lib/foulad/variant-identifiers.ts`
  (`assertIdentifiersUnique`), not by an index. Write paths that enforce it: `catalog.variants.create`,
  `catalog.variants.update`, `catalog.products.create` (variants[], including duplicates inside one request). Any other
  writer (Medusa admin, scripts, imports, future capabilities) bypasses it and must call the same helper.
- **The lock needs Redis.** Checks and writes of one business are serialised by the Medusa locking module
  (`sedra:variant-identifiers:<tenant>`). With `REDIS_URL` set on production Core this is the Redis lock; without it the lock
  is in-memory per process, and with no locking module the code runs unserialised (fails open). Two parallel writes
  can then both pass. Production Core must have `REDIS_URL`.
  Cross-process protection depends on that Redis lock in production and is not exercised by CI (the concurrent-write spec
  covers the in-process lock only); Guardian should confirm `REDIS_URL` on production Core.
- **Lookup scan.** `variantsHoldingCode` queries `product_variant` by metadata and native columns with no supporting index
  (a sequential scan per write that sets a code and per `barcode` search). Alert on its latency; add an expression index in a
  migration if it grows (no migration is part of this change).
- **Native fallback.** Variants created elsewhere with a native `barcode`/`ean`/`upc` are read and found, but that
  comparison is case-sensitive (metadata codes are case-insensitive) and a native value cannot be cleared through
  Sedra: clearing writes an empty metadata value, and reads then fall back to the native column.
- **Vendor seats.** The conflict error of a vendor seat omits `details.variant_id` and `details.product_id` (null), because
  the holder may be another vendor's product. Owners and staff still receive them. `details.reason` and `details.field`
  are unchanged.

## Not done

`allow_backorder` (BFA-I-12) changes storefront behaviour and is left for its own change. No per-variant image writes.
Lookup is a sequential scan on variant metadata (acceptable at current catalogue sizes; add an expression index in a
migration if a business grows beyond tens of thousands of variants).
