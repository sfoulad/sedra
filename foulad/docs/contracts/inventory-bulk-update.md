# Contract: bulk stock update (app, MCP, CSV)

Status: additive (2026-12-01), branch `feat/inventory-bulk-update`. Not deployed until Sedra Core announces the
deployed commit. Base path `https://api.sedra.one/sedra/app` (legacy `/foulad/app` serves the same handlers).
Errors use the standard envelope `{ ok: false, status: "error", error: { code, message, details: { reason, ... },
user_message: { en, ar } } }`; branch on `details.reason`.

## Who may do what

| Operation | Capability | Role | Scope | AI / MCP |
| --- | --- | --- | --- | --- |
| Bulk set stock | `inventory.levels.bulk_set` | operator and up | `inventory:write` | yes (`inventory_levels_bulk_set`), direct write with `dry_run` + `idempotency_key`, same as `inventory.levels.set` (no approval) |
| Export stock CSV | `inventory.levels.export` | viewer and up | `inventory:read` | yes (`inventory_levels_export`), read |

Both are tenant-scoped and vendor-aware: a marketplace vendor seat reaches only its own products. A variant or a
stock location of another business reads as not found (never "forbidden").

## 1. `inventory.levels.bulk_set`

Through `POST /sedra/app/invoke/inventory.levels.bulk_set` `{ tenant, input, idempotency_key, dry_run? }`, the Agent
API or MCP.

Input (strict):

```json
{
  "rows": [
    { "sku": "QH-1", "stocked_quantity": 25 },
    { "variant_id": "variant_01...", "adjust_by": -2, "location_id": "sloc_01..." },
    { "sku": "MUG-1", "stocked_quantity": 4, "location_code": "VM-1" }
  ],
  "default_location_id": "sloc_01...",
  "note": "Monthly count"
}
```

- `rows`: 1 to 500. Each row: `variant_id` and/or `sku` (if both, they must name the same variation); exactly one
  of `stocked_quantity` (0 to 1,000,000, absolute) or `adjust_by` (-1,000,000 to 1,000,000, relative);
  optional `location_id`, or `location_code` (a location's id, code, or exact name).
- Location default: `default_location_id` if given, else the business's default stock location (a location
  marked `sedra_default`, else the oldest warehouse, which is the one created with the business).
- `note`: optional, kept in the audit row.

Rules: stock never goes below 0. A row that would **lower** stock below the quantity reserved for orders is refused
(`below_reserved`); leaving it unchanged or raising it is always allowed, so an oversold item can be restocked step
by step. A variation and location may appear once per batch.

**Atomicity: all or nothing.** If any row is invalid, nothing is written and every row's problem is reported. A
valid batch is written in one workflow run (existing levels updated, missing levels created), which rolls back as a
whole if the write fails. Apply re-checks every row against current stock while holding a per-business lock and the
commerce engine's own locks on the affected inventory items (the locks that order reservations take), so no order
can reserve those items between the check and the write. Why: a stock
count is usually one document (one shelf count, one supplier delivery). Applying part of it leaves the
merchant unsure which rows landed, and retrying a partial batch with `adjust_by` rows would apply them twice.

Dry run (`dry_run: true`), `data.preview`:

```json
{
  "dry_run": true,
  "valid": false,
  "default_location_id": "sloc_01...",
  "counts": { "rows": 3, "changes": 1, "unchanged": 1, "errors": 1, "created_levels": 0 },
  "rows": [
    { "row": 1, "variant_id": "variant_01...", "sku": "QH-1", "product_title": "قهوة عربية", "variant_title": "Default",
      "location_id": "sloc_01...", "mode": "set", "requested": 25, "before": 10, "reserved": 4, "after": 25, "status": "change" },
    { "row": 2, "variant_id": "variant_02...", "sku": "MUG-1", "location_id": "sloc_01...", "mode": "adjust", "requested": 0,
      "before": 2, "reserved": 0, "after": 2, "status": "unchanged" },
    { "row": 3, "variant_id": null, "sku": "X-9", "location_id": "sloc_01...", "mode": "set", "requested": 1,
      "before": null, "reserved": null, "after": null, "status": "error",
      "error": { "reason": "variant_not_found", "message": "...", "user_message": { "en": "...", "ar": "..." } } }
  ],
  "errors": [ { "row": 3, "sku": "X-9", "variant_id": null, "reason": "variant_not_found", "message": "...", "user_message": { "en": "...", "ar": "..." } } ]
}
```

`status` is `change`, `unchanged` or `error`.

