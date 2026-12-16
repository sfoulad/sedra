# Platform metrics: production versus QA (2026-11-30)

The super-admin home (`GET /sedra/app/admin/overview`), the waiting list (`GET /sedra/app/admin/applications`) and
the super-admin badges in `GET /sedra/app/me` count **production activity only** by default. Activity of automated
QA, test identities and test businesses is reported apart, and `?include_test=1` adds it back. Nothing is deleted or
rewritten: classification is computed at read time from flags. Code: `src/lib/foulad/production-metrics.ts`.

## What counts as QA (authoritative flags only)

Classification never looks at handles, emails or names.

| Subject | Flag | Set by |
| --- | --- | --- |
| Business | `foulad_tenant.settings.test_business = true` | Platform admin (`POST /sedra/app/admin/tenants/:id {test_business}`), `qa-fixtures.mjs` for the fixtures it creates (`qa-shop`, `qa-market`), self-service provisioning by a test identity |
| Person | `"user".metadata.sedra_qa_identity = true` | Every QA session and local developer session (`issueSession`, providers `qa` and `dev`). Never cleared. Customers already carry the same key. |
| API credential | `foulad_api_client.test_identity = true` | At issue time, only when the issuer is a test identity (QA session or flagged person). A credential whose every seat is on a flagged test business is also QA, judged at read time from the businesses' current flags (unflagging a business brings its credentials back into production). |
| QA session row | audit `channel` ending in `.qa`; approval `requested_by_type` `user.qa` / `user.test` | Pipeline and admin audit for QA sessions |

- **Audit row** (errors, operations, recent activity): QA when its channel is `.qa`, its business is a test business,
  or its actor is a flagged person or QA credential. When `tenant_id` is null (for example a denial before a business
  was resolved) the actor decides. On a real (unflagged) business an actor's flag never hides a genuine fault: server
  errors and application failures there always count as production.
- **Approval request**: QA when its business is a test business, it was made by a QA/confined session, or its
  requester is flagged.
- **Seller application**: QA when the applicant is flagged or the target marketplace is a test business.

The `qa-` handle rule in `isTestBusiness()` still confines QA sessions and hides those businesses from the public (an
access fail-safe), but it no longer decides metrics. A `qa-` business without the flag counts as production; the
predeploy audit below lists any such business so the flag can be set.

## Production by default: every surface (owner decision 2026-11-30)

| Surface | Default | QA view |
| --- | --- | --- |
| Overview: errors, operations, approvals, waiting list, recent activity | production only | `include_test=1`; `qa_activity` |
| Overview: business, credential and device counts | production only (test counted apart) | `test_businesses`, `test_credentials`, `test_devices` |
| Merchant directory `GET /admin/tenants` | production plus the permanent QA businesses (qa-shop, qa-market, qa-sedra-app-1), labelled `is_test_business`, so the app can find and manage them; a search (`q`) lists every match; `test=exclude` lists production only | `test=all`, `test=only`, `include_test=1` |
| Approvals `GET /admin/approvals`, waiting list `GET /admin/applications`, `/me` badges, `pending_in_queue` | production only | none for approvals (`include_test=1` is ignored; QA sessions only); waiting list and badges: `include_test=1` |
| Marketplace participations `GET /admin/marketplace/participations` | production only | `include_test=1`; `excluded_test_participations` |
| Marketplaces a merchant can join (`/marketplaces`, `participation.marketplaces.list`) | test marketplaces never listed | none (by design) |
| Customer statistics `GET /admin/customers` | QA identities excluded: reserved email, or customers of test businesses only (customer metadata is never trusted: shoppers can write it) | `include_test=1` |
| MCP and credential usage `GET /admin/mcp` | QA credentials and calls excluded; a QA credential with genuine faults on a real business is still listed (`is_test: true`) | `include_test=1`; `qa` (`production_calls_by_qa_credentials`) |
| Native AI usage `GET /admin/native-ai/usage` | breakdowns production only; budget totals always include QA spend | `include_test=1`; `qa`, `production_committed_usd_e4` |
| Finance and analytics (`/admin/finance*`, `/admin/analytics`) | test businesses excluded (`reporting.ts`, `analytics.ts`) | `environment=sandbox` |

Everything is classified at read time. No historical or financial record is changed.

## Problem buckets (failed and denied audit rows, last 24 hours)

From the row's status and stable error code (`"<code>: <message>"`):

