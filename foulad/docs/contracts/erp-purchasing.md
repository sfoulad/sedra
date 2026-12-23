# ERP purchasing and bank clearing (Beta)

Core is a thin layer over the ERP accounting engine (ADR 0021): it checks the tenant, the permission and the ERP binding, mirrors ERP's event validation, and puts one source event into the existing ERP outbox (`lib/foulad/erp/outbox.ts`). ERP applies it and is the system of record. Core stores nothing but the outbox row: no supplier ledger, no bill list, no balances, no bank statement.

Capabilities (MCP tools `finance_purchases_invoice`, `finance_purchases_pay`, `finance_bank_clear`, `finance_purchases_status`, `finance_purchases_suppliers`, `finance_bank_clearable`) and routes (all also under `/foulad/app/...`):

| Capability | Route | ERP event |
| --- | --- | --- |
| `finance.purchases.invoice` | `POST /sedra/app/businesses/{tenant}/finance/purchases` | `purchase.invoiced` |
| `finance.purchases.pay` | `POST .../finance/purchases/payments` | `purchase.paid` |
| `finance.bank.clear` | `POST .../finance/bank-clearances` | `bank.cleared` |
| `finance.purchases.status` | `GET .../finance/purchasing/status` | none (reads the outbox) |
| `finance.purchases.suppliers` | `GET .../finance/purchasing/suppliers` | none (reads the outbox) |
| `finance.bank.clearable` | `GET .../finance/bank-clearances/clearable` | none (reads the outbox) |

## Writes
- Idempotency: `Idempotency-Key` header (or body `idempotency_key`) is required on the routes (400 `idempotency_key_required`). The ERP event id is derived from business, actor and key, so a retry returns the same event (`replayed`, or `duplicate: true`).
- Permission: `purchasing.manage` for supplier bills and payments, `banking.manage` for bank clearing (both default manager; vendor seats refused).
- AI (API clients, MCP): the call only creates an approval (`202 pending_approval`); an authorized person approves it in the Sedra app and it runs as that person. The proposal is validated first, exactly like a direct call. Money is decimal strings, BHD with at most 3 decimals; currencies are never added.
- Dry run: `dry_run: true` returns `{ preview: { would_enqueue: { type, event, waits_for }, beta: true } }` and changes nothing.

### Record a supplier bill: `finance.purchases.invoice`
Request: `{ date: "YYYY-MM-DD", supplier_id, supplier_name?, bill_no, vat?: boolean (default true), lines: [{ sku, qty, price }] }`; `qty` and `price` are decimal strings (price per unit, 0 allowed, qty above 0 and at most 1000000); 1 to 200 lines (201 or more is a schema error, 400 `invalid_input`); every `sku` must already exist as an item in ERP (`product.upserted`). `supplier_name` creates the supplier in ERP on first use.
Response: `{ event_id, type: "purchase.invoiced", state: "pending", erp_document: null, failure_reason: null, retry_reason: null, attempts: 0, waits_for: [], created_at, applied_at, date, supplier_id, bill_no, lines: <count>, vat, duplicate, beta: true }`. Keep `event_id`: it is the bill's reference for payments.

### Record a supplier payment: `finance.purchases.pay`
Request: `{ date, purchase_event_id, amount, paid_from?: "bank" | "cash" (default bank) }`. `purchase_event_id` is the bill's `event_id`. It must be a `purchase.invoiced` event of this business (404 `bill_not_found` otherwise, also for another business's id) and not a dead letter (409 `bill_failed`). The payment waits for the bill in the outbox (`waits_for`). Part payments are allowed.
Response: the same shape with `type: "purchase.paid"`, `amount`, `paid_from`, `purchase_event_id`.

