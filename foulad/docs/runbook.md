# Operational runbook

## Daily health

- `GET https://api.sedra.one/sedra/health`:
  `database: ok`, job heartbeats (`expire-approvals` every 15 min, `retention`
  daily, `database-backup` daily 02:30 Bahrain), `memory_mb`, `version`.
- Medusa Admin → **Sedra**: approvals queue, AI audit log, failed operations.
- Railway → Observability dashboard and service metrics; Cloudflare → Workers observability.

### Platform health in the app (`GET /sedra/app/admin/health`, super admin)

Per-service checks, cached for 30 s: `postgres`, `redis`, `background_jobs`, `database_backup`, `mcp`, `website`, `developer_portal`,
`storefront_midad`, `storefront_market` and `backend_event_loop`. Statuses are measured and never smoothed: an HTTP
probe is `degraded` above 2,500 ms and `down` on a 5xx, a timeout (4 s) or a network error. `overall` is the worst status.
Probe latencies are measured with `performance.now()`.

- **`database_backup`**: `degraded` when production has no backup configured, no run is recorded, the last run failed,
  the last success is older than 26 hours, or a run has hung for over an hour. It is expected between a first deploy and
  the first 02:30 run; `POST /admin/foulad/backups/run` records one at once.
- **`backend_event_loop`** (Backend event loop): event-loop delay of the backend process
  (`perf_hooks.monitorEventLoopDelay`, 20 ms sampling): `p99_ms`, `max_ms`, `mean_ms`, `window_s`, `threshold_ms`.
  The monitor rotates every 30 s. `p99_ms` and `max_ms` are the worse of two 30 s windows, the current (partial) one and
  the previous one, so they cover the last 30 to 60 s (`window_s`). It is `degraded` when that p99 > 200 ms. A blocked event loop delays every request in the process.
- **`backend_busy`** on a probe: the backend's event loop was blocked for more than 200 ms at least once while that
  probe was in flight. The probe also carries `event_loop_p99_ms` and `event_loop_max_ms` for that window. The probe's
  status stays as measured; the flag only explains it. The storefront Workers call back into this backend, so a busy
  backend makes the storefront probes slow too.
- Every computation logs one line: `[sedra-health] event_loop status=… p99=…ms max=…ms window=…s`, followed by
  `backend_busy: <probe>(<latency> ms, loop max <n> ms)` when a probe was affected. The line is logged at warn level
  when the loop is degraded or a probe was affected, and at info level otherwise.

When the storefronts show Degraded together with `backend_busy` and a degraded `backend_event_loop`, the cause is
CPU work in the backend (for example a heavy admin report), not the storefront. Look at what the backend was serving
at that time in the HTTP logs.

## Common tasks

| Task | How |
| --- | --- |
| Approve or reject an AI request | Admin → Sedra → Approvals |
| Issue / revoke an AI credential | Admin → Sedra → AI assistants |
| New business | `POST /admin/foulad/tenants` (platform admin) |
| Register a vending machine | `POST /admin/foulad/devices` |
| On-demand backup | `POST /admin/foulad/backups/run` (platform admin) |
| Logs | `railway logs --service sedra-backend`; `npx wrangler tail foulad-os-mcp` |

## Business policy gate: emergency disable and outages

Reference: [business-policy-gate.md](business-policy-gate.md). Assistants are refused on `promotions.create` and
`catalog.prices.bulk_update` when a business policy is broken or cannot be checked (`policy_violation` / `policy_check_unavailable`
with `details.cause`).

- One business: platform administrator calls `POST /sedra/app/admin/policy-gate { tenant, disabled, reason }`. The audit row is written
  first; if the audit cannot be written the call fails and nothing changes. The route needs the database.
- Whole deployment: set `SEDRA_DISABLE_POLICY_GATE=1` in Railway and restart. This is the only escape during a database outage. The
  process logs `policy gate DISABLED at boot` at start; Railway variable history is the evidence of when the variable was set and
  reverted (a re-enable is not otherwise audited).
