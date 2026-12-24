erp: hold confirmed external refund credits

- Confirmed external refunds are held (`erp_refund_credit_fault`) instead of being sent to the ledger with `invoice_ref` and `tax_lines`, until the ERP money-only credit note is fixed. Held rows keep the event and are never released automatically.
