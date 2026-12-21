entitlements: plan gates apply only to new merchant-initiated records

- Plan gating (`not_in_plan`) now covers only creating new records for a feature the plan lacks: new expenses, quotations, supplier bills, suppliers, bank accounts and bank statement imports. Existing obligations, settlements and corrections are never plan-gated: supplier payment, return and refund, bank clearance, VAT period close, and correcting or deleting an existing expense. Reads and exports are never gated.
- Custom admin allowances on accounting features now require `expires_at`; a past `expires_at` is refused (`override_expired`, `override_needs_expiry`). Every set, change and removal is already audited (`admin.entitlements.set`).
- Additive on the wire: no capability, route or response shape added or removed. `features.invoices_full` backs read capabilities only; nothing to gate.
