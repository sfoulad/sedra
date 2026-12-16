# Claude API configuration for Sedra product intelligence

Status (2026-12-03): the production client exists but is **off**. `providers/claude.ts` has a plain `fetch` client for
the Messages API, wired into `providerOf`; it makes no call unless every gate in "Activation" below is open. No key is
in the repository and no test calls the API. This page fixes where the credential lives, who may spend it, and how
spend is capped and watched. Owner decision 2026-12-03 (R3): controlled pre-launch use for an explicit allow-list of
legitimate businesses (Foulad Store, Midad, Sedra Marketplace) as well as the internal test business, with the
spending controls verified before activation.

## Owner rule

> "Our monthly Claude API credits are reserved exclusively for Sedra product intelligence, not development or QA."

Everything below follows from it: real Claude API calls happen only in the production Sedra backend, for features
merchants use. Development, QA, CI and the cloud development environment never make real calls.

## Credentials

| Credential | Purpose | Where it lives | Never in |
| --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` (production runtime key) | Product intelligence calls from the Sedra backend | Railway, `sedra-backend` service variable only | the cloud dev environment, `dev.env`, GitHub (secrets or files), the Mac, the MCP gateway Worker, other Railway services |
| Staging runtime key (later, if staging exists) | Staging calls only | Separate workspace (or at least a separate key in its own workspace), its own Railway environment | production |
| Admin credential (Admin API key, or an `org:admin` OAuth token) | Read usage and cost; manage workspaces and keys | Owner only, kept apart from the runtime key; if automated monitoring is added, a separate secret on the monitoring job only | the backend service, any runtime environment |

- Create a **dedicated Claude Console workspace** (for example "Sedra production") used only by the production
  backend. Issue the runtime key in that workspace and no other key there, so the workspace's usage is exactly
  Sedra production usage.
- The runtime key is set by the owner directly in Railway. It is never pasted into chat, a PR, a log, or a
  local file, and never copied into development.
- Rotation: issue a new key in the same workspace, update the Railway variable, redeploy, then revoke the old key.
- The admin credential is a different kind of key (regular API keys are rejected by the Admin API) and is never
  used for model calls, which keeps runtime spend and organization control apart.

## Development and QA: fakes, never real calls

- Unit and e2e tests use a fake client and recorded fixtures (request shape in, canned response out). Fixtures
  are hand-written or recorded once by the owner in production conditions and committed without any key.
- Code guard (implemented, `liveCallBlocked` in `providers/claude.ts`): the backend's Claude client refuses to make a
  real call unless a key is present **and** the process is the production backend (same rule as
  `runtime-env.ts` `isProductionRuntime()`), **or** the owner's one-off flag `SEDRA_CLAUDE_LIVE_CALLS=owner-approved`
  is set (owner only, for a one-off check). Otherwise the provider is unavailable (`not_configured` or
  `not_production`) before anything is reserved, never a silent fallback. Unit tests cover no key, a key in
  development without the flag, and a key with production markers.
- `ANTHROPIC_API_KEY` stays out of `/root/.config/sedra/dev.env`, `foulad/tools/cloud/dev-secrets.sh`, the
  environment setup script, CI workflows and `.env*` files. The inventory (environment-inventory.md) lists it as
  production-only.
- Coding assistants working on the repository use their own separate subscriptions; nothing here draws on the
  product credits.

## Limits set in the Claude Console

- **Workspace spend limit** on the production workspace, at or below the monthly credit allocation, so the
  workspace stops before it can spend beyond it.
- **Workspace rate limits** (requests and tokens per minute) below the organization limits, so a bug or a busy
  merchant cannot starve other work or burn the month in a day.
- A separate, smaller limit on any staging workspace.
- Spend alerts by email to the owner at 50%, 80% and 100% of the monthly limit.

## Monitoring

- Usage and cost come from the **Usage and Cost Analytics API** (beta; usage and cost endpoints grouped by
  workspace, API key and model), read with the admin credential, never with the runtime key.
- A daily owner report: tokens and cost per model and per day for the production workspace, against the spend
  limit. If automated, it runs outside the backend with its own admin credential.
- The backend logs per request only the model, input/output/cache token counts and the business id: never prompts
  with personal data, never the key.

## Per-business metering in Sedra

- Every product intelligence call is attributed to a business and metered in Sedra credits (the existing
  billing and entitlement modules), from the `usage` block of each response: input, output, cache-write and
  cache-read tokens, priced per model.
- Each plan includes a monthly credit allowance; a business that reaches it gets a clear "allowance used" answer
  until the next period or an upgrade, so one business cannot consume the shared monthly credits.
- Metering totals are reconciled daily against the Usage and Cost Analytics figures for the workspace.

## Models

Owner model strategy (2026-12-03): Sonnet by default, Haiku for lightweight tasks, Opus for complex tasks.

| Route | Model | Use |
| --- | --- | --- |
| `default` (alias `cheaper`) | `claude-sonnet-5-5` | Everyday merchant-facing intelligence: assignments, recommendations, drafting |
| `lightweight` (alias `cheapest`) | `claude-haiku-5-5` | Classification, tagging, extraction, short summaries (the daily briefing line) |
| `complex` | `claude-opus-5-5` | Hard multi-step work; an assignment of kind `review` today |

- An assignment runs on `default` unless its kind is in `COMPLEX_KINDS` (`run-assignment.ts`); the decision is
  deterministic, never made by a model. Exact model ids, no date suffixes. Prices are in `pricing.ts` (per million
  tokens, input/output: Sonnet $2/$10, Haiku $0.10/$0.50, Opus $4/$20) and can be overridden in the control's
  `model_prices`; every routed model has a price, and an unknown model is refused.
- Every request sets `thinking: { type: "adaptive" }` and `output_config.effort` explicitly (the defaults differ per
  model). Thinking tokens are output tokens inside `max_tokens`, so a task's cap needs headroom for them. Forced
  `tool_choice` and `budget_tokens` return 400 on these models and are never sent; structured output uses
  `output_config.format` with `additionalProperties: false` on every object (added by the adapter).
- Haiku 5.5's prices apply to prompts up to 100K tokens (more above): the adapter refuses longer prompts.
- Server-side refusal fallbacks are not enabled: a fallback model bills at its own rates and would bypass the approved
  model strategy and the worst-case reservation. A refusal is a normal outcome; the run is recorded as `refused`
  and the deterministic result is used.

## Cost levers

- **Prompt caching**: keep the system prompt and tool definitions stable and first, put per-request data last,
  and check `usage.cache_read_input_tokens` stays above zero. Cached reads cost a fraction of normal input.
- **Message Batches**: anything that need not answer at once (nightly catalog analysis, weekly reports, bulk
  tagging) goes through the Batches API at 50% of the normal price; results arrive asynchronously.
- **Effort per route**: lower effort on simple routes before considering a smaller model.
- **Token hygiene**: send only the fields a task needs, cap `max_tokens` per route.

## Managed Agents (beta), for scheduled or long-running agents

For agents that run on a schedule or for a long time (for example a nightly store-health review), use Managed
Agents rather than hosting a loop in the backend:

- Agents and environments are versioned configuration; scheduled deployments fire sessions on a cron cadence.
- **Session budgets** (dollar-denominated, enforced by the platform) are set on every session as the hard cap.
- Credentials the agent needs (for example a Sedra API client scoped to one business) live in a **vault** as
  `environment_variable` credentials, substituted at egress, so the sandbox never holds them.
- Networking `limited` with only the Sedra API host allowed; web tools off unless a job needs them.
- Sessions bill runtime on top of tokens and keep history until deleted; they run in the same production
  workspace and count against the same spend limit and per-business metering.
- Managed Agents is beta: confirm current behaviour against the official documentation when the first agent is
  built.

## Activation (a configuration step after review; nothing here is done by the code change)

Order matters; stop at any failure. Nothing spends until the last step.

1. Create the "Sedra production" workspace in the Claude Console; set its spend limit (at or below the verified monthly
   credits), rate limits and alerts.
2. Railway, `sedra-backend` service only (never in chat, GitHub or the dev environment): `ANTHROPIC_API_KEY` (the
   owner issues it in that workspace), `SEDRA_LIVING_OFFICE=1` (release flag), `SEDRA_OWNER_ACTOR_IDS` (the owner's
   user id, for the owner approval step). `FOULAD_BUILD_SHA` or `RAILWAY_GIT_COMMIT_SHA` identifies the running
   build. Optional: `SEDRA_LIVING_WORKFORCE=1` only if the workforce briefing's `ai_assist` should use the model. Leave `SEDRA_CLAUDE_LIVE_CALLS` unset. Do **not** set `SEDRA_NATIVE_AI` yet (it is the deploy-level kill
   switch: absent = off).
Default ceilings ship in code (owner decision 2026-12-03), so ceilings exist before any admin sets them: platform 100000
   ($10 per period), per business 30000 ($3), per run 5000 ($0.50), approval threshold 2500 ($0.25). Credits stay
   unverified (`period_credit_usd_e4` null) until the owner sets them, and spending stays off (`enabled` false,
   `SEDRA_NATIVE_AI` unset). `GET admin/native-ai/control` shows them under `defaults`. Every one is overridden with the
   POST below, no deploy (raising one is owner-only); a stored null platform ceiling falls back to the default.
3. `POST /sedra/app/admin/native-ai/control` (send the current `if_version`; each call is audited) with the spending
   controls first, `enabled` still false. **Owner-only** (an actor in `SEDRA_OWNER_ACTOR_IDS`, `owner_only` otherwise):
   setting `enabled: true`, adding businesses to the allow-list, setting or raising `period_credit_usd_e4`, and raising
   any ceiling, lowering any `model_prices` entry, and `resume: true` (lifting a platform suspension). Any platform admin
   may disable, remove businesses, lower credits or ceilings, raise a price (emergency stops stay easy).
   - `period_credit_usd_e4`: the verified monthly credits (no value = no execution); `safety_margin_usd_e4` optional
     (execution never uses more than 80% of the credits whatever is set); `platform_ceiling_usd_e4`: a different
     platform ceiling (default 100000, $10).
   - `tenant_ceiling_usd_e4`: the default per business (default 30000, $3); `tenant_ceilings`: an explicit ceiling
     per business id, for example Foulad Store 50000, Midad 30000, Sedra Marketplace 50000, the test business 20000
     ($5, $3, $5, $2 a month). `run_ceiling_usd_e4`: default 5000 ($0.50) per run;
     `approval_threshold_usd_e4`: default 2500 ($0.25) keeps a person's approval above that estimate.
   - `allowed_tenant_handles`: the handles to allow (up to 10; each must exist and be active; `[]` clears the list).
     Read the response: `allowed_tenants`, `allowed_tenant_ceilings` (the ceiling each will have), `effective_cap_usd_e4`.
4. Living Office activation: **one owner approval per business, plus Sedra-Apple's one-time build confirmation.**
   - Sedra-Apple, once for all businesses: `POST …/native-ai/control { if_version, apple_confirmed_build: "<build>" }`
     (a platform admin acting for Apple). It must be at least `SEDRA_APPLE_MIN_BUILD` (default 11); raising that
     variable invalidates an older confirmation. We chose a control-level confirmation, not a build carried in the
     owner's call, so Apple's confirmation and the owner's approval stay two independent steps by two parties (the owner
     cannot vouch for Apple), while the owner still gives only one call per business.
   - The owner, per business: `POST …/native-ai/control { if_version, activation: { tenant_id, owner_approve: true } }`.
     The call runs the Core integration checks for that business itself when none has passed yet, or when the latest
     automatic re-check failed (no separate
     `activation-check` call; it still exists for a manual run) and is refused with `core_checks_failed`,
     `apple_confirmation_missing` or `owner_only` when a step is missing. Apple and the owner cannot be recorded in one call.
   - After that Core keeps the checks current: the Living Office job re-runs them for each business with a pending or
     active record (at most hourly) and stores the latest result on the record (informational, it never changes the
     control version). It is persistent: a deploy does not clear it.
   - The platform build gate (`office_gate_open` in the control view) is evaluated automatically for each new build and
     kept per SHA (the newest five), so two instances on different builds do not overwrite each other. A passing record
     is not re-run by the job; an admin re-check is `{ recheck_build_gate: true }`. A transient failure (database
     unreachable) does not close an open gate until three in a row; a definite check failure closes it at once, and a
     build with no record serves nobody.
   - The owner steps need `SEDRA_OWNER_ACTOR_IDS` set (step 2); it is not set in production today (do not set it as part of
     a code change), so every owner-only call, including enabling AI, is refused until the owner sets it.
5. Review the usage page (`GET /sedra/app/admin/native-ai/usage`) and the code guard tests, then set
   `SEDRA_NATIVE_AI=enabled` on Railway and finally `enabled: true` in the control. Start with one business only
   (list one handle), run one assignment, reconcile its ledger row with the Console's usage for the workspace, then add
   the other businesses to `allowed_tenant_handles`.
6. Emergency stop: `enabled: false` in the control (instant, audited), or remove `SEDRA_NATIVE_AI` and redeploy; the
   platform also suspends itself before the credits run out (`resume: true` clears a suspension after review).
