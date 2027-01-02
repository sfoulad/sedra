# Environment variables

## Backend (Railway service `sedra-backend`)

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | yes | `${{Postgres.DATABASE_URL}}` (private network) |
| `REDIS_URL` | yes (prod) | `${{Redis.REDIS_URL}}?family=0`; without it Medusa uses in-memory modules |
| `JWT_SECRET`, `COOKIE_SECRET` | yes | Random ≥32 chars; boot fails in production if unset or default |
| `NODE_ENV` | yes | `production` |
| `MEDUSA_WORKER_MODE` | no | `shared` (default) / `server` / `worker` |
| `MEDUSA_BACKEND_URL` | yes | Public URL (admin, OpenAPI servers) |
| `STORE_CORS`, `ADMIN_CORS`, `AUTH_CORS` | yes | Comma-separated origins |
| `NODE_OPTIONS` | no | `--max-old-space-size=384` |
| `DB_POOL_MAX` | no | Default 5 |
| `SANDBOX_PAYMENT_WEBHOOK_SECRET` | yes (prod) | HMAC key for sandbox webhooks |
| `FOULAD_MCP_URL` | no | Shown in the admin page |
| `FOULAD_MEDIA_BASE_URL` | no | Base for demo images |
| `FOULAD_ADMIN_EMAIL`, `FOULAD_ADMIN_PASSWORD` | seed only | Platform admin created by `seed-demo` |
| `FOULAD_DEMO_MERCHANT_PASSWORD` | seed only | Demo merchant owner |
| `FOULAD_SEED_OUTPUT` | seed only | Where the seed writes generated secrets (never in git) |
| `BACKUP_INGEST_URL`, `BACKUP_INGEST_TOKEN`, `BACKUP_ENCRYPTION_KEY` | backups | Ingest Worker URL, shared secret, 32-byte base64 AES key. **Store the key offline as well: backups cannot be restored without it.** |
| `S3_BUCKET`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FILE_URL`, `S3_REGION`, `S3_PREFIX` | optional | Admin media uploads to R2 via the S3 API (needs an R2 API token) |

## Workers

| Worker | Variables / bindings |
| --- | --- |
| `foulad-os-mcp` | `FOULAD_API_URL`, `PUBLIC_URL`; optional `GOOGLE_WEB_CLIENT_ID`, `APPLE_SERVICES_ID` (see Sign-in below); KV `OAUTH_KV`; Durable Object `MCP_OBJECT`; rate limit `RATE_LIMITER` |
| `foulad-os-store-{foulad,midad}` | `MEDUSA_URL`, `PUBLISHABLE_KEY` (public by design) |
| `foulad-os-media` | R2 `MEDIA` (bucket `foulad-os-media`) |
| `foulad-os-backup-ingest` | R2 `BACKUPS` (bucket `foulad-os-backups`); secret `INGEST_TOKEN` |

## Profile photos (2026-11-29)

| Variable | Where | Purpose |
| --- | --- | --- |
| `MEDIA_INGEST_URL` | Railway | `https://media.sedra.one/_ingest`: the media worker's write path, which accepts only `media/avatars/...` images. |
| `MEDIA_INGEST_TOKEN` | Railway, plus the `UPLOAD_TOKEN` secret on the `foulad-os-media` worker | Shared write token of at least 32 characters. Without it, production refuses photo uploads with `media_not_configured`; development stores photos through the Medusa file provider. |
| `MEDIA_PUBLIC_URL` | Railway (optional) | Public media base URL. The default is `https://media.sedra.one`. |
| `CATALOG_IMAGES_AUTO` | Railway (optional) | `0` stops the automatic catalog photo sizes (the product subscriber and the hourly repair job). Unset or any other value: on, but only when `MEDIA_INGEST_URL` and a `MEDIA_INGEST_TOKEN` of 32+ characters are set. |

## Sign-in (merchants, shoppers, MCP authorization page)

Step-by-step setup for each provider: [auth-configuration.md](auth-configuration.md). Add a new id to Core before
setting the matching gateway variable.

