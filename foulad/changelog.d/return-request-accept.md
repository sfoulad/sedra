returns: accepting a return request opens a receivable return

- `orders.customer_requests.decide` accept on a return request now opens a Medusa return (lines: optional `items`, default everything still returnable). Additive result fields: `return`, `return_pending_reason`; request views gain `return_id`, `return_items`. Refusals: `return_quantity_exceeds_returnable`, `items_not_allowed`.
- Receipt stays with `orders.returns.confirm_receipt` (people with `orders.returns.receive`).
- New businesses get a free return option. Existing businesses are unchanged.
