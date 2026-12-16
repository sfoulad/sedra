# Country-aware tax and compliance: capability mapping

Status: assessment, 2026-12-11. Core at `8d3a16d347` (origin/foulad/main). ERP read at `c7cfad1` (sfoulad/sedra-erp, read-only). Apple read at `be9c3a5` (sfoulad/sedra-ios, read-only). Docs only: no code and no contract is changed by this page. Same format as [expense-modernization-gap-assessment.md](expense-modernization-gap-assessment.md), whose findings on ERP VAT recoverability and expense sync are reused, not redone.

Trigger: Build 57 device testing found VAT Registration is a toggle, a fixed 15-digit number and an optional date. Owner direction: Zoho Books is a functional benchmark only (never a legal authority); ERPNext tax and accounting are reused; Core controls the supported jurisdictions; Bahrain is the first validated jurisdiction; the architecture stays extensible; no real merchant accounting or commercial eligibility is activated; no tax-engine rewrite; Motion System is not delayed. Nothing here is legal or tax advice.

How to read: each requirement has exactly one class.

- **Existing and exposed**: Core (and ERP where needed) supports it and Apple already uses it.
- **Existing but not exposed**: it works today and Apple does not use it yet.
- **Requires Core contract extension**: additive, optional fields or reads (Core deploys first; Apple sends only afterwards).
- **Requires ERP development**: ERP has no endpoint or behaviour for it (an ask on sfoulad/sedra-internal-contracts issue 39).
- **Future jurisdiction expansion**: only needed once a second jurisdiction is validated.

Paths are relative to `foulad/apps/backend/src/lib/foulad/` (L/) unless they start with `ERP:` (sfoulad/sedra-erp) or `APPLE:` (sfoulad/sedra-ios). Numbering follows the owner brief.

## Status counts

Counted from the tables below (69 requirements).

| Class | Count |
| --- | --- |
| Existing and exposed | 22 |
| Existing but not exposed | 5 |
| Requires Core contract extension | 26 |
| Requires ERP development | 11 |
| Future jurisdiction expansion | 5 |

## Key findings (what is wrong or risky today)

1. **Registration is one Bahrain-only record with no jurisdiction.** `settings.vat = { registered, number, effective_from, effective_to, updated_at, updated_by }` (`L/vat.ts`); Bahrain is implied by the tax region `bh` (`L/provision.ts`), the constant `VAT_NUMBER_RE`, and the audit text "NBR". Nothing names a country, authority or tax system.
2. **The 15-digit rule is a hardcoded constant copied in four places with a fifth disagreeing.** `L/vat.ts` `VAT_NUMBER_RE` (`^\d{15}$`), `L/customer-business.ts` (reuses it), `APPLE:Sources/SedraKit/Build15Store.swift` `VatNumber.isValid`, and the ERP profile check `ERP:profile.py` `VAT_RE = ^[0-9]{8,20}$` and Core's own ERP event check `L/erp/events.ts` `VAT_NUMBER_ERP = ^[0-9]{8,20}$`. The NBR number format itself is UNVERIFIED (not found on a fetched NBR page); 15 digits is Core's assumption.
3. **The rate is a constant in two systems and is not effective-dated.** Core `BAHRAIN_VAT_RATE = 10` (`L/provision.ts`, Medusa tax region default rate). ERP refuses any other rate (`ERP:profile.py` `vat.rate: only the Bahrain standard rate 10 is configured`) and has fixed templates `Bahrain VAT 10% Sales/Purchase` and `VAT Output 10%`/`VAT Input 10%` accounts (`ERP:business.py`, `adapter`). A rate change or a second country needs code in both.
4. **Checkout ignores the registration dates.** `registeredLines`/`vatRegistrationOf` use only the `registered` flag (`L/vat.ts`, `modules/tax-sedra/service.ts`). `effective_from`/`effective_to` are honoured by expenses (`vatStatusOn`) but not by carts: a future-dated or ended registration still follows the flag. Apple does not send the dates at all (`APPLE:Build15Store.swift` `setVatRegistration` sends `registered` and `number` only), so any registration made through the app has no `effective_from` and expense VAT is then refused (`vat_effective_from_required`). The owner saw an optional date in Build 57; the source at `be9c3a5` has none (UNVERIFIED which build).
5. **No registration history.** Each write overwrites `settings.vat`; the audit (`business.vat.set`) keeps only `registered` and `number_set`, never the number (by design), so the previous number and dates cannot be reconstructed.
6. **Product tax class does not exist in Core.** `product.upserted` always sends `tax_class: "standard"` (`L/erp/events.ts` comment: "Core has no per-product tax exemption today"). ERP supports `standard`, `zero`, `exempt` on items (`ERP:events.py` `TAX_CLASSES`, `ERP:adapter` item tax templates). Only quotation free-text lines carry a class (`L/capabilities/finance-quotations.ts`; `APPLE:QuotationsView.swift` Picker). Out of scope, reverse charge, import, export and place of supply do not exist in either system.
7. **ERP recoverability and expense sync (reused finding).** ERP posts every expense VAT to "VAT Input 10%" with a single `vat_amount`, so Core's `vat_recoverable: false` would be claimed as input VAT once synced; `expense.recorded` is not emitted by Core today (see the expense assessment, findings 1 and 4).
8. **VAT return is a preview, not a return.** `finance.erp_report vat` returns `output[]`, `input[]`, totals and `net_payable` with `filing_supported: false` (`docs/contracts/erp-finance-reports.md`; `ERP:reports.py` computes it from Tax accounts only). Zain's `finance-vat-return-readiness` (`L/workforce/finance-vat.ts`) builds a preview labelled "Bahrain NBR VAT return" with `lines: null`, `missing[]`, `filing_supported: false`, `not_a_filing: true`: the NBR form layout is not mapped (no `vat_return` report in `ERP:reports.py` `REPORTS`). The preview assumes calendar quarters (`previousQuarter`) whatever the business's period.
9. **Period closing is not handled by ERP at the version read.** Core accepts `finance.vat.close_period` (human approval, `vat.manage`) and queues `vat.period_closed`, and guards overlaps itself (`closedPeriodOverlapping`, `L/erp/purchasing.ts`). `ERP:events.py` `TYPES` has no `vat.period_closed` (nor `department.upserted`, `bank_account.upserted`, `bank.statement_imported`): such an event would be refused as unsupported. `docs/contracts/erp-purchasing.md` says period locking belongs to ERP. The deployed ERP version is UNVERIFIED.
10. **Supplier and customer tax facts are thin.** Customer business profile has `vat_number` (15 digits) and `cr_number` (`L/customer-business.ts`); no tax treatment, country or exemption. Suppliers have no master at all (expense assessment 1.1, 1.3).
11. **Zoho's own Bahrain help page still shows a 5% standard rate** (read 2026-12-11) while Core and ERP use 10% since 2022 (Core code comment) and the NBR overview found by search states 10%. This is why Zoho is a functional benchmark only: copy its structure, never its figures.

