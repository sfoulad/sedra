# Customer data retention (D15)

On by default with `SEDRA_CUSTOMER_AUTH_V2` unset or `1` (daily job `sedra-customer-lifecycle`, `apps/backend/src/jobs/customer-lifecycle.ts`; inert only when opted out with `0`).
Constants live in `apps/backend/src/lib/foulad/customer-lifecycle.ts`.

| Data | Rule |
| --- | --- |
| Customer account | Closed after 24 months without a sign-in (`INACTIVE_CLOSE_MONTHS`), 30 days after a notice (`INACTIVE_NOTICE_DAYS`). A sign-in after the notice cancels it. Closing = the customer's own erasure: name, email, phone, addresses and sign-in methods are removed; orders, reservations and payment records stay (law, merchant books). |
| Notice | Sent 30 days before closure through the existing transactional email path, to a VERIFIED email only (an email a sign-in method proved), and recorded (`sedra_closure_notice_at`, audit `customer.lifecycle.closure_notice`). SMS is not used (paid; production SMS is off). An account with no verified email (for example phone only) is NEVER auto-closed (owner decision): it stays until the customer deletes it themselves through the existing deletion path (strong sign-in). The 12 month purge of its sign-in security records and the keeping of transaction records still apply. |
| Transaction records | Never deleted or anonymised by closure, deletion or the purge: orders, payments, refunds, payment records, invoices and receipts, reservations and the audit entries tied to them. The lifecycle job may write only `customer` (markers), `foulad_audit_log` (customer sign-in entries only) and `foulad_sms_counter`; `assertLifecycleSql` refuses any other table and unit tests prove it. Account closure is `customers.eraseCustomer` and removes exactly: the customer's sign-in methods (auth identities), saved addresses, and the customer row's name, email, phone and company (replaced by an `erased.<random>@customers.sedra.invalid` pseudonym and an `sedra_erased_at` marker); on each business relationship it sets status `erased` and clears notes, communication preferences and loyalty. Nothing else is touched. Last-sign-in is re-checked at closure time. |
| Sign-in security records | Customer sign-in and linking audit entries (masked numbers, reason codes) and SMS counters: purged after 12 months (`SIGN_IN_RECORD_RETENTION_MONTHS`). Other audit entries are not touched by this job. |
| Hold | `SEDRA_RETENTION_HOLD=1` pauses closures and purge platform-wide; `metadata.sedra_retention_hold=true` on a customer exempts that customer. Record the legal or security reason and the owner approval in the hold's ticket before setting either. |
| Marketing | No consent by default (`marketing_consent` false); sign-in never sets it; opt-in is a separate, explicit act. |
| Rights | Access/export `GET /sedra/customer/account/export`, correction `POST .../profile`, deletion `POST .../account/delete`, with a strong sign-in within 10 minutes. |

## Sedra account deletion (merchant app person) and retained records

`POST /sedra/app/me/delete-request` erases a person's profile and sign-in, and keeps the financial, tax and audit history of the businesses they worked for. The wording below is the one shown in `GET /sedra/app/me/delete-preview` (`retained_records`, in English and Arabic); do not describe the deletion as "all personal data removed". Detail, field by field: `account-deletion.md`. App Review note: `app-review-account-deletion.md`.

| Key | What stays and why |
| --- | --- |
| `orders_payments_refunds` | Orders, payments and refunds of the businesses (sales and tax books). Opaque internal id only. |
| `invoices_vat_ledger` | Invoices, VAT records, the ledger and accounting export events (financial and tax records, unchangeable). |
| `payment_recorder_name` | The name on payments the person recorded and on the history of expenses they changed (financial audit history). |
| `audit_approvals` | Security audit log, approvals and their decisions, and the record of the deletion (internal ids only). |
| `session_hashes` | Hashes of revoked sessions, to detect reuse of old tokens (no personal details). |
| `business_content_ids` | Business records the person created (products, bookings, uploads) keep only the internal id. |
| `business_text` | Free text written inside a business (notes, business memory) belongs to the business. |
| `verification_documents` | Business verification documents stay sealed for the legal retention period; the typed file name is removed. |
| `business_integrations` | Payment gateway, accounting links and business API keys stay active and keep only the internal id; owners are told. |

Erased immediately: name, email, phone, photo, preferences, sign-in methods, sessions, devices and notification tokens, username and phone verification, team memberships, the AI connections the person authorised, invitation and application contact details, and name copies on expense records, helpdesk messages and the person's own booking staff profile, including its title and specialties (replaced by "Former team member"), a contact email or phone of a seller shop the person was seated on, when it is the person's own verified value, and the file names of helpdesk attachments the person uploaded (the files stay with the conversation). The linked shopper account is unlinked and kept, or erased only when the person chooses it in the same request. Deletion is irreversible. The public privacy notice at sedra.one/privacy is not in this repository; it should link or repeat this wording.
