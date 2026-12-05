# Quotations (ERP-backed, Beta): contract for Sedra Apple and AI clients

Status: **Implemented on branch `feat/erp-finance-quotes`, not deployed. Needs the ERP quotations contract (proposal patch, not merged in sedra-erp).** Additive only: no existing field, route or MCP tool changes. Build against it once Core announces the deployed commit.

ERP (ERPNext) is the engine and the system of record. Core numbers nothing, computes no line amount, subtotal, VAT or total, and keeps no quotation table. Core validates the tenant and permission, checks the entitlement, queues source events through the ERP outbox and shows what ERP returned.

## Availability (read this first)

A business has quotations only when ALL hold: an active ERP binding (flag on, test business, ledger `ready`), the plan includes `features.quotations`, and its ERP reports the `quotations.v1` capability (`status.capabilities`).

| Situation | Reads | Writes |
|---|---|---|
| No active ERP binding | `200 { available:false, reason:"erp_not_active", status:"beta", provisioning_state, items:[], next_cursor:null, has_more:false }` | `409` `details.reason: "erp_not_active"` |
| ERP does not support quotations | same, `reason:"erp_capability_missing"` | `409` `details.reason: "erp_capability_missing"` |
| ERP status unreadable, no refusal seen | available; writes queue | queued |
| Plan lacks `features.quotations` | reads still answer the empty/available shape | `403 not_in_plan` (`feature: "quotations"`) |

Never a 500 and never a made-up number. Where `capabilities` is unreadable, a quotation event ERP refused as an unknown type (HTTP 422 `invalid`, dead-lettered) marks the business `erp_capability_missing` until ERP reports the capability. The check is cached for 60 seconds.

## Lifecycle

`draft` (version-gated edits) -> `sent` (ERP submits: number and totals final, the quotation is frozen) -> `converted` (linked to a Sedra order) or `lost`. ERP may also report `expired` and `cancelled`. Until ERP has applied an event the view says `pending` (`erp_state: "pending"`); a dead-lettered write says `failed`.

- **Convert links, it does not invoice.** `quotation.converted` records the Sedra `order_id` on the quotation (ERP status Ordered). The invoice is the order's own `order.invoiced`, the single revenue posting that payments attach to. A second invoice from the quotation would double-count revenue.
- **Send submits, it does not email.** Core sends nothing to the customer. The merchant shares the PDF.
- A sent quotation cannot be edited. There is no discard of an unsent draft in ERP: `lost` is refused on a draft.

## Routes (identical under `/sedra/app/businesses/{tenant}` and legacy `/foulad/app/businesses/{tenant}`)

Writes need the `quotations.manage` permission (default operator and above); reads need the operator role. Vendor seats are refused. Writes take an `Idempotency-Key` header (or body `idempotency_key`); reuse it on retry.

| Method and path | Body or query | Result |
|---|---|---|
| `GET finance/quotations` | `status`, `customer_id`, `limit` (1..100), `cursor` | `{ available:true, status:"beta", items:[QuotationView], next_cursor, has_more }` or the empty state |
| `POST finance/quotations` | `QuotationInput` | `{ available:true, status:"beta", quotation:QuotationView, event_id }` |
| `GET finance/quotations/{id}` | | `{ available:true, status:"beta", quotation:QuotationView }` or the empty state |
| `PATCH finance/quotations/{id}` (also `POST`) | `QuotationInput` | same as create, next version |
| `POST finance/quotations/{id}/send` | `{}` | queues `quotation.sent` |
| `POST finance/quotations/{id}/lost` | `{ reason? }` (max 140) | queues `quotation.lost` |
| `POST finance/quotations/{id}/convert` | `{ order_id }` | queues `quotation.converted`; the order must belong to the business |
| `GET finance/quotations/{id}/pdf?language=en\|ar` | | PDF bytes, private, no-store |

`QuotationInput`: `{ customer_id | customer_name, valid_until:"YYYY-MM-DD", date?, notes?, lines:[{ variant_id | description, qty, price, tax_class? }] }`, 1 to 200 lines. `price` is the unit price as a decimal string, BHD at most 3 decimals (a 4th decimal is refused, never rounded). `tax_class`: `standard | zero | exempt`, free-text lines only. `customer_id` must be a customer of the business (a foreign id is `not_found`). **Totals are never accepted from the client.**

`QuotationView`: `id` (`quo_<20 hex>`), `status`, `document` (ERP name), `version`, `customer{customer_id,name,walk_in}`, `date`, `valid_until`, `notes`, `currency`, `net_total`, `vat_total`, `grand_total` (decimal strings ERP returned, else `null`), `amount_source` (`erp` live, `stored_event` last applied, or `null`), `lines[{sku,description,qty,price,amount}]`, `taxes`, `order_id`, `invoice`, `erp_state` (`ok | stored | pending | not_found | unavailable`), `pending`, `sync{events,applied,pending,failed,last_error_reason}`, `created_at`, `updated_at`, `pdf{downloadable,languages{en,ar:{stored}}}`.

PDF errors (409 `details.reason`): `quotation_not_sent`, `erp_not_active`, `erp_capability_missing`, `erp_document_unavailable`. ERP issues each document once per language; the first download is stored in the business's private document store and later ones serve that copy.

## Capabilities and MCP tools

`finance.quotations.save` (write, plan feature `quotations`), `.send` (write for people holding `quotations.manage`; every AI or integration call becomes an approval request a person decides in the app), `.lost` (write), `.convert` (write), `.list`, `.get`, `.pdf` (read; the PDF capability returns metadata and a download path, never bytes). Tools: `finance_quotations_*`. AI may draft; it never sends.

## ERP events (Core to ERP, via the outbox; event ids are deterministic)

| Type | Event id | Fields |
|---|---|---|
| `quotation.upserted` | `<id>:v<n>` | `quotation_id, version, customer_id` or `walkin_key + customer_name`, `date, valid_until`, `lines[{sku` or `description (+tax_class), qty, price}]`, `notes?` |
| `quotation.sent` | `<id>:sent:v<n>` | `quotation_id, version` |
| `quotation.lost` | `<id>:lost` | `quotation_id, reason?` |
| `quotation.converted` | `<id>:converted` | `quotation_id, order_id, date` |

ERP returns a `quotation` block on `apply_event` (stored on the outbox row) and in `reconcile` (`quotation_ids`). Core ships a migration extending the outbox `type` enum with the four types.