## Benchmark summary (paraphrased; Zoho is not a legal authority)

All Zoho facts were read on 2026-12-11. "Search summary" means the page was found and summarised by the search tool, not fetched in full.

| Topic | What Zoho Books does (paraphrase) | Source |
| --- | --- | --- |
| Organization location | The business location is chosen at setup and cannot be changed afterwards | https://www.zoho.com/us/books/help/vat-bh/ (search summary); Saudi: https://www.zoho.com/sa/books/help/vat-sa/set-up.html (search summary) |
| Tax settings (Bahrain) | Under Settings, Taxes: registration number, "VAT registered on" date (no VAT before it), "generate first return from" date, a reporting period, and an "international trade" switch that enables reverse charge | https://www.zoho.com/bh/books/help/vat-bh/set-up-taxes.html (fetched) |
| Rates and treatments | Standard, zero, exempt and out of scope; exempt and out of scope are picked on the transaction, not on the item | same page; items: https://www.zoho.com/bh/books/help/vat-bh/items.html (fetched) |
| Item tax | A tax is assigned per item and carried into new transactions; the page does not cover inclusive or exclusive pricing | items page (fetched) |
| Place of supply, reverse charge, international trade (Bahrain) | Options depend on the business location, the place of supply and the contact's treatment; sales to non-GCC customers zero-rated; domestic and cross-border reverse charge exist; imports are not covered | https://www.zoho.com/bh/books/help/vat-bh/vat-in-transactions.html (fetched) |
| Customer and supplier treatment (Saudi pattern) | Five treatments (registered or not in the country, registered or not in another GCC state, outside the GCC) plus place of supply | https://www.zoho.com/sa/books/help/vat-sa/customers-and-vendors.html (fetched). The Bahrain equivalent page returned 404: UNVERIFIED for Bahrain |
| Returns and payments (Saudi pattern) | A return is generated for a chosen period from all transactions; the next one cannot be generated until the previous is marked filed; marking filed only updates Zoho's status (the return is submitted separately), records a filing date and optional carry-forward; net VAT payable is paid through a paid-through account, a credit is recorded as a claim; VAT return report and an audit-file report | https://www.zoho.com/sa/books/help/vat-sa/vat-filing.html (fetched). Bahrain filing page returned 404: UNVERIFIED for Bahrain |
| UAE | Period monthly or quarterly as set by the authority; direct filing through the authority portal as a recognised integrator; adjustments in a limited box; locking a return stops edits in the period | https://www.zoho.com/ae/books/help/vat-uae/set-up-taxes.html (fetched) and https://www.zoho.com/ae/books/help/vat-uae/vat-return-filing.html (search summary) |
| Saudi e-invoicing | A separate e-invoicing toggle under Taxes and Compliance; Arabic and mandatory fields | https://www.zoho.com/sa/books/help/e-invoicing/ (search summary) |
| Standard rates shown | Bahrain page 5% (conflicts with the authority), UAE 5%, Saudi pages 5% in Books vs 15% in other Zoho help | pages above; treat as unreliable |

