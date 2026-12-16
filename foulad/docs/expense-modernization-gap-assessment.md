# Expense management modernization: capability-gap assessment

Status: assessment, 2026-12-11. Core at `48dee29429` (origin/foulad/main). ERP read at `c7cfad1` (sfoulad/sedra-erp, read-only). Apple read at `be9c3a5` (sfoulad/sedra-ios, read-only). Docs only: no code, no contract is changed by this page.

Trigger: Build 57 device testing found that expense creation lacks fundamentals. The owner asked Core and ERP to identify what exists first, benchmark Zoho Books, and have Apple expose verified functionality only. Zoho Books is the benchmark for field coverage (vendor, expense account, paid through, tax, reference, receipt, itemised lines, billable, project, currency); it is not a design to copy, and nothing here is verified against a Zoho account.

How to read: each requirement has exactly one class.

- **Existing and exposed**: Core and ERP support it and Apple already uses it.
- **Existing but not exposed**: the capability works today (Core, or Core plus ERP) and Apple does not use it yet.
- **Requires contract extension**: Core needs an additive, optional field, filter or read (backward compatible; Core inputs are strict, so Core deploys first and Apple sends it only afterwards).
- **Requires ERP development**: ERP has no endpoint or behaviour for it; it is an ask on sfoulad/sedra-internal-contracts issue 39.

Paths below are relative to `foulad/apps/backend/src/lib/foulad/` (L/) unless they start with `ERP:` (sfoulad/sedra-erp) or `APPLE:` (sfoulad/sedra-ios).

## Findings that change the picture

1. **Core expenses do not reach the ledger today.** `finance.expenses.*` writes only Core's own table (`L/expenses.ts`: `createExpense` inserts `foulad_expense`, no outbox call). Core's ERP event list (`L/erp/events.ts`, `ERP_TYPES`) has no `expense.recorded`, and no emitter exists (searched all of `src` and `L/erp`). ERP does implement `expense.recorded` (`ERP:endpoint/sedra_erp/events.py` `_purchasing`, `ERP:adapter/sedra_erp_adapter.py` `post_expense`, a Journal Entry). `docs/contracts/accounting-ownership.md` says expenses are "sent as `expense.recorded`": that sentence is ahead of the code. Expenses feed Core's profit-before-tax (`withExpenses`) only. Apple must not describe a recorded expense as "posted to your books".
2. **Core and ERP category sets differ.** Core has nine (`EXPENSE_CATEGORIES`: inventory_purchase, rent, salaries, utilities, marketing, delivery, fees, equipment, other). ERP accepts seven (`ERP:events.py` `EXPENSE_CATEGORIES`: rent, utilities, salaries, marketing, supplies, bank_fees, other) and maps each to a fixed account (`ERP:business.py` `EXPENSE_ACCOUNTS`). `inventory_purchase`, `delivery`, `fees` and `equipment` have no ERP counterpart. Turning the sync on without a mapping would silently dead-letter four categories.
3. **ERP posts only to the default Bank or Cash account** (`post_expense`: `paid_from` is `bank` or `cash`; accounts `Bank - <abbr>`, `Cash - <abbr>`). There is no per-account choice.
4. **Supplier VAT, recoverability and exemption are Core-only facts today.** ERP `expense.recorded` takes a single `vat_amount`, always debited to "VAT Input 10%". A non-recoverable amount (Core `vat_recoverable: false`) would be wrongly claimed as input VAT once synced.
5. **Posted-expense corrections are edits today.** `updateExpense` edits in place with a history row; `deleteExpense` soft-deletes. Neither checks a closed VAT period. That is acceptable for an unsynced Core record and wrong the moment an expense posts (accounting-ownership.md: "Corrections are new facts, never edits of a posted record").
6. **Description limits differ**: Core 500 characters, ERP 140 (`_text(ev, "description", 140)`).
7. **Apple's expense form is basic** (`APPLE:SedraApp/Sources/Merchant/ExpensesView.swift`): amount, date, one of nine categories, one of four payment methods, free-text supplier, note. No VAT, supplier VAT number, document number or receipt, although Core accepts all of them. Apple's supplier-bill sheet asks the merchant to type a raw "Supplier ID" (`PurchasingView.swift`).

