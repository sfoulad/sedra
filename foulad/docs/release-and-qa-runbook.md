# Release and QA runbook (cloud sessions)

How a Sedra Core change goes from a cloud development session to production, and how production is accepted,
without any cloud session holding a production credential. Production acceptance runs only in GitHub Actions
(`.github/workflows/foulad-production-acceptance.yml`), with dedicated QA credentials stored as secrets of the
GitHub environment `production-qa`.

**State on 2026-11-30.** sfoulad/sedra#43 (QA-scoped test credential, merge `c29e6c6320`) is live. Production
accepts only the **QA secret**: Railway holds only its hash `SEDRA_QA_AUTH_SECRET_SHA256`, and the secret itself is
meant to live only in the GitHub environment `production-qa` as `SEDRA_QA_AUTH_SECRET`. The development secret
`FOULAD_DEV_AUTH_SECRET` was **deleted from Railway production** after the green regression; production ignores it
even if it is ever set again (it is accepted only by a positively identified local process). The protected
environments `production-qa` and `production-deploy` and their secrets are created by the owner (P2/P3, the kit in
`sfoulad/sedra-internal-contracts` `qa/github-setup/`); until then these workflows cannot run.

| Stage | Where | Credentials |
| --- | --- | --- |
| 1. Development | Claude Code cloud session (SessionStart hook) | local only (a local `FOULAD_DEV_AUTH_SECRET`; production has none) |
| 2. Local QA (release candidate) | same session: `medusa build`, RC on port 9177, local suites | local only |
| 3. Deployment | backend: fast-forward `foulad/main`, Railway auto-deploys; MCP gateway: `foulad-mcp-gateway-deploy` | GitHub push access; the Cloudflare token only in environment `production-deploy` |
| 4. Post-deploy validation | `foulad-production-acceptance`, started by Railway's deployment status (or by hand), approved by the owner | environment secrets of `production-qa`, released only to `foulad/main` after approval |

## Release sequence

Owner-approved order for 2026-11-30 (authoritative list: `sfoulad/sedra-internal-contracts` `backlog/BACKLOG.md`):

| # | Change | State |
| --- | --- | --- |
| 1 | #43 QA-scoped auth (CORE-010) | released `c29e6c6320`; regression with the QA secret 10/10 suites |
| 2 | Remove `FOULAD_DEV_AUTH_SECRET` from Railway production (CORE-011) | done |
| 3 | #48 Specialist identity (CORE-012) | merged `aa37db67e3` |
| 4 | #32 these workflows and this runbook (CORE-013) | in review; runnable after the owner's P2/P3 |
| 5 | #45 Living Office core (CORE-014) | queued |
| then | #34, #37, #39, #41, #40 (CORE-016 to CORE-020), one at a time | queued |