Authority facts needed (only these). `nbr.gov.bh` returned 403 to a direct fetch, so NBR facts come from search summaries of NBR and bahrain.bh pages, read 2026-12-11, and are UNVERIFIED for current thresholds and dates:

| Fact | Source | State |
| --- | --- | --- |
| Bahrain standard rate 10%; registration needed above BHD 37,500 annual supplies; VAT account number issued on registration | https://www.bahrain.bh/wps/portal/en/BNP/HomeNationalPortal/ContentDetailsPage (search summary) | UNVERIFIED (page not fetched) |
| Bahrain periods: quarterly standard; monthly above BHD 3 million; annual possible with approval under BHD 100,000; return due the last day of the month after the period; filed on the NBR eServices portal | https://www.nbr.gov.bh/VAT/vat_return_filing/when_to_file and https://www.nbr.gov.bh/publications/view/VAT_Return_Filing_Manual (search summary) | UNVERIFIED |
| Bahrain VAT account number format | not found | UNVERIFIED (Core assumes 15 digits) |
| UAE: TRN 15 digits; quarterly standard, monthly at AED 150 million turnover; due the 28th day after the period; filed on EmaraTax | https://u.ae/en/information-and-services/finance-and-investment/taxation/vat/filing-a-tax-return-for-vat and an FTA refund page (search summary) | UNVERIFIED (older FTA guides) |
| Saudi: standard rate 15%; monthly above SAR 40 million revenue, else quarterly; due the last day of the month after the period; the registration number length is not stated (only a 15-digit sample) | https://zatca.gov.sa/en/HelpCenter/guidelines/Documents/Guideline-For-Retail-Sector-under-VAT-Provisions.pdf and the SME guideline (search summary) | UNVERIFIED |
| Zero-rated and exempt categories, reverse charge rules per authority | not retrieved | UNVERIFIED: no category list or reverse-charge rule is to be coded from this page |

## 3. Tax jurisdiction

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 3.1 Explicit jurisdiction per registration | Requires Core contract extension | `settings.vat` has no country (`L/vat.ts`); Apple `VatRegistrationView.swift` shows none | Optional `jurisdiction` (ISO code) on the registration, defaulting to `bh` for the existing record | Contract extension |
| 3.2 Pick the jurisdiction with the shared SedraCountryPicker | Requires Core contract extension | A picker named `SedraCountryPicker` was not found in `APPLE:` (searched; only `PhoneCountry`, `OnboardingCountry` models) | Core publishes the tax jurisdiction list; Apple reuses its shared picker (UNVERIFIED to exist). With one enabled jurisdiction Apple shows it read-only | Roadmap (picker when two are enabled); Build 58 shows Core's single value |
| 3.3 Localised country name | Existing but not exposed | `CountryConfig.name {en, ar}` and public `GET onboarding/countries` (`L/onboarding/policy.ts`, `api/foulad/app/onboarding/countries/route.ts`) | Apple VAT screen does not use it | Build 58 |
| 3.4 Authority and tax system names shown | Requires Core contract extension | No `authority` or `tax_system` anywhere in `CountryConfig` | Core-supplied en and ar strings, e.g. authority and "VAT" label | Contract extension (Build 58 if Core deploys first) |
| 3.5 Registration-number validation maintained by Core | Requires Core contract extension | Constant `VAT_NUMBER_RE`, copied in Apple and ERP with a different rule (finding 2) | Core publishes the rule (`number_pattern`, example, en and ar help) from the jurisdiction catalog; clients display, Core enforces | Contract extension |
| 3.6 Distinct legal registration, tax registration, customer, shipping and place-of-supply countries | Requires Core contract extension | Legal: `foulad_business_profile.verified_identity.country_code` and `settings.country` (`L/shopper-phone/merchant-country.ts`); shipping: cart address (`openCartsFor`, `bh` only); customer: no country on the business profile; place of supply: nowhere | Keep these as separate fields; add place of supply only with the treatment model (section 11) | Roadmap |
| 3.7 Changing a jurisdiction never changes legal identity, currency or accounting configuration | Requires Core contract extension | Today `setVatRegistration` writes only `settings.vat` via `jsonb_set`; ERP profile fixes country "Bahrain" and currency BHD (`ERP:profile.py`) | Rule to keep when a jurisdiction field exists: the registration write touches no other setting; ERP must not re-provision on a jurisdiction change | Contract extension; test |
| 3.8 Core controls the supported jurisdictions | Requires Core contract extension | Platform `policy.countries` (only Bahrain) controls onboarding (`L/onboarding/policy.ts`); no tax capability flag per country | Add a per-country `tax` block with `enabled` and `validated`, edited only by platform admins | Contract extension |
| 3.9 Unverified countries are not operational | Existing and exposed | Only Bahrain in policy and Medusa tax regions; non-`bh` carts are not recalculated (`openCartsFor`) | Holds by default; keep as an explicit `validated` flag | Build 58 (keep) |

