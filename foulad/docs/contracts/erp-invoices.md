# ERP invoices and credit notes: contract for Sedra Apple

Status: **Beta**, additive only. Core is a thin layer: the ERP ledger is the system of record (ADR 0021). Core lists
what it sent and what the ledger published, shows the ledger's current state, and keeps the PDFs the ledger issued.
Core computes no totals, VAT or numbers.

## Availability (every read is 200)

For a business without an active ledger (platform switch off, not a test business, no ledger, or ledger not `ready`):

```json
{ "available": false, "reason": "erp_not_active", "status": "beta", "provisioning_state": "none", "items": [], "next_cursor": null, "has_more": false }
```

`get` answers the same with `"invoice": null`; `document_link` the same shape without items. Render "not set up", never an
error. Real merchants stay excluded until the owner approves activation. Every response carries `status: "beta"`; label the screens Beta.

## Who and permissions

Managers and owners (`reports:read`, role manager). No new permission key: `invoices.issue` (issuing) is not used here.
Vendor seats, operators and below-manager roles get `403`. All routes are tenant-guarded; ids of another business answer `404`.

## Routes (also under `/foulad/app/...`) and capabilities (REST, Agent API, MCP)

| Route | Capability |
| --- | --- |
| `GET /sedra/app/businesses/{tenant}/finance/invoices?status&kind&from_date&to_date&limit&cursor` | `finance.invoices.list` |
| `GET .../finance/invoices/{id}` | `finance.invoices.get` (input `{ id }`) |
| `GET .../finance/invoices/{id}/document?language=en\|ar` | `finance.invoices.document_link` (input `{ id, language? }`) returns the link only |

Filters: `status` = `pending | failed | issued | cancelled | draft | unknown`; `kind` = `invoice | credit_note`; `from_date`/`to_date`
`YYYY-MM-DD` inclusive; `limit` 1..100 (default 25); `cursor` = the previous `next_cursor` (opaque; bad cursor `400 invalid_cursor`).
Newest first by document date. ERP-state filters (`issued`, `cancelled`, `draft`, `unknown`) scan a bounded number of batches: a page may hold fewer than `limit` items while `has_more` is true; keep following `next_cursor`.

## List and get response

```json
{
  "available": true, "status": "beta",
  "items": [{
    "id": "erpo_01...", "event_id": "ord_order_01...:invoiced",
    "source": "core_outbox", "source_type": "order.invoiced", "kind": "invoice", "status": "issued", "date": "2026-12-04",
    "document": "ACC-SINV-2026-00001", "order_id": "order_01...", "customer_name": "Ali",
    "amount": "12.500", "outstanding": "2.000", "currency_code": "BHD", "amount_source": "erp",
    "amended_from": null, "return_against": null, "erp_state": "ok",
    "sync": { "outbox_status": "applied", "applied_at": "2026-12-04T09:01:00.000Z", "last_error_reason": null },
    "pdf": { "downloadable": true, "languages": { "en": { "stored": true, "sha256": "...", "size": 18231, "stored_at": "..." }, "ar": { "stored": false } } }
  }],
  "next_cursor": null, "has_more": false,
  "erp": { "state": "ok" },
  "filters": { "status": null, "kind": null, "from_date": null, "to_date": null }
}
```

- `id`: Core's row id (`erpo_...` Core-originated, `erpi_...` ledger-issued); `get` also accepts the `event_id`.
- `source`: `core_outbox` (order.invoiced, order.amended, order.returned, order.cancelled) or `erp_feed` (invoice.issued, credit_note.issued raised in the ledger).
- `status`: `pending` (on its way), `failed` (dead letter), `issued`/`cancelled`/`draft` (the ledger's document state), `unknown` (reached the ledger but its state could not be read now).
- Amounts are decimal strings in the currency's decimals (BHD 3), `null` when neither the ledger nor the stored ledger event returned one. `amount_source`: `erp` (live) or `stored_event` (the feed event's total). Never add amounts of different currencies.
- `erp`: `{ state: "ok" }` or `{ state: "unavailable", reason }` when the ledger cannot be reached; items still list, with no ledger figures. Also `erp_state` per item (`ok | not_found | unavailable`).
- `customer_name` is untrusted text. `pdf.downloadable` is true only for Core-originated documents already in the ledger.

## Document download (the PDF)

`GET .../finance/invoices/{id}/document?language=en|ar` (default `en`) returns `application/pdf` (`Cache-Control: private, no-store`, `X-Document-SHA256`).
It needs the signed-in person's session (never a public or signed URL). The first request for a language asks the ledger to issue it
(once per document and language) and Core stores the bytes and SHA-256; every later request serves the stored copy.
`finance.invoices.document_link` is read-only: it never issues, and returns `{ downloadable, stored, sha256, size, download: { method, path, requires_session } | null, reason }`.

| Status | `details.reason` | Meaning |
| --- | --- | --- |
| 409 | `document_issued_elsewhere` | the ledger issued it but Core holds no copy; `details.sha256` is the ledger's recorded hash |
| 409 | `not_issued_yet` | the invoice has not reached the ledger |
| 409 | `document_not_available_for_erp_issued` | ledger-issued (feed) documents have no PDF through Sedra yet |
| 404 | `erp_not_active` / `erp_document_not_found` | no active ledger / no submitted document |
| 503 | `erp_unavailable` or an `http_*` code | try again later |
| 500 | `document_integrity` | stored copy failed its hash check (never served) |

## Storage

Bytes: the private business-document store (`foulad_payment_attachment`, tenant-scoped, never public). Index: `foulad_erp_document`
(unique per business, event id, kind and language: document name, storage key, SHA-256, size, language, event id). A document archive, not accounting.
