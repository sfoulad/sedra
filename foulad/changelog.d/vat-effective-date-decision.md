tax: VAT follows the registration's effective dates at checkout and in the ledger profile

- One decision function (`lib/foulad/tax-decision.ts`) now decides whether a business is VAT registered on a date. A registration scheduled for the future is no longer charged before `effective_from`; a deregistered business is not charged on supplies after `effective_to`. Businesses with a plain registered flag and no dates behave exactly as before (registered from the beginning for sales); expenses keep the unknown rule for a missing start date.
- Additive: `GET /store/foulad/tenant` `vat_status`; `vat_registered` and `charges_vat` now follow the decision for today (false while scheduled or after deregistration).
- Refunds and corrections keep the original supply's tax. The ERP profile carries the decision for today. A daily job (`sedra-tax-date-sync`) follows registrations that start or end today. No flag, no migration.
