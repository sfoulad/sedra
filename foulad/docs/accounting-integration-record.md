# Accounting integration and evidence record (Core)

Status: evidence record, 2026-12-11. Docs only: no code, contract, deployment or data change is made or implied; nothing here is a plan, a commitment or an approval. Commercial activation gates are unchanged (real merchant accounting stays off, `SEDRA_ERP_REAL_MERCHANT_ACTIVATION` unset, Build 58 scope unchanged).

Role: the accounting architecture study is led elsewhere. Core maintains this record of what the code and documents show, confirms contracts and lists dependencies. It does not repeat the assessments already written; it consolidates them by reference and adds only what the code read for this record changes or contradicts.

Consolidated sources (not copied): [accounting-ownership](contracts/accounting-ownership.md), [accounting-setup](contracts/accounting-setup.md), [accounting-sync](contracts/accounting-sync.md), [erp-gateway](contracts/erp-gateway.md), [erp-invoices](contracts/erp-invoices.md), [erp-purchasing](contracts/erp-purchasing.md), [erp-quotations](contracts/erp-quotations.md), [erp-finance-reports](contracts/erp-finance-reports.md), [workforce-erp-coverage](contracts/workforce-erp-coverage.md), [expense assessment](expense-modernization-gap-assessment.md), [tax assessment](tax-compliance-gap-assessment.md), [roadmap-expenses](roadmap-expenses.md), [roadmap-tax](roadmap-tax.md), [roadmap-workforce](roadmap-workforce.md), and the Business Fundamentals Audit Core part (`business-fundamentals-audit-core.md`, pending on branch `docs/business-fundamentals-audit`, read there; not yet on main).

## 1. Evidence legend and method

| Level | Meaning | Rule used |
| --- | --- | --- |
| R | Repository implementation (code or document read) | Default. Weakest level that can be proved. |
| D | Deployed implementation | Only with a cited deployment record or live check. Otherwise "not verified". |
| C | Core integration | Emitter and/or consumer wiring exists in Core (a caller, subscriber or route, not only a builder). |
| A | Apple exposure | A screen or call exists in sedra-ios. |
| E | Verified end-to-end | A test or acceptance run that exercises the whole path, cited. |

