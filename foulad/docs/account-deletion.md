# Sedra account deletion (merchant app person)

`POST /sedra/app/me/delete-request { confirm: "DELETE", reauth? }` (legacy `/foulad/app/me/delete-request`). Code: `deleteMyAccount` in `apps/backend/src/lib/foulad/profile.ts`. Shopper (storefront customer) accounts are a separate system: `docs/privacy-retention.md`. Tests: `integration-tests/http/account-deletion.spec.ts` (real PostgreSQL).

## Refusals (409, additive details)

| reason | When |
| --- | --- |
| `platform_admin` | Platform administrator accounts are removed by another administrator. |
| `sole_owner` | The person is the only owner of a business (`tenant_ids`) or the only owner of a marketplace vendor (`vendor_ids`, new, additive). Nothing is changed. |
| `account_change_in_progress` (retryable) | The per-business lock was not obtained within 4 s (or the memberships kept changing); nothing was changed, retry. |
| `ai_connection_revoke_failed` (retryable) | An AI connection the person authorized could not be disconnected; the deletion stops there, retry with the same session. |
| `avatar_delete_failed` (retryable) | The public profile photo could not be deleted; the account is not anonymised yet, retry with the same session. |

Owner counting: business owners are owner memberships with `vendor_id` null; the owners of a vendor are owner memberships with that `vendor_id`. A vendor seat never counts for the business and one vendor's owners never count for another vendor (same rule as `marketplace.members.set_role` last-owner). A person with several memberships is refused when ANY is the only seat of its kind, and then nothing is deleted.
Concurrency: the owner re-check and the removal of the memberships run under one per-business advisory lock (`tenant-owner-lock.ts`, built on the shared `withRefundLock` primitive, key `sedra:tenant-owners:<tenant id>`, keys sorted for several businesses). Two owners deleting at once: exactly one succeeds, the other gets `sole_owner`. Every other path that removes or demotes a user's owner seat takes the same lock and re-checks the same per-kind rule inside it: `team.members.set_role`, `team.members.remove` (new: the last owner of a kind cannot be removed either, `409 last_owner`), invitation acceptance by an existing member (also when it would move the owner to a vendor seat) and the platform administrator's membership route. The lock covers only the owner re-check and the removal of the memberships; AI connection revocation and notifications run after it. Memberships are re-read inside the lock; one that appeared since the first read widens the lock set and the step repeats. Offline migration scripts and whole-business or whole-vendor teardown (`demo-purge`, `marketplace-cleanup`) are not owner-removal paths and do not take it.

## Resumable

Order: **deletion marker and audit row** (one SQL transaction, under the per-business lock plus the person's own account lock `sedra:account:<user id>`) and membership removal -> AI connections revoked (strict) -> secondary personal records erased -> public avatar object deleted (fails closed) -> user row anonymised -> push tokens, act-as grants -> Medusa and app sign-in identities -> sessions revoked LAST -> final sweep (memberships, push tokens, personal records, avatar object, user row).

- **Marker first.** `sedra_deleted_at` in the user's metadata is written first, in the same transaction as the one `me.account.delete` audit row, so neither exists without the other and an audit failure leaves nothing started. Only the call that writes the marker writes the audit row; a repeat or a parallel call finds the marker and resumes the erasure (so the audit row exists exactly once; its counts are the memberships removed by that call, the full counts are in the response).
- **A marked account is refused everywhere** (`401 account_deleted`): app requests (`appActor`), refresh, the Medusa admin JWT path (`adminActor`), invitation acceptance, the administrator's membership route, business provisioning and application approval (every seat writer re-checks the marker under the person's account lock: `createUserSeat`, guarded by a source scan unit test). A marked person never counts as an owner for anyone else's last-owner check, and the seats are deleted in the marker transaction, so a crash cannot leave a half-deleted owner behind. The only route that still accepts the session is the delete request itself. A completion job (`foulad-complete-account-deletions`, every 30 minutes, 25 accounts per run, only markers older than 10 minutes) finishes marked accounts nobody retried: the person is refused everywhere, so nothing else would prompt a retry. A request that was already past those checks when the marker was written is cleaned by the final sweep (memberships and user row are read again after the sessions end).
- **Retries.** A retry (marker present) skips the refusals and the recent-sign-in proof, so a retry after the 10 minute window completes and revokes the session even when the sign-in methods are already gone. Until the last step the session still works for the delete request, so any failure answers an error and the same session calls again; the steps are written to be repeated safely and are tested by failing each one once (`account-deletion-resume.spec.ts`, `account-deletion-hardening.spec.ts`).
- **AI connections** are found from the connection records (authorized by or created by the person, any business), not from the memberships, so a retry of an already deleted account still revokes them. A failure stops the deletion with a retryable `409 ai_connection_revoke_failed`; the audit row is written before the revocation (once per plan, a retry does not write it again) and the owners' notice is sent after it, without waiting for the push, so a slow push never delays the revocation.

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
| `foulad_idempotency_record.response` for keys `user:<id>` | Redacted to `{redacted: true, reason: "account_deleted"}` (plain SQL); the row (key, capability, request hash) stays, so replay protection of the key is unchanged. |
| Public avatar object | Deleted from media storage; a failure stops the deletion (retryable). |
| Tenant memberships, AI connections the person authorized, act-as grants | Removed / revoked / ended. |
| Linked shopping account | Unlinked in both directions (`sedra_customer_id` on the user, `sedra_merchant_user_id` on the customer). The customer account is NOT erased (owner decision pending; the shopper deletes it with `POST /sedra/customer/account/delete`). |

