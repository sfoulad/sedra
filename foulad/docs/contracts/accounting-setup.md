# Accounting setup status (merchant-facing)

Owner direction (2026-12-05, amended 2026-12-06): eligible businesses get accounting lazily, on their first financial fact,
and the merchant can always see where it stands. Real merchant activation waits for the owner's approval. Ownership: [accounting-ownership.md](accounting-ownership.md). Transport and
provisioning: [erp-gateway.md](erp-gateway.md). Sync health: [accounting-sync.md](accounting-sync.md).
Additive change: new capability, new route, new optional response fields, new outbox status.

## Who gets a ledger, and when

Eligible: `features.erp_accounting` in the plan, as published by the commercial catalogue (the business's resolved
entitlements; no package name is hardcoded anywhere in the decision) (an existing ledger keeps flowing even if the plan later loses it),
a Bahrain business trading in BHD (registration country `bh`, or timezone Asia/Bahrain), a live merchant (not a test
or demo business). Test businesses behave as before (`settings.test_business`, opt-in by `settings.erp_profile.auto_provision`).

Lazy provisioning (owner decision 2026-12-06; supersedes the automatic triggers of 2026-12-05): a ledger is created only by
the business's **first financial fact** (an invoiced order, a captured payment or a deposit), through the idempotent
`ensureErpBusiness`, when the business is eligible. Registration, business creation, login, a plan change, a profile, VAT
or branch address save and the background sweep never create a ledger. When the merchant saves a missing detail of a
queued ledger, the next provisioning pass checks it at once instead of waiting for the 15-minute re-check.

Entitlement on every start (sedra-erp shared-database contract, sedra-erp PR 42). Each `POST /v1/provision` carries
`entitlement: { basis, reference }` next to the profile. Ids only: no names, amounts or customer data. `erp/entitlement.ts`
takes the first of these that applies:

| basis | when | reference |
| --- | --- | --- |
| `paid_plan` | the billing account is `active`, `trialing` or `past_due` on a plan with a price above zero | the billing account id |
| `opt_in` | `settings.erp_profile.auto_provision` is true (QA opt-in included) | `settings.erp_profile.auto_provision:<tenant id>` |
| `first_activity` | the business's first ERP outbox fact | that fact's source id (e.g. the order id) |

How Core handles each case:
- **Nothing applies:** nothing is sent. The row stays `requested`, records `last_error_reason: "entitlement_missing"` and
  is checked again after 15 minutes (counted as `waiting_profile`).
- **ERP answers 422 `entitlement_required`:** Core records the permanent failure `entitlement_required` and does not
  retry.
- **ERP answers 404 `not_provisioned`, or `not provisioned`:** Core treats either spelling as "never started".
- **An older ERP release answers 422 `invalid` / "unknown fields":** that release does not know the field yet. Core
  sends the same start once more without it, so Core works with ERP before and after the shared-database release. No
  setting is needed.

Real merchant activation gate: server env `SEDRA_ERP_REAL_MERCHANT_ACTIVATION` (default **off**). Until the owner approves
the ERP architecture and this is set, no ledger of a real merchant is requested or started; test businesses and existing
ledgers are not affected. Clients see the same states and reasons as with the emergency switch below.

Emergency switch: server env `SEDRA_DISABLE_ERP_AUTO_PROVISION` (always wins over the activation gate). When set, no new
ledger of a real merchant is requested AND no queued request is started at ERP (no `POST /v1/provision`, including the
restart of one ERP forgot). It is independent of existing accounting: a provisioning already in progress is still polled,
and every ledger keeps receiving events, reports and reconciliation. A queued business reports `state: "setting_up"`,
`reason: "paused"`; a business with no ledger reports `not_eligible`, `reason: "paused"`. Test businesses are not affected.
The job heartbeat counts `paused`.

Limits (owner decision 2026-12-05; server env, a positive integer, anything else keeps the default):

