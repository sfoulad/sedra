# Order subtotals, list payment summary and reconciliation paging (Build 15 contract, D8)

Status: implemented on branch `feat/app-order-totals-paging`. Not deployed until Sedra Core announces the deployed commit. All changes are additive: no field is renamed or removed, and no input becomes required.

## 1. `orders.get`: item, shipping and discount subtotals

Sedra app: `POST /sedra/app/invoke/orders.get` with `{ tenant, input: { id } }` (also the agent API and the MCP tool `orders_get`). Role: viewer.

Three new numbers in `data`, next to the existing `total`, `subtotal`, `shipping_total`, `discount_total` and `tax_total`:

| Field | Meaning |
| --- | --- |
| `item_subtotal` | Items, quantity x unit price, before tax and before discounts. |
| `shipping_subtotal` | Shipping methods, before tax and before discounts. |
| `discount_subtotal` | The discounts' amount before tax. |

- The values are the order's own totals as the commerce engine computes them (never estimated by Sedra), in the order's currency, as JSON numbers in major units, exactly like the existing totals fields (BHD has 3 decimals: `11.75`, `1.25`).
- For an order without credit lines: `total = item_subtotal + shipping_subtotal + tax_total - discount_subtotal`.
- **Marketplace vendor seats** see their own share, as for the other totals: `item_subtotal` is the vendor's share subtotal, `shipping_subtotal` and `discount_subtotal` are `0`.

```json
{ "total": 12, "subtotal": 13, "item_subtotal": 11.75, "shipping_subtotal": 1.25, "discount_subtotal": 1, "tax_total": 0, "...": "existing fields unchanged" }
```

## 2. `orders.list`: `payment_summary` per row

Each row of `data.orders[]` adds `payment_summary`, the same object `orders.get` already returns:

```json
"payment_summary": {
  "target_type": "order", "target_id": "order_01...", "currency_code": "bhd",
  "total": 12, "original_total": 12, "paid": 2, "refunded": 0, "outstanding": 10,
  "payment_state": "partially_paid", "awaiting_offline_method": "cash_on_delivery"
}
```

- `payment_state`: `not_required`, `not_paid`, `partially_paid`, `paid`, `partially_refunded` or `refunded`.
- Computed for the whole page in one batch (two queries), with the same figures as `orders.get`.
- **Vendor seats** do not get `payment_summary` (as in `orders.get`, where they never see the order's payments). Treat the key as optional.
- `payment_summary` is `null` only if the order disappeared between the list and the summary (rare).

## 3. Reconciliation paging

`GET /sedra/app/businesses/{tenant}/payments/reconciliation?from&to&limit&cursor` and the capability `finance.reconciliation` (`{ from?, to?, limit?, cursor? }`, MCP `finance_reconciliation`). Role: manager.

- New query parameter / input `cursor`: pass the previous response's `next_cursor`. Without it, the first page is what the endpoint returned before (newest first; ties now ordered by payment id).
- `limit`: 1 to 100, default 50 (unchanged).
- New response fields: `count` (every gateway payment of the business in the period) and `next_cursor` (opaque string, `null` on the last page), as in the other paged Sedra lists (expenses, customers).
- `summary` counts the returned page. Existing fields `period`, `description`, `summary` and `items` are unchanged.

```json
{ "period": { "from": "...", "to": "..." }, "description": "...", "summary": { "checked": 2, "matched": 2, "mismatched": 0, "provider_unavailable": 0, "not_checkable": 0 },
  "items": [ ... ], "count": 5, "next_cursor": "Mg" }
```

## Errors

| HTTP | `code` | When | English | Arabic |
| --- | --- | --- | --- | --- |
| 400 | `invalid_input` | `cursor` is not a cursor Sedra returned | Invalid cursor | المؤشر غير صالح |
| 400 | `invalid_input` | `from` / `to` invalid or `from >= to` | from/to must be ISO dates with from < to | يجب أن يكون التاريخان بصيغة ISO وأن يسبق تاريخ البداية تاريخ النهاية |
| 403 | `forbidden` or `tenant_forbidden` | Role below manager (reconciliation), or not a member of the business | You do not have permission for this business | ليست لديك صلاحية لهذا النشاط التجاري |
| 404 | `not_found` | Order of another business, or not in a vendor seat's share | Order not found in this business | الطلب غير موجود في هذا النشاط التجاري |

## Isolation

- Orders, payment summaries and reconciliation rows are always limited to the selected business. Another business's orders and payments never appear (integration test `integration-tests/http/app-order-totals-paging.spec.ts`).
- Vendor seats see only their own orders and their share, as before.
