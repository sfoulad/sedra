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

## Not covered by this change

Concurrency of two simultaneous requests (the order credit lock work), a caller-chosen `return_shipping.price` and `location_id`, a return
option of another business, and a merchant-staff receipt permission. Tests: `store-return-guard.unit.spec.ts`, `integration-tests/http/store-return-receive-now-guard.spec.ts`.
