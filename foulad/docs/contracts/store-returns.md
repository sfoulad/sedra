# Storefront return requests (public `POST /store/returns`)

Owner decision 2026-12-23. Code: `apps/backend/src/lib/foulad/store-return-guard.ts`, registered in `apps/backend/src/api/middlewares.ts`.

Medusa's stock route is unauthenticated by design: a publishable key and an order id were the only credentials, and the body accepted
`receive_now`, which creates and receives the return in one call (`order.return_received`: stock, and the ERP credit note). Storefronts here are
multi-business, so the route is closed in front of Medusa's handler. No second return path exists and nothing is added to the public surface.

| Step | Behaviour |
| --- | --- |
| 1. `receive_now` | Present and not `false`/`null`: 403 `details.reason = "receive_not_allowed"` for everyone, before authentication, lookup or any write. Medusa's strict body validator answers other non-boolean types 400 first; nothing is created either way. |
| 2. Authentication | A customer bearer token is required (401). A user (staff) token is not a customer. A token revoked by sign-out is refused (`storeCustomerTokenGuard`). |
| 3. Ownership | The order's `customer_id` is the caller, its sales channel is one of the request's publishable key, and it is placed, not cancelled, not a draft. Otherwise the same opaque 404 `Order not found` as for a missing order (another customer's, another business's, guest, cancelled, missing): one lookup by id for all of them. |
| 4. Phone sessions | The order must be newer than the session (`PHONE_GATED`, `{ table: "order", body: "order_id" }`); the ownership guard runs first. |
| 5. ERP | `emitOrderReturned` skips (`return_not_received`) a return without `received_at`. A requested return never credits the invoice; the credit follows the merchant-confirmed receipt (`/admin/returns/:id/receive/confirm`). |

`receive_now` is the only installed Medusa store route input that receives a return (a unit guard walks `@medusajs/medusa/dist/api/store`; an upgrade
that adds another fails there). A customer can only request a return; physical receipt is confirmed on the merchant side, AI agents never confirm it.

## The content of the request (`store-return-request-guard.ts`)

After the ownership check, inside the canonical per-order credit lock (`withOrderCreditLock`, key `sedra:order-credit:<tenant>:<order>`, no new key; held until the response is written):

| Input | Behaviour |
| --- | --- |
| `return_shipping.option_id` | Must be a shipping option of the order's own business (stock location of that business; never a vending-machine option). Another business's, deleted and unknown ids give the same 400 `return_shipping_option_invalid`. |
| `location_id` | Absent, or a stock location of the order's own business. Otherwise 400 `return_location_invalid`. |
| `return_shipping.price` | Ignored (removed from the body). The charge is the option's own server-side price. |
| `items[].quantity` | Summed per line and checked against fulfilled minus requested, received and dismissed units, read inside the lock. Over it: 400 `return_quantity_exceeded`; a line not in the order: 400 `return_item_not_in_order`. A refused request never reaches Medusa's workflow, which adds the return shipping method before it checks quantities. |
| Concurrency | Simultaneous requests for one order are serialised by the lock; the order's state and units are re-read inside it. A wait over the lock's bound (4 s) is the retryable 409 `refund_in_progress` and nothing was changed. |

If the order-mutation lock of #422 is merged later, a nested call from the same request chain joins the held key instead of waiting for it.
Limits: a client that disconnects releases the lock when the connection closes while Medusa's handler may still be finishing; a signed-in owner can occupy the process's bounded lock holder slots with parallel requests for their own order (the refusals of other lock users are then the retryable 409).

## Not covered by this change

A merchant-staff receipt permission (separate work), and Medusa's admin routes, which stay platform-administrator only. Tests: `store-return-guard.unit.spec.ts`, `store-return-request-guard.unit.spec.ts`, `integration-tests/http/store-return-receive-now-guard.spec.ts`, `integration-tests/http/store-return-request-guard.spec.ts`.
