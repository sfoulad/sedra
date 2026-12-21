# Bank statement allocation (Core side)

Status: implemented on Core behind the existing ERP flags (nothing is sent while they are off; no new flag). Contract: sedra-internal-contracts issue 39, FINAL v1 (comment 7927032482). ERP is the system of record; Core keeps no new table. Additive only: `bank.cleared` and `bank.statement_imported` are unchanged.

## What it does

A statement line (from `finance.bank_statements.import`) is matched to one or more bank items listed by `finance.bank.clearable` (customer payments, deposits, `payment.reversed` journals, refunds, payouts, chargebacks, expenses, supplier payments). Matching may be partial: the amounts of a line's allocations may add up to less than the line, and each item amount may be less than the item's remainder, never more. Direction must agree: a deposit line takes receipts, deposits and payouts; a withdrawal line takes payments out (refunds, chargebacks, expenses, supplier payments and `payment.reversed` journals).

## Identifiers

| Id | Format |
| --- | --- |
| Statement line | `<event_id of the bank.statement_imported event>#<0-based index>` (at most 96 characters) |
| Allocation | `alc_` + 24 lowercase hex, assigned by Core from (business, actor, idempotency key), stable across the chain |
| Events | `alloc_<allocation_id>:v1`, `alloc_<allocation_id>:v<n>` (n >= 2), `alloc_<allocation_id>:reversed` (at most 90 characters) |

## Events (immutable payloads, unknown fields rejected)

Common: `allocation_id`, `bank_account_code`, `statement_line_id`, `date` (business-local day recorded; it becomes the items' clearance date), `items` (1 to 50 of `{ event_id, amount }`, amount an exact decimal string, BHD 3 digits, greater than zero), `note?` (at most 140, sanitized), `authorized_by_role` (`manager` or `owner`, the role of the person who acted or approved).

* `bank.allocated`: common fields.
* `bank.allocation_corrected`: common fields plus `version` (n), `supersedes` (event id of version n-1) and `reason`. ONE atomic event: it replaces the whole allocation. Core never sends a reversal followed by a new allocation for a correction.
* `bank.allocation_reversed`: `allocation_id`, `reverses` (event id of the current version), `reason`, `date`, `authorized_by_role`. Undoes an allocation completely; reversing twice returns the existing reversal (`duplicate: true`).

Core sends the next event of a chain only after the previous one is applied (the outbox `depends_on` holds it) and refuses a stale write with `allocation_not_latest`. A replay of the same idempotency key returns the same event; the same key with another request is `idempotency_conflict`.

## Machine codes

422 with `details.reason`: `unknown_line`, `unknown_item`, `line_over_allocated`, `item_over_allocated`, `direction_mismatch`, `allocation_not_latest`, `allocation_reversed`, `duplicate_allocation`, `invalid_amount`, `too_many_decimals`, `erp_contract_violation`. 409: `erp_not_active`, `already_cleared` (an item listed by a live `bank.cleared`), `item_failed` (a dead-lettered item), `allocation_version_failed` (a later version was dead-lettered; support retries it). 404 `not_found` for an unknown allocation. Core mirrors every rule it can check from its own records under one per-business advisory lock around the check and the enqueue, so concurrent requests cannot over-allocate. ERP also answers `wrong_account`, `period_closed` and `event_id_reused`; Core stores the `code` of ERP's answer on the outbox row for every non-200 answer that carries one, whatever its `error` value, and shows it as `code` in the allocation history.

## Permission, approvals, audit

* Permission `banking.reconcile` (separate from `banking.manage` and finance reads): allocate and correct default manager; reverse is owner level; owners hold all.
* All three writes are `humanApproval`: an AI assistant or integration only PROPOSES (an approval request; nothing is enqueued, no ERP call, the proposal is validated like a direct call). The approved action runs as the approving person after the permission check; the approval records the proposer, the approver and the decision time.
* Act as Business (platform support) is refused for every write (`act_as_financial_write`).
* Audit: business activity entries (`bank.allocated`, `bank.allocation_corrected`, `bank.allocation_reversed`) and the approval trail; every outbox row keeps its actor and correlation id.
* The state of lines and allocations is the fold of the business's own outbox rows (statement imports and allocation events, dead letters excluded); `payment.reversed` joined the clearable types.

## Apple-facing operations

Paths under `/sedra/app/businesses/{tenant}/finance/` (also `/foulad/app/...`); capability and MCP tool names in brackets. Money is always an exact decimal string.

| Operation | Capability | Who |
| --- | --- | --- |
| `GET bank-statement-lines?bank_account_code&state=open\|partial\|allocated&limit&cursor` | `finance.bank.statement_lines` | manager, owner |
| `GET bank-allocations?line_id&state=active\|reversed\|all&limit&cursor` | `finance.bank.allocations` | manager, owner |
| `POST bank-allocations` `{ line_id, items, date?, note? }` -> `{ allocation_id, event_id }` | `finance.bank.allocate` | `banking.reconcile` |
| `POST bank-allocations/{allocation_id}/correct` `{ items, reason, date?, note?, version? }` -> `{ allocation_id, event_id, version }` | `finance.bank.allocation.correct` | `banking.reconcile` |
| `POST bank-allocations/{allocation_id}/reverse` `{ reason, date?, version? }` -> `{ allocation_id, event_id }` | `finance.bank.allocation.reverse` | owner |

Writes take an `Idempotency-Key` header; for an assistant they answer with the pending approval. Lines carry `line_id`, `bank_account_code`, `statement_event_id`, `index`, `date`, `description`, `reference`, `direction`, `amount`, `currency`, `allocated`, `remaining`, `state`, `allocation_ids`; without an active ledger reads return `available: false, reason: "erp_not_active"`. Allocation history entries carry `version`, `event_id`, `kind`, `at`, `by`, `reason`, `erp_state` (pending, applied, failed) and `code`. Descriptions, references, notes and reasons are untrusted content.

## Tests

`src/lib/foulad/__tests__/bank-allocation.unit.spec.ts`, `erp-client.unit.spec.ts` (machine code kept), `integration-tests/http/bank-allocation.spec.ts` (real PostgreSQL, ERP double).
