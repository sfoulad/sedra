# Customer relationship controls and history (additive)

What a business can do to its own record of a customer, now available to AI assistants (as proposals) and with a change history. Customer data is private to the business: every query is tenant-scoped, a customer of another business is `404`, vendor seats are refused.

## `customers.relationship.set` (MCP `customers_relationship_set`)

`POST /sedra/app/businesses/{tenant}/customers/{id}/relationship` (also `/foulad/app/...`) with `{ status?: "active"|"blocked", marketing_consent?: false, communication_preferences?: {email,sms,whatsapp,push}, reason?, idempotency_key?, dry_run? }`. At least one of the three fields. The existing `PATCH customers/{id}` keeps working with the same rules.

- Needs the `customers.manage` permission (default manager). An AI assistant only proposes (`pending_approval`); a person approves it in the Sedra app and it runs as that person. The stored outcome of an approved proposal carries no contact values.
- `reason` is one of `customer_request`, `abuse`, `fraud_risk`, `chargeback_risk`, `staff_error`, `other`, and is required to block or to withdraw consent (`400`, `details.reason: reason_required`).
- Staff can only withdraw marketing consent: `marketing_consent` accepts only `false`; giving consent is the customer's own action in their account (`consent_customer_only` through the PATCH route).
- A customer who asked for erasure (`status: erased`) cannot be changed: `409 customer_erased`.
- Blocking is a record for the business's team (shown in `customers.get` as `relationship.status`). It does not change the customer's account and does not by itself stop their orders or bookings; whether and where a block is enforced is an owner decision.
- Error `user_message` is returned in English and Arabic for `reason_required`, `consent_customer_only` and `customer_erased`.

## `customers.history` (MCP `customers_history`)

`GET /sedra/app/businesses/{tenant}/customers/{id}/history?limit&before` (manager or owner). Returns `current` (status, marketing consent, consent time and source, first and last activity with this business) and `events` newest first: `{ id, at, type: relationship|classification|contact, label {en, ar}, fields[], reason?, status_change?: blocked|unblocked, consent_withdrawn?, by: {type: person, id} | {type: assistant} }`, with `next_cursor` (pass it as `before`). Built from the audit log of changes that were carried out (a proposal that was not approved is not listed). Field names and reason codes only: never note text or contact values. Order and reservation history stays in `customers.get`.

## Unchanged

No migration. `customers.notes.update`, `customers.kind.set`, `customers.contact.update` and the shopper's own consent (`/sedra/customer/account/preferences`) are as before.
