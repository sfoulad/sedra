# Accounting records: who owns what

Owner direction (2026-12-05): "reuse ERP capabilities and avoid maintaining two independent accounting engines".
This page states which system is the **system of record** for each financial record, so nothing is computed or kept
twice. Transport: [erp-gateway.md](erp-gateway.md). Sync status for the app: [accounting-sync.md](accounting-sync.md).

## Rule

- **A merchant's books live in ERP** (one ERPNext site per business). ERP numbers documents, computes VAT and
  totals, posts the ledger and renders issued documents. Core never posts, numbers, totals or recomputes them.
- **Core owns the commercial facts** that create accounting entries (orders, payments, refunds, expenses, supplier
  bills entered in Sedra). Core keeps each fact once, with a deterministic event id, and delivers it to ERP through the
  outbox. Corrections are new facts, never edits of a posted record.
- **Core reads accounting results from ERP** (reports, document status, issued PDFs) and shows them as ERP returned
  them. Core may keep the authoritative copy of an issued PDF and its SHA-256, because ERP issues each document once.
- **Without an active ERP ledger** for the business, accounting reads return an explicit empty state with a reason
  (`erp_not_active`, now with a `setup` object saying why), never a figure Core worked out. Eligible businesses (Bahrain,
  BHD, plan includes accounting) get a ledger automatically; see [accounting-setup.md](accounting-setup.md). Books start
  at `books_start_at`; earlier history is not imported (opening balances are out of scope).

## Records

| Record | System of record | Core's role |
| --- | --- | --- |
| Orders, payments, refunds, offline payment records | Core | Source facts; sent as `order.*`, `payment.*` events |
| Expenses (amount, input VAT, supplier VAT number) | Core | Source fact. Target design: sent as `expense.recorded`. Not yet implemented: Core has no emitter today, so expenses are not posted to the ERP ledger (see `expense-modernization-gap-assessment.md`) |
| Sales invoices and credit notes (numbers, totals, VAT) | ERP | Lists from the outbox and feed, state via `reconcile`, PDF via `document` |
| Issued invoice / credit note / receipt PDF | ERP renders once; Core stores the authoritative copy and hash | Archive and serve to permitted users |
| Ledger, trial balance, P&L, balance sheet, cash flow | ERP | `report` reads only |
| VAT position of a period | ERP (`vat` report) | Read and display; filing is not built anywhere yet |
| Supplier bills and supplier payments | ERP (Purchase Invoice, Payment Entry) | Entered in Sedra, sent as `purchase.invoiced` / `purchase.paid` |
| Bank clearing and reconciliation | ERP | `bank.cleared` events; `bank_reconciliation` report |
| Quotations | ERP (Quotation), once the gateway supports it | Wrapper ready; `erp_capability_missing` until then |
| Fixed assets, cost centres, budgets | ERP | Events and reports only |
| **Sedra's own subscription billing** (packages sold to businesses via Tap) | Core subscription ledger | This is Sedra the company billing its customers, not a merchant's books. It is kept apart from merchant sales and marketplace commissions and is never sent to a merchant's ERP. |

## Not allowed in Core

A ledger or journal for merchant books, merchant invoice or credit-note numbering, VAT computation for merchant
documents, merchant account balances, or any total that ERP also computes. A feature that needs one of these is an
ERP request first.