| Bucket | Codes | Meaning |
| --- | --- | --- |
| `server_errors` | `internal`, `unavailable`, any failure without a known code | Genuine faults (5xx). Engine errors of type `not_allowed`, `conflict` and `duplicate_error` are recorded as `conflict` (application failure), not `internal`. |
| `application_failures` | `not_found`, `conflict`, `idempotency_conflict` | Business-rule outcomes of a valid call (404/409) |
| `client_validation` | `invalid_input`, `tenant_required`, `idempotency_key_required`, `report_window_too_large`, unknown capability | The caller sent something invalid (400, 422) |
| `security_refusals` | `unauthenticated`, `forbidden`, `tenant_forbidden`, `not_a_member`, `rate_limited` | 401/403/429: the platform refused, as designed |
| `approval_rejections` | denied without an error | A person rejected an approval: a decision, not a fault |

## Overview fields (additive; existing fields kept)

- `test_data_included` (boolean).
- `problems_24h`: `headline {count, includes, description}`, the five buckets and `total` (production, or production
  plus QA with `include_test=1`), and `production` / `qa` with the buckets each.
  **Headline figure: `problems_24h.headline.count` = production `server_errors` + `application_failures`.** Show the
  other buckets as secondary detail and QA separately.
- `operations_24h.failed_or_denied`, `operations_24h.calls`, `by_channel_and_status`: production only by default
  (all five buckets together, as before).
- `approvals`: `pending` (production by default), `production_pending`, `qa_pending`, `production_actionable`
  (production pending not yet past expiry; the `expire-approvals` job marks the rest expired every 15 minutes).
- `waiting_list`: `pending` (production by default), `production_pending`, `qa_pending`.
- `qa_activity`: `calls_24h`, `problems_24h` (buckets), `approvals_pending`, `seller_applications_pending`.
- `recent_activity[]`: production rows only by default; each row has `is_test`.

`GET /sedra/app/admin/applications` hides QA applications unless `include_test=1`; rows carry `is_test`, and the
response has `excluded_test_applications`. `GET /sedra/app/admin/approvals` does the same (`is_test`,
`excluded_test_approvals`; `count` follows the filter). `GET /sedra/app/applications` reports `pending_in_queue` for
production applications only; a platform admin may pass `include_test=1`. `GET /sedra/app/me` for a platform admin counts production only in
`pending_approvals` and `pending_applications`.

## Performance: the audit-log index

`foulad_audit_log` gets a partial index on `created_at` (`IDX_foulad_audit_log_created_at`, `deleted_at is null`). The
overview reads the last 24 hours in one grouped scan, and reads the newest activity rows through the same index.

The index is built **without blocking audit writes**:
- Module migrations run inside a transaction, where `CREATE INDEX CONCURRENTLY` is not allowed, and a plain `CREATE INDEX`
  would block audit inserts while it builds. Migration scripts run outside a transaction, so the index is built by the
  run-once script `src/migration-scripts/audit-log-created-at-index.ts`. It uses `CREATE INDEX CONCURRENTLY IF NOT EXISTS`
  on one dedicated connection, with `lock_timeout` 5 s and `statement_timeout` 15 min.
- The script catches every error and never fails a deploy. On failure, or on an INVALID leftover from an interrupted
  build, it drops the invalid index concurrently and logs a warning. The overview works without the index, only slower.
  To retry, run `npx medusa exec ./src/scripts/audit-log-index.ts`.
- The index is not declared in the `AuditLog` model or the module snapshot, so `medusa db:generate` neither creates nor
  drops it (the generator compares the model with the snapshot, not with the database). If it is ever declared in the
  model, use the same name and remove the script.
- Write cost, measured locally on 300k rows: bulk insert time unchanged within noise; single-row inserts about 1
  microsecond (about 10%) slower; about 40 bytes of index per row. An integration test builds the index over 150k rows
  while 60 audit writes run concurrently. All 60 are stored and none waits on the build.

## Audit writes are never dropped by the index build

`CREATE INDEX CONCURRENTLY` takes a SHARE UPDATE EXCLUSIVE lock, which does not conflict with inserts, so audit writes
never wait on it. Audit inserts:
- `lib/foulad/pipeline.ts:52` (every capability call): awaited; on a database error the operation result is still returned
  and `[foulad] audit write failed` is logged.
- `lib/foulad/admin-audit.ts:6` (admin and app actions): awaited; on error `[sedra] admin audit write failed` is logged.
- These calls are awaited but swallow errors silently with `.catch(() => undefined)`: `ai-authorization.ts:209`,
  `ai-authorization.ts:237`, `ai-connections.ts:138`, `onboarding/qa.ts:37`, `onboarding/provisioning.ts:360`,
  `onboarding/provisioning.ts:401` and `migration-scripts/qa-production-setup.ts:62`.

