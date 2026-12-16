# Expense management roadmap (Core)

Status: roadmap record, 2026-12-11. Source: [expense-modernization-gap-assessment.md](expense-modernization-gap-assessment.md), which holds the evidence for every line. Ids (EXR-nn) are local to this file, are not PMO tasks, and are not commitments or approvals. Issue 39 means sfoulad/sedra-internal-contracts#39. Dependencies on ERP are asks until ERP confirms them; no paid service is implied.

## Build 58 (Apple exposes what exists; Core changes optional and additive)

- EXR-01 Expense form: VAT amount, recoverable flag, supplier VAT number, document number, receipt attach (original bytes, 2 MB). No Core change.
- EXR-02 List and detail show tax, reference and attachment indicator. No Core change.
- EXR-03 Supplier picker for supplier bills and payments from `finance.purchases.suppliers`. No Core change.
- EXR-04 Wording: an expense is recorded in Sedra, not posted to the books. Optional `accounting.state` and duplicate-check list filters if Core deploys first.

## Core, before the expense ledger sync is switched on

- EXR-10 Emit `expense.recorded` with a mapping for Core's nine categories to ERP's seven; keep the sync off until ERP asks 3 and 4 are answered.
- EXR-11 Refuse edit and delete of a synced or closed-period expense (reversal instead); refuse attachment replace once synced; return and verify the attachment hash.
- EXR-12 Link an expense to a supplier bill or payment to prevent double recognition.
- EXR-13 Outbox-derived reads: bank accounts, cost centres, departments; optional `cost_center` on expenses.

## Needs ERP first (asks on issue 39)

- EXR-20 Supplier master and search by name, registration number and VAT number; inline create; duplicate prevention; customer and supplier identity link.
- EXR-21 Chart of accounts read, category mapping, invalid-account refusal; then `ledger_account_code` and the account picker.
- EXR-22 Paid Through accounts (petty cash, bank, card, owner-funded, employee reimbursement).
- EXR-23 Tax rates, exempt and zero-rated, non-recoverable VAT posting; then inclusive and exclusive entry.
- EXR-24 Itemised lines, billable expenses, dimensions beyond cost centre, foreign currency, reversal event.

## Later

- EXR-30 Evidence store: several files per document, per-business quota, PDF cap after measuring real files, retention policy and legal holds (native plan 19.11).
- EXR-31 Scan extraction proposal (native plan section 6), missing-evidence and account-suggestion skills, prepared expense drafts.
- EXR-32 Recurring templates, employee claims, mileage, bulk entry, billable invoicing, automated bank matching.