- Last-known state is per process: every restart starts cold, so in a store outage a fresh process refuses assistants on these two
  capabilities until one policy read succeeds. A business whose last read showed no applicable policy is allowed for up to 5 minutes
  during an outage, so a policy activated in that window is not enforced until the store is back.
- A business with 200 or more active policies is refused for assistants (`cause: policy_malformed`, log: `read cap`). Deactivate
  policies, or disable the gate for that business while doing so.

## Re-running an owner-approved predeploy script

The run-once scripts in `apps/backend/src/migration-scripts/` catch their own errors so a deploy never fails, and Medusa
records them as done. If the deploy log shows one caught a failure (a `WARN` line with `NOT applied`, `stopped` or
`skipped`), re-run the same logic by hand from `apps/backend` with the production environment:

| Script | Re-run |
| --- | --- |
| `qa-business-flags.ts` (QA flags on qa-sedra-app-1, qa-shop, qa-market) | `npx medusa exec ./src/scripts/qa-business-flags-rerun.ts` |
| `qa-seller-applications-withdraw.ts` (historical QA seller applications) | `npx medusa exec ./src/scripts/qa-seller-applications-withdraw-rerun.ts` |
| `real-business-qa-exposure-report.ts` (read-only noqat / arab-backup report) | `npx medusa exec ./src/scripts/real-business-qa-exposure-report-rerun.ts` |
| `noqat-arab-backup-qa-revocation.ts` (PLAN ONLY: planned QA revocation on noqat / arab-backup, marker `[sedra] PLAN noqat/arab-backup`) | `npx medusa exec ./src/scripts/noqat-arab-backup-qa-revocation-rerun.ts` (plan only; never writes) |
| `noqat-arab-backup-qa-apply.ts` (APPLY: QA seats, QA credentials and the owner exception on noqat / arab-backup, marker `[sedra] APPLY noqat/arab-backup`) | `npx medusa exec ./src/scripts/noqat-arab-backup-qa-apply-rerun.ts` (idempotent) |

All five are idempotent. Each change is committed together with its audit row. The withdrawal keeps its scope
bound (applications created before 2026-11-30T15:00:00Z, at most 38, otherwise nothing changes). The noqat / arab-backup apply changes a business only when its plan equals the approved one exactly
(`differs_from_plan` otherwise). A
`more_than_approved` line is not a failure: it needs a new owner decision, not a re-run. See
`docs/platform-metrics.md` for what each one does.

## Incidents

