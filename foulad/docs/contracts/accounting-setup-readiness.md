# Accounting setup readiness, financial year, books start and opening balances

Additive to [accounting-setup.md](accounting-setup.md). Owner direction: the approved accounting model needs a setup the merchant can see and finish. Ownership: [accounting-ownership.md](accounting-ownership.md). Beta. Nothing here changes an activation gate: real merchant accounting stays off (`SEDRA_ERP_REAL_MERCHANT_ACTIVATION`), ledgers are still created lazily by the first financial fact, and no new ERP event type exists.

## 1. Readiness (read, always on)

`GET /sedra/app/businesses/{tenant}/accounting/setup` (capability `accounting.setup_status`, unchanged fields) now also returns `readiness`. Decode-tolerant: ignore unknown keys.

| field | meaning |
| --- | --- |
| `books_start.requested` | date the merchant asked for (YYYY-MM-DD) or null |
| `books_start.effective` | date of the ledger's books start (business time zone) or null before a ledger exists |
| `books_start.source` | `ledger`, `requested` or `not_set` |
| `books_start.applied_to_ledger` | true when the ledger date equals the requested date |
| `financial_year.start` | MM-DD in force (the merchant's, or a test business's `erp_profile` override), or null |
| `financial_year.effective_start` | `start` or `01-01` when unset |
| `financial_year.source` | `business` or `default` |
| `financial_year.current_start`, `current_end` | the financial year containing today (business time zone) |
| `base_currency` | upper-case currency code, `BHD` supported |
| `timezone` | IANA zone or null |
| `vat.registered`, `vat.number_captured` | booleans; the number is never returned |
| `opening_balances` | `state` (`not_started`, `captured`, `sent`), `total`, `captured`, `held`, `sent`, `balanced` (null when none), `by_kind`, `held_reasons` |
| `erp_provisioning.state` | `none`, `requested`, `provisioning`, `ready`, `suspended` or `failed` (no step, id or host) |
| `settings_lock` | `locked` and `reason` (`postings_exist`, `ledger_provisioning_started` or null) |
| `writes_enabled` | whether setup writes are enabled on this deployment |
| `blocking_reasons` | list of `{code, label: {en, ar}}` from the closed list below; empty means `complete: true` |

`books_start_not_set` and `financial_year_not_set` are listed only while the merchant can clear them: setup writes are enabled and the values are not locked.

Blockers (closed list; a new code is an additive change and updates this table, a spec pins both):

| code | kind | English | Arabic | when |
| --- | --- | --- | --- | --- |
| `ledger_not_eligible` | blocker | Accounting is not available for this business | المحاسبة غير متاحة لهذه المنشأة | setup state not_eligible |
| `profile_incomplete` | blocker | Business details for the books are incomplete | بيانات المنشأة اللازمة للدفاتر غير مكتملة | setup missing lists a non-VAT detail |
| `vat_number_missing` | blocker | VAT registration is on but the VAT account number is missing or invalid | التسجيل في ضريبة القيمة المضافة مفعّل لكن رقم الحساب الضريبي غير موجود أو غير صالح | registered and not 15 digits |
| `base_currency_unsupported` | blocker | Accounting supports Bahraini dinars only | المحاسبة تدعم الدينار البحريني فقط | currency is not BHD |
| `timezone_missing` | blocker | The business time zone is not set | المنطقة الزمنية للمنشأة غير محددة | no time zone |
| `books_start_not_set` | blocker | The date the books start is not set | تاريخ بدء الدفاتر غير محدد | no requested date and no ledger |
| `financial_year_not_set` | blocker | The financial year start is not set | بداية السنة المالية غير محددة | no stored start (the ledger would use 01-01) |
| `ledger_failed` | blocker | Setting up the ledger did not finish | لم يكتمل إعداد دفتر الأستاذ | setup state failed |
| `ledger_suspended` | blocker | The ledger is paused | دفتر الأستاذ متوقف مؤقتًا | setup state suspended |
| `opening_balances_unbalanced` | blocker | The captured opening balances do not balance | الأرصدة الافتتاحية المسجلة غير متوازنة | stored debits differ from credits |

## 2. Financial year and books start (write, off by default)

`POST .../accounting/setup/settings` `{ fiscal_year_start?: "MM-DD", books_start_date?: "YYYY-MM-DD" }`, capability `accounting.setup_configure` (write, human approval, permission `banking.manage`, Idempotency-Key required, dry run supported). Off unless `SEDRA_ACCOUNTING_SETUP_WRITES` is on: 409 `accounting_setup_writes_disabled`.

- `fiscal_year_start` is a real day that exists every year (02-29 refused). It is read when the ledger profile is built, so it reaches the ledger with the first profile.
- `books_start_date` is a past or current business date. It is applied to the ledger row only while that row is waiting (`requested`, provisioning not started, no accounting fact) and only when it is not earlier than the row's current start (an earlier start would make the catch-up sweep invoice history). Otherwise it stays a request (`books_start.applied_to_ledger: false`). Before a ledger exists it is NOT applied when the first financial fact later creates the ledger row: that row takes the fact's own time, and this feature never triggers it. Follow-up (needs a decision in the lazy provisioning path): let `ensureErpBusiness` prefer the requested date.
- Lock: once any accounting outbox row of the business exists, whatever its status (a `pre_ledger` skipped row counts: it was classified against the current books start), or the ledger is no longer waiting (provisioning started, or its state is not `requested`), a change is 409 `accounting_setup_locked` with `details.lock_reason`. Repeating the stored value is accepted. Validation reasons: `invalid_financial_year_start`, `invalid_books_start_date`, `books_start_in_future`, `nothing_to_change`.