## 1. Supplier picker

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 1.1 Authoritative supplier ids | Requires ERP development | `L/erp/purchasing.ts` `listSuppliers` reads Core's outbox; ERP `_supplier()` creates a Supplier from the first bill (`sedra_supplier_id`); `docs/contracts/erp-purchasing.md` ERP request 2 | No supplier master: ids are whatever string the client typed (ERP `SHORT_RE`), so two spellings are two suppliers | ERP request |
| 1.2 Search by name | Existing but not exposed | `finance.purchases.suppliers` `q` (id or name, `L/capabilities/purchasing.ts`); route `finance/purchasing/suppliers` | Matches the name sent with the first bill only; Apple does not call it | Build 58 |
| 1.3 Search by commercial registration or VAT number | Requires ERP development | Supplier rows carry only `supplier_id`, `party_id`, `name`, `bills`, `last_bill_date`; ERP Supplier has no CR or VAT set by events | Nothing stores them. Core's `supplier_vat_number` lives on the expense row only (`normalizeVatNumber`, 15 digits, `L/vat.ts`) | ERP request |
| 1.4 Create inline without losing the draft | Requires ERP development | Today a supplier exists only after a bill carries `supplier_name` | No `supplier.upserted`; a supplier cannot be created apart from a bill. Draft retention is an app concern | ERP request |
| 1.5 No silent duplicates | Requires ERP development | `duplicateBillOf` blocks a duplicate bill number per supplier (`L/erp/purchasing.ts`) | No supplier-level uniqueness (name, VAT, CR). A Core outbox-derived "possible duplicate" hint is possible but not authoritative | ERP request (Core hint on roadmap) |
| 1.6 Customer-and-supplier dual identity | Requires ERP development | ERP customers use `<id>` and a company party `<id>:biz` (`L/workforce/skills/finance-customer-credit-risk.ts` `coreCustomerId`; `customer-classification` spec); ERP supplier has `sedra_supplier_id` only | No link between a Customer and a Supplier of the same company | ERP request |
| 1.7 Anonymous or miscellaneous expense | Existing and exposed | `supplier` optional free text (`ExpenseInput`, `L/expenses.ts`); `APPLE:ExpensesView.swift` supplier optional | None | Build 58 (keep) |
| 1.8 Reusable picker for expenses | Requires contract extension | Expense `supplier` is free text, not an id | Optional `supplier_id` on `finance.expenses.create/update` and in the view | Contract extension |
| 1.9 Reusable picker for supplier bills and supplier payments | Existing but not exposed | `finance.purchases.invoice` takes `supplier_id`; `purchases.pay` takes the bill's event id | Apple types the id by hand; the list exists | Build 58 |
| 1.10 Reusable picker for purchase orders and goods receiving | Requires ERP development | `docs/contracts/erp-purchasing.md` ERP request 7; `docs/roadmap-workforce.md` WFR-05 | No PO or GR events | ERP request (existing) |

## 2. Expense account from the merchant's chart of accounts

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 2.1 Readable account names | Requires ERP development | `ERP:reports.py` `REPORTS` has `trial_balance`, `general_ledger` (account param) but no account list; Core `finance.erp_report` only relays reports | Nothing lists the chart with names, numbers, type, group and disabled flags | ERP request |
| 2.2 Authorised selection | Requires contract extension | Expense writes use permission `expenses.record` (`L/capabilities/expenses.ts`) | After 2.1: optional `ledger_account_code` input, same permission; read needs manager like other finance reads | Contract extension (after ERP) |
| 2.3 Map simplified categories to ledger accounts | Requires ERP development | `ERP:business.py` `EXPENSE_ACCOUNTS` fixed seven accounts; finding 2 | Per-business mapping, and the four unmapped Core categories | ERP request |
| 2.4 Invalid account prevention | Requires ERP development | `ensure_expense_account` creates a fixed-name account lazily | ERP must refuse a group, disabled, non-expense or foreign-company account with a stable reason | ERP request |
| 2.5 No second chart in Core or Apple | Existing and exposed | `docs/contracts/accounting-ownership.md` "Not allowed in Core" | Rule holds; Core stores only a reference (account code), never a chart | Roadmap (design rule) |

