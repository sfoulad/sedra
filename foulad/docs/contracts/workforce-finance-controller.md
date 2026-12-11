# Zain (Finance): proactive financial controller, Round 3

Status: implemented in Core (branch `feat/zain-finance-intelligence`), additive. Sixteen skills for specialist `finance` (Zain). They use the shared notification and prepared-action contract (`workforce-prepared-actions.md`), so Apple adds no new endpoints: only new skill keys, new structured payloads (section 3 and 4), required action fields (section 2) and the labels in section 1.

Sources: `lib/foulad/workforce/skills/finance-*.ts`, `finance-kit.ts`, `finance-loaders.ts`, `finance-vat.ts`, `finance-forecast.ts`, `finance-ratios.ts`, `finance-recurring.ts`, `actions.ts`. Examples (real output on synthetic data): `zain-notification-examples.json`. Tests: `zain-skills.unit.spec.ts`, `zain-engines.unit.spec.ts`, `zain-examples.unit.spec.ts`, `living-workforce.spec.ts`.

## 0. Principles

- Lifecycle of every skill: Detect (read the ledger) -> Analyse (deterministic rules, thresholds are skill parameters) -> Recommend (`advice.recommend`) -> Prepare (`advice.prepared[]`) -> Preview (`prepared[].preview`, plus structured previews in sections 3 and 4) -> Approve (a person, in the app, Face ID where the capability needs it) -> Execute (`workforce.actions.run`, as that person) -> Follow up (the episode resolves when the condition clears; the action state `executed`, `declined` or `expired` is shown).
- Zain never runs money or ledger changes. A skill declares only read capabilities and `memory.assignments.save` (a task); `finance.vat.close_period`, `finance.purchases.pay`, `finance.bank.clear` and `finance.expenses.delete` appear only as prepared actions the person approves. Retained unchanged: financial permissions (`purchasing.manage`, `vat.manage`, `expenses.record`), approvals, commercial activation gates, plan gates.
- Silent without a ledger. A report that cannot be read is "not available" (a missing figure or a skipped skill), never zero, never an estimate.
- Division of work: Zain owns detailed financial analysis and controls. Khalid keeps management-level insight and the sync watch (`fin:books_out_of_sync`, `fin:reconciliation_required`, the retry approval); Zain's `finance.data_integrity` does not repeat it. Sara keeps customer conversations (`sales.receivables_followup`, quotation follow-up); Zain's credit risk prepares no customer message. Subject keys of Zain are prefixed `finance.`; they cannot collide with Khalid's or Sara's.

## 1. Fact labels

`supporting[].source` is `accounting` (a figure the ledger holds, or a ratio computed from ledger figures with its formula shown), `projection` (computed forward from stated assumptions) or `commerce_estimate`. The app must show projections visibly different from actual figures and must show the `assumptions` list with any forecast. Money in facts is a formatted string with the currency (three decimals for BHD).

## 2. Prepared actions: required fields

Some approvals cannot be pre-filled honestly. Such a field is listed in `editable` with `required: true`, starts EMPTY in `input`, and the run is refused (400 `invalid_input`, `details.reason` `edit_required`, `details.field`) until the person supplies it with `edits`. Editable entries gain `required`, `empty` and `format`.

| Capability | Field | Rules |
|---|---|---|
| `finance.vat.close_period` | `return_reference` | required, 3 to 64 characters after trimming; the first character is a letter or digit, the rest letters, digits, spaces and `. _ / -` only. A colon is not accepted (`format: reference`; the unit test pins the accepted and rejected characters). The NBR filing reference the person got when they filed. Never invented or pre-filled. |
| `finance.bank.clear` | `date` | required, YYYY-MM-DD, a real calendar date, not after today and not more than 5 years before today (business time, Bahrain UTC+3), so a typo such as 2016 for 2026 is refused with `edit_invalid` (`format: date_not_future`). The statement date. The `items` list cannot be edited. |

Bad values are refused with `edit_invalid` (or `edit_too_short`), and the attempt is not counted against the action. What the person typed is what the approval request shows.

## 3. VAT return preview (`finance.vat_return_readiness`)

