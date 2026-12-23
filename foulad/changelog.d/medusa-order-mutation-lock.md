fix(payments): Medusa order mutation paths take the canonical per-order credit lock

- Core: Medusa's own order routes that move money or commit an order change (cancel, payment refund and capture, mark-as-paid, credit lines, order-edit, return, claim and exchange confirm, and every plain `POST /store/returns`) now run under the same per-order credit lock, key and order as the Sedra refund, cancel, release and ERP credit paths. Offline payment capture and the vending capture take it too.
- A wait over 4 s is a retryable 409 `refund_in_progress` and nothing is changed. `receive_now` on `/store/returns` is still refused first (#433).
- `POST /admin/workflows-executions/...` (run or resume any workflow by id, which bypassed the lock) is refused 403 `workflow_execution_not_allowed`; reads are unchanged. No new endpoint, no flag. Contract: docs/contracts/order-credit-lock.md.
