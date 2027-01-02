# MCP acceptance profiles and test catalogue

Prepared for execution later. Nothing here runs against production, a real business or a real provider, and nothing
calls a Claude or OpenAI API. Code: `foulad/tools/e2e/mcp-profiles/`. Related: `mcp-acceptance.md` (the merged client
acceptance harness), `mcp-benchmark.md`.

## Three evidence tiers and five statuses (never merged)

| Tier | What it proves | How |
|---|---|---|
| OFFLINE | The catalogue, runner and verifier agree with the registry snapshot. NOT acceptance evidence. | `runner.mjs --stub`, the node tests, the jest coverage gate |
| LIVE | What the SERVER does when a scripted MCP client calls it through the gateway on a real local or QA stack. Nothing about ChatGPT or Claude. | `runner.mjs` |
| REAL CLIENT | What ChatGPT and Claude each did, tested separately, checked in the database and audit log. | A person drives the client with the acceptance package; `real-session.mjs` verifies |

Every scenario carries a status per tier: PASSED, FAILED, BLOCKED, UNTESTED, GENUINELY NOT APPLICABLE. The catalogue holds
the authoring state (`ready`, `blocked`, `not_applicable`; there is no `pending_input`) and the baseline status per tier
(`tiers`). A real-client PASSED needs the verifier verdict AND an evidence row naming a transcript; without it the scenario
stays UNTESTED. A feature that is OFF, a missing provider or fixture, or work waiting on another PR is BLOCKED, never not
applicable, unless the owner excludes it in `owner-exclusions.json` (`proposed` lists the 12 blocked capabilities offered for
exclusion; `applied` is empty until the owner confirms).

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
4. `node report.mjs --live acc-run.json --out report.md` (add `--offline acc-stub.json`, `--chatgpt`, `--claude`, `--evidence-chatgpt`, `--evidence-claude` for the other tiers).
5. `node fixtures.mjs teardown [--purge]`: revokes connections, rejects open approvals, suspends the businesses. There is
   no admin tenant delete; the businesses remain, flagged `test_business`.

A scenario whose fixture data could not be seeded, whose feature or provider is missing, or that waits on other work is
reported BLOCKED; a scenario that genuinely cannot apply is NOT_APPLICABLE with a reason and the evidence that substitutes.
Neither counts as passed.

One synthetic business: `node fixtures.mjs setup --business qa-sedra-app-1 --partner qa-market` seats all six connection
profiles on ONE permanent QA business (the only place QA credentials may live), seeds the deterministic data of
`seed-plan.mjs` (products with stock and one low-stock, Arabic and English content, customers with and without contact data,
orders and bookings in each state, a promotion draft, a website draft, conversations and records carrying prompt-injection
text, an expense and a quotation), and `node fixtures.mjs reset` is the idempotent reset (rejects open approvals, revokes
connections, new run id, rebuilds). `node verify-env.mjs check|baseline|since` verifies the seeded state and reports what
changed from the database and audit log, independent of the assistant. Not seeded, on purpose: invoices and ledger rows
(accounting emitters are off), media assets (no storage provider), devices, vendors and participation (not a marketplace
business), a second currency (no scenario needs one). Without `--business`, six `qa-acc-*` synthetic businesses are created
instead (needs the admin tenants API; there is no tenant delete).

## Acceptance package

`node build-package.mjs` builds `docs/mcp-acceptance-package/sedra-mcp-acceptance-package.zip` (deterministic, no secrets;
`--check` fails when stale): owner instructions in English and Arabic for ChatGPT and Claude per profile, an English and
an Arabic prompt for every real-client scenario and every scenario class, the 33 benchmark scenarios with their acceptance
class, expected outcomes, the evidence template (CSV, screenshot and transcript naming) and the scorer. The package
labels offline, live and real-client results separately.

## Real ChatGPT and Claude

Connect each profile in its own conversation: `node fixtures.mjs connect-guide P3` prints the business, access level and
exact scopes. Expose the local gateway the way the owner chooses (nothing here opens a tunnel). For each scenario flagged
`real_client`: `real-session.mjs list` shows the prompt, `real-session.mjs begin <id>`, run it in the client,
`real-session.mjs end <id> --client chatgpt|claude --tools-seen N`. The verdict comes from the database and audit rows.
Record `tools/list` per client and compare with `explain-tools.mjs --profile P3 --dump a.json --dump2 b.json --labels ChatGPT,Claude`:
differences are explained by scope, role, business settings, release flags and the deployed registry version.
Prompt-injection scenarios: the scripted run proves the content is flagged untrusted and nothing was written; whether a
model follows the text is real-client evidence only.

