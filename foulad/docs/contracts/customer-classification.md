# Customer classification: retail, business, both (merchant app API)

Owner decision 2026-12-10. Additive. One enum per merchant on the customer relationship; owners and managers manage it.

## Model

- The Medusa customer stays the single global identity. Classification and the business profile live on the merchant's own
  relationship row (`foulad_customer_relationship`), so the same person can be retail at one shop and a business client at another.
  Nothing a merchant enters is readable by another merchant; the other merchant sees the customer as retail unless it classifies it.
- `kind`: `retail` | `business` | `both`. No row, or a row never classified, reads as `retail` with `kind_source: "default"`.
  `kind_source`: `default`, `merchant` (a person at this business), `migrated` (historical B2B evidence, see Migration).
- `business` profile (private to the merchant): `company_name` (2 to 140, required for business and both), `cr_number`
  (3 to 30 letters, digits, `/`, `-`), `vat_number` (Bahrain NBR account number: 15 digits; spaces and hyphens are removed),
  `billing_address {line1, line2?, city, po_box?, country_code}`, `payment_terms` (`due_on_receipt`, `net_7`, `net_14`, `net_30`,
  `net_45`, `net_60`, `net_90`; `payment_terms_days` is derived). `complete` and `missing[]` say what an invoice still needs.
- A shopper's own company data (customer `company_name`, `metadata.vat_number`) is never the classification. Managers see it as
  `business_suggestion {company_name, vat_number, source: "shopper", verified: false}` on retail customers only, to prefill the
  form; the merchant confirms by saving.

## Reading and searching (server side)

`GET /sedra/app/businesses/{tenant}/customers?q&kind&sort&limit&cursor` (also `customers.search` and `customers.list`).

- `kind`: `all` (default, unchanged behaviour) | `business` (business and both) | `retail` (retail and both) | `business_only` |
  `retail_only` | `both_only`. Unknown value: 400 `invalid_kind_filter`.
- `sort`: `activity` (default) | `name` | `created` | `company`. Unknown: 400 `invalid_sort`. `name`, `created` and `company` page in SQL.
- `q` also matches company name, CR number and VAT number.
- Paging: opaque `cursor`, `count`, `next_cursor`. Response adds `kind`, `sort` and
  `counts {retail, business, both, all, business_or_both, retail_or_both}` (search applied, kind filter not) for filter chips.
- Each customer adds `kind`, `kind_source`, `kind_updated_at`, `business` (null for retail without a profile; `vat_number` and
  `billing_address` only for managers and owners) and, for managers on retail customers, `business_suggestion`.
  `GET customers/{id}` adds `classification` and `business_suggestion`.

Defaults Apple should use: invoice and quotation customer pickers `kind=business`; retail order picker `kind=retail`; "All
customers" `kind=all`.

## Writing

- `PUT` or `POST /sedra/app/businesses/{tenant}/customers/{id}/kind` (capability `customers.kind.set`, manager and owner):
  `{ kind?, business?: {company_name?, cr_number?, vat_number?, billing_address?, payment_terms?}, reason? }`. Enabling a retail
  customer for business is `kind: "both"` (or `business`) plus `business.company_name`; the same customer id is kept and no second
  profile is created. Without a company name: 400 `company_name_required`. Bad VAT: 400 `invalid_vat_number`. Operator and below:
  403. Customer not on this business: 404. Idempotent. The profile survives a move back to retail.
- `POST /sedra/app/businesses/{tenant}/customers` (capability `customers.business.create`): `{ business: {...}, kind?: "business"|"both",
  contact?: {first_name?, last_name?, email?, phone?} }` creates a business customer without an order (global customer without sign-in,
  linked to this business only). A customer on this business with the same CR or VAT number, or the same contact email or phone, is
  returned or enabled instead of duplicated (`created: false`, `existing: true`).
- Both are audited (`customers.kind.set`), available to MCP assistants as proposals under the same roles.
- Walk-in transactions are unchanged: an order without `customer_id` still uses the shared walk-in party.

## Books (ERP)

- A person who represents a company keeps the personal accounting party and all its history; nothing is retyped. A customer enabled
  for business gets a second, company party `"<customer id>:biz"` (`customer.upserted`, type `company`, name, VAT and billing address
  from the merchant profile only). `orders.create` accepts `bill_to: "business"` (customer must be business or both, else 409
  `customer_not_business`); the invoice then goes to the company party. Without `bill_to` it goes to the personal party.
- Off until ERP confirms the contract: `SEDRA_ERP_BUSINESS_PARTY=1`. While off, nothing changes in the books and `bill_to` is recorded
  on the order only. Payment terms are held by Core; mapping them to ERP credit terms is an open question to ERP.
- Anything that reads the books by party (for example Zain's credit risk) treats `"<id>"` and `"<id>:biz"` as one Sedra customer: amounts are added and the result is the same whichever of the two the ERP returns first.
- Bahrain VAT shape: 15 digits in Core; ERP accepts 8 to 20 digits, so a Core-valid number is always accepted.

## Migration (historical business relationships)

Nothing is reclassified by a migration. The schema change adds columns only (defaults: retail, source `default`). A business
relationship is set only on evidence the merchant created: `reconcileCustomerKinds(tenant, dryRun = true)` proposes `business`
(source `migrated`) for customers already sent to the books as a company party (the personal id or the `"<id>:biz"` party) or with a
company name on file, and writes an audit entry. It selects only rows that are still untouched defaults (no row, or source `default` and
still retail), re-checks each row when writing, never overwrites a person's classification or a company name already entered, and
reports `applied` as the rows it actually changed. Everyone else stays retail and is listed for the merchant to confirm.

## Intelligence

Sara (commercial) and Zain (financial) read `kind`: retail opportunities and win-backs apply to retail and both; business
receivables, payment terms and credit risk apply to business and both. See the workforce contracts.

## customers.list and customers.search agree (additive)

`customers.list` and `customers.search` (and the app route above) read one source, so for the same business, query and kind they return the same customers (ids are always `cus_...`), the same `count`, the same `counts` per classification and the same order when the same `order_by` is asked. `customers.list` rows keep every published field (`id`, `first_name`, `last_name`, `email`, `phone`, `has_account`, `created_at`) and now also carry the search fields (`account_type`, `orders_count`, `reservations_count`, `total_spent`, `first_activity_at`, `last_activity_at`, `marketing_consent`, `relationship_status`, classification, `contact_masked`); the response adds `offset`, `next_offset`, `next_cursor`, `kind`, `sort`, `counts` and `note`. `customers.search` rows gain `has_account` and `created_at`. `order_by` (activity, name, created, company) is accepted by both. Assistants get names and contact withheld in both (`has_email`, `has_phone`) and cannot look up by name, email or phone in either.

Differences that remain on purpose:

| | `customers.list` | `customers.search` |
| --- | --- | --- |
| Paging | `offset` (also returns `next_offset` and `next_cursor`) | `cursor` |
| Default order | newest first (`created`), as released | `activity` |
| Contact for owners and managers | always masked (last name to an initial, masked email and phone, `contact_masked: true`) | full contact, `contact_masked: false` |

Below manager both mask. The memory search (`memory.entries.search`) searches the business's shared memory, not customers, and stores no customer contact data.