## 4. Multiple registrations per legal entity (architecture only)

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 4.1 Data model allows several registrations per business | Requires Core contract extension | One object in `settings.vat` | `tax_registration` rows, one marked primary; today's record maps to one row | Roadmap (data model) |
| 4.2 Accounting and routing contracts for several registrations | Requires ERP development | ERP company has one `tax_id` and one VAT flag (`ERP:business.py`, `sedra_vat_registered` site config); Core routes `order.invoiced` per business | Per-registration routing of documents and return lines; multi-company or multiple tax IDs in ERP | ERP request |
| 4.3 Not exposed until validated | Requires Core contract extension | No UI or capability for it | A `validated_for_multiple` gate in the jurisdiction catalog; APIs refuse a second active registration while off | Roadmap |

## 5. Registration lifecycle

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 5.1 States: not registered, registered, scheduled, deregistered | Requires Core contract extension | Derivable from flag and dates: `vatStatusOn` returns `never_registered`, `before_effective_from`, `after_effective_to`, `effective_from_unknown` (`L/vat.ts`) | Return an explicit `status` (`not_registered`, `scheduled`, `registered`, `deregistered`) in the view | Contract extension |
| 5.2 Effective dates (from and to) | Existing but not exposed | `POST .../vat` accepts `effective_from` and `effective_to` with validation; `vatReconciliationOf` flags expenses | Apple sends neither (finding 4) | Build 58 |
| 5.3 History of changes | Requires Core contract extension | Overwritten object; audit holds flags only | Append-only registration history rows with actor and time | Roadmap |
| 5.4 Audited | Existing and exposed | `business.vat.set`, class `sensitive`; number never stored in the audit (`vatAuditOf`) | None | Build 58 (keep) |
| 5.5 Completed orders, invoices and posted documents are never changed retroactively | Existing and exposed | Orders keep their tax lines; only open carts without a live payment session are recalculated (`recalcOpenCarts`); expenses are flagged, never changed | ERP posted documents follow ERP's own rule | Build 58 (keep) |
| 5.6 Checkout follows effective dates | Requires Core contract extension | `registeredLines` reads `registered` only (finding 4) | Tax provider evaluates `vatStatusOn` for the cart date; changes checkout behaviour, so R2 | Roadmap (separate PR; not Build 58) |
| 5.7 Approvals unchanged | Existing and exposed | Owner-only write (`tenantFor(..., "owner")`); AI cannot change it (`ACT_AS_DENIED_PERMISSIONS` includes `vat.manage`) | None | Build 58 (keep) |

## 6. Registration information

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 6.1 Registration number is a string, spaces and hyphens ignored | Existing and exposed | `normalizeVatNumber`; Apple `VatNumber.normalized` also converts Arabic digits | None | Build 58 (keep) |
| 6.2 Jurisdiction-specific validation | Requires Core contract extension | See 3.5 | Rule per jurisdiction from the catalog | Contract extension |
| 6.3 "Format check, not verified by the authority" wording | Existing but not exposed | Core already states it does not check that the number is registered (`L/customer-business.ts` comment) | Apple text says "Enter the 15-digit number from your NBR registration" and never says it is unchecked; no authority lookup exists | Build 58 |
| 6.4 Registration certificate in private document storage | Requires Core contract extension | Private store exists: `storeAttachment` (PNG, JPEG, PDF, 2 MB, SHA-256) and onboarding documents with retention (`L/onboarding/policy.ts`) | Link a document to the registration (`certificate_attachment_id`), manager and owner read only, never the media library | Contract extension |
| 6.5 Number never printed in logs or audit | Existing and exposed | `vatAuditOf` | None | Build 58 (keep) |

