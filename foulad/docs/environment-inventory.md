# Environment inventory

Every environment variable, Worker binding and test setting Sedra code reads, with where production
manages it and how local development sets it. Names only: no values appear here or anywhere in the
repository. Checked on 2026-11-29 against the code on `chore/dev-environment-isolation`, the Railway
`sedra-backend` service (project Sedra, environment production) and the `foulad-os-mcp` Worker.

See also: [environment.md](environment.md) (how to set up a deployment) and
[local-development.md](local-development.md).

## How production is detected

One helper, `src/lib/foulad/runtime-env.ts` (`isProductionRuntime()`), decides for every security gate. A process
is **production** when `NODE_ENV=production`, **or** any Railway deployment variable is present (`RAILWAY_ENVIRONMENT`,
`RAILWAY_ENVIRONMENT_ID`, `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID`, ...; Railway injects them into every
deployment), **or** `NODE_ENV` is anything other than `development` / `test` (including unset). Only a positively
identified local process is development. The Railway CLI's own `RAILWAY_TOKEN` / `RAILWAY_API_TOKEN` are not
deployment markers.

## Development secrets

Local development and the cloud environment use generated, development-only values in
`/root/.config/sedra/dev.env` (directory 700, file 600, outside the repository). It is created once by the
environment setup script or by `foulad/tools/cloud/dev-secrets.sh` (called from the SessionStart hook) and never
regenerated, because the local database holds data sealed with `SEDRA_SECRETS_KEY`. Load it with
`set -a; . /root/.config/sedra/dev.env; set +a`. Each line keeps a value already set in the environment.
Production values are never copied into it.

Legend for the tables:

- **Required**: P = production, D = local development, T = automated tests. "opt" = optional (feature off without it).
- **Dev config**: `dev.env` = generated into dev.env; "default" = safe built-in default; "unset" = leave unset;
  "env" = set by the cloud environment (non-secret) or by the person running the suite.
- **Production**: "Railway" = `sedra-backend` service variable; "Railway (platform)" = injected by Railway;
  "Worker secret" / "Worker var" / "Worker binding" = `foulad-os-mcp`; "owner" = only the owner holds it.
- **Secret**: yes = credential or key; no = configuration.

## Backend (foulad/apps/backend)

### Core runtime

| Name | Purpose | Required | Dev config | Production | Secret |
| --- | --- | --- | --- | --- | --- |
| NODE_ENV | Runtime mode (see "How production is detected") | P, D, T | dev.env (`development`); jest sets `test` | Railway + Dockerfile | no |
| DATABASE_URL | Postgres connection | P, D, T | env (local `foulad_os`) | Railway (reference to Postgres service) | yes |
| REDIS_URL | Event bus, workflow engine, locking, cache, rate limits | P; D opt | env (local Redis) | Railway (reference to Redis service) | yes (contains password) |
| DB_POOL_MAX | Postgres pool size in production | opt | unset | Railway | no |
| MEDUSA_WORKER_MODE | shared / server / worker | opt | default `shared` | Railway | no |
| PORT | HTTP port | opt | default 9000 (`SEDRA_PORT` for the cloud hook) | Railway + Dockerfile | no |
| SKIP_MIGRATIONS | start.sh: skip `db:migrate` | opt | unset | unset | no |
| MEDUSA_BACKEND_URL | Admin backend URL, OpenAPI server URL | opt | unset | Railway | no |
| DISABLE_MEDUSA_ADMIN | Turn off the Medusa admin build | opt | unset | unset | no |
| STORE_CORS / ADMIN_CORS / AUTH_CORS | CORS allow-lists | P | default (localhost) | Railway | no |
| DOCS_CORS | Extra CORS origins for the developer docs | opt | default | unset (default) | no |
| MEDUSA_DISABLE_TELEMETRY | Read by Medusa itself | opt | unset | Railway + Dockerfile | no |
| NODE_OPTIONS | Node runtime flags (read by Node) | opt | env | Railway | no |
| FOULAD_BUILD_SHA | Build commit shown by /foulad/health | opt | default `dev` | Dockerfile (from RAILWAY_GIT_COMMIT_SHA build arg) | no |
| RAILWAY_GIT_COMMIT_SHA, RAILWAY_DEPLOYMENT_ID, RAILWAY_REPLICA_REGION | Health/diagnostics; also production markers | P | unset (never set locally) | Railway (platform) | no |
| TEST_TYPE | Selects the jest suite | T | set on the command line | n/a | no |

