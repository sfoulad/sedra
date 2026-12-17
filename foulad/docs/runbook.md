# Operational runbook

## Daily health

- `GET https://api.sedra.one/sedra/health`:
  `database: ok`, job heartbeats (`expire-approvals` every 15 min, `retention`
  daily, `database-backup` daily 02:30 Bahrain), `memory_mb`, `version`.
- Medusa Admin → **Sedra**: approvals queue, AI audit log, failed operations.
- Railway → Observability dashboard and service metrics; Cloudflare → Workers observability.

### Platform health in the app (`GET /sedra/app/admin/health`, super admin)

Per-service checks, cached for 30 s: `postgres`, `redis`, `background_jobs`, `mcp`, `website`, `developer_portal`,
`storefront_midad`, `storefront_market` and `backend_event_loop`. Statuses are measured and never smoothed: an HTTP
probe is `degraded` above 2,500 ms and `down` on a 5xx, a timeout (4 s) or a network error. `overall` is the worst status.
Probe latencies are measured with `performance.now()`.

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

## Storefront IP secret (`SEDRA_STOREFRONT_IP_SECRET`): first setup and rotation

Storefront Workers sign each shopper's IP for Core with this shared secret; Core's per-IP limits (for example the email-code limits; `GET /store/sedra/tenant` has one only for the stamp read
`?stamp=1`, 60 a minute, which the Worker never sends, so shoppers behind one NAT are never limited at checkout) are
enforced only while Core has the secret. The stamp limit counts only requests with a valid signature. Other limits
that read the address (email codes, sign-in) see such a Worker by its Cloudflare egress address, so all its shoppers
would share one limit.

- **First setup:** set it on **all four** storefront Workers (`sedra-sites`, `foulad-os-store-foulad`,
  `foulad-os-store-market`, `foulad-os-store-midad`) and deploy them; only then set it on Railway (`sedra-backend`).
  Owner steps: `owner-auth-setup-checklist.md` §4.1.
- **Rotation:** (1) remove the variable from Railway (Core stops enforcing; limits inert); (2) set the new value on all
  four Workers and deploy them; (3) set the new value on Railway. Never put a new value on Core while any Worker still
  signs with the old one.
- **Check:** Sedra-Core confirms end to end that a shopper's IP reaches Core as `storefront_signed` (checklist §4.1
  step 4) before anything relies on it.

## Storefront live publication gate (`GET /store/sedra/storefront-state`): deploy order, check, rollback

Every storefront page render reads this route once (no flag; see `storefront.md`, "Live publication gate"). A Worker that
cannot read it shows the store-offline 503, so the order matters.

- **Deploy:** Core first, then the Workers. The route exists only in the Core that contains it: a Worker deployed against
  an older Core gets 404 and takes its storefront offline (fail closed). The IP-secret order above (Workers first, Core
  last) is about the secret only: if one release carries both, deploy Core with the secret still unset, then the Workers,
  then set the secret on Core last.
- **Deploy conditions (Guardian R3, PR 365):** `SEDRA_STOREFRONT_IP_SECRET` (32+ characters) identical on Core and on every
  storefront Worker (otherwise the Worker's own reads count as unsigned and can be 429); `NODE_ENV=production` with
  `APP_JWT_SECRET` or `JWT_SECRET` set on production Core (else the route answers 503 `storefront_state_unconfigured`);
  Core deploys alone and first; the post-deploy check below must pass before any Worker.
- **Check after Core, before any Worker:** `curl -s -H "x-publishable-api-key: <pk>" https://api.sedra.one/store/sedra/storefront-state?stamp=0`
  answers 200 with `{"state":{"state":"live","cache_version":null,"live_version":"..."}}` (no `can_transact`) and
  `Cache-Control: no-store`. A suspended business answers 403 (its storefront is then the 503 by design).
- **Watch:** the request log line has `gate` (`live`, `unpublished`, `never_published`, `unreadable`); a rise in `unreadable`
  after a deploy means Core or the route is not reachable. Core's 503 reasons: `storefront_state_timeout`,
  `storefront_state_busy`, `storefront_state_unconfigured` (production without `APP_JWT_SECRET` or `JWT_SECRET`).
- **Rollback:** roll back the Workers first, then Core (an older Worker does not call the route). Rolling back Core alone
  takes every storefront offline.
- **Not an incident:** an unpublish or suspension showing on the next request; a lock leaving the site online.
- **Not an incident:** a business that was never published (no website row or `published_version` 0) answering 403 `business_not_commercially_active` on public checkout, payment sessions and bookings (owner decision N5): publish the site. Staff-recorded orders and bookings, device sales, approved marketplace listings and test businesses are not affected. To tell it from a lock, check the business website status in the app or `website.status` (`published_state: never_published`); the public answer deliberately does not say.
- **Not an incident:** a shopper who paid before a suspension or lock completing into an order (paid-cart exemption at `/complete`: captured, or authorized on an online gateway; `authorized` on the offline or system-default provider is not money; unpaid carts, new payment sessions and cart changes stay refused with 403). Also not an incident: a replay of `/complete` for a cart that already has its order returns that order during suspension or lock.
- **429 on `/store/sedra/tenant`:** only unsigned reads are counted against the per-key ceiling (3000 a minute per process); signed Worker reads are exempt. A 429 on the Worker's own reads means the signature secret is missing or mismatched (check `SEDRA_STOREFRONT_IP_SECRET` on Core and the Worker), not an abusive caller.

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

## Restore

```bash
# 1 fetch (Cloudflare account access required; the bucket is private)
npx wrangler r2 object get foulad-os-backups/db/foulad-os-<ts>.dump.enc --file foulad-os-<ts>.dump.enc --remote
# 2+3 decrypt and restore into an EMPTY Postgres 18 database
BACKUP_ENCRYPTION_KEY=<key> TARGET_DATABASE_URL=postgres://... foulad/tools/backup/restore.sh foulad-os-<ts>.dump.enc
# 4 point DATABASE_URL at the restored database and redeploy
```
Restore drill executed 2026-11-28: production backup restored into a fresh Postgres 18
with all tenants, products, orders, customers and audit rows present.

## Scaling path

1. Split processes: a second Railway service from the same image with
   `MEDUSA_WORKER_MODE=worker`, and set the API to `server` (+~$2–3/mo).
2. Raise API limits, then add replicas (needs Redis-backed rate limiting, which is planned).
3. Postgres: Railway Pro for volume backups, PITR and HA when revenue justifies it.
