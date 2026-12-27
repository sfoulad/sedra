returns: accepting a return request opens a receivable return

- `orders.customer_requests.decide` accept on a return request now opens a Medusa return for exactly the `items` named; without them only an existing storefront return is linked (`return_pending_reason`: `items_required` or `nothing_returnable`). `replace_return_id` replaces an unreceived return. Additive result fields: `return`, `return_pending_reason`; request views gain `return_id`, `return_items`. Refusals: `return_quantity_exceeds_returnable`, `items_not_allowed`, `return_already_open`, `return_not_replaceable`.
- Receipt stays with `orders.returns.confirm_receipt` (people with `orders.returns.receive`).
- New businesses get a free return option. Existing businesses are unchanged.