| Env | Default | Meaning |
| --- | --- | --- |
| `SEDRA_ERP_BACKFILL_PER_PASS` | 3 | ledger requests per pass of the explicit backfill operation (not scheduled since 2026-12-06) |
| `SEDRA_ERP_STARTS_PER_HOUR` | 20 | starts at ERP in any hour |
| `SEDRA_ERP_STARTS_PER_PASS` | 1 | starts per provisioning pass (every minute) |
| `SEDRA_ERP_MAX_CONCURRENT` | 3 | provisionings in flight |
| `SEDRA_ERP_MAX_LEDGERS` | 25 | ledgers ever started (kept below the provisioner's `MAX_BUSINESSES` and the ERP volume) |

Every count is read from the database on each pass (starts in the last hour, in flight, ever started, an open capacity
pause recorded on a row), so the limits hold across restarts; one pass runs at a time across all workers (Postgres
advisory lock). A business held by a limit stays `requested` (merchant: "setting up", never failed); a ledger already
started is always resumed.

Capacity answers are machine-readable: ERP's provisioner answers a full database with 409
`{ "code": "capacity_exhausted" }` (Core: capacity, `business_limit_reached`) and its hourly limit with 429 (Core:
capacity, `rate_limited`). Core pauses new starts (30 and 10 minutes), the businesses stay queued and the platform sees
`provision:business_limit_reached` or `provision:rate_limited`. Matching the error wording remains only as a fallback
until ERP confirms the codes are relayed unchanged by the gateway (request sent to Sedra-ERP). Rows are never deleted or
rewritten.

## Books start (financial integrity)

`books_start_at` is written once, with the ledger row, and never moves. A ledger requested other than by a financial fact
(the explicit backfill operation) starts then. A ledger requested by a financial fact starts at that fact's order (or, for a booking
deposit, its capture) when that was within the last hour, else at the request: so whichever fact of an order arrives first
(invoice, payment, deposit, refund), and also when several arrive at once, the order is inside the books, and every fact
of one order is compared with the same stored boundary (all inside, or all before). Nothing older is replayed.

Facts of an order placed before the books started:

| Fact | Dated | Treatment |
| --- | --- | --- |
| invoice, credit note (cancel, return) | any | `skipped`, `pre_ledger` (the document belongs to the earlier period) |
| payment captured, refund, chargeback | before books start | `skipped`, `pre_ledger` |
| payment captured | on or after books start | posted as `deposit.received` without an order: an unallocated customer receipt (event `pay_<payment>:advance:<capture>`). Bank or clearing and the customer's advance are right at once; it is allocated to the order's receivable when its opening balance is imported |
| refund, chargeback | on or after books start | `skipped`, `reconciliation_required`, with Core's own figures in the row (`meta.movement`: amount, currency, date, direction). ERP has no document to post it against yet; it is counted as `outbox.reconciliation_required` in `accounting.sync_status` and `reconciliation_required` in the setup status, and each one is listed, with its total, as `unposted_reconciling_items` in the `bank_reconciliation` report, so bank reconciliation shows money that moved and is not yet in the ledger. ERP support for posting it (against the customer advance or an opening-balance clearing account) is requested from Sedra-ERP |

Every skipped row is audited as a success (`accounting.erp_delivery`, `result_summary.skipped` = the reason), is not a
dead letter, never blocks the queue and is never deleted: it is the auditable record of transactions excluded from the
ledger. Counted as `outbox.skipped_pre_ledger` (all) in `accounting.sync_status`.

Opening balances and historical migration (prepared, not implemented): the skipped rows (event id, type, source id,
reason, movement figures) are the input a later opening-balance import uses to post the receivables of earlier orders
and allocate the advances and `reconciliation_required` movements against them. No such import runs today.

## Downgrade, cancellation and retained records

A downgrade or cancellation never deletes a ledger, an outbox row or an issued document. The existing ledger keeps
receiving every financial event (refunds of earlier sales, chargebacks), so the books stay complete. Commercial
entitlements are enforced separately: capability writes whose plan feature the business no longer has are refused
(`not_in_plan`); capability reads are never plan-gated, so the merchant keeps access to the records they are entitled
to retain (reports, invoices, setup and sync status).

## Migration and rollback

`Migration20261205223429` adds four nullable columns to `foulad_erp_business` and the outbox status `skipped`. It is
forward-only in production: never run its `down()`, which would drop `books_start_at` and could not restore the old status
check while skipped rows exist. To roll back the code, redeploy the previous image and leave the schema: the previous
code ignores the new columns and leaves `skipped` rows untouched (it neither reads nor deletes them), so the record of
excluded transactions is preserved. A fix is rolled forward.

## GET /sedra/app/businesses/{tenant}/accounting/setup