## QA isolation monitor (daily)

`src/jobs/qa-isolation-monitor.ts` runs daily at 02:17 UTC. It is read-only on business data and checks the designated
businesses, which are exactly the three permanent QA businesses (`PERMANENT_QA_BUSINESSES` in `lib/foulad/qa-scope.ts`):
qa-shop, qa-market and qa-sedra-app-1 (by id, then by handle). noqat and arab-backup are real Foulad businesses
that are not migrating to Sedra and are not test businesses (owner decision 2026-11-30) and are not monitored as QA. For each one it records:
- `exists`, `test_business` and `status`;
- `non_test_customers`, `orders_by_non_test_customers` and `paid_orders_by_non_test_customers` (a non-test customer is one
  without a reserved test email; customer metadata is not trusted, because shoppers can write it);
- `live_payment_accounts`;
- `participations_with_real_businesses` and `listings_in_real_marketplaces`;
- `credentials_on_real_businesses` (active credentials with a seat here that also hold a seat on a non-test business).

The snapshot is stored as aggregates in the job's own heartbeat row (`foulad_job_run.details`). The next run compares
against it and alerts on these changes. A failed run keeps the previous snapshot in the job row, so the next run still
compares against it:
- a QA flag or status change;
- a designated business disappearing (or reappearing);
- any isolation count going from 0 to more than 0.

An alert logs a warning line and sends platform admins a notification of type `qa_monitoring` (inbox and push). It is
QA monitoring, never a production error count. The first run is a baseline and does not alert. The latest result is in
the overview at `qa_activity.isolation_monitor`.

## QA suites

- `tools/e2e/qa-allowlist.mjs` is the one allowlist all suites share. The permanent QA businesses `qa-shop`,
  `qa-market` and `qa-sedra-app-1` are the only businesses suites write to; its fetch guard refuses any other write
  before it is sent. `foulad-market`, `foulad-store`, `midad-store`, `noqat` and `arab-backup` are real: at most public
  storefront GETs, never in a QA session (noqat and arab-backup not at all). `qa-fixtures.mjs` sets the
  `test_business` flag only on the fixtures it creates (`qa-shop`, `qa-market`). Core enforces the same scope
  (`lib/foulad/qa-scope.ts`, see the release and QA runbook).
- `app-acceptance.mjs` withdraws its seller application at the end of every run (`POST /sedra/app/applications/:id/withdraw`,
  status `withdrawn`, nothing deleted). Other suites that file applications decide them in the same run.
- Approvals created by suites are decided in the run or left to the `expire-approvals` job.

## Predeploy audit (dry run)

`src/migration-scripts/qa-metrics-audit.ts` runs once on deploy, changes nothing and never fails a deploy. It logs one
line:

```
[sedra] QA metrics audit (dry run, nothing changed): {"businesses":[...],"real_businesses_formerly_used_by_suites":[...],"qa_seller_applications":{...},"qa_handles_without_test_business_flag":{...}}
```

- `businesses[]` for the permanent QA businesses `qa-shop`, `qa-market` and `qa-sedra-app-1` (looked up by id, then by
  handle), each with `classification: "permanent_qa"`. `real_businesses_formerly_used_by_suites[]` reports the same
  facts for `noqat` and `arab-backup` with `classification: "real"` (QA residue review; never classified as QA).
  Each entry has:
  - identity: `handle`, `exists`, `found_by`, `handle_matches`, `tenant_hash`, `status`, `mode`, `created_on`;
  - `flags`: test_business, demo_data, sedra_marketplace, accepting_vendors, self_service, qa_plan;
  - `plan`: settings_plan_code, billing_plan_code, billing_mode, billing_status;
  - `created_by`: source (onboarding_application or owner_membership) and qa_identity, judged by flag or reserved email;
  - `members`: total, people, people_without_test_flag, owners_without_test_flag, credentials, credentials_not_test;
  - `customers`: linked, without_test_flag, registered_without_test_flag, registered_non_test_email;
  - `orders`: valid_orders, by_customers_without_test_flag, with_captured_payment, first_on, last_on, by_payment_status;
  - `financial_transactions`: engine_payments_by_provider (sandbox, offline or other: payments, captured, refunds),
    manual_payment_records, payment_accounts_by_mode_and_status, live_payment_accounts, live_enabled,
    billing_invoices_by_mode_and_status;
  - `storefront`: website_published, published_on, domains_by_kind_and_status, custom_domains_active;
  - `marketplace`: participations_as_merchant (with vendor_seats and in_real_marketplaces), participations_as_marketplace,
    listings (total, published, published_in_real_marketplaces), vendors_in_this_business,
    seller_applications_targeting_it;
  - `credentials`: total, ai_assistants, ai_connections_oauth, integrations, active, revoked, test_identity_flagged,
    classified_qa, also_on_non_test_business, active_also_on_non_test_business.
