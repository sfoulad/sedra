# Customer relationship controls and history (additive)

What a business can do to its own record of a customer, now available to AI assistants (as proposals) and with a change history. Customer data is private to the business: every query is tenant-scoped, a customer of another business is `404`, vendor seats are refused.

## `customers.relationship.set` (MCP `customers_relationship_set`)

`POST /sedra/app/businesses/{tenant}/customers/{id}/relationship` (also `/foulad/app/...`) with `{ status?: "active"|"blocked", marketing_consent?: false, communication_preferences?: {email,sms,whatsapp,push}, reason?, idempotency_key?, dry_run? }`. At least one of the three fields. The existing `PATCH customers/{id}` keeps working with the same rules.

- Needs the `customers.manage` permission (default manager). An AI assistant only proposes (`pending_approval`); a person approves it in the Sedra app and it runs as that person. The stored outcome of an approved proposal carries no contact values.
- `reason` is one of `customer_request`, `abuse`, `fraud_risk`, `chargeback_risk`, `staff_error`, `other`, and is required to block or to withdraw consent (`400`, `details.reason: reason_required`).
- Staff can only withdraw marketing consent: `marketing_consent` accepts only `false`; giving consent is the customer's own action in their account (`consent_customer_only` through the PATCH route).
- A customer who asked for erasure (`status: erased`) cannot be changed: `409 customer_erased`.
- A block is enforced by Core server-side, for this business only (see "Block enforcement" below). Marketing consent withdrawal and channel settings are only recorded.
- Staff can switch a channel off (`false`) and never on: `communication_preferences` values accept only `false` (the shopper's own preferences are the only way to turn one on). `consent_source` is no longer accepted from clients; the server records `staff:<actor id>`. Withdrawing consent that is already withdrawn, or blocking an already blocked customer, changes nothing and is not audited again.
- Every write is audited strictly: if the audit row cannot be written the change is reverted and the call fails (`503`-class `unavailable`, `details.reason: audit_unavailable`, retryable). The shopper's own consent grant or withdrawal is audited as `customers.consent.update`.
- Erased customers: every write (block, unblock, notes, channels, consent, classification, contact) is refused with `409 customer_erased` when the relationship is `erased` or the customer record carries `sedra_erased_at`, also when the customer has no relationship row at this business (no row is created) and in `dry_run` previews.
- `customers.notes.update` now needs the `customers.manage` permission (default manager) like the REST route; its approved-run outcome carries no note text.
- Error `user_message` is returned in English and Arabic for `reason_required`, `consent_customer_only` and `customer_erased`.

## `customers.history` (MCP `customers_history`)

`GET /sedra/app/businesses/{tenant}/customers/{id}/history?limit&before` (manager or owner). Returns `current` (status, marketing consent, consent time and source, first and last activity with this business) and `events` newest first: `{ id, at, type: relationship|classification|contact, label {en, ar}, fields[], reason?, status_change?: blocked|unblocked, consent_withdrawn?, by: {type: person, id} | {type: assistant} }`, with `next_cursor` (pass it as `before`). Built from the handler audit rows of changes that were carried out (a proposal that was not approved is not listed; the pipeline's own row for the same call is not listed twice). `reason` is returned only when it is one of the reason codes (free text, such as the `customers.kind.set` reason, never appears). The shopper's own consent changes appear as `by: {type: customer}`. `next_cursor` is `<time>|<id>` (pass it back as `before`). `current.block_enforced` is `true` (also `relationship.block_enforced` on `customers.get`): Apple changes its wording from "recorded" to "enforced" only when it is true. Field names and reason codes only: never note text or contact values. Order and reservation history stays in `customers.get`.

## Block enforcement (customer_blocked)

A block is a `status: blocked` relationship of one customer with one business. It refuses NEW commercial transactions between that customer and that business only. Refusal: `403`, `details.reason: customer_blocked`, neutral `user_message` (en and ar) that does not say why and never names another business or internal notes. Unblocking (`status: active`, same permission, audited with actor, time and optional reason code) restores everything immediately. Block and unblock are audited (`customers.relationship.update` with `status`, actor, time, reason code).

Matching: the customer id when known; otherwise the contact on the order, cart or booking (email case-insensitive, or phone number as E.164, read with the business's country on both sides, so `33111222`, `+973 3311 1222` and `0097333111222` are one number at a Bahrain business and the same local digits of another country are not) against the contact on the blocked customer's record. A guest or typed contact that differs from what the business holds for the customer is not matched, so the block is as strong as the business's identity for the customer. A marketplace cart is refused when any merchant in it has blocked the customer.

Paths that read the block (each has a real-PostgreSQL test in `integration-tests/http/customer-block-enforcement.spec.ts`):

- Storefront payment session start `POST /store/payment-collections/{id}/payment-sessions` (cart collections and booking deposit collections), before any money moves.
- Storefront cart completion `POST /store/carts/{id}/complete` (HTTP guard), and the `completeCartWorkflow` validate hook, which also covers payment webhooks, `payments.paid_session.complete` and server-side completion. A cart whose payment was already authorized or captured, or that already became an order, is left to complete (the customer paid before the block; nothing is refunded by this check).
- `orders.create` (app, API, MCP; selected customer, typed email, typed phone, dry run).
- `bookings.hold` (app, API, MCP, store booking route), `bookings.confirm` and the store confirm route (a hold made before the block is not confirmed; any deposit is a refund for staff), and the booking deposit payment session (`/store/{foulad,sedra}/booking/bookings/{id}/payment` and the payment-collection route). Rescheduling an existing booking is kept.

Not refused (by design): reads and history, `customers.*`, existing orders and their fulfilment, `payments.record`, `payments.refund_record`, refunds, reversals and disputes on existing orders, support conversations, a customer's account and their other businesses.

Paths that do NOT read the block yet (stated plainly):

- Quotations: `finance.quotations.save` and `finance.quotations.send` still accept a blocked customer; `finance.quotations.convert` links an order that already exists and creates none. Quotations are offers, not transactions; owner decision needed if they must also refuse.
- Device vending carts (guest carts created by Core for a machine) have no customer identity to match.
- A paid cart or a deposit captured before the block completes or stays as paid; marketing, helpdesk, notification and campaign senders do not read the block and are not meant to.
- Consent withdrawal and channel settings are RECORDED ONLY: no campaign, notification or messaging sender reads `marketing_consent` or `communication_preferences` yet. Hard gate: the first customer-facing marketing or messaging sender must read them before it ships. Apple and the capability text must not say that withdrawal stops contact.

## Unchanged

No migration. `customers.notes.update`, `customers.kind.set`, `customers.contact.update` and the shopper's own consent (`/sedra/customer/account/preferences`) are as before.
