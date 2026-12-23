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

## Sedra app account deletion (`POST /sedra/app/me/delete-request`)

- Refused with 409 `sole_owner` (`tenant_ids`) while the person is a business's only owner. A marketplace vendor seat (`vendor_id` set) is not business ownership. There is no business closure flow: the way forward is to add another owner. Platform administrators are refused (`platform_admin`).
- Owner changes (team removal and role change, invitation acceptance, platform membership route, account deletion) run under a per-business lock and never leave a business without an owner (409 `last_owner`).
- Removed or anonymised: name, email (placeholder), avatar, profile metadata (display name, phone, preferences, proven email), sign-in methods, Medusa sign-in records that serve only this user, memberships, push tokens, session device names, username (released, held 30 days), email on accepted invitations. The active phone verification is revoked, which frees the number.
- Kept unchanged: orders, invoices, payment and payout records, audit entries and other business records, including the person's user id and any recorded actor name on them.
- Kept, pending an owner decision: phone numbers in verification history, business verification applications, seller applications (email, phone), booking staff profiles, pending invitations addressed to the email, the app notification inbox, helpdesk messages, and the person's shopper (customer) account, which has its own deletion path.
