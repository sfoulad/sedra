# Upstream synchronization strategy

## Repository model

- `sfoulad/sedra` is a **GitHub fork** of `medusajs/medusa` (full history,
  MIT licence and Enterprise licence notice preserved). GitHub forks of public
  repositories are public; nothing confidential is committed. Secrets live in
  Railway and Cloudflare, and secret scanning with push protection is on.
- Branches: `develop` mirrors upstream `develop`. **`foulad/main` (default branch)**
  = an upstream **release tag** + the `foulad/` tree + `.github/workflows/foulad-*.yml`.
- Remotes: `origin` = fork, `upstream` = `https://github.com/medusajs/medusa.git`.

## Why build from npm, not from the monorepo source

The deployed app pins `@medusajs/*` packages to the **exact version of the release
tag** `foulad/main` is based on (currently `v2.23.1`). Builds stay reproducible
(lockfile, ~6 min image build instead of building 35 packages), and the fork's
source and the deployed bytes describe the same release. If a core fix is ever
needed before upstream ships it, apply it as a minimal commit on `foulad/main`
under `packages/` and switch that one package to a workspace build; record it
below.

## Upgrade procedure (each Medusa release)

```bash
git fetch upstream --tags
git checkout -b chore/medusa-2.x.y foulad/main
git merge v2.x.y            # upstream tag; conflicts only possible in files listed below
cd foulad/apps/backend && npm install @medusajs/{medusa,framework,cli,admin-sdk,js-sdk,test-utils,icons}@2.x.y --save-exact
npx medusa db:migrate && npm run test:unit && npm run test:integration:http
node ../../tools/e2e/acceptance.mjs   # against a local seeded stack
```
Open a PR into `foulad/main`; after CI, deploy (see [deployment.md](deployment.md)).
Also run `gh workflow list --all` and disable any **new** upstream workflows on the
fork (they become active when first registered).

## Automated boundary guard

`foulad/tools/guard/upstream-boundary.sh` compares the **whole tree** with git (no GitHub 300-file limit) against
the upstream release tag that the backend pins (`@medusajs/medusa` version, currently `v2.23.1`). It fails when any
path outside `foulad/**` and `.github/workflows/foulad-*.yml` differs, unless that path is listed in
`foulad/tools/guard/approved-upstream-patches.txt` (owner-approved core fixes only). It runs in
`.github/workflows/foulad-upstream-guard.yml` on every push and pull request to `foulad/main`, with no path filter.
Run it locally before pushing: `foulad/tools/guard/upstream-boundary.sh`.

Full comparison on 2026-11-29 (foulad/main 9f81f008c5 vs v2.23.1): 878 files under `foulad/`, 2 added workflows
(`foulad-ci.yml`, `foulad-security.yml`), **0 original Medusa files modified**.

## Upstream files modified

**Two approved modifications.** `CODEOWNERS` (status `M`, that path only) replaces the inherited upstream owners, which are
teams that do not exist here, with real ownership; on the next upstream merge keep the Sedra file. The other:
`.github/workflows/test-cli-with-database.yml` (upstream "CLI Pipeline") has a `paths` filter on its
`pull_request` trigger (`packages/**`, `yarn.lock`, `package.json`, the file itself), so it runs for upstream syncs and
dependency changes only, not for every Sedra PR. Listed in `foulad/tools/guard/approved-upstream-patches.txt` (status `M`, that
path only), which is how the boundary guard passes it. It is not a required check and not part of `ci-required`. On the next upstream
merge, keep this block (the merge conflicts on that file if upstream changes its trigger).
A further modification, pending the owner's approval at merge (PR #363): `.github/dependabot.yml` (status `M`, that path only) has an ignore-all entry on its `/www` block so Dependabot opens no pull requests for the upstream docs site; listed in the same approved file. On the next upstream merge, keep that entry.
Everything else is an addition:
`foulad/**`, `.github/workflows/foulad-ci.yml`, `.github/workflows/foulad-security.yml`, `.github/workflows/foulad-upstream-guard.yml`.
Exception (an added file, not a modified one): outside `foulad/`, one new file is approved: `.claude/settings.json`, which registers the
Claude Code cloud SessionStart hook (`foulad/tools/cloud/session-start.sh`); Claude Code reads project hooks
only from that path. Upstream has no file there, so upgrades are unaffected unless Medusa adds one.
Upstream GitHub workflows are disabled through the GitHub API (repository setting,
not a file change). Keep this list current if that ever changes.

## Dependency security alerts on the upstream tree

Dependabot raises alerts for the whole fork, including upstream Medusa code that Sedra never ships (the docs site under `www/`, the
root `yarn.lock` tree, `packages/`, `integration-tests/`). The boundary guard forbids editing those files, so a Dependabot PR there can never merge.
Monitoring stays on; handling depends on what is shipped.

| Where the alert is | Shipped to production | Handling |
|---|---|---|
| `foulad/apps/*` (backend, mcp-gateway, storefront, workers) | yes | Dependabot PR under `foulad/`, normal review and merge (lockfile-only bumps are R2). Alerts are never dismissed. |
| `www/**`, root `yarn.lock`, `packages/**`, `integration-tests/**` | no | No Dependabot PRs (ignore-all entries in `.github/dependabot.yml`). Alerts stay open and are triaged weekly. |

Upstream-tree process:
1. **Triage weekly** (`gh api repos/sfoulad/sedra/dependabot/alerts`): list open alerts by manifest and severity. For each critical or high alert under the upstream tree, record whether
   the vulnerable package is reachable from anything Sedra ships (the published `@medusajs/*` packages the backend installs from npm are not built from this tree).
2. **Upstream fix first:** the supported remedy is the upgrade procedure above to the Medusa release that carries the fix. Alerts are re-checked after each upgrade.
3. **Reachable and urgent:** only then a patch outside `foulad/`: owner approval, one line in `approved-upstream-patches.txt` with the reason, removed on the next upgrade.
4. **Not reachable:** the alert may be dismissed in GitHub as "not used" with a comment naming this section. Never dismiss without that comment, and never dismiss a shipped (`foulad/`) alert.
5. Counts per area are reported in the weekly readiness assessment so the upstream backlog stays visible.