(also `/foulad/app/...`; capability `accounting.setup_status`, scope `reports:read`, manager or owner, MCP tool `accounting_setup_status`)

```json
{
  "state": "not_eligible | waiting_for_details | setting_up | ready | failed | suspended",
  "eligible": true,
  "ready": false,
  "reason": "not_in_plan | not_bahrain | paused | not_available | null",
  "title": { "en": "...", "ar": "..." },
  "message": { "en": "...", "ar": "..." },
  "missing": [
    { "field": "legal_name | cr_number | business_address | branch_location | vat_number",
      "label": { "en": "...", "ar": "..." }, "hint": { "en": "...", "ar": "..." },
      "fix": { "capability": "business.profile.update | locations.address.set | null", "app_route": "profile | vat | null", "input": { }, "people_only": true } }
  ],
  "progress": 40,
  "requested_at": "ISO | null", "ready_at": "ISO | null", "books_start_at": "ISO | null",
  "books_note": { "en": "...", "ar": "..." },
  "skipped_pre_ledger": 0,
  "reconciliation_required": 0,
  "retry": { "capability": "accounting.retry_failed", "needs_approval": true }
}
```

- While no ledger exists yet (lazy provisioning), `setting_up` and `waiting_for_details` keep their state values, but the
  title and message say accounting is set up with the first sale or payment; `accounting.sync_status` reads
  `provisioning.state: "none"` at the same time.
- `missing` is filled only for `waiting_for_details`; `progress` (0 to 100) only while `setting_up`; `retry` only for `failed`.
- Six states. `reason` is set for `not_eligible`, and is `paused` for a `setting_up` business whose start is held by the
  emergency switch. No ERP identifiers, hosts, secrets or internal field codes are returned.
- Accounting reads without a ledger keep their `erp_not_active` empty state and now carry an additive `setup`
  object (same shape) saying why.

## Notification (inbox)

One inbox item for the business's owners and managers when setup needs the merchant, never otherwise.

- Kind: `accounting_setup`, specialist `finance` (Living Office finance specialist), severity `warning`
  (waiting_for_details) or `critical` (failed), requires action.
- Payload `data`: `{ type: "accounting_setup", tenant_id, state: "waiting_for_details" | "failed", notice_ref, specialist: "finance", missing: [field...], localized: { title, message } }`.
- Action ref: `accounting_setup:{tenant_id}:{notice_ref}`; target kind `accounting_setup` (opens the setup screen).
- Idempotent: the sent state is stored on the ledger row and claimed with a conditional update, so there is one item
  per state transition, not per provisioning pass. When the state moves on (to setting_up, ready, not_eligible, or a
  different notice state) the previous item is resolved. Nothing is sent while setting_up, ready or not_eligible.

## HQ control (platform admins, additive)

For Sedra HQ. All routes are Platform Admin only (never merchant or AI), under `/sedra/app/admin/accounting` (also `/foulad/app/...`).

- `GET /admin/accounting?state=&limit=&cursor=`: `platform` (`sync_enabled`, `real_merchant_activation`, `provisioning_paused`), `counts` by state
  (`waiting`, `setting_up`, `ready`, `failed`, `suspended`) and `businesses[]` (`tenant_id`, `handle`, `name`, `state`, `state_changed_at`,
  `requested_at`, `attempts`, `next_attempt_at`, `last_error_reason` (a code), `step`), newest change first; `next_cursor` when more.
- `POST /admin/accounting/pause { paused, reason }`: pauses or resumes the START of new ledgers for real merchants platform-wide
  (policy key `accounting_provisioning_paused`, with history). Ledgers already running, the outbox, reports and reconciliation are
  not touched; a queued request waits and the merchant sees `reason: paused`. The environment gates
  (`SEDRA_ERP_REAL_MERCHANT_ACTIVATION`, `SEDRA_DISABLE_ERP_AUTO_PROVISION`) still apply on top.
- `POST /admin/accounting/{tenant}/suspend { reason }`: that business's setup state becomes `suspended` (from waiting, setting up,
  ready or failed). Nothing is deleted. `POST /admin/accounting/{tenant}/resume { reason }`: a ledger that exists at ERP returns to
  `ready`, one that never started returns to the queue (`waiting`). Both are audited (sensitive); 409 `conflict` with
  `reason: invalid_transition` when the state does not allow it. Apps ask for Face ID and a reason.

