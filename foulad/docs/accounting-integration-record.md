# Accounting integration and evidence record (Core)

Status: evidence record, 2026-12-11. Docs only: no code, contract, deployment or data change is made or implied; nothing here is a plan, a commitment or an approval. Commercial activation gates are unchanged (real merchant accounting stays off, `SEDRA_ERP_REAL_MERCHANT_ACTIVATION` unset, Build 58 scope unchanged).

Role: the accounting architecture study is led elsewhere. Core maintains this record of what the code and documents show, confirms contracts and lists dependencies. It does not repeat the assessments already written; it consolidates them by reference and adds only what the code read for this record changes or contradicts.

Stale reads, stated first: the earlier gap assessments read ERP at c7cfad1 and Apple at be9c3a5. Both are older than `origin/main` (ERP a850053, Apple c9ca0ce). Any statement in those assessments that ERP lacks a handler (for example `vat.period_closed`) or that Apple does not send VAT dates is superseded for repository evidence (R, A) by this record, and says nothing about what is deployed (D).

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

## Study lead decisions (2026-12-11)

Recorded as decisions, not designed here. Each is wired into the section named.

| # | Decision | Where used |
| --- | --- | --- |
| 1 | Physical inventory movement follows FULFILMENT, not only invoice issuance. ERPNext native Delivery Note and its relationship to Sales Invoice must be evaluated for partial fulfilment, several deliveries per order, invoicing before or after delivery, immediate sales, customer returns, credit notes and refunds, and valuation and COGS timing. Revenue and VAT timing are decided separately by the applicable accounting and jurisdiction rules. Exactly one authoritative stock-posting path per fulfilment: where a Delivery Note posts stock, the linked Sales Invoice must not post it again. Immediate sales keep the simplified merchant experience. A backward-compatible migration strategy for today's `order.invoiced` stock behaviour is required before any change. No immediate rewrite of sales posting. | 3.1, 3.4, 5 |
| 2 | Inventory movement contract proceeds, on ERPNext native documents and valuation where possible. A movement has an immutable business-scoped identity, source reference, product or variant identity, warehouse, quantity, effective timestamp and reason; supports idempotency, concurrency protection, reversal and reconciliation; does not rely only on aggregate stock comparison; and missing, duplicated and mis-ordered movements are detectable. | 3.4, 5 |
| 3 | Golden scenario expected values are the study lead's independently recalculated figures, never derived from ERP output. | 7 |
| 4 | `vat.period_closed` (finding e): handler deployed (registry evidence): deployed ERP is deployment 7e5729b2, commit 54e41e7294beb3bcc7c25658e0aad94ba4eae742, image sha256:261c88d3ce5c67463ab6163e115a97cee8d1528fcce95b38ec7ce9249aff2126; `vat.period_closed` is registered (`events.py` TYPES, `api.py` line 57 to `business.close_vat_period`) at that digest (Guardian, sfoulad/sedra-internal-contracts issue 39, comment 7619030673). Live accepted versus unknown-event response NOT yet run: it waits on owner approval for one synthetic-only period close, which writes an accounting period. Not live-verified. | 3.6, 4e, 9 |
| 5 | Core guides merchants to the right economic transaction (operating expense, supplier bill, supplier payment, inventory purchase, fixed asset acquisition, prepayment, reimbursement). Cross-workflow duplicate protection is a requirement: an inventory purchase or a supplier bill payment must never create a second operating expense. | 3.3, 4g |
| 6 | Sequence: the approved expense revisions (ERP-side PR #67) and tax development continue; this document merges through the normal docs-only process. No Build 58 scope expansion; commercial gates unchanged; real merchant accounting stays disabled. | 8 |

### Decision 1 evidence: where stock is posted today, and what a safe migration must cover

Found (R, ERP `origin/main` a850053):
- `ERP:adapter/sedra_erp_adapter.py` `post_sales_invoice` sets `update_stock: 1` and `set_warehouse` (one default warehouse) on every Sales Invoice built from `order.invoiced`; there is no flag or per-business switch. `post_amendment` reuses `post_sales_invoice`, so a replacement invoice also posts stock.
- `post_purchase_invoice` sets `update_stock` to 1 only when a line item is a stock item. `ERP:provisioning/e2e_docs.py` sets 0 for its own test invoice only.
- Returns and cancellations are credit notes against the invoice (`post_credit_note`); the stock effect follows the return document (not verified in the adapter).
- ERPNext only moves stock for stock items (`is_stock_item` from `product.upserted`, Core sets it from `manage_inventory`).
- The repository does not use Delivery Note anywhere (no handler, no event, no test); Stock Entry appears only as a test seed.
- Core: no fulfilment or delivery event reaches ERP. Core's subscribers send `order.placed` and `order.completed` as one `order.invoiced` (`subscribers/erp-order-invoiced.ts`), so stock leaves ERP at order time while Medusa reduces its level at fulfilment (R, section 5).
- Affected: every ledger that has received `order.invoiced` since the first (QA businesses; real merchants none while activation is off). Existing posted invoices are immutable and keep their stock effect.

A safe migration must cover (requirements only): a per-business setting, defaulting to today's behaviour, that decides whether the invoice posts stock; per-business cutover at a stated date, never a global switch; detection of a dual run (an order whose invoice posted stock and whose Delivery Note also exists) before and after cutover; refusal or alert instead of a second stock posting; handling of orders invoiced before the cutover and delivered after it; credit notes and returns across the cutover; Core and ERP deployed in a compatible order (ERP first, additive); the 2026-12-05 acceptance subset and the ERP oracle re-run unchanged as the regression baseline.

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
| Order placed or completed | Core, Medusa | `order.invoiced` (`ord_<order>:invoiced`) | Sales Invoice, receivable, sales, VAT output; stock out (`update_stock = 1`; decision 1: today's behaviour, not to be rewritten before a migration strategy) | pending, sent, applied, failed_permanent, skipped | R, C (`subscribers/erp-order-invoiced.ts`), D+E (record) |
| Payment captured | Core | `payment.captured` (`pay_<id>:captured`) | Payment Entry; bank (cash, transfer) or PSP clearing (Tap, CrediMax, BENEFIT) | same | R, C (`erp-payment-captured.ts`), D+E |
| Booking deposit | Core | `deposit.received` (`pay_<id>:deposit`) | Unallocated customer advance | same | R, C (`L/erp/emit.ts` `enqueueDeposit` path), not in the acceptance record |
| Cancel, return | Core | `order.cancelled`, `order.returned` | Credit note against invoice; stock back through the return document | same | R, C, D+E for cancel; return stock effect not verified in the adapter (R: `ERP:adapter` `post_credit_note`) |
| Refund | Core | `payment.refunded` | Refund against credit note | same | R, C, D+E |
| Pre-books refund or chargeback | Core | same ids | Journal against Opening Balance Equity | `skipped` or posted | R (accounting-setup.md; `ERP:AGENTS.md`) |
| PSP payout | Core | `payout.settled` | Clearing to bank | | R (builder `buildSettledEvent`, unit test); no caller: DISCONNECTED |
| Chargeback | Core | `chargeback.opened` | Journal against clearing | | R; no caller: DISCONNECTED |
| Fulfilment, delivery | Core, Medusa | none (decision 1) | Delivery Note not used anywhere in ERP; partial and several deliveries per order have no event | R; DISCONNECTED (X12) |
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
| Classification (decision 5) | Core guides | none today | operating expense, supplier bill, supplier payment, inventory purchase, fixed asset acquisition, prepayment, reimbursement: Core offers expense, bill, payment and asset as separate screens with no guidance between them; prepayment and reimbursement have no workflow | R, A; requirement, see finding g |

### 3.4 Inventory to Accounting

See section 5. Short form (decisions 1 and 2 in section 5): availability is Medusa (R, C, A); financial stock is ERP through invoice lines and `product.upserted` `is_stock_item`; there is no movement event; the two never exchange quantity. Valuation read: `inventory_valuation` (ERP R; in Core `ERP_REPORTS` in `L/erp/client.ts` and used by one Zain skill, `L/workforce/skills/finance-financial-ratios.ts`; not in the `finance.erp_report` capability enum, `L/erp/finance-reports.ts` 18).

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
| Period close | `finance.vat.close_period` to `vat.period_closed`: Core R, C, A (`ErpBanking.swift` `closeVATPeriod`); ERP handler R at origin/main; handler deployed per registry evidence, not live-verified (finding e) |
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
| X12 | Fulfilment and delivery as an accounting input (Delivery Note, goods issued not invoiced) | Medusa fulfilment | event and ERP document on both sides (decision 1) |
| X11 | Configured bank and cash account list for "paid through" | ERP default accounts only | list read both sides (EXR-13, EXR-22) |

## 4. Critical findings register

Evidence per side: Core / ERP / Apple. "Reconcile first" is the ask list for Guardian before any fix is built (the full lists are in section 9). Ids are existing roadmap ids; none is a PMO task id (the PMO connection returned an internal error when searched for this record, so PMO ids are not verified).

| | Statement | Core | ERP | Apple | Contradictions between documents | Reconcile first | Dependency, owner, sequencing |
| --- | --- | --- | --- | --- | --- | --- | --- |
| a | Core expenses are not emitted to ERP | R (no type in `ERP_TYPES`, `createExpense` has no outbox call); C absent | R handler and adapter present; D not verified | A shows expense, no ledger state | accounting-ownership.md says expenses are sent as `expense.recorded`; code does not (confirmed, also by expense assessment finding 1) | Deployed Core commit has no emitter; ERP deployed image has handler | Needs b and f first, ERP asks 3 and 4. EXR-10, track D. Core. Sync stays off until b, f answered |
| b | Core nine categories versus ERP seven | R both: `L/expenses.ts` nine; `ERP:events.py` seven | R; ERP maps to fixed accounts | A offers the nine | Core budgets use ERP's seven (`BUDGET_CATEGORIES`) while Core expenses use nine; only five names coincide (rent, utilities, salaries, marketing, other); four Core names unmapped (inventory_purchase, delivery, fees, equipment); two ERP names have no Core source (supplies, bank_fees) | Deployed ERP category set equals origin/main | Owner decision on mapping; EXR-10, EXR-21 (chart of accounts) with ERP. Before a |
| c | Medusa stock adjustments not synchronised with financial inventory | R: `inventory.levels.set/bulk_set` call Medusa workflow only; no ERP subscriber on inventory events (`subscribers/`) | R: no stock event; stock moves only through sale and stock-item bill lines | A (`BulkStockEditorView`, `Build15Catalog`) | None; audit BFA-I-02 and I-04 agree | Whether any ERP site has a manual Stock Entry or Reconciliation policy | Needs the movement contract (section 5); BFA-I-04, WFR-08 for history first. Track C. ERP then Core |
| d | VAT registration effective dates not applied consistently | R: expenses use `vatStatusOn`; sales use the flag only (`L/erp/emit.ts` 109, `modules/tax-sedra`) | R: sales template fixed 10% per business flag (`sedra_vat_registered`) | A sends dates (c9ca0ce) | Tax assessment finding 4 says Apple does not send dates (read at older Apple be9c3a5); at origin/main it does | Deployed Core commit; whether any real business has a dated registration | R3 behaviour change: TXR-20 then TXR-21. Owner decision first (undated registrations). Track E |
| e | ERP period closing versus deployment records | R: Core queues `vat.period_closed`, holds later facts once the close event is recorded (`L/erp/outbox.ts` 224) | R at origin/main: handler `close_vat_period`, `period_closed` code (sedra-erp#52, #54, 2026-12-10); not in c7cfad1 | A (`closeVATPeriod`) | Tax assessment finding 9 and its question say ERP lacks the handler (read at c7cfad1, an older revision than #52); roadmap-tax TXR-30 and accounting-setup.md assume it. No deployment record for either side | ERP reports it deployed; Guardian's earlier evidence says otherwise. Resolve by exact version and handler registration, not commit ancestry: (1) deployed image or commit digest; (2) the handler registry listing from the running site (the `apply_event` type set, `endpoint/sedra_erp/events.py` `TYPES` as loaded); (3) a live synthetic-business call returning 200 for `vat.period_closed` versus the unknown-event 422. If not deployed, Core holds facts for a period ERP never locked | handler deployed (registry evidence): deployed ERP is deployment 7e5729b2, commit 54e41e7294beb3bcc7c25658e0aad94ba4eae742, image sha256:261c88d3ce5c67463ab6163e115a97cee8d1528fcce95b38ec7ce9249aff2126; `vat.period_closed` is registered (`events.py` TYPES, `api.py` line 57 to `business.close_vat_period`) at that digest (Guardian, sfoulad/sedra-internal-contracts issue 39, comment 7619030673). Live accepted versus unknown-event response NOT yet run: it waits on owner approval for one synthetic-only period close, which writes an accounting period. Not live-verified. TXR-30 narrows to "confirm deployed" only after the evidence below. Track E. ERP, Guardian |
| f | Core expense edits and deletions need lifecycle protection | R: `updateExpense` in place with history, `deleteExpense` soft delete; neither checks sync or closed period | n/a (no expense posted) | A edit and delete calls | accounting-ownership.md says corrections are new facts; code edits in place | Deployed Core build identical | EXR-11, before a. Core. Track A |
| g | Expense, supplier bill, inventory purchase and asset workflows overlap | R: expense category `inventory_purchase` and `equipment`; `purchase.invoiced` stock lines; `asset.acquired` | R: expense posts a journal; bill posts inventory; asset posts capitalisation | A has separate screens | None; EXR-12 already names the link | Whether any business recorded the same purchase through two paths | Decision 5: Core guides the merchant to one economic transaction and an inventory purchase or a supplier bill payment must never create a second operating expense. Existing protection (R): outbox event ids unique per business; `Idempotency-Key` on bill, payment and clearing writes; `duplicateBillOf` (supplier plus bill number); `bank.cleared` `already_cleared`; expense `document_number` and an attachment hash exist as fields but are not used to detect duplicates across workflows, and no expense-to-bill link exists (EXR-12). The requirement is new cross-workflow detection (supplier, document number, amount, date) with a block or an explicit override. EXR-12 plus EXR-20. Track C/D. Core, owner decision |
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

Decisions 1 and 2 (study lead): physical movement follows fulfilment; ERPNext Delivery Note is to be evaluated natively against Sales Invoice, with exactly one stock-posting path per fulfilment (the migration requirements are in the decisions section). The movement contract uses ERPNext native documents and valuation where possible. A movement is immutable and business-scoped, carries source reference, product or variant, warehouse, quantity, effective timestamp and reason, and supports idempotency, concurrency protection, reversal and reconciliation. Reconciliation must not rest only on aggregate stock comparison: missing, duplicated and mis-ordered movements must each be detectable (per-movement ids and a per-item sequence). Nothing is built or changed by this record.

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

Approved expected final values (decision 3): the study lead's independently recalculated figures, in BHD, not derived from any ERP output. They are recorded here only so the golden run has one approved reference; expected values must never be derived from actual ERP output.

| Item | BHD |
| --- | --- |
| Bank | 989.000 |
| Inventory (six units) | 12.000 |
| Input VAT | 3.000 |
| Output VAT | 2.000 |
| Net VAT recoverable | 1.000 |
| Accounts receivable | 0 |
| Accounts payable | 0 |
| Revenue | 20.000 |
| COGS | 8.000 |
| Operating expenses | 10.000 |
| Net profit | 2.000 |
| Equity including profit | 1,002.000 |
| Assets under net VAT presentation | 1,002.000 |
| Trial balance difference | 0 |

Scenario outline (corrected wording): 1 opening balances; 2 purchase order; 3 payment to supplier (the merchant pays the supplier); 4 goods received; 5 supplier bill; 6 sales invoice; 7 customer payment; 8 expense; 9 stock valuation; 10 VAT; 11 financial reporting. The existing ERP oracle in `ERP:tests/oracle.py` has a different, smaller figure set and is not the approved reference for these values; the two must not be mixed. Whether the ERP oracle's step names say "supplier payment" was not checked.

Required intermediate ledger assertions (requirement): goods received but not billed; supplier bill allocation; customer receivables and settlement. Required extension: partial delivery and invoicing at different times (decision 1), plus the extension list below.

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

Sequencing (decision 6): the approved expense revisions (ERP-side PR #67; not read here) and tax development (TXR items) continue; this record merges through the normal docs-only process; no Build 58 scope expansion; commercial gates unchanged; real merchant accounting stays disabled. New items from the decisions, no existing id: fulfilment and Delivery Note evaluation plus the `order.invoiced` stock migration strategy (NEW, track C, depends on ERP; R3 before any change), and cross-workflow duplicate protection and transaction classification (NEW, track C/D, extends EXR-12).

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

Added by decision 4 (Guardian): deployed image or commit digest of ERP; handler registry listing from the running site; live 200 versus unknown-event response of `vat.period_closed` on a synthetic business. Guardian supplied the first two on 2026-12-11 (see finding e); the live call is pending owner approval.

Unverified: ERP-side PR #67 (not read); the stock effect of a Delivery Note in ERPNext (not used in the repository); any D level after 2026-12-05; the contents of the cited acceptance records; Apple behaviour at runtime (only call sites read); ERP bench results later than 2026-12-07; stock effect of ERP credit notes; PMO ids; Zoho Books behaviour (benchmark only, not read here).

## Addendum 2026-12-16: financial integration dependency state (docs only)

Status: evidence record, no code, contract, deployment or data change is made or implied; every activation flag stays OFF. Versions read: Core `foulad/main` 7f4e782b8a (code identical to the deployed d9fabb2d04; the two later commits are docs and agent settings), ERP `main` 50af6ed9 (2026-12-11, repository evidence only), issue 39 of sfoulad/sedra-internal-contracts to 2026-12-16. Nothing on ERP deployment, migration or verify-integrity after 2026-12-11 is evidenced; "merged" below never means "deployed" or "enabled". This addendum supersedes the earlier statements it names and leaves the rest of the record unchanged.

Superseded or stale above: finding (a) "no emitter" (the expense emitter exists, flag off, PRs 325 to 340); finding (d) as to ERP (ERP #71 merged: dated registrations); section 6 "receivables only" for ERP (ERP #76 merged: `opening.balance`, `opening.payable`, `asset.acquired` opening, `funding_account.upserted`); X1 and X5 (inventory movement events exist in ERP #79 and #80; Core holds them as `wire_unconfirmed`).

| Dependency | State | Owner | Next action | Core can act now |
| --- | --- | --- | --- | --- |
| 503 `migration_not_ready` on every gated type | Core retried it for `expense.*` only; generalised in the fix PR of this date (review pending) | Core, Guardian | Guardian R3 review; ERP row E6 closes on merge | done in PR |
| ERP production migration (`migrate-sites`, then one `verify-integrity` Part A) | Last evidence 2026-12-11: Part A failed (no unique indexes, patch not logged) on qa pool_b; plan and apply on synthetic sites passed in ERP's bench only | ERP, Guardian | verified backup, plan, apply, one verify-integrity (ERP checklist D4) | no |
| Dated tax registration (ERP #71) | Merged, deployment not posted. Core has no `tax.registration_upserted` emitter, `ERP_ACCEPTS_DATED_REGISTRATION` false, `registrationIdOf` not period-scoped | Core (emitter), ERP (deploy order) | do not deploy #71 to a live-traffic pool before the Core emitter exists; owner decision on tax point (PMO, pending) | no (new R3 emitter, owner decision pending) |
| VAT settlement (ERP #86 `vat.payment_recorded`) | Core capability `finance.vat.record_payment` (human approval, `vat.manage`) enqueues it through the ERP outbox after `vat.period_closed`; ERP holds it while the VAT registration is unknown (existing 503 hold) | Core | none beyond ERP ENABLE evidence; no activation of real merchants | no |
| Fiscal year 2027 | ERP creates years at provisioning and for opening vouchers only; rollover rests on ERPNext's native daily job (enabled in ERP's profile; not run or evidenced on any site) | ERP, Guardian | ERP confirms scheduler and a synthetic-site run; asks on issue 39 | no |
| Opening balances | Core captures; receivables (`opening.receivable`), payables with a supplier (`opening.payable`) and bank and cash (one `opening.balance`) reach the ledger on request (`send_receivables`, `send_ledger_balances`; setup writes flag off by default); inventory, fixed assets and advances stay held `erp_event_not_available` | Core, ERP | emitters for the remaining kinds | no |
| Inventory movements | Core held `wire_unconfirmed` under provisional names; ERP defined `inventory.adjusted`, `counted`, `transferred`, `written_off`, `reversed`, `order.fulfilled`, `inventory.fulfilment_mode` | Core, ERP | map names after ERP answers; flag `SEDRA_ERP_INVENTORY_EMITTER` stays off | no |
| `bank.cleared` | ERP #94 open (native clearance-date correction only); three proposed 422 codes unconfirmed by ERP | ERP, Guardian; Bank Transaction write grant: owner | none for Core | no |
| 423 (ERP business suspended) | Core retries it with backoff under the same `event_id` (dead letter after 30 attempts, `http_423`), because a suspension can be lifted; changed in this PR, answered on issue 39 | Core, ERP | answered on issue 39 | none |

## Addendum 2026-12-16: VAT registration hold (Core side)

Status: implemented on branch `feat/erp-vat-registration-hold`, flags unchanged and OFF; revised VAT functionality is NOT activated for real merchants and no advance-payment VAT treatment exists. Contract: sedra-internal-contracts issue 39 (ERP position and shared event contract, 2026-12-16).

- ERP answers a VAT-bearing event whose date has no known registration status with 503 and code `tax_registration_unknown` or `tax_registration_required`: nothing is posted and the answer is not stored as the event's result. Core treats it as a hold, never a refusal: the same outbox row and `event_id` are asked again, the attempt is given back (a hold does not count toward `ERP_MAX_ATTEMPTS` and never reaches the dead letter), no more often than every 5 minutes and backing off to every 6 hours (20% jitter). A missing registration record is never read as "not registered".
- One audit row (`accounting.erp_delivery`, `result_summary.held`) and one inbox item per hold episode; the episode is recorded on the row (`meta.registration_hold`: code, since, checks, last_at, resolved_at). The first answer is claimed with a conditional UPDATE, so concurrent workers never write two.
- `accounting.sync_status` outbox gains `held_registration` and `oldest_registration_hold_at`; held rows stay `pending`, visible to authorised users and operators until released or acted on.
- `tax.registration_upserted` (dated, `registered` or `not_registered`, period-scoped `registration_id`, per-period `version`, `event_id` = `<registration_id>:v<version>`) is a known outbox type with a contract check and a pure builder (`erp/registration-event.ts`, migration generated for the type check). Applying one releases the held rows of that business at once (`releaseRegistrationHolds`), so each is asked again under its original `event_id`. Emission from the registration record is NOT wired: it stays off with `ERP_ACCEPTS_DATED_REGISTRATION` until ERP deploys and the owner approves activation. An entry without a start date is never built (no default).
- Tax point basis: only `invoice` and `supply` are usable, provisional until compliance validation; `advance_payment` is reserved and refused (`taxPointBasisViolation`). Persisting `tax_point` and `tax_point_basis` on the order and keeping them for amendments stays with held PR 338.
- Proof: unit specs (classification, backoff bounds, builder, basis) and a real-PostgreSQL spec (hold, bounded frequency, single audit item, no dead letter after 40 holds, release by an applied registration event with same event ids, exclusive concurrent claims, tenant isolation). ERP's all-or-nothing posting, concurrent retries and pooled/dedicated proofs are ERP's bench.

## Addendum 2026-12-21: Retry-After on retryable gateway answers (Core side)

Status: implemented on branch `feat/erp-retry-after`, no flag, contract or data change, no migration; every activation flag stays as it was. Before this change `Retry-After` was read nowhere on the ERP paths, so a gateway that asked for a longer wait was retried on Core's own schedule.

- Parsing: `parseRetryAfter` (erp/client.ts) is a pure function of the header value and a clock. Delta-seconds are digits only; an HTTP date is IMF-fixdate, with the obsolete RFC 850 and asctime forms accepted. Anything else (missing, not a string, empty, signed, fractional, exponent, `NaN`, a date that does not exist, a date with another zone) is ignored. A date that is not in the future reads as 0. Values are clamped to 7 days at parse time so no unbounded number ever travels.
- Where it is read: the transport reads the response header (`retry_after_ms` on the transport result) and it is attached to a `retryable` outcome of apply_event, and to a `retryable` or `capacity` outcome of the provisioner, only for 429 and 5xx answers (including the 503 `migration_not_ready` and registration-hold answers) and for the provisioner's capacity answers. 401, 408, 423 and 425 do not carry it. It never changes `kind` or `reason`. Reconcile, feed, report and document reads are unchanged.
- How it is used: `applyRetryAfter(base, hint, cap)` returns `max(base, min(cap, hint))`, so the server's time is a lower bound, never a replacement. Outbox rows (`reschedule`, and the registration-hold wait) use base = the existing backoff (30 s doubling to 1 h, jitter) and cap = 1 hour, the existing backoff ceiling: a hint can never make an event wait longer than the existing worst case (1 h plus 20 % jitter) from one answer, and a hostile or huge header only ever costs up to that hour. A provisioning capacity or rate-limit pause (30 min and 10 min today) is raised the same way with a cap of 3 hours: the provisioner's creation limit is hourly and a full provisioner is a slower condition than an outbox retry, so a few hours is honoured, but a header cannot park provisioning for a day. The raised pause is the one persisted on the row and restored after a restart. The hint counts from the moment the answer arrived: delays are scheduled from the start of a pass, so the real time the pass has already run (a pass sends up to 25 rows one after another) is added to the hint before it is capped (`elapsedAdjustedRetryAfter`), and a row answered late in a pass is never retried earlier than the server asked.
- Unchanged by construction: attempt counting (the hint only moves `next_attempt_at`), the 30-attempt dead letter, held registration rows giving the attempt back, the not-ready 7-day clock, the same event id and correlation id on every retry (ERP's idempotency by event id), the lease, and the permanent classification (a hint on a permanent answer is dropped). Provisioning failures that count toward `failed` keep their own backoff; only the capacity pause reads the hint.
- Proof: pure unit specs for parsing, bounds and classification, a transport spec with response headers, a real-PostgreSQL spec (outbox: raised, floor, cap, attempt cap, not-ready and hold waits, permanent unchanged, and a loopback gateway sending real 429 headers; provisioning: raised, floor and cap of the capacity pause). ERP's own `Retry-After` behaviour is not evidenced here: it is a standard header that a gateway or its proxy may send.