### Signing and encryption keys

| Name | Purpose | Required | Dev config | Production | Secret |
| --- | --- | --- | --- | --- | --- |
| JWT_SECRET | Medusa JWTs; base for app-session and address keys when the specific ones are unset | P (32+ chars, refuses to start otherwise) | env, or dev-only default | Railway | yes |
| COOKIE_SECRET | Medusa cookies; address-signature fallback | P (32+ chars, refuses to start otherwise) | env, or dev-only default | Railway | yes |
| APP_JWT_SECRET | Sedra app access tokens and media upload tokens | P opt (if set, 32+ chars or refuses to start) | dev.env | Railway | yes |
| SEDRA_SECRETS_KEY | AES-256-GCM key for merchant payment credentials and verification documents (base64 of 32 bytes) | P (sealing and opening refused without it) | dev.env | Railway | yes |
| SEDRA_SECRETS_KEY_ID | Key id stored next to each ciphertext | P | dev.env (`dev1`) | Railway | no |
| SEDRA_SECRETS_OLD_KEYS | `id:base64,...` kept to decrypt during rotation | opt | dev.env (the former fixed dev key, id `dev`, which is public) | unset (set only during a rotation) | yes |
| SEDRA_ADDRESS_SIGNING_KEY | HMAC for SedraAddress metadata | opt (falls back to COOKIE_SECRET / JWT_SECRET) | unset | unset (uses COOKIE_SECRET) | yes |
| MCP_GATEWAY_SHARED_SECRET | HMAC the gateway uses to forward the client IP and CIMD attestation (32+ chars) | P opt (without it, IP and verified-client headers are ignored) | dev.env (same value for backend and local gateway) | Railway **and** Worker secret (same value) | yes |
| BACKUP_ENCRYPTION_KEY | AES-256-GCM key for nightly backups (base64 of 32 bytes) | P opt (backup job off without it) | unset | Railway; the owner keeps an offline copy for restores | yes |

### Sign-in and identity