## Banking, departments and VAT close (additive, Beta)

Four merchant writes over the ERP outbox, same shape as purchasing (`Idempotency-Key` required; 409 `erp_not_active`; 422 for input ERP would
refuse; AI assistants only propose, a person approves). Each returns the outbox row (`event_id`, `state`, `waits_for`); status through
`finance.purchases.status` (`GET finance/purchasing/status`, filter `type`).

| Route (`/sedra/app/businesses/{tenant}/finance/...`) | Capability | Permission | Body |
| --- | --- | --- | --- |
| `POST departments` | `finance.departments.upsert` | `departments.manage` (manager) | `{ code, name_en, parent_code? }` |
| `POST bank-accounts` | `finance.bank_accounts.upsert` | `banking.manage` | `{ code, account_name, bank_name, iban?, account_number?, is_default? }` |
| `POST bank-statements` | `finance.bank_statements.import` | `banking.manage` | `{ bank_account_code, lines: 1..500 of { date, description?, reference?, deposit \| withdrawal } }` |
| `POST vat/periods` | `finance.vat.close_period` | `vat.manage` | `{ period_start, period_end, return_reference }` |

Rules: codes are immutable (an existing code is a no-op in ERP); a `parent_code` and a statement's `bank_account_code` must be recorded for the
business first (404 `parent_not_found`, `bank_account_not_found`); a statement is not re-importable with the same lines (409 `duplicate_statement`);
a period overlapping a filed one is 409 `period_overlap`. Matching a statement line to a ledger entry stays with `finance.bank.clear`.
After a period is closed ERP refuses postings dated inside it: Core holds such facts instead of sending them (see the next section).

## Opening receivables and pre-books refunds (additive, Beta)

`POST /sedra/app/businesses/{tenant}/finance/opening-receivables { dry_run?, order_ids?, limit? }` (capability
`finance.opening_receivables.import`, permission `banking.manage`; assistants propose, a person approves; `Idempotency-Key` required) sends
`opening.receivable` for orders placed before the books started: amount = order total less what was paid (net of refunds) before `books_start_at`.
Settled, cancelled and non-BHD orders send nothing. One event per order (`ord_<order id>:opening`), at most 200 orders a call (`has_more`).
`dry_run: true` returns `{ would_send, total_amount, results[] }` and changes nothing. 409 `erp_not_active`, 409 `books_not_started`. Payments
after the books start already arrive as unallocated deposits; ERP allocates them against the receivable.

A refund or chargeback inside the books for an order placed before them is now sent (ERP posts it against Opening Balance Equity) instead of
being kept as `reconciliation_required`. Rows recorded as `reconciliation_required` earlier keep that state and stay listed in bank reconciliation.

## Facts dated inside a filed VAT period (additive, Beta)

Once a `vat.period_closed` event is recorded for a business, any later fact whose posting date falls inside that period
(an invoice, payment, refund, credit note, purchase or bank clearing) is no longer sent to ERP, where it would be refused.
Core keeps it as a held row: status `skipped`, reason `closed_period`, `meta.closed_period` = `{ period_start, period_end, date }`.
It is not a failure, is not dead-lettered and is never re-dated by Core: moving a fact into an open period or amending the
filed return is a decision for the business's accountant. `accounting.sync_status` reports the count as
`outbox.held_closed_period`; clients should show it next to the other reconciliation counts. Dateless events (customers,
products, departments, bank accounts, statements, period closes) are never held. Facts that depend on a held fact wait for it.
## Cost centers, fixed assets and budgets (additive, Beta)

Over ERP's existing `cost_center.upserted`, `asset.acquired` and `budget.set` events (ERP creates the Cost Center, the Asset with its straight-line
depreciation schedule, and the Budget). Same rules as the other write capabilities: `Idempotency-Key` required, 409 `erp_not_active`, 422
`erp_contract_violation` for input ERP would refuse, assistants propose and a person approves, `dry_run` previews.

| Route (`POST /sedra/app/businesses/{tenant}/finance/...`) | Capability | Permission (default role) | Body |
|---|---|---|---|
| `cost-centers` | `finance.cost_centers.upsert` | `departments.manage` (manager) | `{ code, name_en (max 100), parent_code? }` |
| `assets` | `finance.assets.acquire` | `assets.manage` (manager) | `{ date, name, category, cost, salvage_value?, useful_life_months, paid_from?, cost_center? }` |
| `budgets` | `finance.budgets.set` | `budgets.manage` (manager) | `{ category, year, amount, cost_center? }` |