- `qa_seller_applications`: `qa_total`, `by_status`, `would_withdraw {count, by_age, by_target, by_applicant, id_hashes}`.
- `qa_handles_without_test_business_flag`: `count`, `tenant_hashes`.

Ids appear only as 12-character sha256 hashes; there are no emails or names. The script runs once (on the first
deploy that contains it); a later report needs a new script or a manual run of `qaMetricsAudit`. Customer metadata
can be set by shoppers themselves, so `customers.without_test_flag` and `orders.by_customers_without_test_flag` are
weighed together with the raw totals (`customers.linked`, `orders.valid_orders`) and `registered_non_test_email`. Shoppers
can write customer metadata through the Store API (until #76's store middleware refuses or strips `sedra_*` keys), so
these flag counts are informational; production figures and the monitor never trust customer metadata. A section whose query fails is reported
as `{"error": "..."}`. Changing the status of noqat or arab-backup, and withdrawing historical QA applications, are
separate owner-approved steps.

## Owner-approved QA fixes (2026-11-30)

Three run-once predeploy scripts (`src/migration-scripts/`). Each logs hashes only and never fails a deploy.

- `qa-business-flags.ts` sets `settings.test_business = true` on `qa-sedra-app-1`, found by its exact id and its
  handle. Both must name the same row with the audited hash `4b6849aa4b54`, or nothing is changed and a warning is
  logged. It also flags `qa-shop` and `qa-market` (exact handles) if they are not flagged yet. Only that settings key
  changes: no status change, no reactivation. Each change gets one audit row (`admin.tenants.test_business`, channel
  `migration`) in the same transaction as the change. The log also lists the `qa-` handles still without the flag.
- `qa-seller-applications-withdraw.ts` only considers applications created before 2026-11-30T15:00:00Z. If more than
  38 (the audited count) qualify, it withdraws nothing and logs the count (`more_than_approved`). It withdraws a
  pending seller application only when all of these hold:
  - its target is a test business (flag) or `qa-shop` / `qa-market`;
  - the applicant account's email is a reserved test address;
  - the application's own email, if any, is reserved too;
  - the applicant has no Apple or Google sign-in;
  - the applicant has no membership in a non-test business.

  The flag and recorded QA sessions count as evidence but never replace the reserved email. Any other application
  with a test signal is skipped, and its hash is logged under `skipped_ambiguous` or `skipped_not_test_target` with
  the reasons. The transition is the product's own withdraw (`pending` to `withdrawn`, nothing else, no event or
  notification). Each withdrawal gets one audit row (`applications.withdraw`, channel `migration.qa`) in the same
  transaction as the status change, and existing audit rows are untouched.
- `real-business-qa-exposure-report.ts` is read only: one `set transaction read only` transaction (20-second
  statement timeout), rolled back at the end. For `noqat` and `arab-backup` it lists, per person or record:
  - owners and team members: role, joined, added_via, inviter class;
  - customers: has_account, created, orders;
  - pending and accepted invitations: inviter and invitee class, status, dates;
  - credentials: issuer class, seats with their test-business state, status, created.

  Each entry also has a class (`genuine`, `qa` or `ambiguous`), a masked email (`j***@f*****.com`: domain labels
  masked except the TLD; a local part of 1-2 characters is never shown) and a
  12-character hash. Summary counts per category come last. Log prefix: `[sedra] real-business report`.

Each can be re-run by hand with `medusa exec` if the deploy log shows a caught failure (see `docs/runbook.md`).

## noqat / arab-backup QA revocation (owner decision 2026-11-30)

Owner decision: noqat and arab-backup will not migrate to Sedra. Confirmed QA credentials and memberships are revoked
and both businesses are prepared for archival; genuine owners, customers and history are kept, and no customer account
is deleted. Run-once predeploy script `src/migration-scripts/noqat-arab-backup-qa-revocation.ts`; never fails a deploy.

