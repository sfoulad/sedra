# Country-aware tax and compliance roadmap (Core)

Status: roadmap record, 2026-12-11. Source: [tax-compliance-gap-assessment.md](tax-compliance-gap-assessment.md), which holds the evidence for every line. Ids (TXR-nn) are local to this file, are not PMO tasks, and are not commitments or approvals. Issue 39 means sfoulad/sedra-internal-contracts#39. ERP dependencies are asks until ERP confirms them. No paid service is implied. Authority facts (rates, thresholds, deadlines, number formats) are UNVERIFIED configuration for the owner or an accountant to confirm; this is not tax advice. Real merchant accounting activation and commercial eligibility stay off; Motion System is not delayed.

## Build 58 (Apple shows what exists; Core changes optional and additive)

- TXR-01 Relabel to "Taxes and Compliance"; show the Core-supplied country name; registration number with the "format check, not verified by the authority" wording; effective date (`effective_from`, `effective_to`) which Core already accepts; hide or disable advanced sections honestly. No Core change.
- TXR-02 Optional additive Core read: `jurisdiction_info` (authority, tax system, number rule) on `GET .../vat`. Apple shows it only when present.
- TXR-03 Keep the "not a filed return" wording and the ledger VAT report as they are.

## Core, additive (no change to checkout behaviour)

- TXR-10 Jurisdiction catalog in platform policy (`enabled`, `validated`, names, authority, tax system, number rule); `GET /tax/jurisdictions`; Bahrain is the only validated entry. One source for the number rule, replacing the copies in Core, Apple and ERP.
- TXR-11 Registration view with `jurisdiction`, derived `status`, `reporting_frequency`, `first_period_start`; today's record presented as one Bahrain registration; old fields unchanged.
- TXR-12 `tax_registration` and history rows (generated migration), certificate in the private document store, retention and legal hold per native plan 19.11.1.
- TXR-13 Read of closed or filed periods with reference and state.

## Needs Core and review first (R3, behaviour changes)

- TXR-20 Checkout and expenses evaluate effective dates through one function; owner decision on registrations without a date.
- TXR-21 Shared treatment enum (standard, reduced, zero_rated, exempt, out_of_scope, reverse_charge); product and customer `tax_treatment`; rate table with effective dates. Medusa stays the checkout engine.
- TXR-22 Inclusive or exclusive price basis, only for channels with a verified tax path (website, marketplace first; manual orders, POS and vending after verification).
- TXR-23 Zain: deadline and frequency awareness from stored data only.

## Needs ERP first (asks on issue 39)

- TXR-30 `vat.period_closed` handling and a period lock refusal reason.
- TXR-31 `vat_return` report matching the official NBR form, with adjustments, payable or refundable, filing reference and status.
- TXR-32 Out of scope, reverse charge, import and export treatments; effective-dated rates; country and currency not fixed to Bahrain and BHD.
- TXR-33 Tax payment and refund recording; supplier master with VAT data; non-recoverable VAT posting.
- TXR-34 Several tax registrations per legal entity (routing and accounting contract), exposed only after validation.

## Jurisdiction expansion (UAE, Saudi Arabia, later others)

Each jurisdiction is added as catalog data after validation, never inferred from Zoho Books. Prerequisites for every new jurisdiction:

1. The Bahrain slice (TXR-10 to TXR-13) is live and its tests pass.
2. Owner or accountant verification of the authority's rules from official sources: registration number format, standard and other rates, zero-rated and exempt categories, reverse charge, filing frequency and thresholds, deadlines, evidence retention. Initial benchmark leads (UNVERIFIED): UAE FTA, 15-digit TRN, quarterly or monthly, 5% standard in Zoho pages; Saudi ZATCA, 15% standard, monthly or quarterly.
3. ERP supports the currency, tax templates, accounts, return form and period lock of that jurisdiction (TXR-32, TXR-30, TXR-31 equivalents).
4. Treatments and place of supply (TXR-21; GCC place of supply, TXR-40) validated for that jurisdiction.
5. Country enabled and `validated` by a platform admin; unverified countries stay non-operational.
6. For Saudi Arabia specifically, e-invoicing requirements (Arabic content, mandatory fields, authority integration) are a separate decision and are UNVERIFIED here; for the UAE, authority-portal filing is an optional later integration, not assumed.

- TXR-40 Place of supply and cross-border trade (GCC); customer exemptions; authority submission integrations (per authority, only if officially available).