## 3. Payment method versus Paid Through

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 3.1 Payment method (cash, bank transfer, card, other) | Existing and exposed | `EXPENSE_PAYMENT_METHODS`; `APPLE:ExpensesView.swift` | This is how it was paid, not the account it left | Build 58 (keep) |
| 3.2 Paid Through: configured bank and cash accounts | Requires ERP development | `finance.bank_accounts.upsert` is POST only (`finance/bank-accounts/route.ts`); ERP uses `Bank - <abbr>` and `Cash - <abbr>` (`_defaults`, `post_expense`) | No list of configured accounts; no per-account posting | ERP request |
| 3.3 Petty cash, credit card account | Requires ERP development | ERP `paid_from` is `bank` or `cash` only | No further funding accounts | ERP request |
| 3.4 Owner-funded, employee reimbursement | Requires ERP development | No equity, loan or payable posting in `post_expense`; ERPNext Expense Claim not wired (UNVERIFIED on a site) | Needs liability or equity funding account and a reimbursement settlement | ERP request |
| 3.5 Only configured accounts selectable | Requires contract extension | Core can read `bank_account.upserted` events from its outbox (same technique as `listSuppliers`) | Optional `finance.bank_accounts.list` read, labelled "as sent to accounting"; authoritative list is 3.2 | Contract extension (Core-derived) then ERP |
| 3.6 Bank reconciliation integrity | Requires contract extension | `bank.cleared` accepts `expense.recorded` ids; `CLEARABLE_TYPES` lists it (`L/erp/purchasing.ts`); `finance.bank.clearable` | Because expenses are never emitted (finding 1) no expense is ever clearable or reconcilable. Emitting `expense.recorded` (with the category map, finding 2) is the fix; card and other methods need a settlement rule | Contract extension (emit), ERP for card |

## 4. VAT and tax

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 4.1 VAT amount on a gross-inclusive expense | Existing but not exposed | `vat_amount`, `assertVatAmount`, `vatFacts` (`L/expenses.ts`); only for a VAT-registered business on the expense date (`assertVatEligibleOn`, `L/vat.ts` `vatStatusOn`) | Apple sends no VAT field | Build 58 |
| 4.2 Net, tax and gross in the view | Existing but not exposed | `expenseView`: `amount` (gross), `vat_amount`, `net_amount`, `cost_amount`, `vat_treatment` | Apple does not decode them (`APPLE:Sources/SedraKit/ExpensesAPI.swift` has `has_attachment` only) | Build 58 |
| 4.3 Rate selection | Requires ERP development | ERP has one `Bahrain VAT 10% Purchase` template and Zero and Exempt item templates (`ERP:business.py` `VAT_TEMPLATES`); `expense.recorded` takes an amount, not a rate | No rate list, no per-line rate, no exempt or zero-rated purchase posting | ERP request |
| 4.4 Inclusive versus exclusive entry | Requires contract extension | Core accepts gross plus VAT amount only | Optional `amount_basis` (`gross` default, `net_plus_tax`) with ERP the calculator; Apple must not compute VAT itself | Contract extension (after ERP 4.3) |
| 4.5 Supplier tax treatment (VAT number) | Existing but not exposed | `supplier_vat_number` with the 15-digit rule (`normalizeVatNumber`) | Apple has no field. Supplier-level default treatment is 1.3 | Build 58 |
| 4.6 Recoverable versus non-recoverable | Requires ERP development | Core `vat_recoverable`, `vat_treatment` (`vatFacts`); ERP posts every VAT to "VAT Input 10%" (finding 4) | Core's profit view is right; the ledger would be wrong once synced | ERP request |
| 4.7 Exempt, zero-rated, out of scope | Requires contract extension | No such input; absence of VAT means none | Optional `vat_treatment_input` (`standard`, `zero_rated`, `exempt`, `out_of_scope`) validated by ERP | Contract extension (after ERP) |
| 4.8 Jurisdiction configuration and registration dates | Existing and exposed | Registration windows: `vatStatusOn`, errors `vat_not_registered_on_date`, `vat_effective_from_required`; tests `__tests__/expense-vat-by-date.unit.spec.ts` | Enforced server-side; the app shows the error. Non-Bahrain rates are not configured (ERP is Bahrain and BHD only) | Roadmap (other jurisdictions) |
| 4.9 ERP authoritative for calculation, rounding, posting | Requires ERP development | `post_expense` computes `net = amount - vat_amount` rounded to 3 places; Core only validates VAT below gross | Not a gap while the amount is given; becomes one with rates, lines or currency | ERP request (with 4.3) |