## 7. Rates and treatments

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 7.1 Standard rate (Bahrain) | Existing and exposed | Medusa tax region default rate 10% (`L/provision.ts`); ERP templates | Constant, not data (finding 3) | Build 58 (keep) |
| 7.2 Zero-rated and exempt on quotation lines | Existing and exposed | `tax_class` standard, zero, exempt (`L/capabilities/finance-quotations.ts`); ERP item templates | Not available for products or checkout (8.1) | Build 58 (keep) |
| 7.3 Reduced rate | Requires Core contract extension | None. Whether Bahrain has any reduced rate is UNVERIFIED | Rate table must allow several named rates per jurisdiction | Roadmap |
| 7.4 Out of scope and reverse charge | Requires ERP development | `ERP:events.py` `TAX_CLASSES` = standard, zero, exempt only | New treatments in ERP, then Core | ERP request |
| 7.5 Zero, exempt and out of scope kept distinct | Requires Core contract extension | Distinct for quotation lines only; expense view uses `vat_treatment` of its own (`none`, `recoverable_input_vat`, `non_recoverable_vat`) | One treatment enum shared by expenses, products, quotations | Contract extension |
| 7.6 Effective-dated rates | Requires ERP development | ERP refuses any rate but 10; Core has one default rate | Rate table with `effective_from`/`effective_to`; ERP templates per period | ERP request; Core roadmap |
| 7.7 No percentages in Apple | Existing and exposed | Apple shows VAT amounts from Core and ERP (`QuotationsView`, `OrdersViews`, `OrderDocuments`); no rate string found in `APPLE:SedraApp/Sources` (searched `10%`) | Keep; Apple never computes tax. Other localised strings UNVERIFIED | Build 58 (keep) |
| 7.8 Historical rates preserved on documents | Existing and exposed | Order tax lines store the rate used; ERP posted documents | A rate change must never recompute them | Build 58 (keep) |

## 8. Product tax configuration

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 8.1 Product tax class (standard, zero, exempt) | Requires Core contract extension | `tax_class` hardcoded `standard` on `product.upserted` (`L/erp/events.ts`); ERP stores `sedra_tax_class` | Optional `tax_treatment` on products and variants, sent to ERP and used by the Sedra tax provider; the unregistered rule stays "no VAT" | Roadmap (after 7.5) |
| 8.2 Category-level default | Requires Core contract extension | Medusa has tax classes and rate rules but Sedra uses only the region default rate (searched `L/` and `modules/`); not tested | Prefer product-level first; category default later | Roadmap |
| 8.3 Shipping tax | Existing and exposed | Shipping follows the storefront's business (`registeredLines`) | None | Build 58 (keep) |
| 8.4 Marketplace lines per vendor business | Existing and exposed | Each line follows its product's business (`registeredLines`) | None | Build 58 (keep) |

## 9. Customer and supplier tax treatment

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 9.1 Customer company, CR and VAT number | Existing but not exposed | `customers.kind.set` and `customers.business.create` take `vat_number` (15 digits) (`L/customer-business.ts`); no Apple use of `vat_number` found in `APPLE:Sources` or `SedraApp/Sources` | Apple screens for it | Build 58 (only if already planned; not tax-specific) |
| 9.2 Customer tax treatment and country | Requires Core contract extension | Profile has company, CR, VAT, address, terms only | Optional `tax_treatment` (registered, not registered, other-jurisdiction registered, outside) and `country`; Zoho's five Saudi treatments are a pattern, not a rule | Roadmap |
| 9.3 Supplier VAT number and treatment | Requires ERP development | No supplier master; supplier VAT lives on the expense row only (expense assessment 1.3, 4.5) | Supplier master with VAT, treatment and country | ERP request (existing ask 1) |
| 9.4 Exempt or special customers | Future jurisdiction expansion | None | Authority-specific lists UNVERIFIED | Roadmap (later) |

## 10. Pricing inclusive and exclusive

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 10.1 Website checkout | Existing and exposed | Prices exclusive, VAT added on top for registered businesses (`modules/tax-sedra/service.ts`); inclusive lines handled in reports (`L/reporting.ts` `is_tax_inclusive`) | Inclusive pricing is not offered | Build 58 (keep) |
| 10.2 Choose inclusive or exclusive per business or channel | Requires Core contract extension | None | Optional `price_basis` setting with Medusa price preferences; ERP calculates; only for channels below | Roadmap |
| 10.3 Marketplace | Existing and exposed | Same provider, per line | Follows 10.2 later | Build 58 (keep) |
| 10.4 Quotations and invoices | Existing and exposed | ERP is the calculator; Core sends no totals (`L/erp/quotations.ts`, `docs/contracts/erp-quotations.md`) | None | Build 58 (keep) |
| 10.5 Manual orders, POS, vending | Requires Core contract extension | Manual order creation (`L/capabilities/orders-manage.ts`) shows no tax handling (searched); vending tax is not covered in `L/devices.ts` | Verify tax integration first; offer a basis only for channels with a verified path | Roadmap (UNVERIFIED) |

## 11. International trade

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 11.1 Export zero-rating | Requires ERP development | ERP has zero class, no destination logic | Treatment chosen per document, not inferred from the country | ERP request |
| 11.2 Import VAT and reverse charge | Requires ERP development | Not in ERP (finding 6) | Treatments and accounts | ERP request |
| 11.3 Place of supply | Future jurisdiction expansion | Nowhere in Core or ERP; Zoho models it for GCC | Needed only with a second jurisdiction | Roadmap |
| 11.4 Not inferred from the country alone | Existing and exposed | Core charges VAT by the seller's registration, not by the buyer's country; only `bh` carts exist | Keep as a rule | Build 58 (keep) |
| 11.5 Cross-border checkout | Future jurisdiction expansion | Medusa region covers `bh` only (`L/provision.ts`) | Regions and treatments per jurisdiction | Roadmap |