### Mark bank items cleared: `finance.bank.clear`
Request: `{ date, items: [event_id, ...] }`, 1 to 200 distinct (201 or more is a schema error, 400 `invalid_input`) event ids of this business's own `payment.captured`, `payment.refunded`, `deposit.received`, `payout.settled`, `chargeback.opened`, `expense.recorded` or `purchase.paid` events. Only the clearance date changes in ERP; no amounts. The clearance waits until its items are applied.
Errors: 422 `unknown_items` (not in this business, `items` lists up to 20), 422 `not_clearable` (for example a bill), 409 `item_failed` (dead letter) and 409 `already_cleared` (a pending or applied clearance of this business already lists the item; `items` lists up to 20; a re-clear is not supported, a dead-lettered clearance does not count). Replaying the same idempotency key is not refused. Use `finance.bank.clearable` to see what can still be cleared.
Response: the same shape with `type: "bank.cleared"`, `items: <count>`.

### Errors (writes)
| Status | code / details.reason | When |
| --- | --- | --- |
| 409 | `conflict` / `erp_not_active` (`why`: `disabled`, `not_test_business`, `not_in_plan`, `unknown_tenant`) | No active ERP binding. Nothing is enqueued, also for dry runs and approvals. |
| 422 | `unprocessable` / `erp_contract_violation` (`violation`: `field: reason`) | Input ERP would refuse (date, supplier_id, bill_no, lines, 3-decimal money, paid_from, items). Nothing is enqueued. Malformed JSON types (for example an array where an object is expected) remain 400 `invalid_input`. |
| 422 | `unprocessable` / `unknown_items`, `not_clearable` | Bank items. |
| 404 | `not_found` / `bill_not_found` | Payment for a bill that is not this business's. |
| 409 | `conflict` / `bill_failed` | The bill was refused by ERP. |
| 409 | `conflict` / `duplicate_bill` (`event_id` of the existing bill) | A live (not failed) bill already exists for this business with the same `supplier_id` and `bill_no`. Checked under a per-bill advisory lock together with the enqueue, so concurrent requests with different keys cannot both pass; a bill that failed in ERP does not block re-recording. Replaying the same idempotency key returns the original event (`duplicate: true`), never 409. Also applies to dry runs. |
| 409 | `conflict` / `item_failed` (`items`) | A bank item was refused by ERP (dead letter); fix or retry it first. |
| 409 | `conflict` / `already_cleared` (`items`) | A bank item is already listed by a live (pending or applied) `bank.cleared` of this business. Checked under a per-business advisory lock with the enqueue; also applies to dry runs. |
| 403 | `forbidden` / `missing_permission` | Needs the permission above. |
| 409 | `idempotency_conflict` | Same key, different request. |

## ERP-owned rules
Overpayment refusal and accounting period locking belong to ERP: Core keeps no balances and no period state, so it does not check them. ERP refuses them when the event is applied, and the event then shows as `failed` with a reason code in the status. Acceptance cases for both come with the first live-ERP test run.

## Suppliers: `finance.purchases.suppliers`

`GET /sedra/app/businesses/{tenant}/finance/purchasing/suppliers?q=&limit=` (also under `/foulad/app/...`). Manager or owner, scope
`reports:read`; names are untrusted content. A supplier is identified by the `supplier_id` the business uses on its supplier
bills (ERP creates the supplier from the first bill), and that same id is the `party_id` of `finance.erp_report`
`supplier_statement`. Response: `{ suppliers: [{ supplier_id, party_id, name, bills, last_bill_date, name_ar, vat_number, commercial_registration, email, phone, billing_address, master_version }], count, beta: true }`,
newest bill first; bills that failed in ERP are not counted. `q` matches id or name (case-insensitive); `limit` 1 to 500, default 100.
The master fields are additive and null for a supplier known only from bills; a supplier saved through `finance.purchases.suppliers.upsert` and without bills is listed too. Read from Core's records only, so it answers without an ERP connection (an empty list for a business with no bills).

