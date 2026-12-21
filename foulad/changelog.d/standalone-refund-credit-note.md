Standalone refunds (offline `payments.refund_record` or gateway, no return, cancellation or reversal) now send `payment.refunded` with `invoice_ref` and exact `tax_lines`

- ERP issues the credit note from the pair; `external_refund` stays optional (still sent for portal-recorded refunds). Refunds that follow a return or cancellation, pre-ledger orders and reversals are unchanged on the wire. Cumulative standalone refunds above the invoice total are refused in Core.
- Same flags and gates as before (nothing is sent while the ERP sync is off); event id and stored payload rules unchanged. Tests: `erp-external-refund-event.unit.spec.ts`, `erp-client.unit.spec.ts` (refund 422 codes), offline-payments-reversal and external-refund-record integration specs.