## 12. Reporting configuration

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 12.1 Reporting frequency per registration | Requires Core contract extension | None stored; Zain assumes calendar quarters (`previousQuarter`) | Optional `reporting_frequency` (`monthly`, `quarterly`, `annual`) set by the merchant (authority assigns it) | Contract extension |
| 12.2 First period and period dates | Requires Core contract extension | None | `first_period_start`; periods derived from frequency | Contract extension |
| 12.3 Deadlines per jurisdiction | Future jurisdiction expansion | None; authority rules UNVERIFIED | Catalog rule (days after period end), never hardcoded | Roadmap |
| 12.4 Closed and filed periods preserved | Requires ERP development | Core guards overlap (`closedPeriodOverlapping`); ERP has no handler (finding 9) | ERP period lock and refusal reason | ERP request |

## 13. Returns and payments

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 13.1 Prepare: VAT position from the ledger | Existing and exposed | `finance.erp_report vat` (feature `vat_reports`); Zain preview; `APPLE:ErpReportsView.swift` shows output, input and net with "not a filed return" | None | Build 58 (keep) |
| 13.2 NBR form lines | Requires ERP development | `lines: null`, `missing[]` in the preview; no `vat_return` report | ERP `vat_return` with the official box layout, validated against the NBR form | ERP request (issue 39) |
| 13.3 Close period and record the filing reference | Existing but not exposed | `finance.vat.close_period` (approval, `vat.manage`, `return_reference`); no Apple use found | Apple surface; the ERP effect is 12.4 | Build 58 only as a read-only note; action after 12.4 |
| 13.4 Adjustments | Requires ERP development | Report has no adjustment lines | Adjustment entries in ERP | ERP request |
| 13.5 Payable or refundable and payment or refund recording | Requires ERP development | `net_payable` only; `purchase.paid` is for supplier bills | Tax payment and refund events against a period | ERP request |
| 13.6 Return status and filing reference view | Requires Core contract extension | Only the outbox event exists | Read of closed periods with state and reference | Contract extension |
| 13.7 Bahrain return stays marked not mapped to the NBR form; no claim of automated filing or compliance | Existing and exposed | `filing_supported: false`, `not_a_filing: true`, disclaimer en and ar (`L/workforce/finance-vat.ts`); entitlement text "Not a filed return and not tax advice" | Keep verbatim | Build 58 (keep) |
| 13.8 Submission through an authority portal | Future jurisdiction expansion | Not built; authority APIs UNVERIFIED (Zoho files directly with the UAE portal only) | Not planned for Bahrain | Roadmap (later, per authority) |

## 14. Zain

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 14.1 Existing finance skills on VAT | Existing and exposed | `finance.vat_return_readiness`, `finance-data-integrity`, `finance-month-end-close` | Apple renders advice and prepared actions | Build 58 (keep) |
| 14.2 Possible from authoritative records | Existing and exposed | Ledger totals and outbox state only; never invents rates, numbers or obligations | Quarter assumption (finding 8) must read the stored frequency once it exists | Build 58 (keep) |
| 14.3 Registration and deadline reminders | Requires Core contract extension | No frequency or deadline data | Deterministic skill after 12.1 and 12.3 | Roadmap |

## 16. Integrity

