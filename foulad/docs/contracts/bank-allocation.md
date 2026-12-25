# Bank statement allocation (Core side)

Status: implemented on Core, **default OFF** behind `SEDRA_ERP_BANK_ALLOCATION` (fail closed; registered in `production-registry.ts` and its data file). Nothing is sent while the flag or the ERP flags are off. Contract: sedra-internal-contracts issue 39, FINAL v1 (comment 7927032482), confirmed as the one canonical wire by the Cloud Guardian decision of 2026-12-22 (comment 7958247747), with the amount rule below. ERP is the system of record; Core keeps no new table. Additive only: `bank.cleared` and `bank.statement_imported` keep their wire.

## What it does

A statement line (from `finance.bank_statements.import`) is matched to one or more bank items listed by `finance.bank.clearable` (customer payments, deposits, `payment.reversed` journals, refunds, payouts, chargebacks, expenses, supplier payments). Direction must agree: a deposit line takes receipts, deposits and payouts; a withdrawal line takes payments out (refunds, chargebacks, expenses, supplier payments and `payment.reversed` journals).

### Amount rule (ERPNext native, binding)

Taken item by item in the order sent, each item amount equals EXACTLY the lesser of what is left of the statement line and what is left of the item (the line's remaining falls after each item; a correction counts its own superseded rows as free). The difference stays unallocated; nothing is posted to cover it. There are no free sub-lesser partials until ERP proves them on the bench.

Core refuses anything else BEFORE it enqueues anything, in ERP's own order:

| Amount | Refusal (422 `details.reason`) |
| --- | --- |
| above what is left of the item | `item_over_allocated` (`details.item_remaining`) |
| above what is left of the line | `line_over_allocated` (`details.remaining`) |
| below the lesser of the two | `amount_not_expressible` (`details.expected`, `details.line_remaining`, `details.item_remaining`, `details.items`) |

`finance.bank.statement_lines` carries `remaining` per line and `finance.bank.clearable` carries `allocated` and `remaining` per item, so a client derives the amount instead of typing it. ERP asserts the same rule (`bank_alloc_amount_mismatch` is a backstop; Core's refusal comes first). A voucher already on the line under another allocation is `duplicate_allocation` (correct that allocation instead).

## Identifiers

| Id | Format |
| --- | --- |
| Statement line | `<event_id of the bank.statement_imported event>#<0-based index>` (at most 96 characters) |
| Allocation | `alc_` + 24 lowercase hex, assigned by Core from (business, actor, idempotency key), stable across the chain |
| Events | `alloc_<allocation_id>:v1`, `alloc_<allocation_id>:v<n>` (n >= 2), `alloc_<allocation_id>:reversed` (at most 90 characters) |

## Events (immutable payloads, unknown fields rejected)

Common: `allocation_id`, `bank_account_code`, `statement_line_id`, `date` (business-local day recorded; it becomes the items' clearance date), `items` (1 to 50 of `{ event_id, amount }`, amount an exact decimal string, BHD 3 digits, greater than zero), `note?` (at most 140, sanitized), `authorized_by_role` (`manager` or `owner`).

* `bank.allocated`: common fields.
* `bank.allocation_corrected`: common fields plus `version` (n), `supersedes` (event id of version n-1) and `reason`. ONE atomic event: it replaces the whole allocation (unreconcile and reconcile in one ERP transaction, all or nothing). Core never sends a reversal followed by a new allocation for a correction.
* `bank.allocation_reversed`: `allocation_id`, `reverses` (event id of the current version), `reason`, `date`, `authorized_by_role`. Undoes an allocation completely; reversing twice returns the existing reversal (`duplicate: true`).

### Waiting for ERP (`depends_on`)

A new event waits for every row ERP has not applied yet that it depends on: the statement import, each item, the previous version of its own chain, and EVERY pending allocation, correction or reversal of any allocation that touches the same line or any of the same items. Capacity freed by a pending correction or reversal is therefore only reused behind it, never before ERP applied the release. Rows ERP already applied are left out (they are satisfied); the list is deduplicated and at most 50 long (`409 allocation_pending_dependencies` above that: retry once earlier events are applied). A stale write is `allocation_not_latest`.

## Failed and held allocations are visible, never silently reused

The fold behind both reads includes dead-lettered (`failed_permanent`) and held (`held`, `skipped`) rows, grouped by allocation id (the row's `source_id` when a hold stripped the payload) with the version taken from the event id.

* Every allocation and every history entry carries `erp_state` (`pending`, `applied`, `failed`, `held`) and `code` (ERP's machine code for a failed row; `period_closed` for a held closed-period row). The allocation also carries `state` (`active`, `reversed`, `failed`, `held`) and `attention` (`failed`, `held` or null: the newest event of its chain needs support). Each statement line carries `needs_attention`, the count of such allocations.
* A failed v1 holds no capacity (ERP applied nothing) but stays listed, and a later correction of it is `409 allocation_version_failed`. A failed later version or reversal keeps its event id: a correction or reversal is `409 allocation_version_failed` / `allocation_reversal_failed` (support retries it with `accounting.retry_failed`). Replaying the same key of a failed request answers `409 allocation_failed` with `details.code`.
* A held event (closed period) keeps its capacity: a correction or reversal of that allocation and a new allocation on its line are `409 allocation_held` (`details.allocation_id`, `details.events`), never a silent reuse of the event id and never a dropped retry. A held reversal leaves the allocation in force.
* An allocation event dated inside a filed VAT period is refused up front with `422 period_closed` (`details.period_start`, `details.period_end`) and no row is stored. ERP decides the other dates (line, vouchers, clearance dates) and answers `period_closed` itself; Core shows that code on the failed row.

## Mutual exclusion with `bank.cleared`

Allocation and the legacy `bank.cleared` take ONE per-business advisory lock (`sedra:bank-items:<tenant>`), so they cannot both take an item. Allocating an item a live `bank.cleared` lists is `409 already_cleared`; clearing an item a live allocation holds is `409 already_allocated` (preview and write). The clearable read shows `allocated`, `remaining` and, for an allocated item, `clearable: false` with `reason: "allocated"`.

## Default-OFF flag

`SEDRA_ERP_BANK_ALLOCATION` (only `1`, `true`, `on` or `yes` turns it on). Unset, it refuses the three writes, their previews and the emit with `409 bank_allocation_disabled`, and both reads answer `available: false, reason: "bank_allocation_disabled"`. It sits on top of the ERP gates (`erp_sync`, an active binding); it does not replace them. ERP has its own per-company switch (`sedra_bank_allocation`, set server side, default off); both must be on and the recorded-exchange test must have passed before anyone enables it (Guardian enable gate).

## Machine codes

422 with `details.reason`: `unknown_line`, `unknown_item`, `line_over_allocated`, `item_over_allocated`, `amount_not_expressible`, `direction_mismatch`, `allocation_not_latest`, `allocation_reversed`, `duplicate_allocation`, `period_closed`, `invalid_amount`, `too_many_decimals`, `erp_contract_violation`. 409: `erp_not_active`, `bank_allocation_disabled`, `already_cleared`, `already_allocated`, `item_failed` (a dead-lettered item), `allocation_held`, `allocation_failed`, `allocation_version_failed`, `allocation_reversal_failed`, `allocation_pending_dependencies`. 404 `not_found` for an unknown allocation. Core mirrors every rule it can check from its own records under the per-business lock around the check and the enqueue, so concurrent requests cannot over-allocate. ERP also answers `wrong_account`, `period_closed`, `event_id_reused`, `bank_allocation_disabled`, `bank_alloc_amount_mismatch` and `bank_alloc_refused`; Core stores the `code` of ERP's answer on the outbox row for every non-200 answer that carries one and shows it as `code`.

## Permission, approvals, audit

* Permission `banking.reconcile` (separate from `banking.manage` and finance reads): allocate and correct default manager; reverse is owner level; owners hold all.
* All three writes are `humanApproval`: an AI assistant or integration only PROPOSES (an approval request; nothing is enqueued, no ERP call, the proposal is validated like a direct call). The approved action runs as the approving person after the permission check; the approval records the proposer, the approver and the decision time.
* A proposal binds what it was shown: a correction or reversal proposal must name the `version` it saw, and every proposal must fix its `date` (YYYY-MM-DD, not in the future). Without them the proposal is refused (`400 invalid_input`, field `version` or `date`), so approval never defaults to the day somebody approves. If the allocation moved on before approval the approved action is refused with `allocation_not_latest`. For a direct call by a person both stay optional (Apple's v1 shapes).
* Act as Business (platform support) is refused for every write (`act_as_financial_write`).
* Audit: business activity entries (`bank.allocated`, `bank.allocation_corrected`, `bank.allocation_reversed`) and the approval trail; every outbox row keeps its actor and correlation id.
* The state of lines and allocations is the fold of the business's own outbox rows; `payment.reversed` joined the clearable types.

## Apple-facing operations

Paths under `/sedra/app/businesses/{tenant}/finance/` (also `/foulad/app/...`); capability and MCP tool names in brackets. Money is always an exact decimal string.

| Operation | Capability | Who |
| --- | --- | --- |
| `GET bank-statement-lines?bank_account_code&state=open\|partial\|allocated&limit&cursor` | `finance.bank.statement_lines` | manager, owner |
| `GET bank-allocations?line_id&state=active\|reversed\|failed\|held\|all&limit&cursor` | `finance.bank.allocations` | manager, owner |
| `GET bank-clearances/clearable` (items now carry `allocated` and `remaining`) | `finance.bank.clearable` | manager, owner |
| `POST bank-allocations` `{ line_id, items, date?, note? }` -> `{ allocation_id, event_id }` | `finance.bank.allocate` | `banking.reconcile` |
| `POST bank-allocations/{allocation_id}/correct` `{ items, reason, date?, note?, version? }` -> `{ allocation_id, event_id, version }` | `finance.bank.allocation.correct` | `banking.reconcile` |
| `POST bank-allocations/{allocation_id}/reverse` `{ reason, date?, version? }` -> `{ allocation_id, event_id }` | `finance.bank.allocation.reverse` | owner |

Writes take an `Idempotency-Key` header; for an assistant they answer with the pending approval. Lines carry `line_id`, `bank_account_code`, `statement_event_id`, `index`, `date`, `description`, `reference`, `direction`, `amount`, `currency`, `allocated`, `remaining`, `state`, `allocation_ids`, `needs_attention`. Allocations carry `allocation_id`, `line_id`, `version`, `state`, `erp_state`, `code`, `attention`, `items`, `date`, `note`, `created_by`, `created_at` and `history` entries `version`, `event_id`, `kind`, `at`, `by`, `reason`, `erp_state` and `code`. While the flag is off, or without an active ledger, the reads return `available: false` with `reason` (`bank_allocation_disabled` or `erp_not_active`). Descriptions, references, notes and reasons are untrusted content.

## Recorded exchange for the ERP bridge (Guardian enable gate)

`src/lib/foulad/__tests__/erp-bank-allocation-conformance.unit.spec.ts` runs Core's real builders and the real amount rule and writes `src/lib/foulad/erp/__tests__/fixtures/erp-exchange-bank-allocation.jsonl` (JSON Lines in the format of sedra-erp `docs/core-contracts/core-exchange-bridge.md`: a header with `synthetic: true`, then rows with exactly `event_id`, `type`, `depends_on`, `envelope`, `payload`) and its `.expect.json`. The file carries the whole chain (bank account, statement, customer, products, invoices, payments) so the ERP apply test needs no external rows: allocate, partial (line smaller than the voucher), spread over two vouchers, reverse, atomic correct, and a re-allocation behind a reversal. The refused amounts (`amount_not_expressible`, `item_over_allocated`, `line_over_allocated`) never reach the outbox, so they are recorded in the `.expect.json` as `core_refused` with the expected code and amount, not as rows. Provenance, stated plainly: rows come from Core's builder functions and `judgeAmounts`, not from a dump of a real outbox. Path convention: `exchange/` is not used; the file lives next to the line-tax one under `src/lib/foulad/erp/__tests__/fixtures/` and is regenerated on purpose with `SEDRA_WRITE_FIXTURES=1`. Core consumes the ERP result file with `classifyResponse` and the read models in the same spec (`feedResults`).

## Tests

`src/lib/foulad/__tests__/bank-allocation.unit.spec.ts` (builders, fold), `bank-allocation-rules.unit.spec.ts` (amount rule compared with a port of ERP's `judge_allocation` on 5000 random allocations, the flag, N1, failed and held rows), `erp-bank-allocation-conformance.unit.spec.ts` (exchange file), `erp-purchasing.unit.spec.ts` and `erp-client.unit.spec.ts` (machine code kept), `integration-tests/http/bank-allocation.spec.ts` (real PostgreSQL, ERP double).