| Name | Purpose | Required | Dev config | Production | Secret |
| --- | --- | --- | --- | --- | --- |
| FOULAD_DEV_AUTH_SECRET | Developer sign-in for simulators and automated tests (32+ chars). On production: test addresses only, test businesses only, never platform admin | D, T; P opt (QA against production) | env (cloud) or dev.env | Railway | yes |
| FOULAD_SUPERADMIN_EMAILS | Emails promoted to platform admin on verified sign-in (never via developer sign-in in production) | P | env (`superadmin@foulad-os.test`) | Railway | no |
| APPLE_AUDIENCES | Sign in with Apple audiences (bundle ids / services ids) | P opt (Apple off without it) | env | Railway | no |
| GOOGLE_AUDIENCES | Google ID-token audiences (iOS and web clients); a token's `azp`, when present, must also be listed | P opt (Google off without it) | env | Railway | no |
| GOOGLE_WEB_AUDIENCES | Extra Google **web** client ids (also in GOOGLE_AUDIENCES) whose tokens are accepted only with the raw nonce whose hex SHA-256 is the token's nonce. The Sedra MCP web client `159424665790-ppahc0jvo883a5gf6k11rhd8altb8sl2.apps.googleusercontent.com` and `CUSTOMER_GOOGLE_CLIENT_ID` are always included, so unset never turns the check off | P opt | unset | Railway | no |
| CUSTOMER_GOOGLE_CLIENT_ID / CUSTOMER_GOOGLE_CLIENT_SECRET | Shopper Google web sign-in (code flow) | opt | unset | not set (feature off) | secret: yes |
| CUSTOMER_APPLE_SERVICES_ID, APPLE_TEAM_ID, CUSTOMER_APPLE_KEY_ID, CUSTOMER_APPLE_PRIVATE_KEY | Shopper Sign in with Apple (web) | opt | unset | not set (feature off) | private key: yes |
| FIREBASE_PROJECT_ID | Firebase phone tokens (audience pin) | P opt | unset | Railway | no |
| FIREBASE_WEB_API_KEY, FIREBASE_AUTH_DOMAIN | Public Firebase web config returned to clients | opt | unset | Railway | no (public client key) |
| CUSTOMER_PHONE_SIGNIN | `1` enables shopper phone sign-in | opt | unset | Railway | no |
| SEDRA_PHONE_VERIFICATION | `1` enables Firebase merchant phone verification | opt | unset | not set | no |
| SEDRA_PHONE_PRODUCTION | `1` confirms live SMS for real numbers | opt | unset | not set | no |
| SEDRA_CUSTOMER_AUTH_V2 | On by default (unset, empty or `1`): customer authentication v2 everywhere (ADR 0019): sign-in required on every checkout, mobile number / Apple / Google only, customer email codes and passwords closed. `qa` applies every D15 behaviour ONLY to businesses flagged `settings.test_business = true`, carts made up only of them, and QA-context requests (test business's store key, or a signed QA storefront link); every real business behaves as with the switch off. Anything else (`0`, `QA`, `true`) is off: `0` is the explicit opt-out for development and tests only.  `qa` needs no method to be live for real shoppers | opt | unset (on) | `1` | no |
| SEDRA_ACCOUNT_URL | Shopper account page URL | opt | default | unset (default) | no |

### Payments

| Name | Purpose | Required | Dev config | Production | Secret |
| --- | --- | --- | --- | --- | --- |
| SANDBOX_PAYMENT_WEBHOOK_SECRET | HMAC for the Sedra sandbox provider's webhooks | P (32+ chars, refuses to start otherwise) | dev.env | Railway | yes |
| SEDRA_LIVE_PAYMENTS_ENABLED | `1` allows live merchant accounts to take payments | opt | unset | not set (live payments not authorized) | no |
| SEDRA_LIVE_PAYMENTS_BUSINESSES | Comma list of business tenant ids (not handles) allowed live payments (needs SEDRA_LIVE_PAYMENTS_ENABLED=1); empty = none (D18, docs/payments.md) | opt | unset | not set | no |
| SEDRA_DISABLE_POLICY_GATE | `1` turns the business policy enforcement gate off for the deployment (emergency kill switch; on by default; docs/business-policy-gate.md) | opt | unset | not set (gate on) | no |
| SEDRA_LIVE_PAYMENT_MAX | Per-transaction live amount cap, decimal string in BHD major units (e.g. `1.000`); live is BHD only; unset = every live charge refused | opt | unset | not set | no |
| SEDRA_PAYOUTS_ENABLED | `1` enables vendor payout settlement | opt | unset | not set | no |
| SEDRA_PUBLIC_API_URL | Public API base for provider return/webhook URLs | opt | env (`http://localhost:9000`) | unset (default api.sedra.one) | no |
| TAP_API_URL | Local stand-in for Tap (loopback only, local development only) | T | env (`http://localhost:9311`) | never | no |
| CREDIMAX_API_BASE | Local stand-in for CrediMax (loopback only, local development only) | T | env (`http://localhost:9313`) | never | no |
| CREDIMAX_API_VERSION | Mastercard Gateway API version | opt | default 100 | unset | no |
| BENEFIT_SANDBOX_HOST / BENEFIT_LIVE_HOST | Local stand-ins for BENEFIT (loopback only, local development only) | opt | unset (real BENEFIT test host) | never | no |
| SEDRA_BILLING_TAX_RATE | Tax rate on Sedra's own invoices | opt | default 0 | unset | no |
| SEDRA_BILLING_TAP_SECRET_KEY | Sedra's OWN Tap secret key for platform subscription billing (sk_test_ in sandbox). Not a merchant gateway key. Read by `subscriptions/tap-billing.ts`; live mode is refused while `SUBSCRIPTION_CHARGING_LIVE` is false | opt | unset (Tap billing off, the internal sandbox provider is used) | not set | yes |
| SEDRA_BILLING_TAP_MODE | `sandbox` or `live` for Tap subscription billing. `live` is refused by the charging guard in code; there is no switch for it | opt | unset | not set (never `live`) | no |

Merchant gateway credentials (Tap secret keys, CrediMax API passwords, BENEFIT tranportal password and resource
key) are not environment variables: each business enters its own, and they are sealed in the database with
SEDRA_SECRETS_KEY.

### Email, push, media, edge, registries

| Name | Purpose | Required | Dev config | Production | Secret |
| --- | --- | --- | --- | --- | --- |
| RESEND_API_KEY, SEDRA_EMAIL_FROM | Transactional email (sign-in codes) | P opt (email sign-in refused without them) | unset (codes logged/returned for test addresses) | **not set** | API key: yes |
| APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY, APNS_BUNDLE_ID | iOS push | P opt | unset | Railway | private key: yes |
| MEDIA_INGEST_URL, MEDIA_INGEST_TOKEN | Media upload Worker | P opt | unset | Railway | token: yes |
| MEDIA_PUBLIC_URL | Public media host | opt | default | unset (default) | no |
| SEDRA_LOCAL_MEDIA | `1` allows local-disk profile photos in production | opt | unset | unset | no |
| FOULAD_MEDIA_BASE_URL | Seed script image host | opt | default | Railway | no |
| MEDIA_FROM, MEDIA_TO | migrate-media-host script | opt | set per run | n/a | no |
| S3_BUCKET, S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_FILE_URL, S3_REGION, S3_PREFIX | R2 through Medusa's S3 file provider | opt | unset (local disk) | **not set** (local disk, not persistent on Railway) | access keys: yes |
| BACKUP_INGEST_URL, BACKUP_INGEST_TOKEN | Backup upload Worker | P opt | unset | Railway | token: yes |
| FILE_BACKUP_SOURCE_URL, FILE_BACKUP_SOURCE_TOKEN, FILE_BACKUP_INGEST_TOKEN | Encrypted copy of the media bucket (docs/runbook.md, Media files) | P opt (job off without all three) | unset | Railway | tokens: yes |
| FILE_BACKUP_LIFECYCLE_DAYS | Expiry of the `files/` lifecycle rule on the backup bucket (at least the period plus 7) | P opt (job off without it) | unset | Railway | no |
| FILE_BACKUP_EPOCH_DAYS | Days before every media file is uploaded again (default 7) | opt | unset | Railway | no |
| CLOUDFLARE_SAAS_ZONE_ID, CLOUDFLARE_SAAS_API_TOKEN | Custom hostnames (Cloudflare for SaaS) | opt | unset | **not set** | token: yes |
| SEDRA_SITES_TARGET, SEDRA_SITES_WORKER, SEDRA_CUSTOM_HOSTNAME_LIMIT | Website hosting settings | opt | default | unset (defaults) | no |
| EDGE_API_KEY | Edge (Bahrain registry) API | opt | unset | Railway | yes |
| EDGE_API_URL, SEDRA_REGISTRY_EDGE | Edge base URL; kill switch | opt | default | unset | no |
| SEDRA_REGISTRY_BH_SIJILAT, SEDRA_TEST_REGISTRY | Registry provider switches | opt | unset (test registry is on locally) | unset | no |
| SEDRA_BH_LOCATOR, BH_LOCATOR_TOKEN, BH_LOCATOR_URL | Official Bahrain address locator | opt | unset | not set | token: yes |
| SEDRA_ADDRESS_CACHE_CLEANUP | address-cache-cleanup script: apply | opt | set per run | n/a | no |
| SEDRA_MARKETPLACE_HANDLE | Marketplace business handle | opt | default | unset | no |
| SEDRA_PROBE_URLS | Platform-health probe list | opt | default | unset | no |
| SEDRA_TRUSTED_IP_HEADER | Proxy header trusted for client IP | P | unset | Railway | no |
| FOULAD_MCP_URL | MCP endpoint shown in the admin overview | opt | unset | Railway | no |

### Seed

| Name | Purpose | Required | Dev config | Production | Secret |
| --- | --- | --- | --- | --- | --- |
| FOULAD_ADMIN_EMAIL | Seeded platform admin email | opt | default (`.local`) | Railway | no |
| FOULAD_ADMIN_PASSWORD | Seeded platform admin password (required in production seeds) | P (seed only) | unset (random) | Railway | yes |
| FOULAD_DEMO_MERCHANT_PASSWORD | Seeded demo merchant password | opt | unset (random) | Railway | yes |
| FOULAD_SEED_OUTPUT | Where the seed writes its key file | opt | default `.seed-secrets.json` (gitignored) | Railway | no |

## MCP gateway Worker (foulad/apps/mcp-gateway)

| Name | Kind | Purpose | Required | Dev config | Production | Secret |
| --- | --- | --- | --- | --- | --- | --- |
| FOULAD_API_URL | var | Sedra Core base URL | P, D | `npm run dev` passes `http://localhost:9000` | Worker var (wrangler.jsonc) | no |
| PUBLIC_URL | var | The gateway's own origin (https in production) | P, D | `npm run dev` passes `http://localhost:8790` | Worker var (wrangler.jsonc) | no |
| MCP_GATEWAY_SHARED_SECRET | secret | Signs forwarded client IP and CIMD attestation (32+ chars); same value as Core | P opt | dev.env | Worker secret (present) | yes |
| SESSION_ENCRYPTION_KEY | secret | Encrypts browser-session tokens in KV (32+ chars). On https, sign-in is refused (503) without it | P | dev.env (http localhost works without it) | Worker secret (present) | yes |
| GOOGLE_WEB_CLIENT_ID | var (wrangler.jsonc) | Google button on the authorization page (public web client id; also in Core GOOGLE_AUDIENCES) | opt | wrangler.jsonc | wrangler.jsonc var (CORE-030; live after the next deploy) | no |
| APPLE_SERVICES_ID | var (wrangler.jsonc) | Apple button on the authorization page (Services ID com.sedra.web; also in Core APPLE_AUDIENCES) | opt | wrangler.jsonc | wrangler.jsonc var (CORE-030; live after the next deploy) | no |
| OAUTH_KV | KV binding | OAuth grants, sessions, state | P | wrangler dev local KV | Worker binding | n/a |
| MCP_OBJECT, AUTHZ_CLAIM | Durable Object bindings | MCP sessions; single-use authorization claims | P | wrangler dev | Worker binding | n/a |
| RATE_LIMITER, AUTH_RATE_LIMITER | rate-limit bindings | Request and sign-in-code limits | P | wrangler dev | Worker binding | n/a |
| OAUTH_PROVIDER | injected by the OAuth library | | | | | n/a |

To give a local gateway the dev secrets without putting values on the command line:
`set -a; . /root/.config/sedra/dev.env; set +a; CLOUDFLARE_INCLUDE_PROCESS_ENV=true npm run dev`.
Do not use `wrangler secret put` with dev values: that writes to the production Worker.

## Tests and tools (foulad/tools)

| Name | Read by | Purpose | Default |
| --- | --- | --- | --- |
| BASE_URL | every e2e suite | Backend under test | `http://localhost:9000` |
| ALLOW_DEMO_MUTATIONS | write suites, qa-fixtures | `1` required before writing to any non-local target (QA identities and QA businesses only) | unset |
| SECRETS | every suite | Seed key file | `foulad/apps/backend/.seed-secrets.json` (local, gitignored) |
| DEV_AUTH_SECRET | most suites | Developer sign-in secret (the backend's FOULAD_DEV_AUTH_SECRET); qa-fixtures and compat-check fall back to FOULAD_DEV_AUTH_SECRET for a local target | unset |
| SUPERADMIN_EMAIL | suites needing platform admin | Test super admin | `superadmin@foulad-os.test` |
| PLATFORM_ADMIN_TESTS | acceptance suites | `1` runs platform-admin checks against a remote target | unset (local only) |
| GATEWAY, MCP_TOKEN, MCP_URL | MCP suites, gateway tests | Gateway URL and token | `http://localhost:8790`; token from SECRETS |
| TENANT, SHOP, COMPAT_TENANT, COMPAT_BOOKING_TENANT, EXTRA_TEST_BUSINESSES | various | QA business selection | `qa-shop` |
| OUT, REPORT, PREFIX, EXCLUDE, IMAGES, MAPPING, CURRENCY, BUCKET, MEDIA_BASE, PAUSE_MS, RESOLVE_IP, CORE_ACCESS_REVOCATION | report/migration tools | Tool options | per tool |
| DATABASE_URL, PG_CONTAINER, PG_USER | booking-acceptance (local DB edits) | Local database | local compose defaults |
| BACKUP_ENCRYPTION_KEY, TARGET_DATABASE_URL | tools/backup (decrypt, restore) | Restore a backup | owner only, never in the cloud environment |
| SEDRA_PORT, SEDRA_DEV_ENV | foulad/tools/cloud/session-start.sh | Test the hook on another port / dev.env path | 9000; `/root/.config/sedra/dev.env` |
| CLAUDE_CODE_SUBAGENT_MODEL | .claude/settings.json `env` | Model for subagents (EG-001 §6: Sonnet by default). It applies to all subagents, overriding an agent definition's own model; Opus by exception runs in the main session, whose model is unchanged | `sonnet` |

GitHub Actions (`.github/workflows/foulad-ci.yml`) sets test-only values inline for DATABASE_URL, REDIS_URL,
JWT_SECRET, COOKIE_SECRET, SANDBOX_PAYMENT_WEBHOOK_SECRET, FOULAD_DEV_AUTH_SECRET, FOULAD_SUPERADMIN_EMAILS,
SEDRA_SECRETS_KEY and SEDRA_SECRETS_KEY_ID. They are throwaway values that differ from production (checked by
equality, not printed); no GitHub secret is used for them.

## Mismatches

### In production, not read by Sedra code

- MEDUSA_DISABLE_TELEMETRY (read by Medusa), NODE_OPTIONS (read by Node): expected, not Sedra settings.
- Railway platform variables (RAILWAY_*): not configuration, but they mark the process as production.
- Postgres and Redis services carry their own PG*/POSTGRES_*/REDIS* variables; the backend uses only the
  DATABASE_URL and REDIS_URL references.

### Read by the code, missing in production

Features that stay off until the owner sets them:

- RESEND_API_KEY, SEDRA_EMAIL_FROM: no transactional email; email sign-in codes are refused in production.
- S3_* (R2): uploaded files go to local disk, which Railway does not keep across deploys.
- CLOUDFLARE_SAAS_ZONE_ID, CLOUDFLARE_SAAS_API_TOKEN: custom domains cannot be provisioned.
- CUSTOMER_GOOGLE_*, CUSTOMER_APPLE_*, APPLE_TEAM_ID: shopper web sign-in with Google/Apple off.
- SEDRA_PHONE_VERIFICATION, SEDRA_PHONE_PRODUCTION: merchant phone verification stays test-only.
- BH_LOCATOR_TOKEN / SEDRA_BH_LOCATOR, SEDRA_REGISTRY_BH_SIJILAT: official registries not connected.
- SEDRA_LIVE_PAYMENTS_ENABLED, SEDRA_PAYOUTS_ENABLED: intentionally off.
- SEDRA_BILLING_TAP_SECRET_KEY, SEDRA_BILLING_TAP_MODE: Tap subscription billing off; subscriptions run on the internal sandbox provider and nothing is charged.
- Worker: GOOGLE_WEB_CLIENT_ID, APPLE_SERVICES_ID: set in wrangler.jsonc by CORE-030; buttons appear after the next gateway deploy.

Everything else missing in production falls back to a documented default or is a local/test-only override
(TAP_API_URL, CREDIMAX_API_BASE, BENEFIT_*_HOST, SEDRA_SECRETS_OLD_KEYS, script switches).

### Aliases and naming

- FOULAD_DEV_AUTH_SECRET (backend) is passed to the suites as DEV_AUTH_SECRET.
- FOULAD_SUPERADMIN_EMAILS (backend, a list) vs SUPERADMIN_EMAIL (suites, one address).
- Core's public URL has three names: FOULAD_API_URL (Worker), SEDRA_PUBLIC_API_URL (payment return URLs) and
  MEDUSA_BACKEND_URL (admin, OpenAPI).
- The gateway's URL: PUBLIC_URL (Worker), FOULAD_MCP_URL (backend admin overview), MCP_URL (gateway tests).
- Apple/Google ids differ by surface: APPLE_SERVICES_ID / GOOGLE_WEB_CLIENT_ID (Worker authorization page) vs
  CUSTOMER_APPLE_SERVICES_ID / CUSTOMER_GOOGLE_CLIENT_ID (storefront) vs APPLE_AUDIENCES / GOOGLE_AUDIENCES (apps).
- Three phone switches: CUSTOMER_PHONE_SIGNIN (shoppers), SEDRA_PHONE_VERIFICATION (merchant onboarding),
  SEDRA_PHONE_PRODUCTION (real numbers).
- Prefixes mix FOULAD_ (older) and SEDRA_ (newer). No typos found: every name the code reads is spelled the same
  everywhere it is read.
- environment.md mentions MEDUSA_URL, PUBLISHABLE_KEY, UPLOAD_TOKEN and INGEST_TOKEN: they belong to the media
  and backup Workers, which are not in this repository.

## Engineering skills in cloud sessions (EG-001)

The pinned Sedra Agent Skills (v1.14.0, commit `e4d6028`, tag `v1.14.0`, declared in `.claude/settings.json`) are installed by the
cloud **environment setup script**, before Claude starts. That is the only point early enough for them to load in the
session; the SessionStart hook runs too late. The setup script:
- reads the attached `sfoulad/sedra-agent-skills` checkout (the environment must list that repository);
- copies the pinned commit to `/opt/sedra-skills`;
- adds it as the `sedra` marketplace and installs the five enabled plugins at user scope;
- never fails the setup, and logs to `/tmp/sedra-skills-setup.log`.

The setup script also installs `claude-security@claude-plugins-official` (verified 0.13.1, Live scan view off) and copies
`session-start.sh` and `dev-secrets.sh` from a pinned `foulad/main` commit (read from git objects, never from the working tree)
to the root-owned, read-only `/opt/sedra-bootstrap`. The SessionStart hook in `.claude/settings.json` runs only that copy; if it
is absent the hook prints one line and starts nothing, so a branch cannot change what runs at session start. After this
script changes under `foulad/tools/cloud/`, update the pinned commit in the setup script (reviewed change), because the
checked-out copy is no longer what runs. The script still executes repository code that the backend itself needs (npm
scripts, `medusa`, `qa-fixtures.mjs`) against the local database only, behind the pinned local-only guards.

The SessionStart hook prints `Sedra skills: N/5 pinned plugins installed (v1.14.0)` as the evidence a fresh session
records. `sedra-apple` is not enabled for this repository.
