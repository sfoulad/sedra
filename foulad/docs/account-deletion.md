# Sedra account deletion (merchant app person)

`POST /sedra/app/me/delete-request { confirm: "DELETE", reauth? }` (legacy `/foulad/app/me/delete-request`). Code: `deleteMyAccount` in `apps/backend/src/lib/foulad/profile.ts`. Shopper (storefront customer) accounts are a separate system: `docs/privacy-retention.md`. Tests: `integration-tests/http/account-deletion.spec.ts` (real PostgreSQL).

## Refusals (409, additive details)

| reason | When |
| --- | --- |
| `platform_admin` | Platform administrator accounts are removed by another administrator. |
| `sole_owner` | The person is the only owner of a business (`tenant_ids`) or the only owner of a marketplace vendor (`vendor_ids`, new, additive). Nothing is changed. |
| `account_change_in_progress` (retryable) | The per-business lock was not obtained within 4 s; nothing was changed, retry. |

Owner counting: business owners are owner memberships with `vendor_id` null; the owners of a vendor are owner memberships with that `vendor_id`. A vendor seat never counts for the business and one vendor's owners never count for another vendor (same rule as `marketplace.members.set_role` last-owner). A person with several memberships is refused when ANY is the only seat of its kind, and then nothing is deleted.
Concurrency: the owner re-check and the removal of the memberships run under one per-business advisory lock (`tenant-owner-lock.ts`, built on the shared `withRefundLock` primitive, key `sedra:tenant-owners:<tenant id>`, keys sorted for several businesses). Two owners deleting at once: exactly one succeeds, the other gets `sole_owner`. Known limit: demotion paths (`app-auth.ts` invitation acceptance, `marketplace.members.set_role`) do not take this lock yet, so a deletion racing a demotion can still empty a business; follow-up.

## Personal data inventory

Deleted or anonymised (all verified by a database-wide marker sweep in the test):

| Record | Action |
| --- | --- |
| `"user"` row | Email replaced by `deleted.<random>@users.sedra.invalid`, names and avatar null, avatar object dropped. `metadata` keeps only `sedra_deleted_at` and the QA marker `sedra_qa_identity`; `sedra_profile` (name, phone, locale, preferences), `sedra_email_proven`, `sedra_email_proven_at`, `sedra_customer_id` and any other key are removed (Medusa merges metadata, so keys are removed with the empty string). The id stays. |
| `foulad_app_identity` (provider ids, email, display name) | Deleted. |
| Medusa `auth_identity` / `provider_identity` of the user (admin email and password) | Deleted. |
| `foulad_app_session` | All revoked, `device_name` cleared; rows stay as hash-only security records. |
| `foulad_push_device` | Deleted (disabled if deletion fails). |
| `foulad_app_notification` | All of the person's rows deleted. |
| `foulad_username` (own and held handle) | Deleted. |
| `foulad_phone_verification` | Deleted (frees the number). |
| `foulad_invitation` | Email cleared on invitations accepted by the person or addressed to any of their emails; pending ones revoked. |
| `foulad_vendor_application` | `applicant_email` and `phone` cleared; pending ones withdrawn. |
| `foulad_onboarding_application` | Drafts never provisioned deleted; provisioned ones lose `data.personal`. |
| `foulad_registration_invitation` | Email, phone and note cleared where the person used it. |
| `foulad_helpdesk_read_state` | Deleted. `foulad_helpdesk_message.sender_name` cleared for the person's messages (message text is the business's record and stays). |
| `foulad_theme_favourite` | Deleted. |
| Tenant memberships, AI connections the person authorized, act-as grants | Removed / revoked / ended. |
| Linked shopping account | Unlinked in both directions (`sedra_customer_id` on the user, `sedra_merchant_user_id` on the customer). The customer account is NOT erased (owner decision pending; the shopper deletes it with `POST /sedra/customer/account/delete`). |

Kept, with rationale:

| Record | Why |
| --- | --- |
| Orders, payments, refunds, invoices, VAT, ledger and ERP outbox events | Financial and tax records of the business (law, merchant books). References to the person are opaque ids only. Never touched (tested byte for byte). |
| `foulad_payment_record.recorded_by_name` | Append-only ledger: the name of the person who recorded the payment stays inside the financial record. Owner decision: whether a ledger entry may be rewritten to the opaque id only. |
| `foulad_audit_log`, approval requests and their decisions | Security audit trail and approvals (legal and financial); actor ids only; the deletion itself is audited. |
| `foulad_idempotency_record.response` | Replay protection of financial writes; keyed by the opaque actor id; may echo the person's own earlier responses. Owner decision: purge after a retention period. |
| `foulad_app_session` rows (revoked, hash only) | Refresh-token reuse detection. |
| Business-owned content that names the person by id (products, bookings, `created_by`, `invited_by`, `uploaded_by`, `foulad_booking_staff.user_id`, business memory, verification documents, vendor `contact_email`) | Records of the business; the person's id is an opaque reference. Staff profile text (`display_name`, bio) is the business's roster and is edited by the business. |

## Replay

After deletion every session is revoked: a second call, `GET /me` and refresh with the old refresh token all answer 401. Sign-in methods are gone, so no provider subject resolves to the old user id.