Asset `category`: `equipment`, `furniture`, `vehicle`, `it`, `other`. `useful_life_months` 3 to 600; `salvage_value` below `cost`; `paid_from` `bank` or
`cash` (default `bank`). Budget `category`: `rent`, `utilities`, `salaries`, `marketing`, `supplies`, `bank_fees`, `other`; `year` 2000 to 2100. Money is a
decimal string or number with at most 3 decimals (BHD). A `cost_center` or `parent_code` must be recorded first (404 `cost_center_not_found`); codes are
immutable. An asset dated inside a filed VAT period is held (see the next section). Read-back of assets and budgets is through the existing ERP finance reports.

## Reconciliation movements (additive, read-only)

`finance.bank.reconciliation_movements` (app route `GET /sedra/app/businesses/{tenant}/finance/bank-reconciliation/movements?limit&before`, MCP tool `finance_bank_reconciliation_movements`, Beta) lists each movement kept as `reconciliation_required` (outbox rows with status `skipped` and that reason, from `meta.movement`, Core's own figures). It is a database read of the calling business only: it never calls the ERP, writes nothing, sends no event and adds no ERP field (the ERP has no Bank Transaction write grant).

- Access: scope `reports:read`, role manager or owner (same as `accounting.setup_status` and the `bank_reconciliation` report), release flag `erp_sync`, and the plan feature `banking` (`403 not_in_plan` when the plan sets it false).
- Input: `limit` (1 to 100, default 50) and `before` (the `event_id` of the last item of the previous page; an unknown or foreign value is `invalid_input` with reason `invalid_cursor`).
- Output: `{ status: "beta", source: "core", items, totals, outstanding, count, has_more, next_before }`. Item: `{ event_id, source_id, type, type_label{en,ar}, amount, currency, date, direction ("in" | "out"), direction_label{en,ar}, reconciliation_status ("outstanding"), reconciliation_status_label{en,ar} }`, newest first. `amount` is an exact decimal string (BHD 3 decimals, never rounded or a float; `null` when the stored value is not a decimal). `totals` and `outstanding.by_currency` are `[{ currency, count, in, out, net }]` over every movement of the business (not only the page), one entry per currency, never added across currencies; `outstanding.count` is the number of movements still not in the ledger and `outstanding.amount_unavailable` counts those without a usable amount.
- Today every listed movement is `outstanding`: a skipped row is never cleared. Since refunds and chargebacks after the books start are sent to the ledger, only rows recorded earlier remain. No ledger identifier, host, secret, actor or stored payload is returned.

## `overall`: one statement for setup and sync status (additive, display only)

`accounting.setup_status` and `accounting.sync_status` both carry `overall` (`erp/overall-status.ts`), built from the same setup status (its title and message are reused for the setup-driven states) and the sync status. Fields: `code`, `title`, `message`, `next_step` (English and Arabic; null when nothing is pending), `needs_action`, `syncing_to_ledger`. Codes: `platform_off`, `not_activated` (real-merchant activation flags OFF: no ledger, nothing sent, not a fault), `not_eligible`, `waiting_for_details`, `setting_up`, `paused`, `connection_not_configured` (the platform connection to the accounting system is not set up), `failed`, `suspended`, `needs_attention` (dead letters, blocked events, mismatches, refund records not posted yet: `outbox.reconciliation_required` or the additive `outbox.held_refund_credit_fault`, any held row of any reason: `outbox.held`, or rows skipped because the accounting period is closed: `outbox.held_closed_period`; the last two are never counted as waiting or as sent automatically, and are itemised in the optional `overall.attention_items` list of `{ reason: held | closed_period, count, message }`), `syncing`, `in_sync` (only when none of those exist, so a business with any held row is never in sync); `outbox.held` is additive on `accounting.sync_status`, `unknown` (the sync facts could not be read; the rest of the setup status is still returned). It reads state only; it changes no flag, default or provisioning behaviour. `sync_status.enabled: true` means only that the kill switch is not set; use `overall.syncing_to_ledger`.
