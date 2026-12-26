# Customer records: notes, consent and block (merchant app API)

Answers Apple's request (issue 39, Build 51, item 3). Additive; the route already existed, the rules below are now explicit.

`PATCH` (or `POST`) `/sedra/app/businesses/{tenant}/customers/{id}`; read with `GET` on the same path (`notes`, `marketing_consent`,
`relationship_status`). Vendor seats are refused.

- **Permission key**: `customers.manage`, default manager; the owner can grant or withdraw it per person. Without it: 403
  `forbidden`, `details.reason: permission_required`, `details.permission: customers.manage`. Owners always hold it.
- **Notes**: permission `customers.notes`, which follows `customers.manage` unless granted or withdrawn on its own.
- **AI and API credentials**: record changes need the `customers:write` scope; `customers:read` only reads.
- **Notes**: `notes` (up to 4000 characters or null). Private to the business.
- **Marketing consent**: the customer gives it in their own account preferences. Staff cannot give it: `marketing_consent: true`
  is refused (400, request validation) and through the capability pipeline 403 `forbidden`, `reason: consent_customer_only`. Staff can
  record a withdrawal with `marketing_consent: false` and `reason`.
- **Block**: `status: "blocked" | "active"`. Blocking needs `reason`.
- **Reason codes** (`reason`, required for a withdrawal or a block, otherwise 400 `invalid_input`, `reason: reason_required`):
  `customer_request`, `abuse`, `fraud_risk`, `chargeback_risk`, `staff_error`, `other`. Stored in the audit log only; never shown to the customer.
- Every change is audited (`customers.relationship.update`) with the fields changed and the reason code.
- MCP: `customers.notes.update` stays notes-only (operator and above); consent and block are app-only.

## Contact details of a business-held customer: `customers.contact.update`

Added 2026-12-16 (additive; capability invoke and MCP tool `customers_contact_update`; no new route, no migration).

- Input: `customer_id` and at least one of `first_name`, `last_name`, `email`, `phone` (null clears an email, which is replaced by the reserved placeholder address, or a phone). Native `updateCustomersWorkflow`.
- Scope of the edit: only a customer record this business created itself (`customers.business.create` or staff entry): no Sedra account (`has_account` false), `metadata.sedra_created_by_business` equal to this business, linked to no other business. A customer with their own Sedra account is a platform-wide identity whose email and phone are verified by the customer at sign-in (OTP or provider); a business cannot change it: 409 `customer_owns_identity`. Contact held by a business is unverified by definition, so no OTP applies and none is bypassed.
- Errors: 404 (customer of another business), 403 `manager_required` or `permission_required` (`customers.manage`, default manager; vendor seats refused), 400 `invalid_email` / `invalid_phone` (`field`), 409 `contact_in_use` (another customer of this business has that email, compared case-insensitively, or that phone; email and phone are both checked; the message is generic and never reveals whether the contact exists in another business).
- AI assistants and integrations can only propose it (approval, runs as the approving person). Audit action `customers.contact.update` with the field names only, never the values. The books' party master is refreshed through the existing flag-gated `customer.upserted` emitter (no new event).
- Shopper session listing is not offered: a shopper session is a signed token plus one per-customer "valid after" marker (`sedra_tokens_valid_after`); there is no per-session record to list. Ending every session already exists (`POST /customer/account/sessions/revoke`). A per-device list would need a new session store and is an owner decision.

Decision, audit: `customers.contact.update` records the field names changed, never the old or new values (privacy: contact data does not enter the audit log). There is deliberately no before/after diff; the change history of the values is not kept by Core.
Clearing an email that is already the reserved placeholder is a no-op (`changed: false`).

Phones are stored and compared as digits with a leading `+` (spaces, hyphens and brackets are dropped), so `+973 3555 0100` and `+97335550100` are the same number. A database uniqueness refusal (another business's record holds the email) is answered with the same generic `contact_in_use`; the underlying error names the email and is never returned. `dry_run` only previews the field names and queries nothing, so it cannot reveal another business's contacts. Integration proof: `integration-tests/http/customer-contact-edit.spec.ts`.