| Requirement | Status | Evidence | Gap | Placement |
| --- | --- | --- | --- | --- |
| 16.1 Tenant isolation | Existing and exposed | `tenantFor`, tenant-scoped SQL, `settings.vat` on the tenant row | New rows carry `tenant_id` and the standard isolation test | Build 58 (keep) |
| 16.2 Permissions | Existing and exposed | Registration write owner only; VAT read viewer and above, not vendor seats; `vat.manage` manager default | New reads follow the same roles | Build 58 (keep) |
| 16.3 Closed periods | Requires ERP development | See 12.4 | Refusal reason | ERP request |
| 16.4 Certificate storage and evidence retention | Requires Core contract extension | Native plan 19.11 O5 and 19.11.1: per-jurisdiction retention configuration (Bahrain 10 years, 15 for real estate per the owner's statement of NBR guidance), legal holds, hash checked on read, append-only posted documents; none built | Registration history, certificates and period filings join the retention policy; periods are configuration, not code | Roadmap (with EXR-30) |

## 17. Test needs (synthetic businesses only)

Existing coverage: `__tests__/vat-registration.unit.spec.ts` (93 mentions), `expense-vat-by-date.unit.spec.ts`, `erp-closed-period.unit.spec.ts`, `zain-skills.unit.spec.ts`, `customer-classification.unit.spec.ts`, `checkout-policy.unit.spec.ts`. Cases to add with each change:

| Case | Expected |
| --- | --- |
| Existing Bahrain record maps to one registration, `jurisdiction: bh`, old fields unchanged in GET | Backward compatible |
| Two jurisdictions: per-jurisdiction number rule accepts and refuses | Core error with `reason`, en and ar |
| Unvalidated jurisdiction supplied by a client | Refused; Bahrain behaviour unchanged |
| Jurisdiction change leaves legal identity, currency and accounting profile untouched | Byte-equal other settings |
| Lifecycle: scheduled, registered, deregistered by date; `effective_to` with `registered: true` | Status and refusal reasons |
| Completed orders, invoices and posted documents after a registration change | Tax lines and totals unchanged |
| Cart dated before `effective_from` or after `effective_to` | No VAT (after 5.6) |
| Treatment distinctness: zero, exempt, out of scope each post and report separately | Separate figures |
| Effective-dated rate: document keeps the rate of its date | Historical preservation |
| Inclusive versus exclusive on website, marketplace, quotation, invoice | Same net, tax, gross to the fils |
| Frequency, first period and deadline per jurisdiction; no assumed quarter | Skill reads stored frequency |
| Closed and filed period refuses a posting; the refusal reason is stable | After ERP 12.4 |
| Tenant A cannot read or write tenant B registrations or certificates | Same `not_found` |
| Vendor seat cannot read registrations | 403 |
| Certificate upload: type, size, hash; replace refused once a return references it | Evidence rules |
| Retention hold blocks deletion of certificate and history | Audited |
| Audit never contains the registration number | Test on `vatAuditOf` shape |
| Zain: no invented rate, number or deadline with missing data | Silent or "not available" |
| Real merchant accounting activation and commercial eligibility stay off | Gates untouched |

## Proposed data model sketch (additive, backward compatible)

Not built; names are proposals for Sedra Core review.

- **`tax_registration`** (tenant-scoped): `id`, `tenant_id`, `jurisdiction_code` (ISO alpha-2, lower case), `authority_key`, `number` (string, normalized by the jurisdiction rule), `status` (`not_registered`, `scheduled`, `registered`, `deregistered`, derived from dates), `effective_from`, `effective_to`, `reporting_frequency` (nullable), `first_period_start` (nullable), `certificate_attachment_id` (nullable, private store), `is_primary`, `created_at`, `created_by`, plus an append-only `tax_registration_history` (`registration_id`, `changed_at`, `changed_by`, `before`, `after` with the number masked in audit copies, `reason`).
- **Jurisdiction catalog (owned by Core, platform-admin edited, in policy beside `countries`)**: `code`, `name {en, ar}`, `authority {en, ar}`, `tax_system {en, ar}` (for example VAT), `enabled`, `validated`, `number_rule {pattern, example, help {en, ar}}`, allowed `reporting_frequencies`, `deadline_rule`, `retention` (per native plan 19.11.1), `treatments[]`, `rates[]`.
- **Rate table**: `jurisdiction_code`, `treatment_key`, `name {en, ar}`, `rate` (decimal string), `effective_from`, `effective_to`. A document stores the rate it used; a new row never rewrites an old document.
- **Treatments**: `standard`, `reduced`, `zero_rated`, `exempt`, `out_of_scope`, `reverse_charge`, each with a flag for whether it is recoverable and whether it appears on the return; Bahrain starts with the ones ERP supports (`standard`, `zero_rated`, `exempt`).
- **Backward compatibility**: `settings.vat` stays the source for existing readers. A read-only mapping presents today's `{ registered, number, effective_from, effective_to }` as one `tax_registration` with `jurisdiction_code: "bh"`; `GET/POST .../vat` keep their shapes and gain optional fields; the new table is introduced only when history or a second jurisdiction is needed (a data-model change needs a generated migration, never hand-written). Medusa's tax module stays the checkout engine; no engine rewrite.

## Proposed Build 58 slice (only what exists and is verified)

Apple only, no behaviour change in Core unless the optional Core read in item 2 deploys first.

1. Relabel "VAT Registration" to "Taxes and Compliance" (en and ar via Core strings where supplied); one section "Registration".
2. Show the Core-supplied jurisdiction, authority and tax system. Today Core supplies only the country name (`onboarding/countries`); authority and tax system need the optional additive read (item 3 of the Core changes below). If it is not deployed, show the country name only and do not hard-code authority text in Apple.
3. Registration number with Core's rule and the wording "Format check only; not verified by the authority" (en and ar). Keep the existing 15-digit local check as the Bahrain fallback until Core publishes the rule.
4. Effective date field (`effective_from`, and `effective_to` when switching off), already accepted by Core; show `needs_effective_from` and `expenses_to_review` that Core already returns.
5. Honest advanced sections: reporting frequency, rates, treatments, certificates, additional registrations and VAT returns are either hidden or shown disabled with "Not available yet"; no non-functional control. The existing ledger VAT report screen and its "not a filed return" note stay as they are.
6. No percentages, no rate or deadline typed in Apple, no claim of filing or compliance.

Not in Build 58: jurisdiction picker with several choices, multiple registrations, rate or treatment editing, product tax class, certificate upload, close period action, inclusive pricing, Core changes to checkout behaviour.

## Additive Core contract changes (all optional, backward compatible)

Names are proposals; none exists today. Core deploys before Apple sends.

1. `GET/POST /businesses/{t}/vat` (and `checkout-settings.vat`): add `jurisdiction`, `status`, `reporting_frequency`, `first_period_start`, `certificate_attachment_id`; request fields optional; existing fields and defaults unchanged; unknown or non-validated jurisdictions refused with a stable `reason`.
2. Business profile or `GET .../vat`: add `jurisdiction_info { code, name {en, ar}, authority {en, ar}, tax_system {en, ar}, number_rule { pattern, example, help {en, ar} }, validated }`, taken from the Core catalog.
3. New read `GET /tax/jurisdictions` (supported list for the picker), no secrets, public subset like `onboarding/countries`.
4. `tax_registration` list and history reads (roadmap); certificate upload through the existing private-store technique.
5. Optional product `tax_treatment`, customer `tax_treatment` and `country`, quotation line treatment widened to the shared enum (roadmap, after ERP).
6. A read of closed or filed periods with `return_reference` and state.
7. Rule, not a field: the registration write must touch only registration settings; checkout evaluates effective dates only in a separate reviewed change (R2).

Risk level for this page: R0 (docs). Later changes: items 1 to 3 R1 (additive, no behaviour change); item 4 R2 (data model, retention); checkout date evaluation (5.6) and any rate or treatment change R3 (money and tax). Minimum tests and reviews per `sedra-quality-gates` at that point.

## ERP asks (to be posted on sfoulad/sedra-internal-contracts issue 39 by the coordinator)

1. Period lock: handle `vat.period_closed` (and the other unsupported purchasing and banking event types listed in finding 9, or confirm the deployed version does), with a stable refusal reason for postings dated in a closed period.
2. `vat_return` report matching the official NBR form box layout and rules, validated against the form, with adjustments, payable and refundable, filing reference and status; confirm the form version.
3. Treatments: `out_of_scope`, `reverse_charge`, import and export handling; effective-dated rates and templates replacing the fixed 10% (profile `vat.rate` and the "VAT Input/Output 10%" accounts).
4. Per-business tax ID and jurisdiction: country and currency not fixed to Bahrain and BHD; a path for several tax registrations (multi-company or multiple tax IDs) once Core validates the contract.
5. Tax payment and refund recording against a return period.
6. Supplier master with VAT number, treatment and country (existing expense ask 1); non-recoverable VAT posting (existing expense ask 3).
7. Align the VAT number rule: ERP accepts 8 to 20 digits; Core and Apple 15. Core will publish the rule; ERP should validate by the same catalog value, not its own regex.
8. Place of supply on documents (future).
9. Confirm the deployed ERP version equals the repository state read here (UNVERIFIED).

## Risks

- **Silent behaviour change**: making checkout follow effective dates (5.6) changes what shoppers are charged; ship separately, behind review, with an owner decision on how to treat existing registrations without dates.
- **Existing records without `effective_from`**: expense VAT is already refused for them; Build 58 asks for the real date, and nothing invents one.
- **Rule drift**: five copies of the number rule and two copies of the rate; a Core catalog must become the only source, with ERP and Apple reading it.
- **Authority facts**: thresholds, deadlines, number formats and zero-rated lists are UNVERIFIED and change; they must be configuration reviewed by the owner or an accountant, never code, and never described to merchants as advice.
- **Zoho misread as authority**: its Bahrain page shows 5%; copy its structure only.
- **Return false confidence**: the preview and close action can read as filing; the "not a filing" wording stays; closing without ERP support (finding 9) would queue an event ERP refuses.
- **Scope creep into a tax engine**: keep Medusa and ERPNext as engines; Core holds catalog, registration and presentation only.
- **Retention and evidence**: certificates and history must follow plan 19.11 before any deletion path exists; no paid storage or service is implied.
- **Activation**: real merchant accounting and commercial eligibility stay off; tests use synthetic businesses.

## Unverified

- Zoho Bahrain customer-and-vendor and filing pages (404); several Zoho facts are from search summaries as marked; Zoho behaviour was not tested in an account.
- All NBR, FTA and ZATCA facts above (direct NBR fetch returned 403; summaries only): rates, thresholds, deadlines, number formats, zero-rated and exempt categories, reverse charge.
- That the NBR VAT account number has 15 digits.
- Apple behaviour beyond the files read (no device run): which build showed the effective date; whether a shared `SedraCountryPicker` exists.
- The deployed ERP version and whether it handles `vat.period_closed`.
- Manual-order, POS and vending tax behaviour; Medusa product-level tax class use.