Versions read (all read-only): Core `origin/foulad/main` 1cc3177991 (paths below relative to `foulad/apps/backend/src/lib/foulad/`, written `L/`); ERP `origin/main` a850053 (2026-12-11, sedra-erp#58), cited `ERP:`; Apple `origin/main` c9ca0ce (Builds 53 to 55), cited `APPLE:`.

Method warning (found while preparing this record): the local ERP checkout at `/home/user/sedra-erp` is on branch `fix/feed-stamp-survives-cancel` at c7cfad1, which does not contain sedra-erp#51 to #58, and the local Apple checkout is at be9c3a5, behind `origin/main`. The two gap assessments (2026-12-11) were read at those older revisions; see the contradictions in section 4. Everything below uses the `origin/main` revisions.

Deployment evidence available: one record only, in accounting-sync.md: Core `foulad/main` 2281b95 and later, acceptance 2026-12-05 on the QA business `qa-shop` (ledger provisioned, 25 of 25 events applied, ERP-issued invoice, cancellation and amendment pulled with zero mismatches; cited as sfoulad/sedra#239 and sfoulad/sedra-erp#26; the underlying records were not read for this document). It predates sedra-erp#51 to #58. No deployment record exists in the repository for any later ERP revision: those are D "not verified".

## 2. Ownership rules and deviations

| System | Owns (owner statement) | Core today (R) |
| --- | --- | --- |
| Core | Business workflows, identity references, permissions, approvals, evidence, integration orchestration | Matches: outbox with deterministic ids, approvals for AI proposals, tenant scoping (`L/erp/outbox.ts`, capabilities) |
| Medusa | Catalogue, reservations, operational availability | Matches for availability (`inventory.levels.*`). Deviation: Medusa stock quantity is also the only stock figure Core can change; no financial counterpart is told (section 5) |
| ERPNext | Accounting documents, chart of accounts, financial stock valuation, receivables, payables, tax accounting, financial statements | Matches for invoices, payments, credit notes, bills, VAT, reports. Deviations below |
| Apple | Presents authorised capabilities, no independent accounting rules | Matches in the calls read (`APPLE:Sources/SedraKit/Erp*.swift`, `ExpensesAPI.swift`). One local rule: Apple validates IBAN, return reference and statement CSV shape (`ErpBanking.swift`); these mirror Core and ERP rules, not accounting rules |
| Specialists | Consume authoritative data, submit proposals through Core | Matches: prepared actions only (`workforce-prepared-actions.md`, `workforce-erp-coverage.md`) |

Places where the code deviates from the statement today:

| # | Deviation | Evidence |
| --- | --- | --- |
| O1 | Core computes profit before tax from its own expense table (`withExpenses`) while ERP is the owner of expense accounting; the figure is not labelled as non-ledger in every read | R: `L/expenses.ts` `withExpenses` |
| O2 | Core holds a VAT-registration validity rule (`vatStatusOn`) for expenses while ERP computes VAT on sales with a fixed template; two sources of a tax fact | R: `L/vat.ts`, `ERP:adapter` `post_sales_invoice` (`Bahrain VAT 10% Sales`) |
| O3 | Core pre-checks supplier bill duplicates and closed-period overlaps itself (`duplicateBillOf`, `closedPeriodOverlapping`); ERP does not enforce either by contract | R: `L/erp/purchasing.ts` 187 and 211; erp-purchasing.md request 6 |
| O4 | Stock: Medusa changes quantity, ERP changes quantity through invoices; no shared movement | R: section 5 |
| O5 | Core budget categories equal ERP's seven; Core expense categories are nine | R: `L/erp/events.ts` `BUDGET_CATEGORIES`; `L/expenses.ts` `EXPENSE_CATEGORIES` |

## 3. Lifecycle maps

Conventions: owner system in the first column; evidence per step. "Core wiring" means a caller exists (C). Event ids are deterministic and unique per business (`L/erp/outbox.ts`: one row per event id, unique index; ERP `UNIQUE (company, sedra_event_id)` on posting documents, `ERP:AGENTS.md`). Steps marked E rely on the 2026-12-05 acceptance record (section 1) and cover only the event types it exercised.

### 3.1 Order to Cash

| Step | Owner | Source event (Core id pattern) | Accounting document / ledger effect | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| Order placed or completed | Core, Medusa | `order.invoiced` (`ord_<order>:invoiced`) | Sales Invoice, receivable, sales, VAT output; stock out (`update_stock = 1`) | pending, sent, applied, failed_permanent, skipped | R, C (`subscribers/erp-order-invoiced.ts`), D+E (record) |
| Payment captured | Core | `payment.captured` (`pay_<id>:captured`) | Payment Entry; bank (cash, transfer) or PSP clearing (Tap, CrediMax, BENEFIT) | same | R, C (`erp-payment-captured.ts`), D+E |
| Booking deposit | Core | `deposit.received` (`pay_<id>:deposit`) | Unallocated customer advance | same | R, C (`L/erp/emit.ts` `enqueueDeposit` path), not in the acceptance record |
| Cancel, return | Core | `order.cancelled`, `order.returned` | Credit note against invoice; stock back through the return document | same | R, C, D+E for cancel; return stock effect not verified in the adapter (R: `ERP:adapter` `post_credit_note`) |
| Refund | Core | `payment.refunded` | Refund against credit note | same | R, C, D+E |
| Pre-books refund or chargeback | Core | same ids | Journal against Opening Balance Equity | `skipped` or posted | R (accounting-setup.md; `ERP:AGENTS.md`) |
| PSP payout | Core | `payout.settled` | Clearing to bank | | R (builder `buildSettledEvent`, unit test); no caller: DISCONNECTED |
| Chargeback | Core | `chargeback.opened` | Journal against clearing | | R; no caller: DISCONNECTED |
| Order amended | Core | `order.amended` (ERP type) | Credit note plus replacement invoice | | ERP R only; no Core type or emitter: DISCONNECTED |
| ERP-issued invoices and credit notes | ERP | inbound feed (`invoice.issued`, `credit_note.issued`, `*.cancelled`) | Read-only in Core | applied, ignored_stale | R, C (`L/erp/feed.ts`), D+E |
| Reconciliation | Core and ERP | sweep every 10 minutes, `reconcile` | matched, mismatch, erp_missing; totals matched, behind | | R, C (`L/erp/sweep.ts`), D+E |

Exceptions: a fact before `books_start_at` is `skipped` `pre_ledger`; a dead letter waits for `accounting.retry_failed` (approval always); a fact dated in a closed VAT period is held (`closed_period`). Reconciliation requirement: every sweep; refunds and chargebacks of pre-books orders are listed in the `bank_reconciliation` report as unposted reconciling items.

### 3.2 Procure to Pay

| Step | Owner | Event | Document / ledger | Evidence |
| --- | --- | --- | --- | --- |
| Supplier created | ERP creates on first bill | none (`supplier_name` on the bill) | Supplier | R; no `supplier.upserted` either side: DISCONNECTED (erp-purchasing.md request 2) |
| Purchase order | ERP | `purchase_order.issued` | Submitted Purchase Order, no ledger entry | ERP R (`ERP:adapter` `post_purchase_order`, `commitments` report); Core has no event type, capability or emitter: DISCONNECTED |
| Supplier bill | Core records, ERP posts | `purchase.invoiced` | Purchase Invoice; stock in if the item is a stock item; input VAT | R, C (`L/erp/purchasing.ts`), A (`APPLE:ErpPurchasing.swift`, `PurchasingView.swift`), E not found |
| Bill against a purchase order | ERP | `purchase_order_event_id` on the bill | Billed quantity tracked | ERP R; Core strict field list rejects it (`L/erp/events.ts` `ALLOWED`): DISCONNECTED |
| Goods receipt | none | none | none (stock only through a stock-item bill) | not built either side |
| Supplier payment | Core | `purchase.paid` | Payment Entry; part payments; overpayment refused by ERP | R, C, A |
| Bank clearance | Core | `bank.cleared` | clearance date on payments and journals | R, C, A (`APPLE:ErpBankClearing.swift`) |
| Supplier credit or debit note, bill cancel | none | none | none | not built (erp-purchasing.md request 7) |

Exceptions: duplicate bill per supplier refused by Core; closed period held. Reconciliation: `supplier_statement`, `payables`, `commitments` reports (ERP R; Core client lists them in `ERP_REPORTS`).

### 3.3 Expense to Payment

| Step | Owner | Event | Document / ledger | Evidence |
| --- | --- | --- | --- | --- |
| Expense recorded | Core (fact) | `expense.recorded` | ERP Journal Entry by category, optional input VAT, paid from bank or cash | Core record R, A (`APPLE:ExpensesView.swift`, `ExpensesAPI.swift`); ERP handler R (`ERP:events.py` `_purchasing`, `post_expense`); Core emitter absent, type absent from `ERP_TYPES`: DISCONNECTED |
| Edit, delete | Core | none | in place with history; soft delete | R; no lifecycle protection (finding f) |
| Clearance | Core | `bank.cleared` accepts `expense.recorded` ids | | R (`CLEARABLE_TYPES`); no expense is ever emitted, so none is clearable |
| Receipt | Core | none | original bytes, 2 MB | R, A |

### 3.4 Inventory to Accounting

See section 5. Short form: availability is Medusa (R, C, A); financial stock is ERP through invoice lines and `product.upserted` `is_stock_item`; there is no movement event; the two never exchange quantity. Valuation read: `inventory_valuation` (ERP R; in Core `ERP_REPORTS` in `L/erp/client.ts` and used by one Zain skill, `L/workforce/skills/finance-financial-ratios.ts`; not in the `finance.erp_report` capability enum, `L/erp/finance-reports.ts` 18).

### 3.5 Banking and Reconciliation

| Step | Event / route | Evidence |
| --- | --- | --- |
| Bank account | `bank_account.upserted`, `finance.bank_accounts.upsert` | R, C, A (`APPLE:ErpBanking.swift`) |
| Statement import (1 to 500 lines, no re-import) | `bank.statement_imported` (Bank Transactions, unreconciled) | R, C, A; ERP bench test `tests/banking_vat_test.py` (6 checks, not CI) |
| Match line to ledger entry | `bank.cleared` | R, C, A |
| Reconciliation read | `bank_reconciliation` report | R, C, A (`APPLE:ErpReportsView.swift`) |
| Automatic matching, list of configured accounts | none | not built (EXR-13, EXR-22) |

### 3.6 Tax to Reporting

| Step | Evidence |
| --- | --- |
| Registration with effective dates | R (`L/vat.ts`), A (`APPLE:VatRegistrationView.swift` sends `effective_from`, `effective_to` at c9ca0ce) |
| Sales VAT | R: flag only, dates ignored (`modules/tax-sedra/service.ts`, `L/erp/emit.ts` line 109); expenses use dates (`vatStatusOn`) |
| VAT report | `vat` report: ERP R, C, A; `filing_supported: false` |
| Period close | `finance.vat.close_period` to `vat.period_closed`: Core R, C, A (`ErpBanking.swift` `closeVATPeriod`); ERP handler R at origin/main, D not verified (finding e) |
| Return form, filing, payment, closed-period read | none; requested (TXR-30, TXR-31, WFR-06) |

### 3.7 Record to Report

| Step | Evidence |
| --- | --- |
| Trial balance, P&L, balance sheet, cash flow, general ledger, statements, receivables, ageing, payables, fixed assets, budget versus actual, cost-centre P&L | ERP R (`ERP:reports.py` `REPORTS`), Core C (`finance.erp_report`), A (`ErpReportsView.swift`); acceptance: ERP bench oracle (section 7) |
| Fixed assets, depreciation | `asset.acquired` R, C (`finance.assets.acquire`); depreciation posted by ERPNext scheduler and pulled as `depreciation.posted` R, C (inbound feed); Apple: no call found for assets, budgets or cost centres (A absent) |
| Budgets, cost centres, departments | R, C; Apple: departments only |
| Period close and financial close checklist | close R/C; checklist and `closed_periods` read missing (WFR-06) |
| Ledger export and retention | ERP R (`ERP:AGENTS.md` export, retention state machine); Core use not read here |

### 3.8 Accounting Setup and Migration

Covered in section 6. Authoritative records: business profile and VAT (Core), ledger and books (ERP). States: `not_eligible`, `waiting_for_details`, `setting_up`, `ready`, `failed`, `suspended` (R, C, A `APPLE:AccountingSetupView.swift`). Events: `profile.updated`, `customer.upserted`, `product.upserted`, `opening.receivable`.

### 3.9 DISCONNECTED functions (one list)

| # | Function | Present on | Missing |
| --- | --- | --- | --- |
| X1 | `expense.recorded` | ERP handler; Core `CLEARABLE_TYPES`, activity feed label | Core event type, emitter, subscriber |
| X2 | `purchase_order.issued` and `purchase_order_event_id` on bills | ERP handler | Core type, field, capability, Apple |
| X3 | `order.amended` | ERP handler | Core type and emitter |
| X4 | `payout.settled`, `chargeback.opened` | Core builders and emit functions (unit tested), ERP handlers | Any caller in Core (no settlement or dispute source; WFR-03, live gateways off) |
| X5 | Stock movement events of any kind | nothing | both sides (section 5) |
| X6 | `product.upserted.cost` | ERP accepts it (sets valuation rate for a new item only) | Core always sends `cost: null` (`L/erp/events.ts` 336); Core stores no variant cost (WFR-10) |
| X7 | `inventory_valuation` | ERP report, Core client, one skill | `finance.erp_report` capability enum, Apple |
| X8 | Opening balances for bank, payables, stock, assets, advances | ERP could take journals | any event or Core import (section 6) |
| X9 | Supplier master | none | both sides (EXR-20) |
| X10 | Apple: assets, budgets, cost centres, opening receivables, expense VAT and supplier VAT inputs | Core capabilities exist | Apple calls and screens (A absent); expense create sends date, category, payment method, supplier, description, amount only (`APPLE:ExpensesAPI.swift` 84 to 90) |
| X11 | Configured bank and cash account list for "paid through" | ERP default accounts only | list read both sides (EXR-13, EXR-22) |

## 4. Critical findings register

Evidence per side: Core / ERP / Apple. "Reconcile first" is the ask list for Guardian before any fix is built (the full lists are in section 9). Ids are existing roadmap ids; none is a PMO task id (the PMO connection returned an internal error when searched for this record, so PMO ids are not verified).

| | Statement | Core | ERP | Apple | Contradictions between documents | Reconcile first | Dependency, owner, sequencing |
| --- | --- | --- | --- | --- | --- | --- | --- |
| a | Core expenses are not emitted to ERP | R (no type in `ERP_TYPES`, `createExpense` has no outbox call); C absent | R handler and adapter present; D not verified | A shows expense, no ledger state | accounting-ownership.md says expenses are sent as `expense.recorded`; code does not (confirmed, also by expense assessment finding 1) | Deployed Core commit has no emitter; ERP deployed image has handler | Needs b and f first, ERP asks 3 and 4. EXR-10, track D. Core. Sync stays off until b, f answered |
| b | Core nine categories versus ERP seven | R both: `L/expenses.ts` nine; `ERP:events.py` seven | R; ERP maps to fixed accounts | A offers the nine | Core budgets use ERP's seven (`BUDGET_CATEGORIES`) while Core expenses use nine; only five names coincide (rent, utilities, salaries, marketing, other); four Core names unmapped (inventory_purchase, delivery, fees, equipment); two ERP names have no Core source (supplies, bank_fees) | Deployed ERP category set equals origin/main | Owner decision on mapping; EXR-10, EXR-21 (chart of accounts) with ERP. Before a |
| c | Medusa stock adjustments not synchronised with financial inventory | R: `inventory.levels.set/bulk_set` call Medusa workflow only; no ERP subscriber on inventory events (`subscribers/`) | R: no stock event; stock moves only through sale and stock-item bill lines | A (`BulkStockEditorView`, `Build15Catalog`) | None; audit BFA-I-02 and I-04 agree | Whether any ERP site has a manual Stock Entry or Reconciliation policy | Needs the movement contract (section 5); BFA-I-04, WFR-08 for history first. Track C. ERP then Core |
| d | VAT registration effective dates not applied consistently | R: expenses use `vatStatusOn`; sales use the flag only (`L/erp/emit.ts` 109, `modules/tax-sedra`) | R: sales template fixed 10% per business flag (`sedra_vat_registered`) | A sends dates (c9ca0ce) | Tax assessment finding 4 says Apple does not send dates (read at older Apple be9c3a5); at origin/main it does | Deployed Core commit; whether any real business has a dated registration | R3 behaviour change: TXR-20 then TXR-21. Owner decision first (undated registrations). Track E |
| e | ERP period closing versus deployment records | R: Core queues `vat.period_closed`, holds later facts once the close event is recorded (`L/erp/outbox.ts` 224) | R at origin/main: handler `close_vat_period`, `period_closed` code (sedra-erp#52, #54, 2026-12-10); not in c7cfad1 | A (`closeVATPeriod`) | Tax assessment finding 9 and its question say ERP lacks the handler (read at c7cfad1, an older revision than #52); roadmap-tax TXR-30 and accounting-setup.md assume it. No deployment record for either side | Deployed ERP image revision and whether `vat.period_closed` returns 200; if not, Core holds facts for a period ERP never locked | TXR-30 narrows to "confirm deployed" if D confirms. Track E. ERP, Guardian |
| f | Core expense edits and deletions need lifecycle protection | R: `updateExpense` in place with history, `deleteExpense` soft delete; neither checks sync or closed period | n/a (no expense posted) | A edit and delete calls | accounting-ownership.md says corrections are new facts; code edits in place | Deployed Core build identical | EXR-11, before a. Core. Track A |
| g | Expense, supplier bill, inventory purchase and asset workflows overlap | R: expense category `inventory_purchase` and `equipment`; `purchase.invoiced` stock lines; `asset.acquired` | R: expense posts a journal; bill posts inventory; asset posts capitalisation | A has separate screens | None; EXR-12 already names the link | Whether any business recorded the same purchase through two paths | EXR-12 plus rule: one purchase one workflow; accountant review. Track C/D. Core, owner decision |
| h | Opening balances do not cover all accounts and subledgers | R: receivables only (`L/erp/opening.ts`) | R: `opening.receivable` only; Opening Balance Equity exists | A: no opening import call | accounting-ownership.md "opening balances are out of scope" is superseded for receivables by accounting-setup.md | ERP deployed image includes #51 | Track B. Owner list in section 6. Ledger journals for the rest are NEW |

## 5. Inventory movement contract evidence

| Movement | Core | Medusa | ERP | Level |
| --- | --- | --- | --- | --- |
| Sales fulfilment | no event | reservation then level change at fulfilment | stock out at invoice (`update_stock = 1`, `ERP:adapter` 49), earlier than fulfilment | R; timing differs; not verified |
| Purchase receipt | no goods receipt; bill only | none (no increase) | stock in through a stock-item bill (`update_stock`) | R; Medusa never learns of it |
| Return | `order.returned` (skus, qty) | return handling in order flow | credit note, stock effect inherited from the invoice (not verified in adapter) | R, C |
| Adjustment (set or adjust_by) | `inventory.levels.set`, `bulk_set`; note accepted, not stored | level update | none | R; disconnected |
| Opening inventory | `bulk_set` is the only route | yes | `valuation_rate` for a new item only; no quantity | R |
| Transfer, damaged, expired, count | none (BFA-I-09, I-10, I-11) | no transfer workflow | none | missing |

Duplicate protection as implemented: outbox event ids are deterministic from the source record and unique (R `L/erp/outbox.ts`); ERP rejects a repeated `event_id` per company (R); bulk stock apply has an idempotency record kept 7 days (`L/inventory-bulk.ts` `APPLIED_TTL_S`). `inventory.levels.set` has no idempotency record in the code read.

Stock kinds that exist: physical or stocked quantity, reserved, available (Medusa, `inventory.levels.list`; BFA-I-01); financial quantity and value (ERP `inventory_valuation`, moving average per the ERP oracle). No object ties the two.

ERPNext native first: Stock Entry exists in the ERP repo as a posting and numbered doctype (`ERP:hooks.py` `POSTING`, `NUMBERED`, `binding.py`) and tests use a Material Receipt only to seed stock (`tests/adapter_test.py`, `endpoint_test.py`, `headless_test.py`, `load.py`). No event handler creates a Stock Entry, and Stock Reconciliation does not appear anywhere in the repository. So native documents are present but unused by the contract. Delivery Note and Purchase Receipt are not used either.

Minimum single movement contract, requirements only: tenant-scoped deterministic movement id; item (sku and variant) and location; signed quantity and unit; movement type from a closed set (sale, receipt, return, adjustment, opening, transfer, damage, expiry); effective date in business time; source document reference; reason code and actor; unit cost where the type needs it; one emitter per physical event (no second path through an invoice); closed-period handling like other facts.

## 6. Accounting setup evidence

| Owner list item | Today | Level |
| --- | --- | --- |
| Legal entity and jurisdiction | profile (legal name, CR, address, branch location) gate; Bahrain/BHD only | R, C, A |
| Base currency | BHD only (ERP refuses others for the ledger; documents may carry other currencies) | R |
| Financial year and start | `books_start_at` written once; fiscal year set by `_fiscal_year` in ERP profile | R |
| Tax registration | VAT number and dates (see finding d) | R, A |
| Chart of accounts | ERP creates its own; no read, no mapping (EXR-21) | R |
| Bank, cash, funding accounts | `bank_account.upserted` yes; list and funding variety no | R, C, A |
| Opening balances | receivables only | R, C; no Apple call |
| Outstanding customer invoices | yes (`opening.receivable`, one per order, 200 per call, BHD only, dry run) | R, C, unit test `erp-opening.unit.spec.ts` |
| Outstanding supplier bills | no | none |
| Opening stock and valuation | no; quantity through `bulk_set` in Medusa only; ERP cost only on new item | none |
| Import and migration | skipped rows are the input of a later import; no file import | R |
| Readiness and activation | six states, inbox item, HQ control; real merchant activation env gate off | R, C, A |

Lazy provisioning and pooled architecture preserved: ledger only on the first financial fact via `ensureErpBusiness` with entitlement basis `paid_plan`, `opt_in` or `first_activity` (accounting-setup.md; `L/erp/entitlement.ts`); ERP pooled mode is off by default (`SEDRA_TENANCY_MODE`) and real activation waits for its acceptance gates (`ERP:AGENTS.md`, `docs/multitenancy/implementation.md`). Nothing in this record changes either.

## 7. Golden scenario evidence

Existing (R, not Core-driven): ERP has an independent oracle and a functional run: `tests/oracle.py` (pure Decimal, writes `tests/expected.json`) and `tests/functional.py` drive ERPNext through capital, purchase, supplier payment, sale with two part payments, sale with discount paid by card with fee, credit note with refund, expense with VAT, second purchase, third unpaid sale, and compare to the fils. Results are in `ERP:results/` dated 2026-12-04. Also: `journey_test.py` (188 checks, bench), `adapter_test.py` (17), `banking_vat_test.py` (6), `opening_ledger_test.py` (10), `finance_intelligence_test.py` (17), `pool_acceptance.py` (41 checks, two businesses with the same event ids, order ids, SKUs and customer ids; `results/pool-acceptance-2026-12-07.txt`). Most are bench tests, not CI.

Core side: unit specs `erp-events`, `erp-outbox` (integration, 32 cases), `erp-purchasing` (unit and integration), `erp-closed-period`, `erp-opening`, `erp-banking`, `erp-assets-budgets`, `erp-setup`, `erp-entitlement`, `expenses`, `expense-vat-by-date`, `inventory-bulk`, `vat-registration`, `merchant-expenses` (integration); QA business acceptance of 2026-12-05 (record cited, E for its subset). Core-to-ERP tests use a stubbed gateway except that acceptance.

Coverage of the golden steps by a Core-through-ERP run: none found for the whole scenario. Steps with a test only on one side: purchase, supplier payment, expense, stock valuation, VAT report (ERP oracle only). Steps with no test anywhere: expense through the outbox (not emitted), opening balances beyond receivables, stock receipt through Core.

Extension scenarios (list only): returns, discounts, refunds, partial payments, supplier advances, duplicate events, concurrent operations, network failures, closed periods, two-business pooled isolation with overlapping identifiers (exists in ERP, not Core-through), notification failure not rolling back a transaction. Expected values belong to the study lead's independent oracle (extend `ERP:tests/oracle.py` and `expected.json`); this record writes none.

## 8. Consolidated backlog mapping

Existing ids only. Gates are unchanged: real merchant activation (owner), live payments, owner approval for providers; R3 items need Core review first.

| Track | Existing items | Dependencies and gates |
| --- | --- | --- |
| A Accounting integrity foundation | EXR-11 (expense lifecycle), EXR-10 mapping part, TXR-20 (effective dates), TXR-30 (confirm deployed), BFA-I-04 / WFR-08 (movement history), WFR-03 (settlement and dispute source for X4) | Deployed-version answers (section 9); owner decision on undated registrations |
| B Accounting setup and migration | accounting-setup.md opening receivables; NEW: opening bank, payables, stock, assets, advances, import file | ERP events for each; owner approval; activation gate |
| C Procurement and inventory | WFR-05 (purchase orders, ERP first), WFR-10 (cost), BFA-I-13, I-14, EXR-12, EXR-20 (supplier master), BFA-I-09 to I-11; NEW: single stock movement contract | ERP replies on issue 39; section 5 |
| D Financial operations | EXR-10, EXR-13, EXR-21 to EXR-24, EXR-30 to EXR-32, BFA-F-01 to F-03 | ERP asks 3 and 4; track A first |
| E Taxation and financial reporting | TXR-01 to TXR-13, TXR-21 to TXR-23, TXR-31 to TXR-34, TXR-40, WFR-06 | ERP asks; jurisdiction validation |
| F Advanced accounting capabilities | EXR-24, EXR-32, BFA-RP-07 (profit), multi-currency beyond BHD, Native Intelligence skills | After A to E; owner gates |

Duplicates and stale items to resolve: EXR-10 appears in both track A and D (the mapping decision is A, the emitter is D); WFR-05 and BFA-I-13 and erp-purchasing.md request 7 describe the same purchase order gap, and request 7 and workforce-erp-coverage.md ("no purchase order capability exists in Core or ERP") are stale for ERP (handler exists at origin/main); TXR-30 and tax finding 9 are stale if ERP deployed #52; erp-quotations.md ("not merged in sedra-erp") is stale for ERP origin/main (`quotation.issued` handler present); `finance-reports.ts` comment on `inventory_valuation` is out of date against `L/erp/client.ts`.

## 9. Questions and unverified items

For Guardian (deployed state):
1. Deployed Core commit (compare to 1cc3177991 and to the 2026-12-05 acceptance commit 2281b95).
2. Deployed ERP commit or image, and whether it contains sedra-erp#51 to #58.
3. Which ERP event handlers answer 200 on the deployed site: `vat.period_closed`, `opening.receivable`, `expense.recorded`, `purchase_order.issued`, `order.amended`, `department.upserted`, `bank_account.upserted`, `bank.statement_imported`.
4. Whether any real merchant ledger exists (activation is off) and whether any business has a dated VAT registration or an unsynced expense.
5. Whether pooled tenancy is on (`SEDRA_TENANCY_MODE`).

For ERP:
1. Confirm the category set and fixed accounts for `expense.recorded`, and a mapping for Core's four unmapped categories (issue 39).
2. Confirm stock effect of credit notes (return) and whether a movement event (Stock Entry, Stock Reconciliation) can be accepted natively.
3. Confirm `purchase_order.issued` and `purchase_order_event_id` as supported contract, and goods receipt (WFR-05 request A).
4. Opening journals for bank, payables, stock, assets and supplier advances: supported through which events.
5. Confirm `inventory_valuation` fields and the `closed_periods` read.

Unverified: any D level after 2026-12-05; the contents of the cited acceptance records; Apple behaviour at runtime (only call sites read); ERP bench results later than 2026-12-07; stock effect of ERP credit notes; PMO ids; Zoho Books behaviour (benchmark only, not read here).