## 3. Opening balances (write off by default, read always)

`GET .../accounting/setup/opening-balances` (`accounting.opening_balances.list`): `{ summary, lines, beta }`.
`POST` the same path (`accounting.opening_balances.capture`, write, human approval, `banking.manage`, Idempotency-Key, dry run): `{ as_of, lines: [{ kind, reference, amount, side?, order_id? }], send_receivables? }`.

- Kinds: debit side `receivable`, `bank`, `cash`, `inventory`, `fixed_asset`, `supplier_advance`; credit side `payable`, `customer_advance`; `opening_equity` states its own `side`.
- Amounts are exact decimal strings with 3 decimals (`125.500`), positive. No numbers, no floats.
- A set must balance (debits equal credits); a set is written whole or not at all. Unbalanced: 422 `opening_balances_unbalanced` with `details.debits`, `credits`, `difference` and `suggested_equity` `{side, amount}`.
- Line id `ob_` + hash of tenant, kind, reference (trimmed, case-folded) and `as_of`; never the amount. Repeating a set: lines come back `exists`, nothing is written. Same key with another amount, side or order reference: 409 `opening_balance_conflict`, nothing of the set is written.
- ERP: the deployed contract has `opening.receivable` only, and it is per order. A receivable with `order_id` is `captured` and, with `send_receivables` (or the migration script), is sent through the existing order import (`importOpeningReceivables`): one emitter, event id `ord_<order>:opening`, content from the order itself (customer, date, total less paid before the books). The order must be one of the business's pre-ledger orders, the ledger active with started books, and the computed amount must equal the captured amount (else `amount_differs_from_order`, nothing sent). A line becomes `sent` only when the event was enqueued or already exists. Every other line is `held`: `erp_event_not_available` (kind has no ERP event) or `erp_requires_order_reference` (receivable without order). Held lines are Core records only; no ERP event is invented. Asks for ERP: events for opening bank, cash, payables, stock, fixed assets and advances, and a receivable event without an order.
- Table `foulad_erp_opening_balance` (migration `Migration20261211141647`), unique per tenant and line id.

Reasons (closed list):

| code | kind | meaning |
| --- | --- | --- |
| `opening_balances_unbalanced` | opening reason | 422: debits differ from credits; details carry debits, credits, difference and suggested_equity |
| `opening_balance_conflict` | opening reason | 409: same kind, reference and date with another amount, side or order reference |
| `duplicate_line` | opening reason | two lines of one set share kind and reference |
| `invalid_amount` | opening reason | not a positive decimal string with exactly 3 decimals |
| `invalid_as_of` | opening reason | not a real date, or in the future |
| `equity_side_required` | opening reason | opening_equity without side |
| `side_not_allowed` | opening reason | side given that contradicts the kind |
| `order_id_only_for_receivable` | opening reason | order_id on another kind |
| `accounting_setup_writes_disabled` | opening reason | 409: the platform has not enabled setup writes |
| `erp_event_not_available` | opening reason | held: the deployed ERP contract has no event for this kind |
| `erp_requires_order_reference` | opening reason | held: opening.receivable is per order and needs an order_id |
| `order_not_pre_ledger` | opening reason | send skipped: the order is not one of this business's pre-ledger orders |
| `amount_differs_from_order` | opening reason | send skipped: the amount the order import computes differs from the captured amount; the line stays captured |
| `erp_not_active` | opening reason | send blocked: no active ledger |
| `books_not_started` | opening reason | send blocked: books not started |

## 4. Migration workflow (script only)

`src/scripts/accounting-setup-migrate.ts`, one business per run, never scheduled, no route or job. Plan file keys: `fiscal_year_start`, `books_start_date`, `opening` (as above), `send_receivables`. Dry run by default: prints counts (`settings_changed`, `lines_created`, `lines_existing`, `lines_held`, `receivables_sent`) and a `plan_digest`. Apply needs `SETUP_CONFIRM=<plan_digest>` and `SEDRA_ACCOUNTING_SETUP_WRITES=1`; a changed plan has another digest (409 `confirm_mismatch`). Idempotent: a rerun reports existing lines and writes nothing. A real merchant is refused (409 `activation_gate_closed`), even for a dry run, while `SEDRA_ERP_REAL_MERCHANT_ACTIVATION` is off; the gate is read, never changed.

## 5. Apple

Decode `readiness` optionally and render `blocking_reasons` by `code` with the supplied labels (unknown codes: show the label). Setup writes are proposals a person approves; show 409 `accounting_setup_writes_disabled` as "not available yet". Show held opening balances as "recorded, not yet in the ledger".
