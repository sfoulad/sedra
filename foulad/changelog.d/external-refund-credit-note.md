erp: credit-note data for refunds recorded outside Sedra

- The `payment.refunded` ERP event of a refund recorded at the provider portal (`payments.refund_record_external`) now also carries `invoice_ref`, `tax_lines` (exact decimal strings, proportional share of the invoice, `[]` without tax data) and `external_refund` (`provider`, `provider_refund_reference`, `confirmed_at`, `confirmation_source`). ERP issues the credit note from them; Core issues none.
- Additive: gateway and offline refund events are unchanged. Emitted only once the refund is confirmed, once per refund (same event id), under the existing ERP flags (still off). No migration, no VAT effective-date change.
