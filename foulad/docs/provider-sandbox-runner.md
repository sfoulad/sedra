# Provider sandbox acceptance runner

Status: plan mode works and is what CI runs. Stand-in mode is wired and was exercised against a local backend, but the two existing stand-in suites did not pass there: on the current base they fail at sign-in (the developer sign-in account is not a member of `qa-shop`, so account creation is refused), and they are not part of CI. The runner records that as a failed run (exit 1, suite exit status and counts in the evidence) rather than a pass; the suites were deliberately left unchanged. Provider mode runs the safety preflight only; its executors are added when the owner supplies sandbox credentials. No provider has been contacted and no credentials exist.

The runner lives in `tools/e2e/provider-sandbox/`. It is separate from `gateways-acceptance.mjs` and `gateways-sandbox-acceptance.mjs`, which keep their local-only restriction unchanged (they refuse any backend that is not loopback). The runner starts them in stand-in mode and reports their checks against provider-independent scenarios.

## Never run against a provider in CI

CI runs plan mode and the offline tests only (`node --test provider-sandbox/*.test.mjs`, in the `guards` job). Provider mode is refused when `CI` or `GITHUB_ACTIONS` is set. The owner or Core runs a provider-sandbox pass by hand, from a machine that holds the sandbox credentials.

## Modes

| Mode | Command | Network | Evidence target |
| --- | --- | --- | --- |
| plan (default) | `node run.mjs` | none at all; every outbound call throws | `plan` |
| standin | `node run.mjs --mode=standin` | loopback backend only; starts the two existing stand-in suites | `local-standin` |
| provider | `node run.mjs --mode=provider` | loopback backend and allowlisted provider test hosts; refused in CI | `provider-sandbox` |

Run from `foulad/tools/e2e/provider-sandbox/`. Options: `--providers=tap,credimax,benefit`, `--out=<file>`, `--env-file=<file>`. Exit codes: 0 ok, 1 a scenario failed, 2 refused by the safety guard or bad usage.

Evidence is labelled with its target so a stand-in pass is never read as provider acceptance. In stand-in mode the evidence also lists each suite with its exit status and check counts; a suite that exits non-zero, cannot start, times out, prints no checks or has a failure no scenario accounts for makes the run fail. The stand-in suites always use `qa-shop`, so that is the merchant recorded as run; the requested merchants are kept separately. Provider mode does not execute scenarios yet; it records every runnable scenario as `not_executed` and never reports a pass. Stand-in mode needs a local backend started as described in the two suites (stand-in URLs, `DEV_AUTH_SECRET`, the seed secrets file).

## Scenarios

Scenarios are defined once (`scenarios.mjs`), without provider code, under the eight owner-required areas:

1. authorisation and capture
2. duplicate transaction prevention
3. failed and uncertain payments
4. refunds and reversals
5. provider fees and settlements
6. VAT and accounting reconciliation
7. webhooks and recovery after interruption
8. merchant and tenant isolation

Each scenario names the lifecycle variants it applies to and the capabilities it needs. `providers.mjs` records what each adapter supports, read from the adapter code:

- Tap, CrediMax and BENEFIT all take payment in one step (a purchase). None has a separate authorise, capture or void call. The authorise-then-capture scenarios are modelled and skipped for these providers with the recorded reason. They run as soon as a provider declares that lifecycle.
- BENEFIT has no refund and no webhook in its adapter; those scenarios are skipped for it.
- No adapter reads provider fees or settlements, a provider-originated callback cannot reach a loopback backend, and provider-portal reversals are manual; those scenarios are skipped with the reason.
- Scenarios that depend on the payment capture choke point (PR #429: attempt records, one capture per payment, inquiry before finishing an interrupted capture) are marked `conditional_on: pr_429`. They are planned, never counted as covered, and no stand-in check covers them.

Every scenario and provider pair resolves to run or skip, and every skip carries a reason. The plan output lists them all.

## Safety guard

`guard.mjs` refuses to start (exit 2, naming the variable or host, never a value) when any of these holds:

- A host is not on `provider-hosts.json`: Tap `api.tap.company`, BENEFIT `www.test.benefit-gateway.bh`, CrediMax one `*.gateway.mastercard.com` label. Lookalikes, userinfo, `http:`, trailing dots and ports are refused. The same check wraps `fetch` while the runner runs. A unit test in the backend (`provider-sandbox-hosts.unit.spec.ts`) keeps the list equal to what the adapters contact.
- Tap and CrediMax share one host between test and live, so the host is not proof of test mode. The guard also requires `sk_test_` and `pk_test_` keys for Tap, a merchant id starting with `TEST` for CrediMax, and `SEDRA_SANDBOX_ACCOUNT_MODE=sandbox`.
- Any environment value carries a live-mode key prefix.
- A production-looking backend URL is present, or the backend is not loopback.
- A production or live-payment variable is present (`SEDRA_SECRETS_KEY`, `SEDRA_LIVE_PAYMENTS_*`, `RAILWAY_*`, `BENEFIT_LIVE_HOST`).
- A merchant is not a permanent QA business (`qa-shop`, `qa-market`, `qa-sedra-app-1`, from `qa-allowlist.mjs`), is a real business, or is not confirmed in `SEDRA_SANDBOX_SYNTHETIC_MERCHANTS` (the synthetic marker; required outside plan mode).
- Provider mode runs in CI, or a stand-in host override is set in provider mode.
- The local env file holds a name other than the sandbox variables, or is not git-ignored.

Credentials are read from the process environment or a local file named `.env.provider-sandbox` (git-ignored by `foulad/.gitignore`), never printed, hashed or logged. Evidence is checked before it is written, and the run stops if it would contain a credential value or a secret-shaped string.

## What the owner supplies later

Nothing is needed for plan or stand-in mode. For a provider-sandbox pass the owner provides, through the local env file or the process environment only (never chat, email or the repository):

- Tap: `SANDBOX_TAP_SECRET_KEY`, `SANDBOX_TAP_PUBLISHABLE_KEY` (`sk_test_` and `pk_test_` keys).
- CrediMax: `SANDBOX_CREDIMAX_MERCHANT_ID` (a `TEST` profile), `SANDBOX_CREDIMAX_API_PASSWORD`, and `SANDBOX_CREDIMAX_WEBHOOK_SECRET` for webhook scenarios.
- BENEFIT: `SANDBOX_BENEFIT_TRANPORTAL_ID`, `SANDBOX_BENEFIT_TRANPORTAL_PASSWORD`, `SANDBOX_BENEFIT_RESOURCE_KEY` from the test terminal.
- Control: `SEDRA_SANDBOX_ACCOUNT_MODE=sandbox`, `SEDRA_SANDBOX_MERCHANTS`, `SEDRA_SANDBOX_SYNTHETIC_MERCHANTS`, optionally `SEDRA_SANDBOX_BACKEND_URL` (loopback, default `http://localhost:9000`) and `SEDRA_SANDBOX_EVIDENCE_DIR`.
- Decisions: the provider fee and settlement report formats, a way to receive provider callbacks (none is opened by the runner), whether accounting sync is enabled in the synthetic environment, and approval to bind the provider-mode executors.

Evidence files are JSON with the run id, target, commit, guard result, per-scenario status and reason, and no secrets, ready to attach to the evidence registry.