| Variable | Where | Purpose |
| --- | --- | --- |
| `APPLE_AUDIENCES` | Railway | Comma-separated Apple client ids accepted in identity tokens: the iOS App ID (`com.sedra.app`) and the web Services ID (`com.sedra.web`, planned). Unset disables Apple sign-in. |
| `GOOGLE_AUDIENCES` | Railway | Comma-separated Google OAuth client ids accepted in ID tokens: the iOS client and the web client (planned). Unset disables Google sign-in. |
| `GOOGLE_WEB_CLIENT_ID` | Gateway `wrangler.jsonc` vars | Google web client id for the MCP authorization page. Must also be in `GOOGLE_AUDIENCES`. Unset hides the Google button. Public identifier. |
| `APPLE_SERVICES_ID` | Gateway `wrangler.jsonc` vars | Sign in with Apple Services ID for the MCP authorization page (return URL `https://mcp.sedra.one/authorize/apple`). Must also be in `APPLE_AUDIENCES`. Unset hides the Apple button. Public identifier. |
| `SEDRA_EMAIL_FROM` | Railway | Sender for sign-in codes and notifications, for example `Sedra <no-reply@sedra.one>`. |
| `RESEND_API_KEY` | Railway (secret) | Resend API key. With `SEDRA_EMAIL_FROM`, enables email sending (the current code path). Unset in production: email codes are unavailable there. Cloudflare Email Sending is the recommended alternative (design in auth-configuration.md, not implemented on main; updated 2026-11-30: an adapter is in review in PR #40). |
| `FIREBASE_PROJECT_ID`, `FIREBASE_WEB_API_KEY`, `FIREBASE_AUTH_DOMAIN` | Railway | Firebase phone authentication (project `sedra-d53d4`). The web key is public by design; restrict it by HTTP referrer. `mcp.sedra.one` must be a Firebase authorized domain for the MCP page. |
| `SEDRA_PHONE_VERIFICATION` | Railway | `1` enables merchant phone verification, including phone sign-in on the MCP page. Off in production until the owner approves real SMS. |
| `SEDRA_PHONE_PRODUCTION` | Railway | `1` after real SMS is approved and tested on a device. |
| `CUSTOMER_PHONE_SIGNIN` | Railway | `1` enables shopper phone sign-in in the API. |
| `CUSTOMER_GOOGLE_CLIENT_ID`, `CUSTOMER_GOOGLE_CLIENT_SECRET` | Railway (secret) | Shopper web sign-in with Google (redirect `https://api.sedra.one/sedra/customer/auth/google/callback`). Recommended: the same web client as `GOOGLE_WEB_CLIENT_ID`. Not configured in production. |
| `CUSTOMER_APPLE_SERVICES_ID`, `APPLE_TEAM_ID`, `CUSTOMER_APPLE_KEY_ID`, `CUSTOMER_APPLE_PRIVATE_KEY` | Railway (key is secret) | Shopper web sign-in with Apple (return URL `https://api.sedra.one/sedra/customer/auth/apple/callback`, code exchange with a Sign in with Apple key). Recommended: the same Services ID as `APPLE_SERVICES_ID`. Not configured in production. |
| `FOULAD_DEV_AUTH_SECRET` | Local / CI only | Developer sign-in for tests (at least 32 characters). Updated 2026-11-30: accepted only in local development and tests (#33, #43); production ignores it, and it has been removed from Railway. |
| `SEDRA_QA_AUTH_SECRET_SHA256` | Railway | Added 2026-11-30 (#43): SHA-256 (64 hex characters) of the QA test credential used for production acceptance. Production stores only the hash; the credential itself is not kept in Railway. Restricted to reserved test identities and test businesses, never a platform administrator. |

## Memory readings in logs and job heartbeats

Observation only; there is nothing to configure. Search the backend logs for the prefix `[sedra-mem]`. Each line is
`[sedra-mem] <label> rss_mb=<n> heap_used_mb=<n> external_mb=<n>` (numbers only, no data or configuration values):

- `job:<name>:start` and `job:<name>:end` around every job run that writes a `foulad_job_run` row.
- `backup:before-dump`, `backup:after-dump`, `backup:after-encrypt`, `backup:after-upload` inside the database backup.
- `signal:SIGTERM` (with `uptime_s=<n>`) when the process receives SIGTERM, logged before Medusa's own graceful shutdown continues.

A successful run also stores `peak_rss_mb` in the job's `details` (the highest rss seen at those points, sampled at phase
points rather than continuously, so a short spike between points is not captured). Failed runs keep their details unchanged.