- **API down:** check Railway deployment logs; restart the deployment; roll back if a recent deploy.
- **Rolling back past the VAT provider switch:** first run
  `update tax_region set provider_id='tp_system' where country_code='bh' and parent_id is null`, then roll back
  ([deployment.md](deployment.md#rollback)). Otherwise every Bahrain cart fails on the older build.
- **`[sedra] vat_lookup_failed` in the logs:** a business's VAT registration couldn't be read, so those lines got no
  VAT (never invented). Check database health; the cart is recalculated on its next change.
- **High memory:** the service is capped at 0.75 GB; Node heap at 384 MB. Look for traffic
  spikes in HTTP logs; scale by splitting worker mode (below) before raising limits.
- **Suspicious AI behaviour:** revoke the credential (immediate), review
  `operations.audit_log`, reject pending approvals.
- **Leaked secret:** rotate in Railway or Cloudflare, redeploy; API client and device
  secrets are revoked and re-issued.

## Shopper phone-only account after a number takeover (ADR 0018)

Carriers reassign numbers, and a SIM can be swapped. Sedra never lets SMS ownership alone reach an earlier owner's
data (ADR 0018 section 8, #77's phone-session gate), so a new holder of the number cannot see or change the old
account's orders, addresses, profile or methods. What happens to the old account:
- **Number unused for 90 days (dormant).** The new holder can only start a new account; the number is removed from the
  old one (audit `customer.phone.retired`). A phone-ONLY account is then left with no sign-in method. Its data stays.
- **Number used recently (for example a SIM swap).** The new holder gets a phone session on the old account that shows
  nothing created before it and cannot change anything (403 `step_up_required`).

When the real owner contacts support:
1. **Has another method** (email code, Google, Apple): they sign in with it and see everything. If the number is
   theirs again, they add it back from the account (`phone/verify` with `link: true` needs a strong sign-in).
2. **Phone-only, number recovered from the carrier:** they sign in with the number again. Sessions of the other holder
   keep only what they created themselves; nothing older was ever shown to them.
3. **Phone-only, number lost for good: not supported yet.** #76's recovery moves a proven email only, and there is no
   admin tool to attach a new sign-in method to a phone-only account. Do not attach anything by hand in the
   database. Record the case (customer id from the audit row, no personal data in tickets) and escalate: this needs
   an owner decision on what proof is enough (for example order details plus a payment reference), and a tool built
   like #76's (fresh proof, audit first, token revocation with `sedra_tokens_valid_after`).

## Shopper email recovery (support-led, ADR 0017)

When a shopper proves an address (email code, or Google/Apple with that address) that another registered account holds
without proof (for example a stock email-and-password registration), the shopper gets their own account with a
placeholder email (`email_conflict: true`, audit `customer.account.email_conflict`). Support moves the address only
after a fresh proof; a matching email alone never suffices.

1. **Ask the customer for a proof code.** They sign in again at sedra.one/account with the method that proves the
   address (within the last 10 minutes) and call `POST /sedra/customer/account/email-recovery/proof`. The code
   (`sdr_rcv_…`) works once, for 15 minutes. A password sign-in cannot create one.
2. **Preview.** A platform administrator, signed in to the Sedra app (never with API credentials or through MCP), calls
   `POST /sedra/app/admin/customers/email-recovery { proof_code, reason }`. The answer lists the sign-in method kinds
   of both accounts and what would be removed (no personal data); the code stays valid. If the other account has a
   Google or Apple method for the address that is not explicitly unverified (for example a Google Workspace account,
   also one stored before Sedra recorded verification) or a phone, the answer is `409 holder_verified`: do not
   recover; contact both people instead. Production needs Redis (`REDIS_URL`): without it recovery answers 503.
3. **Recover.** Repeat with `confirm: true`. The audit row is written first (if it cannot be written, nothing changes:
   `503 audit_unavailable`). The code works once. Every condition is checked again.
4. **What changes.** The claimant's placeholder becomes the proven address. The other account's address becomes
   `recovered.<hash>@customers.sedra.invalid`; nothing else changes (no deletion, no merge, no order moves). Its
   email-and-password (or unverified) methods for the address are removed, and its customer tokens are revoked by a
   server-only marker on its auth identities: Sedra customer routes, the store handoff and the stock
   `/store/customers/me*` routes refuse them (401); a new sign-in with a remaining Sedra method works. Refreshing does
   not help: a token refreshed with `/auth/token/refresh` keeps no sign-in time, so after a recovery the holder must sign
   in again (Apple, Google or an email code); tell them so if they contact support. Residual risk:
   other stock `/store` routes and cookie sessions accept an old token until it expires (at most a day).
5. **Records.** Audit rows `customer.email_recovery.proof` (claimant) and `admin.customers.email_recovery` (admin,
   reason, proof method, hashed account ids, time). The claimant is emailed (when email is configured; the result
   says `claimant_notified`), and the other account gets an in-account notice. Guest orders move only when the
   claimant claims them under the normal rules.

## Payment taken but checkout refused (checkout authentication policy)

Rare case ([ADR 0016](adr/0016-checkout-authentication-policy.md)): a guest started paying, then the business
switched to "sign-in required" (or customer sign-in went offline) before the payment provider's webhook arrived.
Completion is refused (`Reason: sign_in_required`, `Reason: sign_in_unavailable` or `Reason: contact_unverified` in the backend log) and no
order exists. Payment sessions created after the switch are refused up front, so only sessions started before it
are affected.

1. **Find it.** Search the backend logs (`railway logs --service sedra-backend`) for `Reason: sign_in_` and `Reason: contact_unverified` and note
   the cart id, or list carts with a paid session and no order (read-only, platform admin):
   ```sql
   select c.id as cart_id, c.email, ps.id as session_id, ps.provider_id, ps.status, ps.amount, ps.currency_code,
          p.id as payment_id, p.captured_at, p.canceled_at,
          (select coalesce(sum(r.amount), 0) from refund r where r.payment_id = p.id and r.deleted_at is null) as refunded
   from cart c
   join cart_payment_collection cpc on cpc.cart_id = c.id and cpc.deleted_at is null
   join payment_session ps on ps.payment_collection_id = cpc.payment_collection_id and ps.deleted_at is null
   left join payment p on p.payment_session_id = ps.id and p.deleted_at is null
   left join order_cart oc on oc.cart_id = c.id and oc.deleted_at is null
   where oc.order_id is null and c.completed_at is null and ps.status in ('authorized', 'captured')
   order by ps.created_at desc limit 50;
   ```
   The provider's own reference (for example the Tap charge id) is in `payment_session.data`.
2. **Captured payment.** Cart completion refunds it automatically (refund note "Refunded due to cart completion
   failure"). If `refunded` is lower than the captured amount, the automatic refund failed (logged as `Error was
   thrown trying to refund payment`): refund the remainder with the core Admin API (platform administrators
   only), `POST /admin/payments/{payment_id}/refund` with `{ "amount": …, "note": "Checkout refused: sign-in
   policy (ADR 0016)" }`, then check reconciliation. If the Admin API refund also fails, refund in the provider's
   portal and keep its refund reference in the ticket.
3. **Authorized only (no Sedra payment record).** Sedra never authorized the session, so nothing is held in Sedra;
   the provider's authorization hold lapses on the provider's schedule. If the shopper asks, void it in the
   provider's merchant portal using the reference from step 1.
4. **Audit trail.** Record the cart id, session id, provider reference, amount, action and who did it in the
   incident ticket. Refunds made through Sedra or the Admin API are stored as `refund` rows on the payment (with
   the note); actions taken in a provider portal exist only there and in the ticket. Tell the business which
   shopper was refunded so they can ask them to sign in and order again.

**Same procedure for a refused delivery option** (`Reason: delivery_option_unavailable`): the shopper paid, then
the business disabled or removed the chosen delivery option (or pickup point) before the webhook completed the
cart. The backend logs a warning `cart completion refused: Reason: delivery_option_unavailable cart=… cause=…
option=… tenant=…` and writes an audit row (`capability = 'checkout.complete.delivery_option_refused'`,
`status = 'denied'`, `input_redacted` holds the cart id, cause and option id, `tenant_id` the business). Find it
with the query in step 1 or in the audit log, follow steps 2 to 4 (refund note "Checkout refused: delivery option
no longer available"), and tell the business which shopper was refunded so they can order again with another
option.

**Phone session, older account email** (ADR 0017): `Reason: checkout_email_required` in the log and an audit row
`checkout.complete.email_refused` (cart id): a phone session's cart still carried the account's older email at
completion, also at a payment webhook, which is then refunded. The shopper enters an email for the order and pays
again; nothing else needs doing.

## Refund path: release conditions (#361, deploys after #362)

These are conditions for enabling and deploying the refund-lock work, not known limitations. Each has an owner and a check.

| # | Condition | Check | Owner |
| --- | --- | --- | --- |
| R1 | #362 is merged and deployed first, alone, with its production inspection of rows stuck `approved` done and reconciled (counts first, operator only). #361 deploys after it, alone. | Guardian deploy sequence | Guardian |
| R2 | The managed database's `idle_in_transaction_session_timeout` is unset or at least 60 s. A refund lock holds a transaction open for the duration of the refund. | `show idle_in_transaction_session_timeout` on the production database, read-only, by an operator | Operator |
| R3 | Real-Postgres evidence is green at the deployed head: `refund-concurrency`, `offline-refund-concurrency`, `booking-refund-concurrency` (two concurrent cancellations refund once; a held booking key ends `recordPayment`, `recordRefund` and `cancelBooking` in a retryable 409 with nothing changed; mixed gateway-plus-cash bookings). | CI integration shards | Core |
| R4 | A booking paid partly by gateway and partly in cash cannot be cancelled while the cash is still recorded: the cancellation is refused with 409 `refund_exceeds_remaining` before any money moves. Give the cash back with a refund record (`payments.refund_record`), then cancel; the gateway part is refunded automatically. Tell the merchant this order of steps. | Support procedure above | Support |
| R5 | A hung or unanswered provider call is an UNCERTAIN outcome. It is never retried automatically. The refund carries a fixed idempotency key (`approval:<id>:<payment>`, `offline-refund:<key>`, `reversal:<record>`, `booking-cancel:<booking>`), so a person re-running it after checking the provider replays the same refund and the provider cannot refund twice. The approval stays `uncertain` (#362); only `refund_in_progress` (lock never obtained, nothing sent) returns an approval to pending. | Reconcile procedure below | Operator |
| R6 | A cancellation whose first gateway refund FAILED and is retried after the free-cancel window closed asks Medusa for a different amount under the same key (`booking-cancel:<booking>`): Medusa refuses it (INVALID_DATA) and the booking cannot be cancelled with a refund until an operator intervenes. It fails closed, no money moves. Procedure: confirm in the provider portal that nothing was refunded, then refund the retained-fee-adjusted amount through `payments.refund_record` or ask engineering to cancel with the original amount; do not create a second approval for the same money. | Operator, on a refused cancellation whose error comes from the refund call (INVALID_DATA, same idempotency key) | Operator |

The stale `paid_amount` window is closed: `recordPayment`, `recordRefund`, `reversePayment` and `cancelBooking` all take the advisory key `sedra:refund:booking:<id>` before reading or writing a reservation's paid amount, so a writer on another instance can no longer overwrite or act on a stale value. `rescheduleBooking` copies the paid amount and payment status to the new booking, so it too reads them under the key inside its transaction (`moveBookingUnderLock`), and expires the new hold if that fails (lock not obtained or booking changed), so a retry for the same slot is not blocked. After a reschedule the old booking keeps a copy of `paid_amount`; so that the money is not counted twice, a rescheduled booking refuses payments (`target_canceled`), refund records and reversals (409 `booking_rescheduled`, with `rescheduled_to_id`): record them on the new booking. Records made on the old booking before the reschedule stay on it and cannot be reversed from there; engineering handles that case by hand. Booking creation has nothing to read. The reschedule lock and re-read are covered by real-Postgres tests of `moveBookingUnderLock`; `createHold` (slot computation) is not part of them.

Reconciling an uncertain refund: (1) open the approval or the audit row (`approval_id` is in the result); (2) look the refund up in the provider portal by the idempotency key or provider reference; (3) if the provider shows it, record the matching Sedra refund through the same capability (the replay returns the earlier refund and writes nothing twice); if the provider shows nothing, re-run through the same capability, which resends with the same key; (4) never create a second approval for the same money while the first is uncertain. A provider call that never returns holds one lock slot until the process restarts or the database ends the idle transaction; the next attempt after that uses the same key, so it resumes instead of repeating. Bounding the call itself is deliberately not done, because cancelling a call whose outcome is unknown would hide a refund that may have happened.

## Approval with an uncertain outcome

An approval whose execution started but never recorded an outcome (process crash or restart mid-run) is marked
`failed` with `result.execution = "uncertain"` and an audit row `approval_execution_uncertain` by the
`foulad-expire-approvals` job (30 minutes after `started_at`). It is visible to the business's own people in
`operations.failed` (viewer and up) and `operations.audit_log` (manager and up), each audit row carrying `approval_id`, and
in `approvals.list` with status `failed` (field `execution: "uncertain"`); all three are filtered to the business.
Core never re-runs it: the effect may or may not have happened. The one exception is a refund refused with
`details.reason = "refund_in_progress"` (the refund lock wait timed out before any refund): nothing ran, so the approval is
released to `pending` (decision fields and result cleared, notification re-opened) and the approver gets a 409 to retry; the
refusal stays in the audit log, and the release itself writes one audit row `approval_released_no_effect` (approval id, approver id, reason).
The release does not extend `expires_at`: a released approval keeps its original expiry and can expire before it is retried. If
the sweep had already marked the row uncertain, the release is skipped and the uncertain record is kept.

Timing rules: an execution is aged from `started_at` (30 minutes). A claim whose execution never started (no marker) is
released back to pending by the same job once its `decided_at` is 30 minutes old (it ages from `decided_at`, not from
creation). A slow process that is still running when the sweep marks its row uncertain will overwrite the row with its real
outcome (`executed` or `failed`) when it finishes; the `approval_execution_uncertain` audit row stays as the record that
the sweep had given up on it, so read the row's current status first and treat an uncertain audit row with an `executed`
approval as already reconciled.

A person (owner or manager of the business) reconciles it:

1. Find it: `operations.failed` (or the audit log, filter `approval_execution_uncertain`); note the approval id and kind.
2. Check the real effect for that kind, read-only: the order and its refunds or payments records, the price or
   product, the quotation or invoice, and the records the capability itself wrote. An approved execution runs with the capability idempotency key
   `approval:<approval id>` (`src/lib/foulad/pipeline.ts`, `ctx.idempotencyKey`); capabilities that store a key (payment
   records, inventory movements, expenses, subscription changes) carry it in their own records. The audit log's
   `idempotency_key` column does NOT carry it (it holds only the key the caller sent), so search the business records, not
   the audit log, for `approval:<id>`.
3. If the effect happened: nothing to redo. Add a note to the business record; the approval stays `failed/uncertain`
   as the evidence trail.
4. If the effect did not happen and is still wanted: create a NEW request through the normal capability so a person
   approves it again. Never edit the approval row or reset it to pending: a reset is only safe before execution started,
   and Core does that automatically (never-started claims are released after 30 minutes).
5. For money (refund, payment record, reversal), compare against the payment provider or offline ledger before
   creating the new request; an uncertain money outcome is never retried on the strength of the approval alone.

### Pre-deploy checklist for the approval decision change (NB-1)

The first sweep after deploy returns a row stuck `approved` with no outcome (`result` null) to `pending` once its
`decided_at` is 30 minutes old. A row left by the OLD code may already have executed its capability, so a person could then
approve a refund or payment twice. Run against the TARGET database before deploying (read-only):

```sql
select id, tenant_id, capability, decided_by, decided_at, result
from foulad_approval_request
where status = 'approved' and deleted_at is null
order by decided_at;
```

- Zero rows: nothing to do, deploy.
- Any row: do not deploy yet. For each row, check the real effect for its capability (order, refund and payment records, price or
  stock, quotation or invoice) as in the reconcile steps above. If the effect happened, mark it done by hand
  (`status = 'executed'`, `result = '{"execution":"completed","note":"reconciled by hand before deploy"}'`); if it did not
  happen and is still wanted, set `status = 'failed'` with `result = '{"execution":"uncertain","note":"reconciled by hand before deploy"}'` and create
  a new request later; if it is no longer wanted, set `status = 'failed'` with a note. Never leave such a row `approved`.
  Record each row id and what was done in the release evidence.
- Only rows decided within the last 30 minutes may be live decisions in progress: wait for those to finish, then run the query again.

## Restore

Rehearse on a local machine first (synthetic data, or a real backup on an isolated one); it creates and drops only
`sedra_rehearsal_*` databases:

```bash
bash foulad/tools/backup/rehearse.sh
BACKUP_FILE=foulad-os-<ts>.dump.enc BACKUP_ENCRYPTION_KEY=<key> bash foulad/tools/backup/rehearse.sh
```

The second form restores the real backup and runs this checkout's pending migrations on the copy (check out the commit
about to be deployed). It fails if a migration removes a table or rows. It needs `psql`, `pg_dump` and `pg_restore` at
least as new as the server that made the backup (18 for production).

```bash
# 1 fetch (Cloudflare account access required; the bucket is private)
npx wrangler r2 object get foulad-os-backups/db/foulad-os-<ts>.dump.enc --file foulad-os-<ts>.dump.enc --remote
# 2+3 decrypt and restore into an EMPTY Postgres 18 database
BACKUP_ENCRYPTION_KEY=<key> TARGET_DATABASE_URL=postgres://... foulad/tools/backup/restore.sh foulad-os-<ts>.dump.enc
# 4 point DATABASE_URL at the restored database and redeploy
```
Restore drill executed 2026-11-28: production backup restored into a fresh Postgres 18
with all tenants, products, orders, customers and audit rows present.

### Media files (optional encrypted copy)

Off until a person sets it up. Files held in Postgres rows (receipts, invoices, helpdesk and verification documents) are
part of the database backup; verification documents also need `SEDRA_SECRETS_KEY` to be opened after a restore. The
media bucket can additionally be copied, encrypted with `BACKUP_ENCRYPTION_KEY`, into the backup bucket by the daily job
`foulad-file-backup` (`apps/backend/src/lib/foulad/file-backup.ts`).

Set up, in this order (each is a production change). **First add the expiry rule for the file copies**: the `db/` rule
does not cover `files/`.

```bash
npx wrangler r2 bucket lifecycle add foulad-os-backups expire-files-14d files/ --expire-days 14
npx wrangler r2 bucket lifecycle list foulad-os-backups   # confirm both rules before continuing
```

Then: `FILES_INGEST_TOKEN` secret and deploy of `apps/backup-ingest`;
`BACKUP_READ_TOKEN` secret and deploy of `apps/media`; then on the backend `FILE_BACKUP_SOURCE_URL`,
`FILE_BACKUP_SOURCE_TOKEN` (equal to `BACKUP_READ_TOKEN`) and `FILE_BACKUP_INGEST_TOKEN` (equal to
`FILES_INGEST_TOKEN`), and `FILE_BACKUP_LIFECYCLE_DAYS` equal to the expiry confirmed above (`14`). Tokens are 32 or more
random characters and differ from each other. A run stays restorable for at least the expiry minus
`FILE_BACKUP_EPOCH_DAYS` (default 7); the job refuses to run when that is under 7 days.

Restore. Take the manifest name from the job's last result (`files/<epoch>/manifests/<stamp>`) or from the bucket in the
Cloudflare dashboard, then:

```bash
npx wrangler r2 object get foulad-os-backups/files/<epoch>/manifests/<stamp> --file manifest.enc --remote
BACKUP_ENCRYPTION_KEY=<key> node foulad/tools/backup/restore-files.mjs --manifest manifest.enc --out restored
#   one business only: add --business <handle>      upload into the media bucket as well: add --apply
```

`--apply` publishes every selected file again, including files removed since that run (for example on an account deletion
or a moderation decision): check the selection before using it.

## Scaling path

1. Split processes: a second Railway service from the same image with
   `MEDUSA_WORKER_MODE=worker`, and set the API to `server` (+~$2–3/mo).
2. Raise API limits, then add replicas (needs Redis-backed rate limiting, which is planned).
3. Postgres: Railway Pro for volume backups, PITR and HA when revenue justifies it.