Workers changes are not deployed by a merge. The storefront open-redirect fix (#52, merged on `foulad/main`) and MCP
Google/Apple sign-in (#54) go live only through `foulad-storefront-deploy` and `foulad-mcp-gateway-deploy` (section
"Protected deployment"), so they wait for #32 and the owner's P2/P3.

Every release follows the same steps:

1. The branch is up to date with `foulad/main` (normal merge, no force push), CI is green, and an independent review
   approved it.
2. Any runtime precondition is in place first (for #43: the QA hash in Railway, set without a redeploy).
3. The lead merges into `foulad/main`; Railway deploys (section 3). Only one change is in flight at a time.
4. Railway's status `Sedra - sedra-backend` reports success for the merge commit, and `/health` answers 200.
5. Post-deploy validation with the QA secret: the 10 regression suites (section 4), sequentially.
6. Follow-up clean-up only after a green run (for #43: deleting the development secret from Railway).
7. A release record in `sfoulad/sedra-internal-contracts` `releases/` (merge SHA, CI, Railway, per-suite counts;
   ids, never values).

Until P2/P3 is done, step 5 is run by the lead Sedra-Core session with the owner's
`qa/run-regression.sh` (`sfoulad/sedra-internal-contracts`), which reads the QA secret from a local mode-600 file
(`QA_AUTH_SECRET_FILE`) and never prints it. Afterwards it runs only in GitHub Actions (section 4): once the first
approved `foulad-production-acceptance` run is green, Sedra-Core deletes `/root/.config/sedra/qa-auth-secret` (and
`/root/.config/sedra/qa-prod.json`) from the cloud session and records the date in `ASSIGNMENTS.md`, so the
production suites then run only behind the `production-qa` approval. The owner decides whether to keep the Mac
Keychain copy (`sedra-qa-auth-secret`).

Signed-in QA customer (D15, `SEDRA_CUSTOMER_AUTH_V2=qa`). On test businesses (`qa-shop`, `qa-market`) guests cannot pay
(401 `sign_in_required`) and customer email codes and passwords are closed, so the suites that check out, pay a booking
deposit or sign a shopper in (`onboarding-prod-acceptance`, `address-acceptance`, `core-acceptance`, `acceptance`,
`customer-accounts-acceptance`, `booking-acceptance`, `offline-payments-acceptance`) sign in a Firebase TEST number
through `foulad/tools/e2e/lib/qa-customer.mjs` whenever the server reports `customer_auth_v2` for the business (cart
checkout policy). The runner only passes two variables through, never values in a repository or a log:
`QA_PHONE_NUMBER` (default `+16505550102`, fallback `+16505550103`) and `QA_PHONE_CODE` (set by the owner in the Firebase
console, kept by the operator in the Mac Keychain). `customer-accounts-acceptance` can also use `QA_PHONE_NUMBER_2` and
`QA_PHONE_CODE_2` (another test number) for its cross-customer isolation check. With the flag unset (local runs) none of
this is read. `qa/run-regression.sh` (`sfoulad/sedra-internal-contracts`) must export the two variables to each suite, for
example `export QA_PHONE_NUMBER QA_PHONE_CODE`.

## 1. Development

The SessionStart hook (`foulad/tools/cloud/session-start.sh`, branch `chore/cloud-session-setup`, PR #29) runs only
when `CLAUDE_CODE_REMOTE=true`. It starts Postgres and Redis, runs `medusa db:migrate`, seeds an empty database
(`seed:demo` plus the one-time data scripts), starts `medusa develop` on :9000 (log `/tmp/sedra-backend.log`) and
refreshes the QA fixtures (`qa-fixtures.mjs`, using the session's **local** `FOULAD_DEV_AUTH_SECRET`). It never
fails the session; problems are reported in one line and in `/tmp/sedra-session-start.log`.

The local seed writes `foulad/apps/backend/.seed-secrets.json` (mode 600). That file is local-only and is
**not** the production secrets file.

### Local QA from a clean database

One command starts from nothing and ends with `compat-check` green against synthetic QA businesses (no live payment, no SMS or
email, no model call; fake providers only):

```bash
bash foulad/tools/cloud/local-qa.sh          # add --keep to leave the backend running on :9188
```

It drops and recreates the scratch database `sedra_qa_run` (override `SEDRA_QA_DB`; the name must start with `sedra_qa`) and
Redis database 11, runs `db:migrate`, `seed:demo`, the one-time data scripts, `ci-platform-admin-session.ts` (seats the test
platform administrator as owner of the QA businesses), `qa-local-shoppers.ts` (registered synthetic shoppers, no sign-in
identity), starts the backend on :9188, then runs `qa-fixtures.mjs` and `compat-check.mjs`. `qa-fixtures.mjs` adds, on qa-shop,
reservations (location with a lunch break, two staff, chair and room, two services, one confirmed booking), customers, three
orders (paid, half paid, unpaid) with offline payments, a business customer, helpdesk conversations, a second promotion, a
participation in qa-market, device telemetry and one use of each QA API key. Against production it writes none of this.

Developer sign-in secret: the backend reads `FOULAD_DEV_AUTH_SECRET`; the suites read `DEV_AUTH_SECRET`. `qa-fixtures.mjs` and
`compat-check.mjs` fall back to `FOULAD_DEV_AUTH_SECRET` for a local target (never for a remote one). For any other suite export
`DEV_AUTH_SECRET="$FOULAD_DEV_AUTH_SECRET"`. The value written in `/root/.config/sedra/dev.env` is only a default: an exported
`FOULAD_DEV_AUTH_SECRET` (the cloud environment sets one) overrides it, so start the backend and run the suites from the same
environment (as `local-qa.sh` does) or sign-in answers 401 "Invalid developer secret". Developer sign-in stays limited to reserved
test addresses and is never a platform administrator on production. `ci-platform-admin-session.ts` refuses to run when any
`RAILWAY_*` variable is set (`local-qa.sh` unsets the CLI token variables for its children). Known: `core-acceptance.mjs` needs
`QA_PHONE_NUMBER` and `QA_PHONE_CODE` (a Firebase test number) for its shopper checks and cannot finish on a purely local setup.

## 2. Local QA: the release candidate on port 9177

### What the Mac session did

Findings from the repository (all fetched branches, `foulad/docs`, `foulad/docs/handoff/`, scripts, package.json):

- Port 9177 appears in two places only: the port registry of `foulad/tools/e2e/README.md` on
  `chore/e2e-fixture-isolation` (58245294e9, "Onboarding session | 9177"), and the handover
  `foulad/docs/handoff/onboarding-release-2026-11-30.md` on `wip/onboarding-invitations-2026-11-30`
  ("Local RC: build `foulad/apps/backend`, start on port 9177 against local Postgres/Redis, and run the local
  suites"). No start script for 9177 is committed anywhere; `foulad/apps/backend/package.json` has only
  `build` (`medusa build`), `start` (`medusa start`), `dev` (`medusa develop`). "RC" in the repository otherwise means
  upstream Medusa's changeset RC mode, unrelated.
- The Mac ran several backends side by side (Lead 9000, Payments 9100, Address 9200, MCP 9300, onboarding session
  9177, workstreams 9400-9499), all on the Docker dev stack `foulad/infra/docker-compose.dev.yml`
  (Postgres `127.0.0.1:55432`, Redis `127.0.0.1:56379`). Under the fixture-isolation rules, a backend that runs the
  write suites while others are tested gets **its own database**, cloned by `foulad/tools/e2e/clone-db.sh
  foulad_os_<workstream>` (`docker exec` into `foulad-os-dev-postgres-1`, `pg_dump -Fc | pg_restore`; never touches
  `foulad_os`), its own Redis db index, and exports the same `DATABASE_URL` to the suites (locks and SQL helpers
  follow it). Those per-run fixtures (`lib/fixtures.mjs`, `RUN_ID`, locks) are on `chore/e2e-fixture-isolation`,
  not yet on `foulad/main`.
- So the Mac RC was: `medusa build` of the branch, then the built server started on 9177 (development mode, so
  developer sessions are unrestricted) against the local Docker Postgres/Redis, probably on a cloned database,
  then the local suites from the handover (`onboarding-acceptance.mjs` 32 checks, `core-acceptance`,
  `app-acceptance`, `customer-accounts-acceptance`, `payments-acceptance`, registry unit tests) with
  `BASE_URL=http://localhost:9177`. The exact command line was never committed; treat the cloud procedure below as
  the canonical one.

### Cloud equivalent

There is no Docker in the cloud container; Postgres and Redis are the services the SessionStart hook started.
`onboarding-acceptance.mjs` runs its SQL through `psql "$DATABASE_URL"` when `DATABASE_URL` is set (commit
f30ebe7477), so no container is needed.

```bash
cd foulad/apps/backend
npx medusa build
# optional, the cloud counterpart of clone-db.sh: a throwaway copy for the RC (the dev backend keeps foulad_os)
createdb -h 127.0.0.1 -U foulad foulad_os_rc && pg_dump -h 127.0.0.1 -U foulad -Fc foulad_os | pg_restore -h 127.0.0.1 -U foulad -d foulad_os_rc --no-owner
cd .medusa/server && ln -sfn ../../node_modules node_modules
# NODE_ENV=development is required: `medusa start` defaults to production, which confines developer sessions
# (no platform admin, test businesses only) and the local suites need the unrestricted local behaviour.
NODE_ENV=development PORT=9177 DATABASE_URL=postgres://foulad:foulad_dev_only@127.0.0.1:55432/foulad_os_rc \
  REDIS_URL=redis://127.0.0.1:56379/7 nohup npx medusa start > /tmp/sedra-rc-9177.log 2>&1 &
until curl -sf localhost:9177/health; do sleep 2; done
```

(Use the host, port and user your session's Postgres actually listens on; without the clone, drop the
`DATABASE_URL`/`REDIS_URL` overrides and the RC shares the dev database.)

Then, one at a time, from `foulad/tools/e2e`:

```bash
export BASE_URL=http://localhost:9177 SECRETS=../../apps/backend/.seed-secrets.json DEV_AUTH_SECRET="$FOULAD_DEV_AUTH_SECRET" \
  SUPERADMIN_EMAIL=superadmin@foulad-os.test DATABASE_URL=<the RC's DATABASE_URL>
node onboarding-acceptance.mjs && node core-acceptance.mjs && node app-acceptance.mjs \
  && node customer-accounts-acceptance.mjs && node payments-acceptance.mjs
(cd ../../apps/backend && npx jest --forceExit src/lib/foulad)
```

Shared-database drift can fail the QA Shop checkout tests: reset `delivery_address_enforcement` to `warn` first.
Stop the RC when done (`kill` the `medusa start` process) and drop `foulad_os_rc` if you cloned it.

Then the boundary guard: `bash foulad/tools/guard/upstream-boundary.sh HEAD` must report no Medusa file modified.

## 3. Deployment

1. Fast-forward `foulad/main` to the tested branch tip (no merge commit, no force push):
   `git push origin <sha>:foulad/main`.
2. Railway auto-deploys pushes to `foulad/main` that touch `foulad/apps/backend/**`. Wait for the deployment of
   **that** commit. No Railway token is needed: Railway's GitHub integration posts a commit status
   `Sedra - sedra-backend` (and a GitHub deployment `Sedra / production`):

   ```bash
   SHA=$(git rev-parse HEAD)
   for i in $(seq 1 60); do
     s=$(gh api "repos/sfoulad/sedra/commits/$SHA/statuses?per_page=100" --jq '[.[]|select(.context=="Sedra - sedra-backend")][0].state // "none"')
     echo "$s"; [ "$s" = success ] && break; [ "$s" = failure -o "$s" = error ] && exit 1; sleep 30
   done
   ```

   The owner-side equivalent with the Railway CLI is
   `railway deployment list --service sedra-backend --limit 1 --json | jq -r '.[0] | .status + " " + .meta.commitHash'`
   (expect `SUCCESS <sha>`). Cloud sessions should not need `RAILWAY_TOKEN` for this.

## 4. Post-deploy validation (GitHub Actions)

The run starts by itself when Railway reports a successful deployment (`deployment_status` of the GitHub
deployment "Sedra / production" that Railway's integration creates), or by hand: **Actions →
foulad-production-acceptance → Run workflow** on `foulad/main` (or `gh workflow run foulad-production-acceptance.yml
--ref foulad/main -f suites=all`). A cloud session may dispatch it: nothing runs with secrets until the owner
approves. On the first chained run, check that the environment's `foulad/main` branch rule accepts the
deployment's ref; if it does not, dispatch by hand.

1. `preflight` (no secrets): refuses any ref but `foulad/main` (for a Railway `deployment_status`, the deployed
   commit must also be on `foulad/main`: GitHub compare status `identical` or `ahead`), prints the workflow file's sha256 and the last
   commits that changed the workflow and `foulad/tools/e2e`, then waits for the Railway status of the commit
   (`wait_for_deploy=true`; use `false` for a commit without backend changes).
2. The owner reads the preflight summary and approves the `production-qa` deployment.
3. `acceptance` runs sequentially, one suite per step, each with only the variables it reads (table below):
   checklist (`onboarding-checklist-production`, `mcp-merchant-acceptance-production`, `prod-claude-flow` only if it
   is ever committed), then the regression, in the order of the owner's `qa/run-regression.sh` with the same
   20-second pause between suites (`compat-check`, `onboarding-prod-acceptance`, `address-acceptance`,
   `core-acceptance`, `app-acceptance`, `customer-accounts-acceptance`, `booking-acceptance`,
   `merchant-ai-acceptance`, `offline-payments-acceptance`, `payments-acceptance`). A failing suite does not stop the
   following ones; the job fails at the end. Every suite gets the QA secret as `DEV_AUTH_SECRET` (the variable name
   the suites read) from `SEDRA_QA_AUTH_SECRET`, and its fixtures from the `QA_PK_*` and `QA_OPERATOR_TOKEN`
   secrets.
4. Expected results (last known): checklist A1-A20 18 PASS + 2 OWNER-ONLY (A2, A3), S1-S6 PASS; MCP 5 PASS
   (M1, M2, M5, M6, M7), NOT CONFIGURED M3/M4, NOT AVAILABLE M8; every regression suite passes. In
   `onboarding-prod-acceptance` the registry check is reported as SKIP (9/9 passed, 1 skipped): it could make a
   paid Edge registry call when the cache is cold, so remote runs skip it unless `ALLOW_PAID_EDGE_CALL=1` (never
   set by the workflow; zero-spend rule). The backend also refuses paid lookups for test identities.
5. Report to the owner, keeping the automated results separate from MANUAL real-merchant acceptance (the 5 manual
   Claude iPhone steps printed by the MCP suite).

`onboarding-qa-production.mjs` (issues and consumes single-use production invitations) is intentionally not in the workflow.

**QA clean-up scope.** `POST /sedra/app/qa/cleanup` suspends only the business ids a run lists, and of those only
self-service QA-plan test businesses created by a `qa-sedra-suite-*` identity; anything else is refused and reported
(`refused`). There is no "all QA businesses" mode: without `tenant_ids` nothing is suspended. The suites record each
business id as they provision it (`foulad/tools/e2e/lib/qa-suite.mjs`). Businesses of other reserved QA identities,
such as Sedra-App's `qa-sedra-app-*`, are never touched. Reactivating a suspended QA business is an owner decision.

### Permanent QA businesses

Some QA businesses are relied on by other teams and apps and must never be disabled by automation (owner,
2026-11-30). They are listed in one constant, `PERMANENT_QA_BUSINESSES` in
`foulad/apps/backend/src/lib/foulad/onboarding/qa-permanent.ts`, matched by id where known and by handle otherwise:

| Business | Matched by | Why |
| --- | --- | --- |
| `qa-shop` | handle | QA storefront and operator fixtures for the production regression |
| `qa-market` | handle | QA marketplace for the production regression |
| `qa-sedra-app-1` | id `ten_01M8H7213HZ8F8QN21A9WFA61M` | Sedra-App's QA business |

`noqat` and `arab-backup` are not on the list; that decision is pending with the owner.

Every automated or QA path refuses them with reason `permanent_qa_business` and records the refusal (audit log
capability `qa.permanent_business.refused`, status `denied`, plus a server log line):

- QA clean-up (`POST /sedra/app/qa/cleanup`): listed in `refused`, never suspended (on top of the suite-only rule).
- QA reviewer verification decisions (`/qa/verifications/:t/decide`): `suspend`, `revoke` and `reject` are refused.
- QA simulated expiry (`/qa/verifications/:t/expiry`): refused.
- The daily licence-expiry job (`sedra-verification-expiry`) and the batch expiry run never move them to
  `expired` (counted as `skipped_permanent_qa`; the refusal is logged once per business and licence date, not daily).
- API client revocation in a QA session (QA secret): refused, except for a credential (a) issued by a QA suite
  identity (`qa-sedra-suite-*`), or (b) issued by this same QA session. Credentials issued in a QA session carry a
  hash of the issuing session id (`scopes.issued_in_qa_session`); another session of the same identity does not
  match, so long-lived credentials such as Sedra-App's stay protected.
- AI connections when a QA session removes a member or changes an owner's role on a permanent business (and on
  account deletion): only connections allowed by the same rule (suite identity, or this same QA session) are revoked; the others stay active and the
  decision is audited as `qa.permanent_business.revocation_skipped`. The team change itself is not blocked (Sedra-App's
  tests invite and remove a manager on `qa-sedra-app-1`; the suites change roles on `qa-shop`).

Platform-admin actions in the Admin app (tenant status, verification decisions, credential revocation) are not
affected: the owner decides. Owners signed in normally keep the normal behaviour too.

Out of scope (owner's requirement covers disabling the business): other owner actions a QA session can take on a
permanent business, such as module, catalog, website or team changes, are not restricted by this list.

**Production suites.** core-acceptance ("api clients: a business owner issues, lists and revokes a credential"),
merchant-ai-acceptance (connection revoke) and mcp-merchant-acceptance-production (connection clean-up) issue a
temporary client on `qa-shop` and revoke it with the same sign-in (one QA session per run), so rule (b) allows it.
Keep it that way: a suite that signs in again between issuing and revoking will be refused.

**Adding or removing a business needs the owner's approval.** Record the approval, then change the constant (id
and handle; use the id whenever the business exists), update this table and the test
`foulad/apps/backend/src/lib/foulad/__tests__/qa-permanent.unit.spec.ts`, and release it like any Core change.

## Credential matrix (production)

Every suite also reads `BASE_URL` (`https://api.sedra.one`). None needs `DATABASE_URL` in production (booking's SQL
time travel runs only against localhost). `PLATFORM_ADMIN_TESTS` must never be `1` in production (the workflow sets
`0`). `SUPERADMIN_EMAIL` / `QA_OWNER_EMAIL` are left at their default `superadmin@foulad-os.test`, a reserved test
identity that production confines to test businesses (not a platform admin).

| Suite | Env vars read | `SECRETS` file fields read |
| --- | --- | --- |
| onboarding-checklist-production | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS=1` | none (parses the file only); signs in `qa-sedra-reviewer@example.com` and fresh `qa-sedra-suite-checklist-<run>@example.com` (the suites' own reserved prefix `qa-sedra-suite-`, never Sedra-App's `qa-sedra-app-*`) |
| mcp-merchant-acceptance-production | `DEV_AUTH_SECRET`, `GATEWAY` (default `https://mcp.sedra.one`), `QA_OWNER_EMAIL` | none (no `SECRETS`) |
| prod-claude-flow.mjs | not in the repository on any fetched branch (Mac-local, untracked); the MCP suite covers the Claude flow | — |
| compat-check | `DEV_AUTH_SECRET`, `SECRETS`, `SUPERADMIN_EMAIL`, `COMPAT_TENANT`, `COMPAT_BOOKING_TENANT`, `PLATFORM_ADMIN_TESTS` | `tenants.qa-shop.publishable_key` (production uses the public Midad key built in) |
| onboarding-prod-acceptance | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS` | `tenants.qa-shop.publishable_key`, `api_clients.operator.token` |
| address-acceptance | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS`, `SUPERADMIN_EMAIL` | `tenants.qa-shop.publishable_key`, `api_clients.operator.token` |
| core-acceptance | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS`, `SUPERADMIN_EMAIL`, `PLATFORM_ADMIN_TESTS` | `tenants.*.publishable_key`; refuses `foulad-store`; checks `midad-store` only if listed |
| app-acceptance | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS`, `SUPERADMIN_EMAIL`, `PLATFORM_ADMIN_TESTS`, `REPORT` | `tenants.{qa-shop,qa-market}.{publishable_key,region_id}`, `vendors.qa-vendor-a.owner_email`, `api_clients.operator.token`; refuses any tenant outside the permanent QA businesses (qa-shop, qa-market, qa-sedra-app-1; foulad-market locally only) |
| customer-accounts-acceptance | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS` | `tenants.qa-shop.publishable_key`, `api_clients.operator.token` |
| booking-acceptance | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS`, `SUPERADMIN_EMAIL`, `PLATFORM_ADMIN_TESTS`, `REPORT`, (`DATABASE_URL` local only) | `tenants.{qa-shop,qa-market}.publishable_key` |
| account-deletion-acceptance (not in the workflow; Mac Guardian, by hand) | `DEV_AUTH_SECRET`, `ALLOW_DEMO_MUTATIONS=1`, optional `ALLOW_QA_BUSINESS_CREATE=1` (owner approval), `SEDRA_PLATFORM_ADMIN_TOKEN`, `QA_PK_QA_SHOP`, `QA_PHONE_NUMBER`, `QA_PHONE_CODE` | only `tenants.qa-shop.publishable_key`, when `QA_PK_QA_SHOP` is unset; creates its own `qa-sedra-suite-del-*` identities and accepts no account as input |
| merchant-ai-acceptance | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS`, `SUPERADMIN_EMAIL` | `api_clients.operator.token` |
| offline-payments-acceptance | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS`, `SUPERADMIN_EMAIL` | `tenants.qa-shop.publishable_key`, `api_clients.operator.token` |
| payments-acceptance | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS`, `SUPERADMIN_EMAIL`, `PLATFORM_ADMIN_TESTS` | `tenants.qa-shop.publishable_key`; same tenant allow-list as app; removes the members it invited |
| purchase-journey-acceptance | `DEV_AUTH_SECRET`, `SECRETS`, `ALLOW_DEMO_MUTATIONS`, `SUPERADMIN_EMAIL` | `tenants.{qa-shop,qa-market}.publishable_key`, `api_clients.operator.token`; drives the live QA storefronts (sedra.one/qashop, /qamarket) through a private preview link and posts only to those addresses; keeps one delivered and paid cash-on-delivery order per run, cancels the rest; keeps the sold-out fixture product `qa-shop-journey-sold-out` |

So production acceptance needs exactly **two** credentials: the QA sign-in secret, and the operator API client
token (`api_clients.operator`; the production suites use it on qa-shop only, and address-acceptance checks that it
is refused on qa-sedra-app-1, where it has no seat). Publishable keys are public by design; region ids are read from `/store/regions`
with the key; the vendor emails are fixed reserved test addresses from the seed.

Other fixture keys, read only outside the production list: `api_clients.isolation_readonly` (viewer on
qa-sedra-app-1) and `api_clients.finance` (qa-shop and qa-sedra-app-1 locally, qa-shop and qa-market from `qa-fixtures.mjs`) (`acceptance.mjs`, local CI, and the MCP gateway e2e tests
`foulad/apps/mcp-gateway/test/mcp-e2e.test.mjs`), `devices.QATM-001` / `devices.FATM-001`, `isolation_owner`
(the dedicated QA owner of qa-sedra-app-1 in the local seed), `midad_owner`, `platform_admin` (local acceptance and `qa-fixtures.mjs`, which uses platform-admin routes and cannot
run on production). No suite reads `firebase_phone_test`: production phone checks use the developer/QA verifier
with fictional `+1 NXX 555-01XX` numbers, so no Firebase test number is needed.

**Fixtures at run time.** The suites call `loadFixtures()` (`foulad/tools/e2e/lib/env-fixtures.mjs`): with
`QA_PK_QA_SHOP`, `QA_PK_QA_MARKET`, `QA_PK_QA_SEDRA_APP_1` (optional), `QA_OPERATOR_TOKEN` (and optionally
`QA_ISOLATION_READONLY_TOKEN`, `QA_FINANCE_TOKEN`, `QA_REGION_QA_SHOP`, `QA_REGION_QA_MARKET`) set, it builds the
object from them; otherwise it reads the local `SECRETS` file as before. No secrets file exists for production.

### What the QA secret grants in production

The development secret no longer grants anything in production (deleted from Railway; ignored even if set). The
QA secret grants only what the development secret used to grant there, and is confined regardless of `NODE_ENV`
(section "QA-scoped credentials"):

- `POST /sedra/app/auth/dev`: sign-in for **reserved test emails only** (`*.test`, `*.example`, `*.localhost`,
  `example.com/net/org`), creating the account if needed; never a platform admin (the super-admin bootstrap is
  skipped for restricted dev sessions); every request of such a session is passed through
  `confineToTestBusinesses()`, which drops memberships and vendor scopes of non-test businesses and forces
  `platformAdmin: false`. Refresh tokens of these sessions live 60 days, access tokens 30 minutes.
- Customer and merchant email sign-in (`x-sedra-dev-secret`): the one-time code is returned instead of mailed, test
  emails only.
- Developer phone verification: fictional `+1 NXX 555-01XX` numbers only.

The client-IP diagnostics (`GET /sedra/app/diagnostics/client-ip`) stay development-only. Before #43 the
development secret granted the same in production, but its safety rested on the runtime being recognised as
production; #43 replaced it with the hash-only QA secret.

## Recommended design and residual risks

**Run it here, in the public `sfoulad/sedra`, behind the `production-qa` environment.** The private
`sfoulad/sedra-internal-contracts` would hide the logs, but on GitHub Free a private repository has no environments,
environment secrets, required reviewers or deployment-branch rules: the secrets would be repository secrets that
any workflow on any branch, pushed by anyone with write access (including automation), can read. In the public
repository the secrets are released only to jobs on `foulad/main`, and only after the owner approves the run.
Public repositories also have unlimited standard-runner minutes, so there is no quota to exhaust (a private repo
would draw from the 2,000 free minutes a month; a full run is roughly 30-60 minutes).

Controls in the workflow: `workflow_dispatch`, `workflow_call` and Railway's `deployment_status` only (no `pull_request`, `pull_request_target`,
`push`, `schedule`, so forks never see secrets); `if: github.repository == 'sfoulad/sedra'`; `permissions: {}` at
the top and `contents: read` (plus `statuses: read` for the no-secret preflight); actions pinned to commit SHAs;
`persist-credentials: false`; concurrency group `sedra-production-acceptance` (never two runs in parallel;
production rate limits key on the client IP); individual secrets loaded into a mode-600 env file under `$RUNNER_TEMP` that only the suite runner sources, and
shredded at the end; every secret value and every runtime token seen in output (`eyJ...` JWTs, `fos_*`/`sdr_*` credentials) is `::add-mask::`ed; reports are
uploaded only after redaction and a leak scan, kept 7 days.

**Log redaction.** The suites print failure details with up to ~200 characters of response bodies (over 300
places), which can contain access or refresh tokens, connect codes, OAuth codes, one-time email codes and emails.
Every suite's stdout and stderr is piped through the redactor, which replaces known secret values, JWTs,
`fos_*`/`sdr_*` tokens, `Bearer` values, JSON fields named `*token`, `*secret`, `password`, `connect_code`,
`test_code`, `code_verifier`, `authorization`, `cookie`, `api_key`, `key_hash`, `refresh`, OAuth query parameters
(`code`, `token`, `access_token`, `refresh_token`, `code_verifier`, `secret`, `s`, `csrf`; `state` is kept), every email outside reserved test domains, every phone number outside the
fictional range and any 40+ character opaque string (Medusa ids are kept), and neutralises lines that start with
`::` so a response body can never issue a workflow command. Proposed follow-up (suite change, not in this PR): an
`E2E_QUIET=1` mode in `foulad/tools/e2e` that prints only status and reason code for failures.

Residual risks:

- Logs and artifacts are public (artifacts to any signed-in GitHub user). A redaction miss is world-readable. The
  worst case is a test-identity token (30-minute access, 60-day refresh) acting on test businesses. Delete a run's
  logs if in doubt (run page → ⋯ → Delete all logs) and revoke the identity's sessions.
- Logs reveal test-business internals (policy state, reason codes, endpoint shapes, QA identity names).
- The approval gate is only as strong as the reviewer: anyone who can push to `foulad/main` (cloud sessions do,
  for deployment) can change the workflow; the reviewer must compare the workflow sha256 in the preflight summary
  with the last approved run. If cloud sessions' GitHub credentials act as the owner, they could in principle
  approve their own pending deployment through the API; the Claude GitHub proxy currently refuses the environments
  API, but approve only in the GitHub UI and treat an approval you did not make as an incident.
- `workflow_call` from a post-deploy job in this repository inherits the same environment gate.

## QA-scoped credentials (backend: #43, live since `c29e6c6320`)

Railway secrets stay in Railway. A Railway token in GitHub was rejected: the project token reads every production
variable (`DATABASE_URL`, `JWT_SECRET`, `APP_JWT_SECRET`, `COOKIE_SECRET`, `SEDRA_SECRETS_KEY`,
`MCP_GATEWAY_SHARED_SECRET`, `EDGE_API_KEY`, APNs key, `FOULAD_ADMIN_PASSWORD`, ...) and can change variables and
deploy.

Implemented by #43 (`feat/qa-scoped-auth`, on top of #33):

- `foulad/apps/backend/src/lib/foulad/qa-auth.ts`. Production stores only `SEDRA_QA_AUTH_SECRET_SHA256` (64 hex
  characters, the SHA-256 of the QA secret). `qaSecretMatches()` hashes the presented value and compares it in
  constant time. The QA secret itself exists only as the GitHub environment secret `SEDRA_QA_AUTH_SECRET`.
- The development secret `FOULAD_DEV_AUTH_SECRET` is accepted only by a positively identified local process
  (`isLocalDevelopment()`). On production it is ignored even when set. Developer sign-in is a 404 there unless
  the QA hash is configured.
- The QA secret is accepted only by the QA test-credential paths:
  - developer-style sign-in and the dev identity link;
  - returned one-time codes for reserved test emails;
  - developer phone verification of fictional numbers.
  The client-IP diagnostics stay development-only.
- Everything obtained with the QA secret is restricted, whatever `NODE_ENV` says:
  - reserved test emails only;
  - refused if the dev identity belongs to a non-test account;
  - never the super-admin bootstrap;
  - session provider `qa`, confined to test businesses on every request with `platformAdmin: false`.
- QA sessions are audited. Sign-in writes `auth.qa_session.create`, and every audit row of a QA session carries
  the channel suffix `.qa`.
- **Rollout (done 2026-11-30):** `SEDRA_QA_AUTH_SECRET_SHA256` was set in Railway from the QA secret (a value separate from the development secret)
  (hash only, no redeploy), #43 was merged and deployed, the regression passed with the QA secret (10/10 suites),
  and then `FOULAD_DEV_AUTH_SECRET` was deleted from Railway production. After the deploy the old development
  secret was checked to be refused, and a QA session to be neither super admin nor platform admin, to see only
  test businesses, and to get 403 from the admin API.
- The QA secret and the development secret never share a value. There is no interim duplicate any more.
- **Handover:** the QA secret reaches `SEDRA_QA_AUTH_SECRET` in `production-qa` only through the owner's encrypted
  P2/P3 handover (`qa/github-setup/`: `make-bundle.sh` on the Sedra-Core side, `2-apply.sh` on the owner's machine).
- **Rotation:** generate a new value, set its SHA-256 as Railway `SEDRA_QA_AUTH_SECRET_SHA256` and the value as
  `SEDRA_QA_AUTH_SECRET` in `production-qa` at the same time, then run the acceptance. Production acceptance fails
  at sign-in while the two disagree.

## QA isolation (audited surfaces)

QA identities are reserved test emails (`*.test`, `*.example`, `*.localhost`, `example.com/net/org`). Test
businesses are those with a `qa-` handle or `settings.test_business = true`.

| Surface | Status |
| --- | --- |
| Public storefront discovery: `/sedra/sites/resolve` (host or address → business) | already hidden (404 unless a private draft-preview token) |
| Website verification `/sedra/sites/verification/:address` | already hidden |
| Merchant marketplace directory `/sedra/app/marketplaces` | already excludes test marketplaces |
| Marketplace listings: participation at application | already test-only ↔ test-only |
| Marketplace listings: participation at approval | **fixed**: re-checked when the operator approves |
| Marketplace listings: marking a participating business as test | **fixed**: refused while it has open participations with real businesses |
| Store search and product lists of a real marketplace | follow participation (above); a test business's own storefront only answers its own key |
| Platform customer directory and totals `/sedra/app/admin/customers` | **fixed**: QA identities hidden by default (`include_test=1` lists them, labelled `is_test_identity`); totals exclude them and relationships with test businesses |
| Merchant customer lists | only customers linked to that business (no cross-business discovery) |
| Admin users list `/sedra/app/admin/users` | **labelled** `is_test_account` (directory, not a statistic) |
| Admin overview: business counts | already excluded (`test_businesses` apart) |
| Admin overview: AI credentials, devices | **fixed**: credentials and devices of test businesses only are excluded (`test_credentials`, `test_devices`) |
| Admin overview: 24-hour operations and recent activity | **fixed**: `.qa` rows and test-business rows excluded |
| Sales and GMV (`analytics.ts`: series, by business, finance summary, marketplace shares) | already excluded |
| Finance reports (`reporting.ts`: sales, transactions, commissions, subscriptions, MRR) | already excluded (test businesses count as sandbox) |
| Sedra platform revenue (`platformRevenue`) | **fixed**: a test business's live ledger counts as sandbox, never revenue |
| MCP admin view `/sedra/app/admin/mcp` | lists every credential (internal operations view, not a statistic); not changed |
| Storefront Worker for a test business opened with a preview token | not changed: no `noindex` header yet (preview links are private) |

## Re-issuing the production QA credentials

The old production fixture file is permanently lost. The re-issue runs **in GitHub Actions**, not in a
development session. The session's attempt to read the production secret from Railway was refused, and
development sessions must not hold production credentials.

Prerequisites:

1. #43 is deployed (it is, since `c29e6c6320`). It adds `GET /sedra/app/businesses/:tenant/storefront-key` (owners only:
   the business's publishable key, public by design), so no platform-admin route is needed.
2. `production-qa` holds `SEDRA_QA_AUTH_SECRET`.
3. `production-qa` has the variable `QA_REISSUE_PUBLIC_KEY`. The owner kit's `1-prepare.sh` sets it from the key
   pair it creates in `~/.sedra-handover/` (private key `~/.sedra-handover/private.pem`, mode 600, never leaves the
   owner's machine). The public key is not a secret.

Steps (each run waits for your approval):

1. **Plan.** Actions → `foulad-production-qa-credentials` → `mode=plan`. It signs in the bootstrap identity
   `superadmin@foulad-os.test` and stops unless the session is not a platform admin and every business is a test
   business. It reads the storefront keys and lists the **revocation candidates**: id, business, created date,
   key prefix and name of every active API client on the permanent QA businesses (qa-shop, qa-market, and
   qa-sedra-app-1 when the QA identity owns it). noqat and arab-backup are real businesses: never listed or touched.
2. **Issue.** `mode=issue`, optionally `qa_ci_email=qa-ci@sedra-qa.test` for a dedicated QA identity.
   - The bootstrap identity invites that identity as owner of the QA businesses and uses it if the invitation is
     admitted. If an approval is needed, it says so and keeps the bootstrap identity.
   - It issues `QA operator (production acceptance, issued <date>)` on qa-shop: manager, preset operator
     (every scope except `payments:sensitive`), 90 days.
   - The values file is rewritten after every key read and every credential issued, and is encrypted even when
     the run stops half-way, so no credential is created that nobody holds.
   - The values are encrypted for you (AES-256-CBC with a random 256-bit key, encrypt-then-MAC with HMAC-SHA256,
     the key wrapped with RSA-OAEP-SHA256) and uploaded as a 1-day artifact. The commands below need OpenSSL 3
     (`brew install openssl@3` on a Mac; the system LibreSSL lacks some options).
3. **Store.** On your machine, with the artifact unpacked in `./a`:

   ```bash
   ( # subshell: a failed check stops here without closing your terminal
     set -e
     K=$(mktemp) && openssl pkeyutl -decrypt -inkey ~/.sedra-handover/private.pem -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -in a/key.bin -out "$K"
     MK=$(printf 'mac:%s' "$(cat "$K")" | openssl dgst -sha256 -r | cut -c1-64)   # verify before decrypting (encrypt-then-MAC)
     [ "$(openssl dgst -sha256 -mac HMAC -macopt "hexkey:$MK" -r a/qa-credentials.json.enc | cut -c1-64)" = "$(cat a/qa-credentials.json.enc.hmac)" ] || { echo "tampered artifact"; rm -f "$K"; exit 1; }
     J=$(openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in a/qa-credentials.json.enc -pass "file:$K"); rm -f "$K"
     for n in QA_PK_QA_SHOP QA_PK_QA_MARKET QA_PK_QA_SEDRA_APP_1 QA_OPERATOR_TOKEN; do
       v=$(jq -r --arg n "$n" '.[$n] // empty' <<<"$J")
       if [ -n "$v" ]; then printf %s "$v" | gh secret set "$n" --env production-qa --repo sfoulad/sedra; fi
     done
   ) && rm -rf a
   ```

   This artifact is not the P2/P3 handover bundle: the kit's `2-apply.sh` reads `make-bundle.sh` output
   (`key.bin.enc` + `data.enc` in a tar file, no MAC); the re-issue artifact (`key.bin`, `qa-credentials.json.enc`
   and its `.hmac`) is opened with the commands above.

4. **Verify.** Run `foulad-production-acceptance` (`suites=all`).
5. **Revoke the lost clients** only after a green run: `mode=revoke`, `revoke_ids=<ids from the plan>`. Record
   the revoked ids (no tokens) in `sfoulad/sedra-internal-contracts` `ASSIGNMENTS.md`.

Why not write the secrets from the workflow: `GITHUB_TOKEN` cannot write secrets. A token that can (fine-grained
"Secrets" or "Environments" write on the repository) could replace every secret, including the deploy token, so it
would be broader than the credentials it stores.

## Protected deployment

- **Backend:** no token. Railway deploys `foulad/main` through its GitHub integration.
  `foulad-production-acceptance` starts when Railway reports success and waits for approval.
Workers are deployed **only** through these two workflows. The cloud development session's Cloudflare token can no
longer deploy Workers (403 on `workers/scripts/*/versions`), by design: deploy rights live in `production-deploy`,
behind the owner's approval.

- **MCP gateway Worker** (`foulad-os-mcp`, mcp.sedra.one): `foulad-mcp-gateway-deploy`.
  - Dispatch-only from `foulad/main`, in environment `production-deploy`.
  - Runs `npm ci`, the typecheck and the offline tests, records the live version, runs `wrangler deploy`, then
    `wrangler deployments list`.
  - Verifies: `GET https://mcp.sedra.one/.well-known/oauth-protected-resource` is 200 with resource
    `https://mcp.sedra.one`, and the authorize page for Claude's public client metadata URL and callback (with a
    throwaway PKCE challenge) is 200 with a Content-Security-Policy header, is not an error page, and offers at
    least one sign-in option: the connect-code form, Google, Apple or email (email sign-in is off in production, so
    it is not required). The summary lists the options found. Nothing is signed in or created.
  - Optionally starts the production acceptance checklist afterwards.
  - On failure the summary prints `npx wrangler rollback <previous version>` (run from `foulad/apps/mcp-gateway`
    with the same token on a trusted machine), or redeploy the previous commit.
- **Storefront Worker** (`foulad/apps/storefront`): `foulad-storefront-deploy`.
  - Environments: `foulad` → `foulad-os-store-foulad` (foulad.sedra.one), `midad` → `foulad-os-store-midad`
    (midad.sedra.one), `market` → `foulad-os-store-market` (market.sedra.one), `sites` → `sedra-sites`
    (sites.sedra.one and `sedra.one/<address>`). Input `envs` (comma-separated), default all four.
  - Dispatch-only from `foulad/main`, in `production-deploy`. Runs `npm ci`, `npm run typecheck`,
    `npm run test:unit`, records each environment's live version, deploys them one by one, then lists
    `wrangler deployments list --env <env>`.
  - Verifies each deployed environment, and only those: for `foulad`, `midad` and `market`, the root of
    `https://<env>.sedra.one/` returns 200 and `https://<env>.sedra.one/lang/en?next=/%5Cexample.com` redirects on
    the same origin (the open-redirect fix, #52). `sites` has no default tenant at its root, so it is checked through
    `https://sedra.one/fouladstore` (200) and has no redirect check.
  - On failure the summary lists, per environment, `npx wrangler rollback --env <env> <previous version>` (run
    from `foulad/apps/storefront`).
- **Cloudflare token `CLOUDFLARE_WORKERS_DEPLOY_TOKEN`** (token name `sedra-workers-deploy`; one token for both
  workflows; dashboard → My Profile → API Tokens → Create custom token):
  - Account → Workers Scripts → Edit, for the Sedra account only. This covers `foulad-os-mcp`,
    `foulad-os-store-foulad`, `foulad-os-store-midad`, `foulad-os-store-market` and `sedra-sites`.
  - Zone → Workers Routes → Edit, for zone `sedra.one` only (the custom-domain routes: mcp, foulad, midad, market,
    sites). If `wrangler deploy` reports that a custom domain cannot be attached, add only what it names for zone
    `sedra.one` (for example Zone → DNS → Edit) and nothing account-wide.
  - Client IP filtering: none (runner IPs vary). TTL: up to 1 year, then rotate.
  - Kept only in `production-deploy`; never in a cloud session, repository secret or `production-qa`.
  - Cloudflare cannot limit a token to named Workers: it can also edit the other Workers in the account (media,
    backup-ingest). The only stricter option is a separate Cloudflare account.
  - If `wrangler deploy` asks for more, add only "Account → Account Settings → Read".

### Acceptance gate and CI before deploy

- **Worker deploys** (`foulad-storefront-deploy`, `foulad-mcp-gateway-deploy`): the first job, `acceptance-gate`, reads the
  newest finished `foulad-production-acceptance` run (passed or failed) through the Actions API (`actions: read`). If it
  failed, the deploy stops before the `production-deploy` approval is requested, until a later acceptance run succeeds.
  To go ahead anyway, dispatch with `override_acceptance_failure` and a non-empty `override_reason`; both are written to
  the run summary. The owner's environment approval still applies after the gate.
- **Backend (Railway):** cannot be gated from GitHub. In the Railway service settings, the owner enables **Wait for CI**,
  so Railway deploys a `foulad/main` commit only after its GitHub checks (`foulad-ci` and the other workflows on that
  commit) pass. `foulad-ci` always runs in full on the push to `foulad/main` (never skipped because the PR was green on an
  older base), so that run is the final integration check of the merged tree.
  Pushes to `foulad/main` share one CI queue: the run in progress is never cancelled, and while it runs GitHub keeps only the
  newest waiting run (older waiting runs are cancelled, their Railway deployments never deploy; the newest commit contains them).
  So the latest release candidate is always validated in full before it deploys, and nothing already running is interrupted.
  Do not set `cancel-in-progress` for pushes: with a merge every few minutes and a run of about an hour, no run would ever finish.
- A red nightly or `foulad/main` `foulad-ci` run, and a failed production acceptance, open or update one GitHub issue.

### What a cloud development session can do without `RAILWAY_TOKEN` and `CLOUDFLARE_API_TOKEN`

- **Can:**
  - develop, build and test locally (Postgres, Redis, RC on its port);
  - commit, push branches and open PRs;
  - fast-forward `foulad/main` when told to, which deploys the backend through Railway's integration;
  - follow a deployment through the GitHub commit status `Sedra - sedra-backend` (`gh api`);
  - dispatch the protected workflows (they wait for the owner);
  - coordinate other sessions.
- **Cannot:**
  - read Railway variables or logs, change Railway settings or redeploy by hand;
  - deploy, roll back or tail any Worker by hand (its Cloudflare token has no Workers deploy rights);
  - run the production suites in GitHub Actions without the owner's approval of `production-qa`;
  - set GitHub secrets.

## Missing-secrets inventory

| Name | Purpose | Needed by | Storage | Created by | Rotation |
| --- | --- | --- | --- | --- | --- |
| `SEDRA_QA_AUTH_SECRET` | QA sign-in secret, passed to the suites as `DEV_AUTH_SECRET` | every production suite; the credential re-issue | GitHub environment secret, `production-qa` | owner, through the P2/P3 encrypted handover (`2-apply.sh`) | with `SEDRA_QA_AUTH_SECRET_SHA256` (section "QA-scoped credentials"); at least quarterly and after any suspected log leak |
| `QA_PK_QA_SHOP`, `QA_PK_QA_MARKET` (`QA_PK_QA_SEDRA_APP_1` optional) | storefront publishable keys of the QA businesses | suites through `loadFixtures()` | GitHub environment secrets, `production-qa` (public by design; stored as secrets for masking) | owner, from the re-issue artifact | only if the key is re-created |
| `QA_OPERATOR_TOKEN` | QA operator API client: manager on qa-shop, preset operator | onboarding-prod, address, app, customer-accounts, merchant-ai, offline-payments | GitHub environment secret, `production-qa` | owner, from the re-issue artifact | 90-day expiry; re-issue, verify, then revoke the old one |
| `QA_ISOLATION_READONLY_TOKEN`, `QA_FINANCE_TOKEN` | MCP gateway e2e tests and local `acceptance.mjs` only | not the production list | not needed now | — | — |
| `QA_REISSUE_PUBLIC_KEY` | RSA public key the re-issue encrypts for | credential re-issue | GitHub environment **variable**, `production-qa` | owner, by `1-prepare.sh` (private key stays in `~/.sedra-handover/`) | when the private key may be exposed |
| `CLOUDFLARE_WORKERS_DEPLOY_TOKEN` | Workers deploy: MCP gateway and storefronts | `foulad-mcp-gateway-deploy`, `foulad-storefront-deploy` | GitHub environment secret, `production-deploy` | owner | yearly (token TTL) or on leak |
| `CLOUDFLARE_ACCOUNT_ID` | account id for wrangler | `foulad-mcp-gateway-deploy`, `foulad-storefront-deploy` | GitHub environment secret, `production-deploy` (the workflow reads `secrets.CLOUDFLARE_ACCOUNT_ID`) | owner | — |
| `SEDRA_QA_AUTH_SECRET_SHA256` | hash of the QA secret that the backend checks | backend (production) | Railway variable, sedra-backend | set 2026-11-30, before #43 deployed | with `SEDRA_QA_AUTH_SECRET` |
| `FOULAD_DEV_AUTH_SECRET` | development sign-in | local development and CI (a fixed non-production value; the CI suites sign in with a per-run QA secret) | **deleted from Railway production 2026-11-30**; must never be set there again (ignored if it is) | — | — |
| `QA_FIREBASE_PHONE_TEST` | — | no suite reads it | not needed | — | — |
| Worker `GOOGLE_WEB_CLIENT_ID`, `APPLE_SERVICES_ID`, email provider | MCP direct sign-in (checks M3/M4) | MCP gateway feature, not CI | Worker variables/secrets | owner (feature decision) | provider rules |
| `RAILWAY_TOKEN`, `CLOUDFLARE_API_TOKEN` in the cloud development environment | — | no longer needed | **remove** | owner | — |

## Owner steps (values are never shown or pasted in chat)

**Required before #32 is merged and before any first run.** Both `production-qa` and `production-deploy` must
have a required reviewer (`sfoulad`, administrator bypass off) and a deployment branch policy of `foulad/main`
only. Without them, any branch could run these workflows with production secrets. Also create a tag ruleset that
blocks creating `foulad/*` tags, so no tag can satisfy a `foulad/main`-style rule. Sedra-Core checks the
environment settings by name through the API before the first dispatch.

P2/P3 is one session with the kit in `sfoulad/sedra-internal-contracts` `qa/github-setup/` (its README has the
details). These workflows use exactly these environments and names, and nothing else:

| Environment | Secrets | Variables |
| --- | --- | --- |
| `production-qa` | `SEDRA_QA_AUTH_SECRET`, `QA_PK_QA_SHOP`, `QA_PK_QA_MARKET`, `QA_OPERATOR_TOKEN` (`QA_PK_NOQAT` and `QA_PK_ARAB_BACKUP` are no longer read; the owner deletes them) | `QA_REISSUE_PUBLIC_KEY` |
| `production-deploy` | `CLOUDFLARE_WORKERS_DEPLOY_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | none |

1. `1-prepare.sh`: creates `production-qa` and `production-deploy` (required reviewer `sfoulad`, administrator
   bypass off, deployments from `foulad/main` only), a one-time key pair in `~/.sedra-handover/`, and the variable
   `QA_REISSUE_PUBLIC_KEY`. Send Sedra-Core the printed public key.
2. `2-apply.sh sedra-qa-bundle.enc`: Sedra-Core sends the bundle (`make-bundle.sh`, encrypted to that key); it sets
   the six `production-qa` secrets above, printing names only. Delete the bundle afterwards.
3. Cloudflare: create the deploy token (permissions in "Protected deployment"), then
   `gh secret set CLOUDFLARE_WORKERS_DEPLOY_TOKEN --env production-deploy --repo sfoulad/sedra` and
   `gh secret set CLOUDFLARE_ACCOUNT_ID --env production-deploy --repo sfoulad/sedra` (both prompt for the value).
4. Tell Sedra-Core "GitHub setup done". Sedra-Core checks the names only, then dispatches
   `foulad-production-acceptance` (`suites=all`) on `foulad/main` and you approve it in the GitHub UI. Record the
   first green run in `releases/`. Then Sedra-Core deletes the cloud session's QA secret file
   (`/root/.config/sedra/qa-auth-secret`); you decide whether to keep the Keychain copy.
5. Later, only when needed: re-issue the QA credentials (section "Re-issuing the production QA credentials").
6. Cloud environment: no `RAILWAY_TOKEN` or `CLOUDFLARE_API_TOKEN`; a local-only `FOULAD_DEV_AUTH_SECRET` for
   development.

Already done (2026-11-30): `SEDRA_QA_AUTH_SECRET_SHA256` in Railway, #43 deployed, `FOULAD_DEV_AUTH_SECRET`
deleted from Railway production. Keep `NODE_ENV=production` on sedra-backend; QA confinement no longer depends on it.

## QA scope: automated testing never touches real businesses (owner decision 2026-11-30)

- **Permanent QA businesses:** `qa-shop`, `qa-market` and `qa-sedra-app-1`. They are the only businesses automated
  suites write to. `noqat` and `arab-backup` are real Foulad businesses that are not migrating to Sedra and are not test businesses (owner decision 2026-11-30): no suite, fixture, workflow secret, monitor or
  audit treats them as QA any more.
- **Suites:** `foulad/tools/e2e/qa-allowlist.mjs` hard-refuses, before anything is sent, every write naming a business
  outside the permanent list, and against production any session request naming a real business (real businesses
  are public storefront GETs at most). Offline test: `node --test lib/qa-allowlist.test.mjs`.
- **Core (`foulad/apps/backend/src/lib/foulad/qa-scope.ts`):** a QA session, a flagged test identity or a test
  credential seats credentials only on permanent QA businesses; no credential spans test and non-test businesses;
  a QA actor creates invitations and joins businesses (email-bound at sign-in or by code) only in QA businesses; QA
  sessions keep only QA-business memberships. Refusals are 403 with `details.reason = "qa_credential_scope"` and an
  audit row `qa.scope.refused` (status `denied`). Real owners and platform administrators are unaffected.
- **Reserved handle:** `qa-isolation-probe` can never be created; negative isolation probes use it instead of a real
  business handle.
- The `test_business` flag, members, credentials and data of noqat and arab-backup are not changed by code or
  migrations, and no customer, account or historical record is deleted. Revoking the QA credentials still seated
  there and removing the suite owner seat are owner decisions after the review (`real_businesses_formerly_used_by_suites`
  in the dry-run audit).
- `seed-demo` (local development and CI only) refuses to run on a production runtime.
