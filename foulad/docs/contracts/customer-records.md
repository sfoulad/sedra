# Customer records: notes, consent and block (merchant app API)

Answers Apple's request (issue 39, Build 51, item 3). Additive; the route already existed, the rules below are now explicit.

`PATCH` (or `POST`) `/sedra/app/businesses/{tenant}/customers/{id}`; read with `GET` on the same path (`notes`, `marketing_consent`,
`relationship_status`). Vendor seats are refused.

- **Permission key**: `customers.manage`, default manager; the owner can grant or withdraw it per person. Without it: 403
  `forbidden`, `details.reason: permission_required`, `details.permission: customers.manage`. Owners always hold it.
- **Notes**: `notes` (up to 4000 characters or null). Private to the business.
- **Marketing consent**: the customer gives it in their own account preferences. Staff cannot give it: `marketing_consent: true`
  is refused (400, request validation) and through the capability pipeline 403 `forbidden`, `reason: consent_customer_only`. Staff can
  record a withdrawal with `marketing_consent: false` and `reason`.
- **Block**: `status: "blocked" | "active"`. Blocking needs `reason`.
- **Reason codes** (`reason`, required for a withdrawal or a block, otherwise 400 `invalid_input`, `reason: reason_required`):
  `customer_request`, `abuse`, `fraud_risk`, `chargeback_risk`, `staff_error`, `other`. Stored in the audit log only; never shown to the customer.
- Every change is audited (`customers.relationship.update`) with the fields changed and the reason code.
- MCP: `customers.notes.update` stays notes-only (operator and above); consent and block are app-only.
