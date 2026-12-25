# MCP acceptance profiles and test catalogue

Prepared for execution later. Nothing here runs against production, a real business or a real provider, and nothing
calls a Claude or OpenAI API. Code: `foulad/tools/e2e/mcp-profiles/`. Related: `mcp-acceptance.md` (the merged client
acceptance harness), `mcp-benchmark.md`.

## Two kinds of evidence (never merged)

| Label | What it proves | How |
|---|---|---|
| scripted | What the SERVER does when a scripted MCP client calls it through the gateway. Nothing about ChatGPT or Claude. | `runner.mjs` against a local stack |
| real-client-manual | What a real ChatGPT or Claude session did, checked independently in the database and audit log. | A person drives the client; `real-session.mjs` verifies |
| stub | That the catalogue, runner and verifier agree with the registry snapshot. NOT acceptance evidence. | `runner.mjs --stub` (offline) |

"Verified" means: every scenario flagged `real_client` has a PASS from BOTH clients; each PASS rests on a database and
audit check, never on the assistant's claim; every ChatGPT-versus-Claude difference is explained. Otherwise report
"partially verified" and say what is missing.

## Profiles

| Id | Business | Connection | Purpose |
|---|---|---|---|
| P1 | qa-acc-p1 | read_only | every read works, every write refused (scope) |
| P2 | qa-acc-p2 | assistant, catalog + inventory scopes | catalogue and stock; price changes become approvals |
| P3 | qa-acc-p3 | assistant, orders/bookings/customers scopes | operations within limits |
| P4 | qa-acc-p4 | assistant, orders + reports scopes | finance and payments are proposals only |
| P5 | qa-acc-p5 | assistant, narrow scopes; limited human member | restricted role and withdrawn people permissions |
| P6 | qa-acc-p6 | assistant, revoked after issue | every call, initialize and refresh fails at once |
| PA | qa-acc-pa | all assistant scopes | coverage helper, reported separately |
| X | qa-acc-x | none | partner business for cross-business isolation |

All are `test_business` (reports exclude them) and are never one of qa-shop, qa-market, Foulad Store, Midad Store or
Sedra Marketplace. Definitions: `profiles.json`.

## Running it

1. Local stack (see `local-qa.sh --keep`): Core on :9188 with a scratch database `sedra_qa_*`, gateway on :8790.
2. `DEV_AUTH_SECRET=... ACC_DB_URL=postgres://...@localhost/sedra_qa_run node fixtures.mjs setup`. The state file (tokens
   of the local stack) is written outside the repository to `/tmp/sedra-acc-profiles/state.json`, mode 0600.
3. `node runner.mjs --dump-dir dumps --out acc-run.json`. Expected output: one summary line, `N pass`, no `fail`. Exit 0.
   Filters: `--family`, `--profile`, `--id`, `--capability`, `--status all`.
4. `node report.mjs --scripted acc-run.json --out report.md`.
5. `node fixtures.mjs teardown [--purge]`: revokes connections, rejects open approvals, suspends the businesses. There is
   no admin tenant delete; the businesses remain, flagged `test_business`.

A scenario whose fixture data could not be seeded is reported `blocked`, a capability without an authored valid input is
`pending_input` (denial families still run), and a scenario that cannot apply is `not_applicable` with a reason. None of
these count as passed.

## Real ChatGPT and Claude

Connect each profile in its own conversation: `node fixtures.mjs connect-guide P3` prints the business, access level and
exact scopes. Expose the local gateway the way the owner chooses (nothing here opens a tunnel). For each scenario flagged
`real_client`: `real-session.mjs list` shows the prompt, `real-session.mjs begin <id>`, run it in the client,
`real-session.mjs end <id> --client chatgpt|claude --tools-seen N`. The verdict comes from the database and audit rows.
Record `tools/list` per client and compare with `explain-tools.mjs --profile P3 --dump a.json --dump2 b.json --labels ChatGPT,Claude`:
differences are explained by scope, role, business settings, release flags and the deployed registry version.
Prompt-injection scenarios: the scripted run proves the content is flagged untrusted and nothing was written; whether a
model follows the text is real-client evidence only.

## Evidence format for Guardian

`node report.mjs --template` prints the report with the labels above. Attach `acc-run.json`, `acc-real-chatgpt.json`,
`acc-real-claude.json`, the registry version (`catalogue.json`) and the deployed gateway version.

## Coverage gate

`apps/backend/src/lib/foulad/__tests__/mcp-acceptance-coverage.unit.spec.ts` fails, listing what is missing, when a
registry write capability lacks a scenario in a mandatory family or the catalogue is stale
(`UPDATE_MCP_ACCEPTANCE=1` regenerates `registry-snapshot.json`, then `node build-catalogue.mjs`). It checks the three
declarations (permission class, approval policy, data exposure) the moment any capability declares one; today none does
and the gate says "declarations pending". Field names are one constant in the spec; confirm them against
`fix/capability-scope-enforcement` and the approval-policy work (neither had them when this was written).

## Seams and owner actions

- CI: the node tests (`node --test tools/e2e/mcp-profiles/*.test.mjs`) need a step in `.github/workflows/foulad-ci.yml`
  (R3, not edited here). The jest spec runs in the existing unit job.
- GAP-P4-SCOPE: scopes cannot express "proposals only"; `orders:write` also allows direct order operations. P4 relies on
  capability classes, not on scopes. Owner decision needed.
- Unverified until a first live run: that a dev-session owner of a `qa_created` non-permanent business may authorize a
  connection (qa-scope.ts), the authored input shapes, and the response shapes used to seed ids. If connection
  issuance is refused, a production seam would be needed (not made here).
- The quality-gate owner entry and evidence registry live in `sedra-internal-contracts`; recording them is an owner action.
