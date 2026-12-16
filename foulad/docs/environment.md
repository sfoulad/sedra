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
| `foulad-os-mcp` | `FOULAD_API_URL`, `PUBLIC_URL`; KV `OAUTH_KV`; Durable Object `MCP_OBJECT`; rate limit `RATE_LIMITER` |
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