Kept, with rationale:

| Record | Why |
| --- | --- |
| Orders, payments, refunds, invoices, VAT, ledger and ERP outbox events | Financial and tax records of the business (law, merchant books). References to the person are opaque ids only. Never touched (tested byte for byte). |
| `foulad_payment_record.recorded_by_name` | Append-only ledger: the name of the person who recorded the payment stays inside the financial record. Owner decision: whether a ledger entry may be rewritten to the opaque id only. |
| `foulad_expense.created_by_name`, `foulad_expense_event.actor_name` | Merchant expense records (books of the business) keep the name of the person who recorded them. Not changed. Recommendation: owner decision together with `recorded_by_name`; either keep for the books or rewrite to the opaque id. |
| Integration and gateway API credentials created by the person (`created_by`) | Business-owned, like any credential when a member is removed: they stay active until an owner revokes them. Only AI assistant connections the person authorized are revoked. Pinned by a test. Owner decision pending. |
| Pending invitations the person created | `invited_by` is an opaque id; the invitation stays valid. |
| `foulad_audit_log`, approval requests and their decisions | Security audit trail and approvals (legal and financial); actor ids only; the deletion itself is audited. |
| `foulad_app_session` rows (revoked, hash only) | Refresh-token reuse detection. |
| Business-owned content that names the person by id (products, bookings, `created_by`, `invited_by`, `uploaded_by`, `foulad_booking_staff.user_id`, business memory, verification documents, vendor `contact_email`) | Records of the business; the person's id is an opaque reference. Staff profile text (`display_name`, bio) is the business's roster and is edited by the business. |

## Replay

After deletion every session is revoked: a second call, `GET /me` and refresh with the old refresh token all answer 401. Sign-in methods are gone, so no provider subject resolves to the old user id.

## Known limits

- A Medusa admin JWT issued before deletion keeps answering the shell's read allow-list (for example `GET /admin/users/me`, anonymised user) until it expires only where the route does not use `adminActor`; the foulad admin routes refuse a marked account. Shell data only.
- A request that passed the account check just before the marker was written can still write for a few milliseconds. The final sweep re-runs the idempotent erasure (memberships, push tokens, personal records, avatar object, user row) after the sessions end, but it is a sweep, not a transaction with that request; randomised parallel-writer runs found no leak, which is evidence, not proof.
- A crash after the marker is finished by the person's retry or, if nobody retries, by the completion job within about 40 minutes (10 minute grace plus the 30 minute schedule). Until then the person is refused everywhere and their AI connections may still be live.
- Parallel calls by the same person: one writes the marker and the audit row, the others resume the erasure at the same time. A repeated step that collides answers a retryable error and the same session calls again.
- A retry needs a session that still works. Once the last step (sessions) completed, the account is fully deleted and an HTTP retry answers 401; the library resume path (job) still completes anything left.
- Only AI connections are revoked by this flow; integration and gateway credentials, the linked shopper account, `payment_record.recorded_by_name`, expense names and the booking staff roster are kept or unlinked as listed above and remain owner decisions. The retained names are business records, not erased personal data. Do not describe the deletion as "all personal data removed".
- A QA session deleting inside a permanent QA business keeps other people's AI connections active (audited as skipped); production sessions are unaffected.
- The idempotency record redaction (plain SQL) is not covered by the failure-injection list (knex `raw` is read-only for the spy); it is covered by its own test.
