# Deployment

## Topology (development environment)

| Piece | Where | Region |
| --- | --- | --- |
| `sedra-backend` (Medusa API + admin + worker, shared mode) | Railway project **Sedra**, environment `production` (used as dev/demo) | Amsterdam `europe-west4-drams3a` |
| `Postgres` (18), `Redis` | Same project, private network, volumes | Amsterdam |
| MCP gateway, storefronts, media, backup ingest | Cloudflare Workers (`*.sameh-0d2.workers.dev`), Smart Placement for API-heavy Workers | Global edge |

Railway service settings (stored on the service; Railway deprecated railway.json):
root directory `/foulad/apps/backend`, Dockerfile build, health check `/health`
(300 s), restart on failure (5), watch paths `/foulad/apps/backend/**`, limits
0.75 GB / 0.5 vCPU (Postgres 0.5 GB / 0.5 vCPU, Redis 0.25 GB / 0.25 vCPU).

## Backend

Container start (`scripts/start.sh`, run from `/app`): three migrate steps as separate processes, in
Medusa's own order — `db:migrate --skip-search --skip-scripts` (module migrations and link sync) →
`db:migrate:search` → `db:migrate:scripts` — then `exec node node_modules/@medusajs/cli/cli.js start`
(no npx, so SIGTERM reaches Medusa for a graceful shutdown). A failing step stops the script and
fails the deploy. Migrations are skipped when `MEDUSA_WORKER_MODE=worker` or `SKIP_MIGRATIONS=true`.

- **Automatic:** pushes to `foulad/main` that touch `foulad/apps/backend/**`
  deploy automatically (Railway GitHub trigger on `foulad/main`, enabled 2026-11-28).
- **Manual:** `railway up` from `foulad/apps/backend`, or redeploy a commit:
  Railway dashboard → service → Deployments → Deploy, or the API
  `serviceInstanceDeployV2(environmentId, serviceId, commitSha)`.
- **First-time data:** none from the demo seed. `seed-demo` is local development and CI only and refuses to run on a
  production runtime (it creates test fixtures and credentials). Production QA fixtures come from
  `foulad/tools/e2e/qa-fixtures.mjs` and the permanent QA businesses only (release and QA runbook).

## Workers

```bash
cd foulad/apps/mcp-gateway && npx wrangler deploy
cd foulad/apps/storefront && npx wrangler deploy --env foulad && npx wrangler deploy --env midad
cd foulad/apps/media && ../storefront/node_modules/.bin/wrangler deploy
cd foulad/apps/backup-ingest && ../storefront/node_modules/.bin/wrangler deploy
```

The protected storefront workflow (`foulad-storefront-deploy.yml`) deploys the media Worker first, then the
selected storefronts; if the media Worker fails, no storefront is deployed. The storefronts serve catalog photo sizes
(`CATALOG_IMAGE_SIZES=1`); a size not made yet is answered by the media Worker with the original (GET only, cached
5 minutes; HEAD stays 404 so `scripts/optimise-catalog-images.ts` still finds it).

Catalog photo sizes are made automatically once the backend with `subscribers/catalog-image-sizes.ts` and
`jobs/catalog-image-repair.ts` is live. The media Worker must already accept the `products/<name>-w<width>.webp` ingest keys (it does in `foulad/main`; the storefront deploy workflow deploys it first).
Verify on qa-shop with `tools/e2e/catalog-images-acceptance.mjs` (read-only), and for any business with a dry run of
`optimise-catalog-images.ts` (`missing_sizes` must be 0). The storefront's `INLINE_FONTS=1` is a Worker variable in
`wrangler.jsonc`; roll it back by removing it and redeploying the storefront (see docs/storefront.md, Images and mobile LCP).

## Releases

Tag `foulad-vX.Y.Z` on `foulad/main` (no clash with upstream `vX.Y.Z` tags), with
notes in `foulad/CHANGELOG.md`. Railway keeps each deployment's image.

Pull requests do not edit `foulad/CHANGELOG.md`; each adds a fragment `foulad/changelog.d/<short-name>.md`
(format in `foulad/changelog.d/README.md`). Before tagging, fold them in with
`node foulad/tools/ops/changelog-collect.mjs` (`--dry-run` to preview) and commit the result with the release.

While the "Production acceptance is failing" issue is open, only the fix for it may be merged to `foulad/main`: Railway
auto-deploys every push to `foulad/main`, and only the Worker deploy workflows check the acceptance result before deploying.

## Rollback

1. **Application:** Railway → Deployments → previous deployment → **Rollback** (or
   `deploymentRollback(id)`). Tested: rollback and roll-forward each took about 5
   minutes, mostly health-check wait, with no rebuild.
2. **Workers:** `npx wrangler rollback` (per Worker).
3. **Code:** `git revert` on `foulad/main` and redeploy.
4. **Data:** restore from the latest encrypted backup ([runbook.md](runbook.md#restore)).
   Migrations are forward-only, so roll back data together with code if a migration ran.

**Before any code rollback past the VAT provider switch** (release 2 of VAT by registration status, migration
script `switch-bahrain-tax-region-to-sedra-vat`): point the Bahrain tax region back at the built-in provider first, then roll
back. A build that predates `tp_sedra_vat` cannot calculate tax for a region that names it, so every Bahrain cart
would fail. Sedra never switches an existing region back on its own, so this revert sticks:

```sql
update tax_region set provider_id = 'tp_system' where country_code = 'bh' and parent_id is null;
```

VAT is then charged to every business again, as before release 2. Rolling back to release 1 alone (which knows
`tp_sedra_vat`) needs no revert. To roll forward again, set the provider back to `tp_sedra_vat` the same way.

## Custom domains (needs your approval)

No production DNS was changed. To go live on e.g. `os.foulad.com` / `store.foulad.bh`:
add a Railway custom domain for the API (CNAME), and Worker routes / custom domains
for storefronts and MCP. For merchant-owned domains use Cloudflare for SaaS (custom
hostnames). Then update CORS, `PUBLIC_URL` and `MEDUSA_BACKEND_URL`.
