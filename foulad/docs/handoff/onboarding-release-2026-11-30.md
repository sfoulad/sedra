# Handover: onboarding QA safeguards and MCP merchant checklist (2026-11-30)

For the cloud Sedra Core session. Owner of this workstream: merchant onboarding & verification.

## State

- Branch `wip/onboarding-invitations-2026-11-30` @ 9d3db61ac2 (this note is committed on top), based on `foulad/main` be2a2f132e. Not on main, not deployed.
- Already passed on the Mac: `tsc --noEmit` (0 errors), targeted unit tests (`src/lib/foulad`, incl. the new registry no-paid test), `medusa build`.
- Not yet run: the local release candidate and local suites, and every production run of this code.
- The full `npm run test:unit` hung once on the Mac (likely an open handle under memory pressure); `npx jest --forceExit src/lib/foulad` is the reliable subset.

## What the change does (owner rules for QA invitations, plus the MCP checklist)

- S1: only QA reviewers in policy `qa_reviewers` issue invitations, only for `qa-sedra-*@example.com`.
- S2: atomic issue in one transaction behind an advisory lock: 5 per identity, 50 unused QA invitations in total. Invitation use (code or email-bound) is a single conditional update, so each invitation is used once.
- S3: test businesses stay isolated (existing `test_business` handling, now checked by the runner).
- S4: test businesses are sandbox-only for payments (`test_business_sandbox_only`). Test identities and test businesses never make paid registry (Edge) calls (`limited_by: test_identity:no_paid_lookups`), including approvals and scheduled rechecks.
- S5: audit `onboarding.registration_invitation.{created,used,expired,revoked}`. The daily job expires past-due invitations. QA view: `GET /sedra/app/qa/invitation-events?email=`.
- S6: each checklist run suspends its own QA businesses and revokes its unused invitations (`/qa/cleanup { tenant_ids, emails }`); `--keep` skips this.
- `tools/e2e/mcp-merchant-acceptance-production.mjs`: M1–M8. Results are reported as AUTOMATED / NOT CONFIGURED / NOT AVAILABLE / MANUAL.
- Docs: `launch-readiness.md` §3a and §3b; additive reason codes in `merchant-onboarding.md`.

## Remaining steps (run one at a time; production rate limits key on the real client IP)

1. Local RC: build `foulad/apps/backend`, start on port 9177 against local Postgres/Redis, and run the local suites: `onboarding-acceptance.mjs` (32 checks), `core-acceptance`, `app-acceptance`, `customer-accounts-acceptance`, `payments-acceptance`, `registry` unit tests. Shared-DB drift can fail the QA Shop checkout tests: reset `delivery_address_enforcement` to `warn` first.
2. Guard: `foulad/tools/guard/upstream-boundary.sh origin/foulad/main` must report no Medusa file modified.
3. Fast-forward `foulad/main` to the branch tip (no merge commit); wait for Railway (backend service) SUCCESS.
4. Production, sequentially, from `foulad/tools/e2e` with `BASE_URL=https://api.sedra.one SECRETS=<.seed-secrets.prod.json> ALLOW_DEMO_MUTATIONS=1 DEV_AUTH_SECRET=$(railway variables --json | jq -r .FOULAD_DEV_AUTH_SECRET)`. The secret is fetched from Railway at run time and never written down.
   - `onboarding-checklist-production.mjs`: expect A1–A20 18 PASS, 2 OWNER-ONLY (A2, A3); S1–S6 PASS.
   - `mcp-merchant-acceptance-production.mjs` (needs only `DEV_AUTH_SECRET`): last run before deploy gave 5 PASS (M1, M2, M5, M6, M7), NOT CONFIGURED M3/M4 (direct sign-in unset), NOT AVAILABLE M8, 0 FAIL. It never follows the redirect to claude.ai.
   - Full regression: `compat-check`, `onboarding-prod-acceptance`, `address-acceptance`, `core-acceptance`, `app-acceptance`, `customer-accounts-acceptance`, `booking-acceptance`, `merchant-ai-acceptance`, `offline-payments-acceptance`, `payments-acceptance` (last green run: all suites passed on 9766e468f4).
5. Report to the owner, keeping automated regression results separate from MANUAL real-merchant acceptance (5 manual Claude iPhone steps are printed by the MCP script).

## Owner decisions still open

Free plan values (A3); Firebase setup and production phone verification (A2); approval for real SMS; deleting (not just suspending) old QA businesses; support rules; `GoogleService-Info.plist` for Sedra Apple; MCP direct sign-in configuration (Google/Apple/email) for M3/M4.
