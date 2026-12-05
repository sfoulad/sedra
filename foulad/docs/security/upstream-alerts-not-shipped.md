# Upstream Dependabot alerts: not shipped

Status: owner decision (D13, criterion 4). The open Dependabot alerts on the upstream Medusa tree stay open, because
none of the affected components is part of a Sedra artefact. This page is the evidence. Verified on 2026-12-02 against
`foulad/main`.

## What was and was not verified

- GitHub reports 174 open alerts on the default branch, 14 of them critical (figure supplied with the task). The
  Dependabot alerts REST endpoint answers 403 to the automation token used for this work, so the alert list itself could
  not be read or exported. The manifests below are therefore listed from what can be verified: the Dependabot pull
  requests that were opened (#1-#28, #106-#112, #139, all closed with the reason on this page) and the manifest each
  one targets.
- Whether an individual alert is in a shipped artefact was verified from the artefacts, not from the alert list.

## What ships

| Artefact | Built from | Dependencies come from |
| --- | --- | --- |
| Backend (Railway image) | `foulad/apps/backend/Dockerfile`: `COPY package.json package-lock.json`, `npm ci`, `npx medusa build`, then `npm ci --omit=dev` in `.medusa/server` | `foulad/apps/backend/package-lock.json`; `@medusajs/*` are installed from npm at the pinned release (2.23.1), not built from `packages/` |
| MCP gateway (Cloudflare Worker) | `foulad-mcp-gateway-deploy.yml`: `npm ci --ignore-scripts`, `wrangler deploy` | `foulad/apps/mcp-gateway/package-lock.json` |
| Storefront (Cloudflare Workers) | `foulad-storefront-deploy.yml`: `npm ci --ignore-scripts`, `wrangler deploy` | `foulad/apps/storefront/package-lock.json` |
| `media`, `backup-ingest` (the corporate site moved to `sfoulad/sedra-marketing`) | Cloudflare Workers with no npm dependencies (`package.json` declares none) | none |

The only Dockerfile under `foulad/` is the backend one. No workflow, Dockerfile or Worker reads the root `package.json`,
the root `yarn.lock`, `www/` or `packages/`.

## Alerted manifests that are not shipped

| Manifest | Examples seen in the closed Dependabot PRs | Why it is not in a shipped artefact |
| --- | --- | --- |
| Root `yarn.lock` and `package.json` | glob (#106), cross-spawn (#108), fast-uri (#3), brace-expansion (#4) | Workspace lockfile of the upstream Medusa monorepo (build and test tooling for the `packages/*` workspaces). No Sedra Dockerfile or Worker installs from it. |
| `www/` (docs site, `www/utils`, `www/apps`) | #1, #2, #5-#20, #22-#27 (body-parser, postcss, rollup, vitest, babel, browserslist, js-yaml, and others), #107, #111, #139 | Medusa's documentation site and its tooling. Private and never published; not part of any Sedra deployment. |
| `packages/` (for example `packages/core/framework`) | glob (#112) | Upstream workspace sources. The deployed backend installs the published `@medusajs/*` 2.23.1 packages from npm instead, so a version change in `packages/` would not change what ships. |

All three paths are original Medusa files. `foulad/tools/guard/upstream-boundary.sh` (workflow
`foulad-upstream-guard.yml`) fails when any of them differs from the pinned upstream release, so they cannot be edited
here, and they clear when the next upstream release is merged (`foulad/docs/upstream-sync.md`).

## Verification (2026-12-02)

`npm audit --package-lock-only` on the three shipped lockfiles, with the fixes in this pull request applied:

| Lockfile | Before | After |
| --- | --- | --- |
| `foulad/apps/backend` | 1 high (sharp), 62 moderate (glob 14.0.2 under `@medusajs/*`), 0 critical | 0 vulnerabilities |
| `foulad/apps/mcp-gateway` | 3 high (ws via wrangler and miniflare), 0 critical | 0 vulnerabilities |
| `foulad/apps/storefront` | 3 high (ws via wrangler and miniflare), 0 critical | 0 vulnerabilities |

None of the three shipped lockfiles had a critical advisory, before or after. The CI jobs "Dependency audit (backend)",
"(mcp-gateway)" and "(storefront)" run the same audit on every change.

`wrangler deploy --dry-run --outdir` bundle contents (source-map `sources` of the produced `index.js`):

- MCP gateway bundle, npm packages: `@modelcontextprotocol/*`, `agents`, `@cloudflare/workers-oauth-provider`, `zod`,
  `ajv` and its helpers, `fast-uri`, `core-js-pure`, `mime-types`, `nanoid` and a few small utilities (27 in all). No
  `ws`, `miniflare`, `wrangler`, `glob` or `sharp`.
- Storefront bundle, npm packages: `hono` only.

So the `ws`, `miniflare` and `wrangler` advisories affect only the developer and CI machines that run `wrangler`, never
the deployed Workers; they are fixed anyway (`overrides: { ws: "8.23.1" }`). The `glob` advisory reaches the backend
only through `@medusajs/cli`, `@medusajs/framework` and `@medusajs/admin-bundler` (build and CLI paths); it is fixed with
overrides scoped to those three packages.

## What stays open and who decides

- The upstream alerts above stay open on GitHub (owner decision). They are not dismissed, so they remain visible and
  clear by themselves when the upstream release that fixes them is merged.
- If an alert ever appears on one of the three shipped lockfiles, it is not covered by this page: fix it in the app's
  own lockfile as in this pull request.
