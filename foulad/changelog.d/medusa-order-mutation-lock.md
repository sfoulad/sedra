fix(payments): Medusa order mutation paths take the canonical per-order credit lock

- Core: Medusa's own order routes that move money or commit an order change (cancel, payment refund and capture, mark-as-paid, credit lines, order-edit, return, claim and exchange confirm, and `POST /store/returns` with `receive_now`) now run under the same per-order credit lock, key and order as the Sedra refund, cancel, release and ERP credit paths. Offline payment capture and the vending capture take it too.
- A wait over 4 s is a retryable 409 `refund_in_progress` and nothing is changed. Authentication, the administrator guard, payloads and responses are unchanged; no new endpoint, no flag. Contract: docs/contracts/order-credit-lock.md.