Three separate processes, never merged: (1) PREPARE the return (this skill), (2) FILE it on the National Bureau for Revenue (NBR) portal (a person; Core has no filing integration: `filing_supported: false`, `not_a_filing: true`), (3) CLOSE the ledger period (`finance.vat.close_period`, a separate approval that records the person's filing reference and stops new postings dated in the period; it does not file or change the return). The skill's `steps[]` shows them as `prepare`, `file` (`manual`) and `close_period` (`blocked` until filed).

Episode `data.vat_return_preview`: `{ kind: "vat_return_preview", form: "Bahrain NBR VAT return", period {start,end}, status (not_available | needs_attention | ready | already_closed), currency, totals {output_vat, input_vat, net_payable, position payable|refundable|nil} | null, lines | null, missing[], discrepancies[], steps[], filing_supported: false, not_a_filing: true, disclaimer {en,ar} }`.

- `totals` come from the ledger VAT report. `lines` are ERP's own NBR line breakdown (report `vat_return`) passed through untouched when ERP provides it; Core never numbers or computes form boxes. Until then `missing[]` carries `nbr_line_breakdown` and the app shows the totals only, saying the line breakdown is not available yet.
- `missing[].code`: `vat_report`, `vat_number` (registered but no number), `nbr_line_breakdown`. `discrepancies[].code`: `net_mismatch`, `not_registered_with_output_vat`, `unsynced_pending`, `unsynced_failed`, `held_in_closed_period`, `reconciliation_required`, `unclassified_vat`, `lines_do_not_reconcile`. Each is `{ code, label{en,ar}, detail? }`.
- Period: the last complete calendar quarter. A business filing monthly reads the month in the app; the period cadence setting is not stored in Core yet.
- Prepared: a task "file on the NBR portal" and the approval `finance.vat.close_period` (empty required `return_reference`, preview states it does not file).

## 4. Cash forecast (`finance.cash_forecast`)

Episode `data.forecast`: `{ kind: "projection", as_of, actual { opening_cash }, scenarios[ { name expected|delayed_30, horizons[ {days 30|60|90, inflow, outflow, closing_cash} ], lowest_cash, lowest_on, first_negative_on|null } ], excluded { overdue_over_stale_days }, assumptions[{en,ar}], flows[<=200 {date, amount, kind, ref}] }` and `data.missing[]` (reports that could not be read: `cash_flow`, `receivables`, `payment_plans`, `payables`, `commitments`, `expenses`). Everything after `as_of` is a projection; `actual.opening_cash` is the ledger's cash and bank balance. Assumptions are always shipped and must be displayed with the forecast: customer invoices at their due date plus that customer's usual late days (only after two or more late payments); overdue within the stale limit (default 60 days) collected in 14 days, older overdue not counted; instalments at their due dates; supplier bills at their due date (overdue in 7 days); open purchase orders at their required-by date; recurring expenses repeating at their interval; unrecorded sales and costs excluded; the delayed scenario shifts every receipt 30 days. Credit notes are never counted as cash. Raised only when cash is projected to go below zero within 90 days.

## 5. The sixteen skills

All: specialist `finance`, classification `safe`, default `on` (Beta), notify managers and owners, run on a schedule (no events), deterministic (no AI), silent without a ledger. Targets used: `finance.reports`, `accounting.status`, `customers.detail`, `quotations.detail` (all already known). "Task" means prepared `memory.assignments.save` (no approval).

| Skill | Schedule | Episode subject | Severity | Prepared |
|---|---|---|---|---|
| `finance.vat_return_readiness` | 12 h, from `remind_after_days` after quarter end | `finance.vat_return:<start>:<end>` | warning (needs attention) / info (ready) | task to file; approval `finance.vat.close_period` |
| `finance.supplier_bills_due` | 6 h | `finance.supplier_bill:<invoice>:<due>` | info / warning (late) / critical (>14 days) | approval `finance.purchases.pay` when the bill is a Sedra-recorded purchase, else task |
| `finance.payables_ageing` | daily | `finance.payables_ageing:<month>` | warning / critical (>=90 days) | task |
| `finance.bank_reconciliation_gap` | daily | `finance.bank_uncleared:<month>` | warning | task; approval `finance.bank.clear` (empty required `date`, oldest 10 items) |
| `finance.expense_anomalies` | daily | `finance.expense_spike:<category>:<month>`, `finance.expense_duplicate:<id>` | info / warning | task; approval `finance.expenses.delete` for a manual duplicate only |
| `finance.cash_runway` | daily | `finance.cash_runway:<month>` | warning / critical | task |
| `finance.cost_centre_pl` | daily | `finance.cost_centre:<name>:<month>`, `finance.cost_centre_unassigned:<month>` | warning / info | task |
| `finance.fixed_assets_watch` | daily | `finance.fixed_assets:<month>` | info | task only (posts nothing) |
| `finance.quotation_to_invoice` | daily | `finance.quotation_unbilled:<quotation id>` | warning | task |
| `finance.month_end_close` | daily, days 1 to `until_day` | `finance.month_end:<month>` | warning / info | task when something needs attention |
| `finance.customer_credit_risk` | daily | `finance.credit_risk:<customer id>`, `finance.credit_concentration:<month>` | warning / info | task only (no customer message) |
| `finance.cash_forecast` | daily | `finance.cash_forecast:<month>` | warning / critical (negative within 30 days, expected case) | task |
| `finance.financial_ratios` | daily | `finance.ratios:<month>` | warning | task |
| `finance.recurring_expenses` | daily | `finance.recurring:<key>:<last date>` | info | task |
| `finance.data_integrity` | daily | `finance.integrity:<balance_sheet|trial_balance|held_closed_period|erp_missing>` | critical / warning | task |
| `finance.monthly_briefing` | daily at `time_of_day`, sends only on `day_of_month` | none (notification only) | info | none |

### Per-skill Apple requirements

Common to all: render `advice[]` (what, why, recommend, action, supporting) as the existing intelligence notice; render each `prepared[]` action with its `label`, `preview`, state and `requires_approval` per `workforce-prepared-actions.md`; open `target` on tap; show facts with `source` projection distinctly. Skill settings come from `workforce.skills.*` with the parameters below (Core renders labels and help).

1. `finance.vat_return_readiness`. Purpose: tell the owner the quarter's VAT return is ready or what blocks it. Trigger: after quarter end. Supporting: output VAT, input VAT, net VAT, period. Detail screen: render `episode data.vat_return_preview` (section 3): status badge, totals, `missing` and `discrepancies` lists, the three steps in order with the file step shown as manual outside Sedra, the disclaimer. Never label anything "Submit", "File" or "Done" for the closing action: use the action's own label ("Record the filing and close the period"). Closing action: show a required text field "NBR filing reference" before approval (section 2); the owner holds `vat.manage`. Failure: refused with `edit_required` or `edit_invalid` shows the field error. Follow-up: the episode resolves when the period is closed in the books. Param: `remind_after_days`.
2. `finance.supplier_bills_due`. A bill overdue or due within `due_within_days` (default 7). Facts: supplier, outstanding, due. Action: payment approval (Face ID in Approvals) with amount, supplier and date shown from `preview`; or a task. Execution needs `purchasing.manage`. Failure state `failed` with reason; follow-up: resolves when the ledger shows the bill paid.
3. `finance.payables_ageing`. Monthly while overdue share >= `overdue_share_pct` (30) or any bill older than `very_old_days` (60). Facts: owed, overdue, oldest days. Task action.
4. `finance.bank_reconciliation_gap`. Items not cleared for `stale_days` (14). Facts: net, count, oldest, book balance. Action "Prepare clearing the oldest items": a required date field (section 2); the item list is read-only and the preview tells the person to approve only if every item is on the statement.
5. `finance.expense_anomalies`. Spike (`spike_pct` 50, `min_amount` 50) or probable duplicate. Duplicate action: deletion approval of a manual expense (`expenses.record`), preview says it stays in history. Imported expenses get a task instead.
6. `finance.cash_runway`. Actual cash plus a projected runway in months from the last 90 days (labelled projection, with its assumption fact). Param `warn_months` (3). Not the forecast.
7. `finance.cost_centre_pl`. Loss per cost centre over 90 days (`min_loss`) and unassigned spending (`unassigned_pct`). Silent when cost centres are unused.
8. `finance.fixed_assets_watch`. A question about depreciation, not a correction; text says to ask the accountant. Task only.
9. `finance.quotation_to_invoice`. Converted quotations with no invoice after `after_days` (3). Target `quotations.detail` with the quotation id. Task.
10. `finance.month_end_close`. Episode `data.checklist[]` of `{ key (sync|balanced|trial_balance|bank), state ok|attention|unknown, label{en,ar} }`; render as a checklist. Closing the month in the ledger is not a Sedra action here and closing a VAT period never files a return (the text says so). Param `until_day` (10).
11. `finance.customer_credit_risk`. Episode data `risk_tier`, `reasons[]`, `customer_kind` (retail, business, both or null when the classification could not be read; see `customer-classification.md`); facts include the agreed payment terms for Business customers. The task is the only action; reminders to the customer stay with Sara. No credit limit is stored, so none is shown. Params `concentration_pct` (30), `min_balance` (200).
12. `finance.cash_forecast`. Render `data.forecast` (section 4): a 30/60/90 chart with the expected and delayed scenarios, the assumptions list, `missing` notes, and a visible "projection" treatment. Param `stale_overdue_days` (60).
13. `finance.financial_ratios`. Episode `data.ratios[]`: `{ key, value|null, unit percent|ratio|days, status healthy|watch|risk|unknown, label, formula, components, threshold }`. Show formula and threshold on tap; `null` is "Not available", never 0. Raised monthly when any ratio is at risk.
14. `finance.recurring_expenses`. Missing or more expensive regular expense, from recorded expenses (3 or more occurrences at a steady weekly, monthly or quarterly interval). Params `increase_pct` (10), `missed_after_days` (7). The same recurring amounts feed the forecast.
15. `finance.data_integrity`. Balance sheet not balanced, debits not equal credits, entries held by a closed period, documents missing from the books. Deep link `accounting.status`. Failed-record retry stays with Khalid's `fin:books_out_of_sync`.
16. `finance.monthly_briefing`. A notification only (`data.briefing { month, currency, income, expenses, net_profit, source: "accounting" }`) with the month's result, cash, what customers owe and what is overdue, what is owed to suppliers and the number of open finance items; opens `finance.reports`. Params `time_of_day` (09:00), `day_of_month` (3). No AI.

## 6. ERP coordination and deviations

- Built only on reports ERP already serves: vat, payables, commitments, payment_plans, receivables, receivables_ageing, customer_payment_behaviour, cash_flow, bank_reconciliation, cost_center_pl, fixed_assets, profit_and_loss, balance_sheet, trial_balance, inventory_valuation. Requested from ERP on issue 39 (not yet confirmed, so not used): `vat_return` (NBR line breakdown, the skill already passes it through when present), credit notes and a debit-note flag in receivables, supplier prepayments (`unapplied_advance`), depreciation fields (schedule and last posted), `closed_periods`, `data_integrity`, balance-sheet current and non-current classification, `monthly_expenses`. Report names are added to Core's enums only after ERP confirms each contract.
- Until `vat_return` exists the VAT preview carries the ledger totals only and lists the line breakdown as missing. Closed periods are not readable yet, so `already_closed` is not produced; a closed period shows after ERP supplies `closed_periods`. Until then closing twice is still safe: `finance.vat.close_period` itself refuses a period overlapping one already marked as filed with 409 `period_overlap` (checked at preview and again at execution, `erp/purchasing.ts`), so a prepared action for an already closed period fails with that reason and nothing is recorded twice; the approval preview surfaces the same refusal. The `already_closed` step note reads "The filing reference was recorded in your books." (closing records the reference and stops new postings; it is not a filing). Required fields are also enforced when the stored action lacks the field entirely: `edit_required`, and the capability's own schema (`date` and `return_reference` are required there) refuses a missing field as `invalid_input` as a second line of defence.
- Current ratio is computed from named components (cash, receivables and inventory against supplier payables) and labelled that way; the accounting-standard ratio needs ERP's balance-sheet classification. Cost of sales is read only from an account named cost of goods sold or cost of sales; without it gross margin, days to pay and cash cover are not available.
- `finance.assets.acquire` and `finance.budgets.set` are not prepared by any skill: acquiring an asset would double-book an expense already recorded, and a budget is the owner's decision. `accounting.retry_failed` is prepared by Khalid, not repeated.
- Credit risk uses `customers.search` for the Retail, Business or Both classification and treats ERP party ids ending `:biz` as the company party of the same customer.