**Two phases.**
- **Phase 1, plan** (`noqat-arab-backup-qa-revocation.ts`, #93, already ran in production). A read-only transaction,
  rolled back, that logs the planned changes, ambiguous items, plan check and archival readiness and writes nothing.
  Log marker: `[sedra] PLAN noqat/arab-backup`. Production plan: noqat 1 owner seat and 123 team seats (ownerless
  afterwards); arab-backup 1 owner seat and 1 credential.
- **Phase 2, apply** (`noqat-arab-backup-qa-apply.ts`, a new run-once script). It calls
  `runAndLog(container, { apply: true })` under the marker `[sedra] APPLY noqat/arab-backup`. Re-run by hand:
  `npx medusa exec ./src/scripts/noqat-arab-backup-qa-apply-rerun.ts` (idempotent).

What the apply phase does:

Per business, in one transaction (every change commits together with its audit row, channel `migration.qa`, or nothing
does):

- seats (owner and team) of **confirmed QA people** are removed softly (`deleted_at` set, the row is kept). Audit
  capability `team.members.remove`. A confirmed QA person: the account exists, the email is a reserved test address,
  there is no Apple or Google sign-in, and no seat on a real business other than noqat / arab-backup. A legacy seeded
  address (the arab-backup demo owner, `*.demo`) is ambiguous, never confirmed;
- **confirmed QA credentials** are revoked. A confirmed QA credential is either issued by a confirmed QA person, or a
  test credential with no issuer. When both the creator (`created_by`) and the authorizer
  (`scopes.connected.authorized_by`) are recorded, BOTH must be confirmed QA. Revocation means `active` to `revoked`, pending authorization cleared, never deleted (`api_clients.revoke`). A QA credential
  that also holds a seat on a permanent QA business (qa-shop, qa-market, qa-sedra-app-1) keeps its status, because
  status is global; only its seat on noqat or arab-backup is removed (`team.members.remove`, counted separately). A QA
  credential seated on any other business is left untouched and listed as ambiguous (`seat_on_non_qa_business`).
  A credential with a seat on foulad-store, midad-store or foulad-market is never touched. The revoke UPDATE re-checks
  that the credential has no live seat outside noqat / arab-backup, so a seat added after the read blocks it;
- **owner exception** (owner decision 2026-11-30, `OWNER_EXCEPTIONS`): the active noqat credential issued by the
  legacy seeded identity, which the plan reported as ambiguous (hash `74b08dbabff6`, `issuer_legacy_seed_email`), is
  revoked as well. It is matched by the same 12-character hash, on noqat only, and only while it is active, ambiguous
  and seated on noqat alone. Audit reason `owner_decision_2026-11-30_legacy_seed_credential`. Revoke only, never
  deleted;
- **confirmed QA invitations** (pending, reserved invitee email, confirmed QA inviter) go `pending` to `revoked`
  (`team.invitations.revoke`).

If the QA owner was the only owner (noqat), the seat is still removed, the log says `ownerless: true`, and nobody is
added. Ambiguous and genuine items are left untouched; ambiguous ones are listed by hash with their reasons. Never
changed: customers and their accounts, orders, accepted invitations, user accounts, the business status, domains,
settings, sales channels, publishable keys, and every other business.

Exact plan: the plan computed at apply time must equal `EXPECTED_PLAN` in every category, or nothing is changed for
that business. The log then shows `refused: differs_from_plan` and lists the categories in `differs`. The expected
plan is the production plan log plus the owner exception:

| Business | owner_seats | team_seats | invitations | credentials | credential_seats | exceptions |
| --- | --- | --- | --- | --- | --- | --- |
| noqat | 1 | 123 | 0 | 1 (the exception) | 0 | 1 |
| arab-backup | 1 | 0 | 0 | 1 | 0 | 0 |

If any row stops matching between the read and its UPDATE, the whole business is rolled back
(`refused: changed_during_apply`). A business with nothing left to do logs `nothing_to_do: true`. The log shows
`planned` next to `expected`.

After the changes (the current state in the plan phase), a separate read-only transaction logs an **archival readiness** section per business: remaining
owners and members (genuine / qa / ambiguous), active, expired and revoked credentials, pending invitations, customers,
total and open orders, website domains (counts, and hostname hashes salted with the business id), legacy host hints, sales channels and active
publishable keys, plus `archive_step_would_change`: what a separate, owner-approved archive step would have to decide
(status, domains, publishable keys, genuine credentials, open orders, ambiguous items). Nothing is archived here.

Log prefixes `[sedra] PLAN noqat/arab-backup QA revocation` and `[sedra] APPLY noqat/arab-backup QA revocation`: counts,
reasons and 12-character hashes only (no emails, names, raw ids or tokens). Idempotent.