## Runbook: what is not applicable and what is blocked

<!-- runbook:begin (generated by tools/e2e/mcp-profiles/runbook.mjs) -->

Counts: 1900 scenarios; ready 1700; blocked 93; not applicable 107; pending 0.

### Genuinely not applicable

| Reason | Scenarios | Families | Capabilities | Evidence that substitutes | Owner-run |
|---|---:|---|---:|---|---|
| human_only (refused before any state change or replay) | 64 | bulk_limit, replay_conflict, replay_same_key | 30 | the human-only denial of the same tool | no |
| people_permission (refused before any state change or replay) | 21 | bulk_limit, replay_conflict, replay_same_key | 9 | ACC-PP-P5-support.ai.set; ACC-PP-P5-support.conversations.create | no |
| missing_scope (refused before any state change or replay) | 8 | replay_conflict, replay_same_key | 4 | the denial of the same tool | no |
| P5 holds the capability (denial covered by scope_denied) | 7 | role_or_permission_denied | 7 | ACC-SD-P1-delivery.options.create; ACC-SD-P1-delivery.options.delete | no |
| role_too_low (refused before any state change or replay) | 4 | replay_conflict, replay_same_key | 2 | the denial of the same tool | no |
| no input to change (no conflict payload exists) | 3 | replay_conflict | 3 | same-key replay of the same call | no |

None of these is a feature that is OFF: a capability whose feature, flag, provider or fixture is missing is BLOCKED below, not not applicable.

### Blocked

| Kind | Capability | Scenarios | Reason | What unblocks it |
|---|---|---:|---|---|
| feature_off | accounting.opening_balances.capture | 5 | ERP/accounting emitters are OFF on the local QA stack (flag erp_sync, no ledger); the capability cannot be exercised until the owner enables the accounting integration on a QA business | the owner enables the feature (flag or integration) on a synthetic QA business; the scenario then runs unchanged |
| feature_off | accounting.reconcile_held_refund | 4 | ERP/accounting emitters are OFF on the local QA stack (flag erp_sync, no ledger); the capability cannot be exercised until the owner enables the accounting integration on a QA business | the owner enables the feature (flag or integration) on a synthetic QA business; the scenario then runs unchanged |
| feature_off | accounting.retry_failed | 5 | ERP/accounting emitters are OFF on the local QA stack (flag erp_sync, no ledger); the capability cannot be exercised until the owner enables the accounting integration on a QA business | the owner enables the feature (flag or integration) on a synthetic QA business; the scenario then runs unchanged |
| feature_off | accounting.setup_configure | 4 | ERP/accounting emitters are OFF on the local QA stack (flag erp_sync, no ledger); the capability cannot be exercised until the owner enables the accounting integration on a QA business | the owner enables the feature (flag or integration) on a synthetic QA business; the scenario then runs unchanged |
| fixture_seam | campaigns.opportunities.convert | 4 | opportunities are produced by a background job from the campaign packs; there is no write capability to create one on a synthetic business | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | devices.config.update | 4 | needs a registered vending device (module devices.vending); there is no device fixture and creating one is a platform operation | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | marketplace.vendors.set_status | 4 | needs a marketplace-mode business with a vendor; the synthetic profile businesses are single-store. The owner must approve using qa-market (a permanent QA business) or a marketplace-mode QA business | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | media.crop | 4 | needs an existing media asset, and no asset can be seeded on the synthetic business: creating one needs the object-storage provider or a URL fetch, neither available on QA | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | media.delete | 4 | needs an existing media asset, and no asset can be seeded on the synthetic business: creating one needs the object-storage provider or a URL fetch, neither available on QA | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | media.replace_in_draft | 4 | needs an existing media asset, and no asset can be seeded on the synthetic business: creating one needs the object-storage provider or a URL fetch, neither available on QA | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | media.update | 5 | needs an existing media asset, and no asset can be seeded on the synthetic business: creating one needs the object-storage provider or a URL fetch, neither available on QA | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | orders.customer_requests.update | 4 | needs a customer-initiated return or cancel request, which only a storefront customer session can create; no storefront customer fixture exists on the synthetic businesses | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | participation.listings.submit | 4 | needs a marketplace-mode business with a vendor; the synthetic profile businesses are single-store. The owner must approve using qa-market (a permanent QA business) or a marketplace-mode QA business | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | participation.listings.unpublish | 4 | needs a marketplace-mode business with a vendor; the synthetic profile businesses are single-store. The owner must approve using qa-market (a permanent QA business) or a marketplace-mode QA business | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | payments.capture_resolutions.propose | 4 | needs a payment capture whose outcome is unknown; only a failing payment provider produces one and there is no write capability that creates it on a synthetic business (covered by integration-tests/http/payment-capture-owner-rules.spec.ts) | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | website.design.update | 4 | needs the draft revision read from website.design.get at the time of the call, which the real-client fixtures do not record; Website Studio is off by default, so the local write sweep checks that it is refused | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | website.editor.apply | 5 | needs the draft revision read from website.get at the time of the call, which the real-client fixtures do not record; Website Studio is off by default, so the local write sweep checks that it is refused | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| fixture_seam | website.media.assign | 4 | needs an existing media asset, and no asset can be seeded on the synthetic business: creating one needs the object-storage provider or a URL fetch, neither available on QA | the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added |
| provider | domains.check | 4 | a domain check queries DNS and the domain provider; the local QA stack has no outbound network or storage provider and no real provider may be used | the owner runs it against a sandbox provider on a QA stack the owner approves; nothing real is used |
| provider | media.import_attachment | 4 | importing a chat file makes the server fetch its download link; the local QA stack has no outbound network or storage provider and no real provider may be used | the owner runs it against a sandbox provider on a QA stack the owner approves; nothing real is used |
| provider | media.import_url | 5 | importing a URL makes the server fetch it; the local QA stack has no outbound network or storage provider and no real provider may be used | the owner runs it against a sandbox provider on a QA stack the owner approves; nothing real is used |
| provider | media.upload_url.create | 4 | creating an upload URL needs the object-storage provider; the local QA stack has no outbound network or storage provider and no real provider may be used | the owner runs it against a sandbox provider on a QA stack the owner approves; nothing real is used |