## Status: `finance.purchases.status`
Query: `event_id?`, `type?` (`purchase.invoiced`, `purchase.paid`, `bank.cleared`), `state?` (`pending`, `applied`, `failed`), `limit?` (1 to 100, default 25), `verify?` (`true`). Manager or owner.
Response (200): `{ available: true, beta: true, count, events: [ { event_id, type, state, erp_document, failure_reason, retry_reason, attempts, waits_for, created_at, applied_at, ...summary } ], erp_check? }`, newest first. `state`: `pending` (waiting, in flight or retrying; `retry_reason` is the last reason code), `applied` (`erp_document` is ERP's document) or `failed` (dead letter, `failure_reason` is a reason code; an operator can retry it with `accounting.retry_failed`). With `verify`, ERP's read-only `reconcile` adds `erp: { found, document, doctype, docstatus, outstanding }` per event; `erp_check: { state: "unavailable", reason }` when the gateway is not configured or ERP is unreachable (never an error).
Without an active binding: `{ available: false, reason: "erp_not_active", why, beta: true, events: [], count: 0 }` (200).

## Clearable items: `finance.bank.clearable`
`GET /sedra/app/businesses/{tenant}/finance/bank-clearances/clearable` (also under `/foulad/app/...`). Manager or owner, scope `reports:read`; party names are untrusted content (`meta.untrusted_content`). Lists this business's bank items from the ERP outbox, newest first (by when Core recorded them), so an app never offers an item that is already cleared. `finance.purchases.status` events carry no cleared flag; use this list for clearing.
Query: `cleared?` (`true` | `false`, default `false`), `from?` and `to?` (item date `YYYY-MM-DD`, inclusive, real dates), `limit?` (1 to 200, default 50), `cursor?` (the previous `next_cursor`). Anything else is 400 `invalid_input`.
Items are the outbox events of types `payment.captured`, `payment.refunded`, `deposit.received`, `payout.settled`, `chargeback.opened`, `expense.recorded` and `purchase.paid` of this business. An item is `cleared` when a `bank.cleared` event of the same business that is pending, sent or applied lists it (the earliest one is reported); a dead-lettered clearance is ignored.
Response (200): `{ available: true, beta: true, count, items: [ { event_id, type, amount, currency, date, party, state, cleared, cleared_on, cleared_by_event_id, clearable, reason } ], next_cursor }`.
- `amount`: decimal string with 3 places or `null`; `currency`: `"BHD"` (the ERP ledger is BHD only). `date`: the item's own date (or `null`).
- `party`: the customer name (`customer_name`) or supplier name (`supplier_name`, for a supplier payment the name recorded on its bill) or `null`.
- `state`: `pending` | `applied` | `failed` (accounting state; see status).
- `cleared`, `cleared_on` (statement date of the clearance, else `null`), `cleared_by_event_id` (the `bank.cleared` event, else `null`).
- `clearable`: `false` for a cleared item (`reason: "already_cleared"`) and for a dead letter (`state: "failed"`, `reason: "item_failed"`); `reason` is `null` when clearable. `finance.bank.clear` refuses exactly these with 409.
- `next_cursor`: opaque string for the next page, `null` on the last page.
Without an active binding: `{ available: false, reason: "erp_not_active", why, beta: true, items: [], count: 0, next_cursor: null }` (200).

Example: `GET .../finance/bank-clearances/clearable?limit=2`
```json
{
  "available": true, "beta": true, "count": 2,
  "items": [
    { "event_id": "ppay_3f9a1c0d5b7e4a2c8d1e6f03:paid", "type": "purchase.paid", "amount": "1.250", "currency": "BHD", "date": "2026-12-06",
      "party": "Gulf Supplies WLL", "state": "applied", "cleared": false, "cleared_on": null, "cleared_by_event_id": null, "clearable": true, "reason": null },
    { "event_id": "dep_pay_01JABC:received", "type": "deposit.received", "amount": "3.000", "currency": "BHD", "date": "2026-12-02",
      "party": "Aisha Ali", "state": "failed", "cleared": false, "cleared_on": null, "cleared_by_event_id": null, "clearable": false, "reason": "item_failed" }
  ],
  "next_cursor": "MjAyNi0xMi0wNSAxMDowMDowMC4xMjM0NTYrMDB8ZXJwb18wMUo"
}
```

## ERP requests (gaps; not built in Core)
1. (Done in Core, Migration20261205214317) The outbox `type` enum now lists the three event types.
2. (Done in Core for the master data) `supplier.upserted` is emitted by `finance.purchases.suppliers.upsert`; payment terms and disabling a supplier stay open (see 4).
3. `purchase.invoiced` has no explicit `vat_amount`: only the boolean `vat` (10% Bahrain input VAT is computed by ERP, so a supplier bill whose VAT differs cannot be recorded).
4. No `due_date` (ERP uses the bill date) and no payment terms. Blocked: ERP #81 (payment terms, ageing) is an open draft and `purchase.invoiced` carries no `due_date` on ERP main.
5. Only stock or item lines: every line needs an existing item `sku` (`product.upserted`); there are no non-stock, service or free-text expense lines.
6. `bill_no` uniqueness per supplier is not enforced by ERP's contract; Core refuses a live duplicate (`duplicate_bill`) before enqueueing, so ERP itself would still accept one sent by another path.
7. (Credit note and refund done in Core: `finance.purchases.return` emits `purchase.returned`, `finance.purchases.refund` emits `purchase.refunded`.) Still open: bill cancellation or amendment. Supplier advances are done in Core (see Supplier advances below). Purchase orders and goods receipts: built in Core, held and off (see Purchase orders below).
8. `purchase.paid` has no bank account choice (default bank or cash accounts only), no payment reference and no multi-bill allocation; an overpayment is refused by ERP only when applied (dead letter, not 422 at Core, because Core keeps no balances).
9. `bank.cleared` marks payments by event id only: there are no statement lines, amounts, bank account or statement balance in the event, so ERP cannot verify a clearance against a statement; an unknown item fails the whole event at apply time, and ERP-originated payment entries (feed ids) cannot be cleared.
10. ERP has no list or get for these documents: the list comes from Core's outbox; `reconcile` only returns amount and outstanding.
11. Plan and permission keys: entitlement `features.banking` exists but is `planned`; there is no purchasing entitlement. Writes are gated by `features.erp_accounting` through the ERP binding. PR 256 adds the `purchasing.manage` and `banking.manage` permissions.

## Supplier master, credit notes and refunds (Beta)

All three are default-off behind the existing ERP eligibility gate (no binding or flag means 409 `erp_not_active`, nothing enqueued), manager or owner with `purchasing.manage`, human approval for AI clients, and are not available to a live business until ERP posts the matching events as deployed.

- `finance.purchases.suppliers.upsert` (`POST .../finance/purchasing/suppliers`): `supplier_id`, `name_en`, `name_ar?`, `vat_number?`, `commercial_registration?`, `email?`, `phone?`, `billing_address? { line1, line2, city, po_box }`. A field left out keeps its stored value (Core starts from the newest live master event), `null` clears it, and the approval preview shows the complete record that will be saved, so a partial save or an AI proposal can never blank data. Emits `supplier.upserted` with a per-supplier increasing `version`, each version `depends_on` the previous live one.
- `finance.purchases.return` (`POST .../finance/purchases/returns`): supplier credit note against a recorded bill, `purchase.returned` with SKU lines and a reason; `bill_not_found` 404, `bill_failed` 409.
- `finance.purchases.refund` (`POST .../finance/purchases/refunds`): `purchase.refunded`, `paid_to` is `bank` or `cash`; `return_not_found` 404, `return_failed` 409.
- `finance.purchases.status` `type` also accepts `supplier.upserted`, `purchase.returned`, `purchase.refunded`.

## Supplier advances (Beta)

Same gates as above (default-off ERP gate, `purchasing.manage`, AI only proposes). Wire contract: sedra-erp `docs/core-contracts/erp-purchasing-banking.md`.

- `finance.purchases.advance` (`POST .../finance/purchases/advances`): `supplier.advance_paid` `{ date, supplier_id, supplier_name?, amount, paid_from (bank default | cash), reference? }`. ERP holds it as an unapplied supplier advance. Core sends no `purchase_order_event_id` (no purchase orders in Core).
- `finance.purchases.advance_allocate` (`POST .../finance/purchases/advance-allocations`): `supplier.advance_allocated` `{ date, advance_event_id, purchase_event_id, amount }`; waits for the advance and the bill. Core refuses an advance or bill that is not this business's own (404 `advance_not_found` / `bill_not_found`), is a dead letter (409 `advance_failed` / `bill_failed`) or belongs to another supplier (409 `advance_supplier_mismatch`). Over-allocation (`advance_not_available`, `allocation_exceeds_bill`) is refused by ERP when applied, since Core keeps no balances.
- `finance.purchases.invoice` accepts optional `advances` (1 to 20 of `{ advance_event_id, amount }`, each once): ERP applies them when it posts the bill, all or nothing; the bill waits for those advances.
- `finance.purchases.status` `type` also accepts `supplier.advance_paid`, `supplier.advance_allocated`.

Idempotency: a reused `Idempotency-Key` with different content is 409-class `idempotency_conflict` (the request hash is kept with the outbox row), the same content is a replay (`duplicate: true`). The routes need the `Idempotency-Key` header (400 without) and `purchasing.manage` (403 without).

ERP main must deploy the three events (`supplier.upserted`, `purchase.returned`, `purchase.refunded`) before any tenant flag is enabled for them.

Requests to ERP: `due_date` and payment terms on `purchase.invoiced` (merge and deploy #81), `vat_amount`, non-stock lines, bill cancellation or amendment, and `purchase.refunded` as a clearable bank item (not added to the clearable types until confirmed).

## Purchase orders and goods receipts (Beta, held, flag off)

Wire contract: sedra-erp `docs/core-contracts/erp-procurement.md`. Same gates as above (ERP binding, `purchasing.manage`, AI only proposes, `Idempotency-Key` required, dry run, 422 for input ERP would refuse). Core keeps no order, receipt or balance.

| Capability | Route | ERP event |
| --- | --- | --- |
| `finance.purchase_orders.create` | `POST .../finance/purchase-orders` | `purchase_order.create` (draft; plan-gated like a bill) |
| `finance.purchase_orders.update` | `POST` or `PATCH .../finance/purchase-orders/{po_id}` | `purchase_order.updated` (draft only; Core numbers the version) |
| `finance.purchase_orders.open` | `POST .../{po_id}/open` | `purchase_order.opened` |
| `finance.purchase_orders.cancel` | `POST .../{po_id}/cancel` | `purchase_order.cancelled` |
| `finance.purchase_orders.receive` | `POST .../{po_id}/receive` | `purchase_order.received` (one delivery; `received_at` per call) |

- `po_id` is the `event_id` returned by create. Every later event waits for the order (and updates for the previous update; a receipt for the open). Receiving without an open in Core's records is 409 `purchase_order_not_open`; another business's id is 404 `purchase_order_not_found`; a refused order is 409 `purchase_order_failed`.
- `finance.purchases.invoice` takes an optional `purchase_order_event_id` (the bill waits for the order; ERP bills received goods against the receipts and refuses an unlinked bill for goods already received, code `purchase_order_link_required`: resend with the link and a new key).
- Held: while `SEDRA_ERP_PROCUREMENT` is off every row is stored `held` with reason `erp_procurement_unconfirmed` and never delivered; status shows it as `pending` with that `retry_reason`. The owner turns the flag on only after ERP posts the procurement wire as deployed on issue 39; held rows are then released by the approval-gated release flow, never automatically.
- Reads: `finance.purchases.status` lists the events (`type` accepts the five types). The ERP order list and supplier price history are ERP reports (`purchase_orders`, `item_supplier_prices`) and are a separate Core change.