## 5. Reference and evidence

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 5.1 Supplier invoice number | Existing but not exposed | `document_number` (60 characters, `textOrNull`) | Apple has no field. ERP `expense.recorded` has no reference field | Build 58 (Core); ERP request for the ledger |
| 5.2 Payment reference | Requires contract extension | None on `ExpenseInput`; ERP `purchase.paid` has none (`docs/contracts/erp-purchasing.md` ERP request 8) | Optional `payment_reference` | Contract extension |
| 5.3 Description | Existing and exposed | `description` 500 characters | ERP limit is 140 (finding 6): Core must truncate or refuse at sync time | Build 58 (keep) |
| 5.4 Receipt photo or PDF attached | Existing but not exposed | `attachment { data_base64, filename }` on create and update (`L/capabilities/expenses.ts`); `storeAttachment` (`L/offline-payments.ts`): PNG, JPEG, PDF by magic bytes, at most 2 MB; `has_attachment` in the view | Apple has no picker or upload on the expense form | Build 58 |
| 5.5 Private storage, not public media | Existing and exposed | Row in `payment_attachment` (Core Postgres, base64), read only by `GET finance/expenses/{id}/attachment` for manager and above (`expenseAttachment`); never the media library | Stored as base64 in the database: size cost is Core's; no object storage | Roadmap (storage review) |
| 5.6 Content hash | Requires contract extension | `sha256` stored on write (`storeAttachment`); not returned and not verified on read | Return `attachment { id, content_type, size, sha256, filename }` and check the hash on read (native plan 19.11.1) | Contract extension |
| 5.7 Evidence immutability once posted | Requires contract extension | `updateExpense` replaces `attachment_id` freely; the old row stays orphaned; plan C15 not implemented | Refuse replace or removal once the expense is synced or in a closed period; add a new linked attachment instead | Contract extension (before the sync, finding 1) |
| 5.8 Retention periods and legal holds | Requires contract extension | `docs/plans/native-intelligence.md` 19.11 O5 and 19.11.1: configuration per jurisdiction, holds, logged expiry job; nothing built | Policy table, hold flag, audited expiry job that skips holds. Periods are configuration (owner's statement of NBR guidance), not code | Roadmap |
| 5.9 Size and quota | Requires contract extension | `MAX_ATTACHMENT` 2 MB; input cap 2,900,000 base64 characters (about 2.1 MB); plan 19.11.2 proposes 5 MB for PDF and a per-business evidence quota; real PDF sizes UNVERIFIED | Measure real supplier PDFs first; then a per-type cap (`max_input_bytes` and `accepted_types` published in a usage response, plan C14) and a separate evidence quota | Roadmap (after measurement) |
| 5.10 No destructive recompression of PDFs | Existing and exposed | `storeAttachment` stores the received bytes unchanged; the server never re-encodes | Apple side is UNVERIFIED: the app must refuse an original that does not fit, never degrade it | Build 58 (Apple rule) |
| 5.11 More than one attachment | Requires contract extension | One `attachment_id` per expense | Evidence store with several files per document under a quota (plan 19.11.2 item 3) | Roadmap |

## 6. Receipt scanning

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 6.1 Phase one: scan or pick, attach only, no extraction | Existing but not exposed | Core needs nothing new: the existing `attachment` field and `GET .../attachment`. Apple has `VNDocumentCameraViewController` only for verification (plan section 2) | Apple: scanner and picker on the expense form, on-device compression, original PDFs untouched | Build 58 |
| 6.2 Extraction later (proposal) | Requires contract extension | Native plan section 6 and C5: extraction target schema derived from the `finance.expenses.create` input schema; the person confirms; `Idempotency-Key` derived from the scan id; OCR text never leaves the device | Core publishes the schema (additive, read-only) and, for duplicate checks, list filters `supplier`, `document_number`, `has_attachment` (today only date, category, payment method: `ExpenseListFilters`) | Roadmap |

## 7. Itemisation

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 7.1 Multiple lines (description, account, amount, tax, cost centre) in one transaction | Requires ERP development | Core `ExpenseInput` is one amount and one category; ERP `expense.recorded` is one expense debit plus one VAT debit (`post_expense`) though a Journal Entry can hold many rows | Event needs `lines[]`; ERP validates sum, accounts, tax; Core adds an optional `lines[]` and stays one expense row | ERP request; roadmap |

## 8. Billable expense

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 8.1 Customer association, no double charge | Requires ERP development | No customer or billable field in Core or ERP expense events; `order.invoiced` lines need SKUs | Billable flag, customer, one-time invoiced marker | ERP request; roadmap |

## 9. Accounting dimensions

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 9.1 Cost centre on an expense | Requires contract extension | ERP `expense.recorded` already accepts `cost_center` (a Sedra code; unknown code is refused); `finance.cost_centers.upsert` exists | Core expense input has no `cost_center`; the event is not emitted (finding 1) | Contract extension |
| 9.2 Only configured dimensions exposed | Requires contract extension | `cost_centers` and `departments` routes are POST only (`finance/cost-centers/route.ts`, `departments/route.ts`) | Optional list reads derived from the outbox (`cost_center.upserted`, `department.upserted`), labelled as sent to accounting | Contract extension; ERP list later |
| 9.3 Departments, projects, branches on an expense | Requires ERP development | ERP expense event has no department, project or branch; a branch concept was not found in ERP (UNVERIFIED) | Dimension fields and validation | ERP request; roadmap |

## 10. Foreign currency

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 10.1 Currency, rate, business-currency equivalent | Requires ERP development | Core refuses any other currency (`assertCurrency`, `currency_mismatch`); ERP accepts Bahrain and BHD only (`ERP:AGENTS.md`) | Multi-currency posting, rate source, gain or loss | ERP request; roadmap |
| 10.2 Decimal precision | Existing and exposed | `decimalsOf` (BHD 3), decimal-string amounts, `parseMoney` (`L/finance/money.ts`); Apple `ExpenseAmount.parse(maxDecimals:)` | None | Build 58 (keep) |
| 10.3 No silent historical rate change | Requires ERP development | No rates exist | Rate stored on the document at entry, never recomputed | ERP request; roadmap |

## 11. Expense, supplier bill, payment, reimbursement, prepaid, asset, inventory

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 11.1 Expense versus supplier bill | Existing and exposed | Separate capabilities: `finance.expenses.*` and `finance.purchases.invoice`; Apple has `ExpensesView` and `PurchasingView` | Nothing stops recording the same purchase as both (a Core `inventory_purchase` expense and a bill), so Core profit and the ledger disagree | Build 58 (Apple wording and guard hint) |
| 11.2 Settling a bill must not recognise cost twice | Requires contract extension | `purchases.pay` posts a Payment Entry against the bill (`post_purchase_payment`); expense `source` is always `manual` and `assertManual` anticipates other sources (`L/expenses.ts`) | A guard linking an expense to a bill or payment event (`source`, `source_id` values) and a pre-write duplicate warning | Contract extension |
| 11.3 Employee reimbursement, prepaid | Requires ERP development | See 3.4; no prepaid or amortisation event | Claim and prepaid treatments | ERP request; roadmap |
| 11.4 Fixed asset | Existing but not exposed | `finance.assets.acquire` (`asset.acquired`, ERP capitalises and depreciates); no asset reference in `APPLE:` (searched) | An `equipment` expense and an asset are two routes for one purchase | Build 58 (guidance only) |
| 11.5 Inventory purchase | Existing and exposed | `purchase.invoiced` with stock lines (`update_stock`); every line needs an existing SKU | Core `inventory_purchase` expense category overlaps; see 11.1 | Build 58 (guidance only) |

## 12. List, detail, corrections

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 12.1 List columns: date, amount, category, supplier text, payment method, attachment flag | Existing and exposed | `expenseView`; `APPLE:ExpensesView.swift` | Apple shows category, method, supplier, date | Build 58 (keep) |
| 12.2 Tax, reference and funding in list and detail | Existing but not exposed | `vat_*`, `net_amount`, `document_number`, `supplier_vat_number` in the view | Apple does not decode them | Build 58 |
| 12.3 Ledger account, funding account | Requires contract extension | View has `category` and `payment_method` only | Add `ledger_account` and `paid_through` objects (names from ERP) | Contract extension (after ERP 2.1, 3.2) |
| 12.4 Accounting status | Requires contract extension | No state on the expense; outbox status exists for other events (`shapeRow`, `stateOf`) | Add `accounting { state: not_synced, pending, applied, failed; document }`; today always `not_synced` | Contract extension (Build 58 if Core deploys first) |
| 12.5 Filters | Requires contract extension | `ExpenseListFilters`: from, to, category, payment method, limit, cursor | Add `supplier`, `document_number`, `has_attachment`, `accounting_state`, text `q` | Contract extension |
| 12.6 Corrections by reversal when posted | Requires ERP development | `updateExpense` edits in place with revision and history; `deleteExpense` soft delete; no posted, synced or closed-period check; Core guard `closedPeriodOverlapping` exists for VAT closes only (`L/erp/purchasing.ts`); ERP has no expense reversal event | ERP `expense.reversed` or journal reversal; Core refuses edit and delete of a synced or closed-period expense and offers "reverse and re-enter" | ERP request; Core change before sync is switched on |

## 13. Zain intelligence on the same contracts

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 13.1 Duplicates and unusual spending | Existing and exposed | `workforce/skills/finance-expense-anomalies.ts` (spikes, same date, amount, category and document number; prepared deletion for a manual expense only) | Apple renders `advice[]` and `prepared_actions[]` | Build 58 (keep) |
| 13.2 Recurring expenses | Existing and exposed | `workforce/skills/finance-recurring-expenses.ts`, `finance-recurring.ts` | Detection only; no template creation | Build 58 (keep) |
| 13.3 Missing evidence | Existing but not exposed | `has_attachment` is in `finance.expenses.list`; no skill uses it | A deterministic skill; no contract change | Roadmap (small) |
| 13.4 Expense drafts from a scan or voice | Requires contract extension | Prepared-action lifecycle exists (`workforce/actions.ts`); no draft-expense action | A prepared `finance.expenses.create` with editable fields (person approves) | Roadmap |
| 13.5 Account suggestion | Requires ERP development | No chart to suggest from (2.1) | Needs the account list; suggestion deterministic first | Roadmap |
| 13.6 AI never writes ledger values, approvals unchanged | Existing and exposed | `humanApproval: true` on create, update, delete; AI proposes, the approving person's session runs it | Holds; any new field must stay under the same approval | Build 58 (keep) |

## 14. Future and roadmap items

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 14.1 Recurring expenses (create from template) | Requires contract extension | Detection exists (13.2) | A recurrence template capability; every occurrence still prepared and approved | Roadmap |
| 14.2 Employee claims | Requires ERP development | See 3.4 | Claim and reimbursement flow | Roadmap |
| 14.3 Mileage | Requires ERP development | Nothing in Core or ERP | Rate, distance, route | Roadmap |
| 14.4 Bulk entry | Requires contract extension | Capabilities take one record; approvals list and `Idempotency-Key` exist | Batch proposal with per-line idempotency | Roadmap |
| 14.5 Billable invoicing | Requires ERP development | See 8.1 | Invoice from billable expenses | Roadmap |
| 14.6 Automated bank matching | Requires ERP development | `finance.bank_statements.import`, `finance.bank.clearable`, Zain `finance-bank-reconciliation-gap` exist; ERP clears by event id only (`docs/contracts/erp-purchasing.md` ERP request 9) | Match statement lines to documents with amount and reference | Roadmap |

## 15. Financial-integrity test needs

Existing coverage: `__tests__/expenses.unit.spec.ts`, `__tests__/expense-vat-by-date.unit.spec.ts`, `__tests__/vat-registration.unit.spec.ts`, `integration-tests/http/merchant-expenses.spec.ts`, `erp-purchasing.spec.ts`. Gaps to cover before any change in this assessment ships:

| Need | Existing | To add |
| --- | --- | --- |
| BHD 3 decimals, exact sums, no rounding | Yes (decimal strings, `parseMoney`) | Net, tax and gross reconcile for each new field; `lines[]` sum; ERP payload equals Core view to the fils |
| Tenant isolation | Scoped reads (`scoped`) | Supplier, bank account, cost centre, account lists and attachment reads: another tenant returns the same `not_found` |
| Closed periods | Purchasing VAT close only | Expense create, edit, delete and reverse refused in a closed period with a stable `details.reason` |
| Reversals | None for expenses | Reverse, then re-enter; original untouched; one net effect |
| Retries and idempotency | `idempotency_key` unique per tenant and actor | Same key, same body replays; same key, different body is refused; ERP event id deterministic per expense revision |
| Evidence | Type and size checks | Hash verified on read; replace refused after sync; no recompression |
| Synthetic data only | Fixtures | Synthetic businesses only; real merchant accounting activation stays disabled; no sync is turned on by tests |

## Proposed Build 58 slice

The smallest set Apple can expose safely: only what exists today in Core (and ERP for bills), plus additive optional fields. No ledger claim for expenses.

1. **Expense form fields Core already accepts** (no Core change): `vat_amount` (gross-inclusive; only offered when the business is VAT registered, server errors shown as is), `vat_recoverable`, `supplier_vat_number` (15 digits), `document_number`, and a receipt (PNG, JPEG or PDF, up to 2 MB, original bytes, refuse rather than degrade) from camera scan or picker. Show `net_amount`, tax and gross from the server, never computed on the phone.
2. **List and detail**: show the tax, reference and attachment indicator fields already returned; open the receipt through the existing attachment route.
3. **Supplier picker for bills and supplier payments** from `finance.purchases.suppliers` (search by name or id), with the typed id kept as the fallback for a new supplier. Expenses keep an optional free-text supplier (anonymous or miscellaneous).
4. **Honest wording**: an expense is "recorded in Sedra" and counts in profit before tax; it is not "posted to your accounting books" until the sync exists. Guidance text on expense versus supplier bill versus asset (no new behaviour).
5. **Optional, only if Core deploys first**: `accounting.state` (always `not_synced` today) and list filters for duplicate checks.

Not in Build 58: account picker, Paid Through, rate and exempt selection, itemisation, billable, dimensions, foreign currency, attachments beyond one, extraction.

## Additive Core contract changes (all optional, backward compatible)

Names are proposals, open for Sedra Core review; none exists today. Core deploys before Apple sends.

- `finance.expenses.create` and `.update` input: `supplier_id`, `payment_reference`, `cost_center`, `ledger_account_code`, `paid_through { kind, account_code }`, `amount_basis`, `vat_treatment_input`.
- Expense view: `accounting { state, event_id, erp_document }`, `ledger_account`, `paid_through`, `supplier_id`, `payment_reference`, `attachment { id, content_type, size, sha256, filename }`.
- `finance.expenses.list` filters: `supplier`, `document_number`, `has_attachment`, `accounting_state`, `q`.
- New outbox-derived reads, labelled "as sent to accounting": `finance.bank_accounts.list`, `finance.cost_centers.list`, `finance.departments.list`; optional `possible_duplicates[]` on the suppliers list.
- Expense writes refused with a stable reason when the date is in a closed period or the expense is synced (reversal instead); attachment replace refused once synced.
- Internal, not a contract: emit `expense.recorded` once the category map and ERP asks 3 and 4 below are settled. Until then keep the sync off.

## ERP asks (to be posted on sfoulad/sedra-internal-contracts issue 39 by the coordinator)

1. Supplier master: `supplier.upserted` (supplier_id, name_en, name_ar, VAT number, commercial registration, active flag, link to a Customer for dual identity) and a read (list, get, search by name, CR, VAT) with uniqueness on VAT and CR per business.
2. Chart of accounts read: postable expense accounts and funding accounts (Bank, Cash, credit card, payable, equity or loan) with code, name (en, ar), type, group, disabled flag.
3. `expense.recorded` v2: `account` (validated: postable, expense type, enabled), `paid_through_account`, `supplier_id`, `invoice_no`, `payment_reference`, `vat_treatment` (standard, zero, exempt, out of scope) and `vat_recoverable` (non-recoverable posts to the expense account), `cost_center`, `department`, `lines[]`, `description` limit parity (Core allows 500, ERP 140), and a category set or mapping covering Core's nine categories.
4. Expense reversal and correction: a reversal event, stable closed-period refusal reason, and the fixed-asset or prepaid treatment for purchases that are not period expenses.
5. Tax: list of purchase tax templates and rates; exempt and zero-rated purchase posting.
6. Supplier bill gaps already on record in `docs/contracts/erp-purchasing.md` (VAT amount, due date, non-stock lines, supplier credit note, bank account choice and payment reference, multi-bill allocation, PO and GR): confirm status, do not re-request.
7. Multi-currency: rate source, rate stored on the document, gain or loss. Dimensions: project and branch (or confirm none exist). Billable expense and employee claim or reimbursement flows.
8. Confirm the deployed ERP version equals the repository state read here (UNVERIFIED).

## Risks

- **Silent sync gap**: turning on `expense.recorded` without the category map would dead-letter four of nine categories; with it, non-recoverable VAT would post as recoverable (finding 4).
- **Double recognition**: an expense and a bill for one purchase are not linked; profit (Core) and the ledger can diverge.
- **Edit of posted evidence**: the current edit and delete behaviour is unsafe the moment sync is on; needs the Core guard first.
- **Storage**: receipts live as base64 in Core Postgres; raising the 2 MB limit without measurement and a quota is a cost and availability risk (no paid services without owner approval).
- **Duplicate suppliers** persist until ERP owns a supplier master; any Core-side fuzzy match is advisory only.
- **Doc drift**: `accounting-ownership.md` states expenses are sent as `expense.recorded`; correct it when the sync decision is made.
- **Money safety**: AI proposes only; any new field stays behind `humanApproval`. Real merchant accounting activation stays disabled; tests use synthetic businesses.

## Unverified

- Apple behaviour beyond the files read (no device or simulator run); whether Build 57 exposes any control not found in the source.
- The ERP version running in production, and ERPNext features not wired in the repository (Expense Claim, prepaid, multi-currency, branches, Mode of Payment use).
- Real supplier PDF sizes; any Zoho Books behaviour (benchmark is from general knowledge of its expense form, not tested).
- That no emitter of `expense.recorded` exists outside `src` (for example a deployment-time job): none found in the repository.
- Statutory retention periods (the owner's statement of NBR guidance; Core does not give legal advice).