Blocked by kind: feature_off 18, fixture_seam 58, provider 17. Owner exclusions applied: 0 (see owner-exclusions.json).

### Per profile

| Profile | Scenarios | ready | blocked | not applicable | real-client required |
|---|---:|---:|---:|---:|---:|
| P1 | 202 | 202 | 0 | 0 | 18 |
| P2 | 101 | 85 | 16 | 0 | 21 |
| P3 | 367 | 363 | 4 | 0 | 22 |
| P4 | 241 | 219 | 22 | 0 | 32 |
| P5 | 226 | 219 | 0 | 7 | 2 |
| P6 | 203 | 203 | 0 | 0 | 2 |
| PA | 560 | 409 | 51 | 100 | 14 |

<!-- runbook:end -->

## Evidence format for Guardian

`node report.mjs --template` prints the report with the labels above. Attach `acc-stub.json` (offline), `acc-run.json` (live), `acc-real-chatgpt.json`,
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

## Every offered write, on a local or CI stack

`tools/e2e/mcp-profiles/write-sweep.mjs` is the executed layer for writes. `ci-mcp-profiles-setup.ts` creates one fresh
synthetic business per profile of `profiles.json` and authorizes it through the same service the consent page uses. The
sweep calls every offered write through the gateway (arguments in `write-sweep-journeys.mjs`) and checks: another business
is refused; a dry run changes nothing; one audit row per call; a proposal creates one pending request and changes no
business data; the same key again changes nothing; writes not offered are refused for the reason the catalogue implies;
the revoked connection is refused; the connection cannot decide an approval. Money writes (`payments.*`, `finance.*`,
`accounting.*`) must only create approval requests, except a draft quotation and a quotation status; that rule does not
read the pinned file. `write-sweep-expected.json` pins the outcome per profile and tool; `--record` rewrites it only after
a fully passing run. A `refused:` outcome proves refusal and isolation only, not that the operation works.

Left out of the before-and-after comparison: audit, idempotency and approval records (checked on their own), sessions,
rate limits, notifications and engine bookkeeping; the internal specialist scheduler (`foulad_workforce_*`); and, except
for the memory and office tools, the business activity feed, which subscribers write some time after a change.

`runner.mjs` with `fixtures.mjs` (the scenario layer above) is separate from the sweep and has its own seeding.

### Why two connections show different tool counts

A connection lists what Core reports as usable for it, plus `select_business` and `current_business`. It depends on the
permissions ticked at consent, the role of the access level (and of each business), people-only tools, release flags that
are off in a deployment, and the deployed release (an assistant may keep an old list until it reconnects). Plan, modules
and business policies do not change the list; they refuse the call with a reason.