Apply (no `dry_run`), `data`:

```json
{ "applied": true, "counts": { "rows": 2, "updated": 1, "created_levels": 1, "unchanged": 0 }, "rows": [ { "row": 1, "before": 10, "after": 25, "status": "change", "...": "..." } ] }
```

Invalid batch on apply: 400 `invalid_input`, `details.reason: "bulk_rows_invalid"`, `details.counts`,
`details.errors[]` (same shape as the preview's `errors`). User message: en "Some rows have problems. Nothing was
changed. Fix them and try again" / ar "بعض الأسطر فيها مشكلات. لم يتغيّر شيء. صحّحها وحاول مرة أخرى".

Idempotency and audit: the standard pipeline. Repeating the same `idempotency_key` with the same input returns the
stored result (`status: "replayed"`); a different input is 409 `idempotency_conflict`. The key is also claimed
atomically before planning, so two calls racing with the same key write once: the other gets 409 `already_applied`
with the first result in `details.result` (or `apply_in_progress` while the first is still writing). A failed
apply releases the claim, so the same key can be retried. Each batch writes **one**
audit row (`dry_run` or `success`) with the input and `result_summary.counts`.

### Per-row reasons (`error.reason`)

| reason | en | ar |
| --- | --- | --- |
| `variant_not_found` | No product variation with this SKU or id in this business | لا يوجد صنف بهذا الرمز أو المعرّف في هذا النشاط التجاري |
| `sku_variant_mismatch` | The SKU and the variant id name different variations | الرمز ومعرّف الصنف يشيران إلى صنفين مختلفين |
| `location_not_found` | This stock location is not one of this business's locations | موقع المخزون هذا ليس من مواقع هذا النشاط التجاري |
| `no_stock_location` | This business has no stock location yet | لا يوجد موقع مخزون لهذا النشاط التجاري بعد |
| `inventory_not_managed` | Stock is not tracked for this variation | المخزون غير متتبَّع لهذا الصنف |
| `duplicate_row` | The same variation and location appear more than once | الصنف والموقع نفسهما مكرّران أكثر من مرة |
| `negative_stock` | Stock cannot go below zero | لا يمكن أن يقل المخزون عن صفر |
| `below_reserved` | Stock cannot go below the quantity reserved for orders | لا يمكن أن يقل المخزون عن الكمية المحجوزة للطلبات |
| `quantity_too_large` | The quantity is too large (at most 1,000,000) | الكمية كبيرة جدًا (الحد الأقصى 1,000,000) |
| `missing_variant` (CSV) | Give a SKU or a variant id | أدخل رمز الصنف أو معرّفه |
| `missing_quantity` (CSV) | Give a quantity or an adjustment | أدخل الكمية أو مقدار التعديل |
| `both_quantity_and_adjust` (CSV) | Give either a quantity or an adjustment, not both | أدخل الكمية أو مقدار التعديل، وليس كليهما |
| `invalid_quantity` (CSV) | The quantity must be a whole number | يجب أن تكون الكمية عددًا صحيحًا |
| `invalid_row` (CSV) | This row could not be read | تعذّرت قراءة هذا السطر |

Call-level errors:

| Status, reason | en | ar |
| --- | --- | --- |
| 409 `already_applied` | These stock changes were already saved | تم حفظ تغييرات المخزون هذه من قبل |
| 409 `apply_in_progress` | These stock changes are being saved. Try again shortly | يجري حفظ تغييرات المخزون هذه. حاول مرة أخرى بعد قليل |
| 409 `inventory_changed` | This cannot be done in the current state (retry) | لا يمكن تنفيذ ذلك في الحالة الحالية |
| 503 `idempotency_store_unavailable` | This is temporarily unavailable. Try again shortly | هذا غير متاح مؤقتًا. حاول مرة أخرى بعد قليل |

Also 400 `invalid_input` (schema), 404 `not_found` (`default_location_id` not in the business), 403 (role or
business), 429 (30 writes per minute per person).

## 2. `POST /sedra/app/businesses/{tenant}/inventory/import` (CSV, two calls)

Operator and up (it runs `inventory.levels.bulk_set`). Body limit 1 MB.

**Call 1, preview.** Send exactly one of:

```json
{ "csv": "sku,quantity,location\nQH-1,25,\n", "default_location_id": "sloc_01...", "note": "Count 1 Dec" }
{ "csv_base64": "<base64 of the file bytes>" }
```

Response 200 (nothing changes; one `dry_run` audit row):

```json
{
  "status": "preview",
  "valid": true,
  "preview_token": "invp_...",
  "expires_at": "2026-12-01T12:30:00.000Z",
  "default_location_id": "sloc_01...",
  "counts": { "rows": 2, "changes": 1, "unchanged": 1, "errors": 0, "created_levels": 0 },
  "rows": [ { "line": 2, "row": 1, "sku": "QH-1", "before": 10, "after": 25, "status": "change", "...": "..." } ],
  "errors": []
}
```

- `line` is the CSV line number (header is line 1); show it next to each error.
- `preview_token` is returned only when `valid` is true (no row errors). It is valid for 30 minutes, for the same
  person and the same business only, and holds the resolved rows (variation and location), so the apply call writes
  exactly what was previewed.

**Call 2, apply.** `{ "preview_token": "invp_..." }`. Response 200:

```json
{ "status": "applied", "applied": true, "counts": { "rows": 2, "updated": 1, "created_levels": 0, "unchanged": 1 }, "rows": [ ... ], "audit_id": "..." }
```

Apply re-checks against current stock (all or nothing; `bulk_rows_invalid` as above if, for example, new orders
reserved stock in between). The token is claimed under the business's lock before anything is written: sending it
again, even concurrently, returns the first result with `status: "replayed"`; the batch is never applied twice.

CSV format:

- Header row required. Columns, any order, extra columns ignored: `sku` and/or `variant_id`; `quantity` (also
  `stocked_quantity`, `qty`, `stock`) or `adjust` (also `adjust_by`); optional `location` (also `location_id`,
  `location_code`; a location id, code, or exact name). Arabic headers accepted: `رمز المنتج`, `الكمية`,
  `التعديل`, `الموقع`.
- UTF-8 (BOM optional). Delimiter comma, semicolon, tab or Arabic comma (detected from the header). Quoted fields
  per RFC 4180. Direction marks and zero-width characters are removed. Whole numbers only, with Latin or
  Arabic-Indic digits (`١٥`), optional sign for `adjust`. Blank lines are skipped.
- Limits: 500 data rows, 100 header columns, 512 KB. Text that is not well-formed (for example a lone UTF-16
  surrogate) is refused as `csv_not_utf8`.

File-level errors (400 `invalid_input`, `details.reason`):

| reason | en | ar |
| --- | --- | --- |
| `csv_too_large` | The file is too large. Import at most 500 rows (512 KB) at a time | الملف كبير جدًا. استورد 500 سطر (512 كيلوبايت) كحد أقصى في كل مرة |
| `csv_not_utf8` | Save the file as CSV UTF-8 and try again | احفظ الملف بصيغة CSV UTF-8 وحاول مرة أخرى |
| `csv_empty` | The file has no stock rows | لا يحتوي الملف على أسطر مخزون |
| `csv_missing_columns` | The file needs a SKU column and a quantity or adjustment column | يحتاج الملف إلى عمود رمز المنتج وعمود الكمية أو التعديل |
| `csv_too_many_rows` | Import at most 500 rows at a time | استورد 500 سطر كحد أقصى في كل مرة |

Apply errors: 409 `conflict`, `details.reason: "preview_expired"` (expired, another person's or another business's
token): en "This preview expired. Upload the file again" / ar "انتهت صلاحية هذه المعاينة. ارفع الملف مرة أخرى".
Other: 403 (viewer, or not a member of the business; also when no row of the file could be read), 429 (30 calls per
minute).

## 3. `GET /sedra/app/businesses/{tenant}/inventory/export`

Viewer and up. Query: `product_id?`, `location_id?`, `format=json?`.

- Default: the CSV file. `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment;
  filename="sedra-inventory-YYYY-MM-DD.csv"`, `Cache-Control: private, no-store`, `X-Sedra-Row-Count`. UTF-8 with
  BOM (so spreadsheets show Arabic correctly), CRLF line ends.
- Columns: `sku,variant_id,product,variant,location,location_name,quantity,reserved,available`. `location` is the
  stock location id. Cells that start with `= + - @` are prefixed with `'` (spreadsheet formula guard); the
  importer removes it again.
- `format=json`: `{ filename, content_type, columns, row_count, max_import_rows: 500, default_location_id, csv }`
  (same as the `inventory.levels.export` capability).
- Errors: 404 `not_found` (location not in the business), 403, 429.

Round trip: export, edit `quantity` (or add an `adjust` column and clear `quantity`), import. The import accepts at
most 500 rows; filter the export by `location_id` or `product_id` for larger catalogs.
