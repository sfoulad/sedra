# Owner decisions, 2026-11-30

> **Historical record, dated 2026-11-30. Not a current statement of owner decisions.**
> Questions below were open or recommended as of that date, and Production was `foulad/main` at `be2a2f132e`.
> Later owner decisions and merged work supersede parts of it. Where this file and the documents below differ, the
> documents below win:
>
> | Topic here | Superseded by |
> | --- | --- |
> | Guest checkout as default; CK1, CK2 (sign-in required default and "unenforced while no method is live") | [ADR 0019](../adr/0019-customer-authentication-v2.md) (owner decisions 2026-12-02): guest checkout is prohibited once `SEDRA_CUSTOMER_AUTH_V2=1`, and the per-business setting is ignored; [ADR 0016](../adr/0016-checkout-authentication-policy.md) is kept as the flag-off rollback |
> | Customer email codes (the email-code sign-in premise in E5, SF5 and the checkout items) | ADR 0019: customer sign-in is phone one-time code (primary), Sign in with Apple and Sign in with Google; email codes and email/password are retired for customers. Merchant, vendor and platform sign-in is unchanged |
> | SF5 "phone stays in the native app, not on the web" | Shopper phone sign-in is a supported method ([ADR 0018](../adr/0018-shopper-phone-otp.md), ADR 0019); the storefront has a phone sign-in page (`foulad/apps/storefront/src/phone-signin.ts`) |
> | E5 "Cloudflare via PR #40 if Workers Paid is active (else Resend)" and PR #40 as an open question | PR #40 is merged: the email adapter selects a provider only by `SEDRA_EMAIL_PROVIDER`, with no automatic fallback (`foulad/apps/backend/src/lib/foulad/email.ts`). Cloudflare is the approved operational email direction (see PR #46 and #49 on `sfoulad/sedra`). Workers Paid is recorded as an existing plan in [cost-report.md](../cost-report.md) |
> | E2 "trust `CF-Connecting-IP` from Cloudflare ranges" | The client address uses a configured trusted header only (`SEDRA_TRUSTED_IP_HEADER`); `cf-connecting-ip` is never trusted by default, and `api.sedra.one` is reached directly (`foulad/apps/backend/src/lib/foulad/client-ip.ts`) |
> | MD1 and the multi-domain questionnaire (merchant `name.sedra.one` subdomains) | Custom domains run on Cloudflare for SaaS; merchants no longer get `name.sedra.one` subdomains ([cloudflare-custom-domains.md](../cloudflare-custom-domains.md)) |
> | AS10, AS11 and the app-selling and billing discussion | Platform subscription billing: Tap is the primary provider; Apple In-App Purchase is not the primary model; live billing stays off behind a guard ([contracts/subscriptions.md](../contracts/subscriptions.md)). Revenue share and app selling remain undecided |
> | NA1 to NA6 (native AI budget and caps) | [ADR 0012](../adr/0012-ai-inference-zero-additional-spend.md) and [ADR 0013](../adr/0013-native-ai-execution-and-living-office.md) (PR #36, pending merge); implementation notes in [native-ai-execution.md](../native-ai-execution.md) |
> | Any accounting or ERP tenancy assumption | This record decides nothing about it. See [ADR 0021](../adr/0021-core-to-erp-financial-event-outbox.md) and [accounting-integration-record.md](../accounting-integration-record.md), and the owner decisions recorded after 2026-11-30 on ERP multi-tenancy |
> | C1 to C5 constitution corrections | Applied on PR #36 (constitution, ADR 0014) |
>
> Items not listed were not checked against later decisions; treat them as recommendations as of 2026-11-30.

One file to decide from. Each question gives the question in plain language, the recommendation, the rationale,
the alternatives, the cost, the architectural consequences and what the code does today. Reply per number with
"agree" or your choice.

Policy applied to every answer:

- **Zero additional spending.** Any recurring or one-off cost is named, and anything above $0 needs your approval.
- **Live payments stay off.**
- **Claude credits are for Sedra product intelligence only**, never for development or QA.

Production is `foulad/main` at `be2a2f132e`. Nothing in this file has been changed in code, DNS or any console.

**Silence is not approval: every item stays open until the owner answers.**

The current release is the onboarding release `2f7d34dfa6`, followed by the CI and infrastructure merges. Only
**R0** blocks it.

## Already decided (recorded, not asked again)

| Item | Decision |
| --- | --- |
| Business Partner Q7 | **Yes, native execution.** Server-side AI execution alongside MCP assistants and deterministic workflows, for authorized **internal test businesses first**. It shares one assignment model, specialist identities, permissions, memory and audit. |
| AI budget | Up to **80%** of the verified monthly included Claude credits, with a **20% reserve**. **No auto-reload.** One shared initial budget. Costs measured by business, specialist, assignment and model. |
| Assignment heartbeat | A **5-minute** heartbeat timeout, configurable. States distinguished: stalled, disconnected, long-running, failed, completed. |
| Retries | **No automatic retries** of expensive or non-idempotent assignments. |
| Native AI suspension scope | A suspended or exhausted AI budget stops **only `sedra_ai` work**. External MCP assistants and deterministic workflows keep running. |
| Developer portal | The MCP direct sign-in docs (`feat/mcp-oauth-login-docs` in the portal repository) stay **unpublished until direct sign-in is verified in production**. |
| Email provider preference | Cloudflare Email Service (the handoff records this choice). Only the integration path and DNS details remain (E4, E5). |

## One-page summary

Cost column: "$0" means no new recurring or one-off cost. "Approval" means it would cost money and needs your yes.

| # | Question | Recommendation | Cost | Reversible | Blocks current release? |
| --- | --- | --- | --- | --- | --- |
| R0 | Provide the Sedra Marketplace (`foulad-market`) publishable key as `QA_PK_FOULAD_MARKET` for core-acceptance, or approve deploying with that one check unrunnable | Provide the key | $0 | Yes | **Yes** |
| C1 | Role name: constitution says `staff`, code says `operator` | Fix the constitution to `operator` | $0 | Yes | No |
| C2 | Where secrets live | Add the protected GitHub environments `production-qa` and `production-deploy` to the constitution | $0 | Yes | No |
| C3 | Developer sign-in in production | Remove it. Production QA uses only the separate, narrowly scoped QA credential | $0 | Yes | No |
| C4 | `feeds.ts` adapter that does not exist | Mark product feeds "planned"; remove the file name | $0 | Yes | No |
| C5 | compat-check run against production | Move it into the `production-qa` workflow | $0 | Yes | No |
| BP1 | Memory access for AI connections | New connections by preset; existing ones offered, never auto-granted | $0 | Yes | No |
| BP2 | Memory about individual customers | Not now; keep removing personal data | $0 | Yes | No |
| BP3 | Who decides | Manager minimum; optional `memory.decide` permission later | $0 | Yes | No |
| BP4 | Approval expiry 24 h | Keep 24 h; the proposal itself stays open | $0 | Yes | No |
| BP5 | Tasks for assistants and people | Assistants may own tasks; assigning a person needs approval | $0 | Yes | No |
| BP6 | Retention and "forget" | Keep by default; per-business retention; owner-only forget | $0 | Setting yes; a forget is permanent by design | No |
| BP7 | Native assistant | **Decided: yes**, internal test businesses first | Within the decided AI budget | Yes (gate) | No |
| BP8 | Approval screen | Generic now; dedicated screen later with Sedra-Apple | $0 | Yes | No |
| AS1 | Third-party code | External-only; no Workers for Platforms | $0 (WfP would be $25/month) | Yes | No |
| AS2 | Who installs apps | Owner only | $0 | Yes | No |
| AS3 | Public app credentials | OAuth 2.1 on the existing MCP gateway | $0 | Yes | No |
| AS4 | App access for AI connections | Same rule as BP1; AI only proposes | $0 | Yes | No |
| AS5 | Categories | Your list plus `operations` and `other` | $0 | Yes | No |
| AS6 | App approval screen | Generic now | $0 | Yes | No |
| AS7 | Plan gate for third-party installs | Gate on `features.ai_integrations` | $0 | Yes | No |
| AS8 | Business country | Add `country_code` at onboarding, default BH | $0 | Yes | No |
| AS9 | Event delivery at scale | In-process job now; Cloudflare Queues later | $0 | Yes | No |
| AS10 | Does Sedra sell apps | Not now | $0 | Yes | No |
| AS11 | Revenue share and fees | Decide later | $0 | Yes | No |
| AS12 | First Bahrain integrations | Google Merchant feed, then WhatsApp (merchant's account), then courier, then Zoho/Odoo | $0 to Sedra | Yes | No |
| AS13 | Developer programme | Private apps only until terms and review exist | $0 | Yes | No |
| AS14 | "Coming soon" in TestFlight | Hide | $0 | Yes | No |
| MD1 | Refuse merchant subdomains (409) and deploy slice 1 | Yes: Apple notice, QA, reserved-word check, then deploy | $0 | Yes | No |
| MD2 | Sales channel per network | Shared channel plus order metadata | $0 | Yes | No |
| MD3 | Default content on a second network | `mirror` (canonical to the primary) | $0 | Yes | No |
| MD4 | made.bh settings | `planned` until confirmed; then application, BH, ar+en, no fees | $0 | Yes | No |
| MD5 | Retire foulad.sedra.one / midad.sedra.one | 301 redirects, retire after 30 quiet days | $0 | Yes (30 days) | No |
| MD6 | Slug per network | Different slugs allowed, default the same | $0 | Yes | No |
| MD7 | Storefront analytics | Orders-only now | $0 | Yes | No |
| E1 | Put api.sedra.one behind Cloudflare | Yes, by the 11-step plan, after E2 | $0 (Free plan only) | Yes (DNS-only, about 5 min) | No |
| E2 | Backend change for the real client IP | Trust `CF-Connecting-IP` only from Cloudflare ranges plus a secret edge header | $0 | Yes | No |
| E3 | Workers Paid | **ANSWERED 2026-11-30 (verified by Sedra-Core):** Workers Paid is active on the Cloudflare account (verified via the account subscriptions API). No purchase needed. | $0 if already active | n/a | No |
| E4 | DMARC for sedra.one | **ANSWERED 2026-11-30 (verified by Sedra-Core):** Currently NO DMARC record on sedra.one (SPF and DKIM exist via Cloudflare Email Routing). Recommendation unchanged: add `p=quarantine`, then `p=reject` after two clean weeks. Sedra-Core can add it on approval. | $0 | Yes | No |
| E5 | Email provider, sender, token, switch-on (PR #40, B2) | Cloudflare via PR #40 if Workers Paid is active (else Resend); `no-reply@sedra.one`; send-only token; set `SEDRA_EMAIL_PROVIDER` last | $0 up to 3,000/month; above that, or buying Workers Paid, needs approval | Yes | No |
| E6 | made.bh ownership | **ANSWERED 2026-11-30 (verified by Sedra-Core):** made.bh is a zone in the Sedra Cloudflare account, so it is owned. MD4 can proceed per its recommendation once approved. | $0 | n/a | No |
| E7 | Google web client for MCP sign-in | Create it in the iOS client's project | $0 | Yes | No |
| E8 | Apple Services ID for MCP sign-in | Create `com.sedra.web` under `com.sedra.app` | $0 | Yes | No |
| SF1 | Store policies and contact pages | Ship, server-rendered, no JavaScript | $0 | Yes | No |
| SF2 | Google and ACP-style product feeds | Ship, server-rendered; canonical links; no exact stock; checkout "not enabled" | $0 | Yes | No |
| SF3 | `llms.txt` per store | Ship; merchant-facing text only | $0 | Yes | No |
| SF4 | sedra.one sitemap index | Do not port the WIP; rebuild on the multi-domain registry | $0 | Yes | No |
| SF5 | Phone sign-in page on the web (Firebase scripts) | Do not ship; phone stays in the native app; ADR 0006 unchanged | $0 (SMS would be paid) | Yes | No |
| SF6 | `/s.js` add-to-cart script | Drop; the plain form already works | $0 | Yes | No |
| SF7 | Browsing improvements and colour scheme | Ship, server-rendered and CSS only | $0 | Yes | No |
| SF8 | Order relative to multi-domain (`website.ts`) | Land B5 after multi-domain, rebased onto it | $0 | Yes | No |
| CK1 | When to require customer sign-in by default (`SEDRA_SIGN_IN_REQUIRED_DEFAULT=1`, PR #39) | Only after customer sign-in works in production | $0 | Yes | No |
| CK2 | Keep "sign-in required" unenforced while no sign-in method is live | Yes, so customers are never locked out | $0 | Yes | No |
| IMG1 | Write derived catalog images to R2, and who runs the script (PR #41) | Approve, after a dry run reports expected storage and bandwidth savings; you (or the QA workflow) run it | $0 (R2 free tier) | Yes (sizes deletable; originals untouched) | No |
| IMG2 | When to set `CATALOG_IMAGE_SIZES=1` | Only after an apply run with 0 errors and a later dry run with 0 missing sizes | $0 | Yes | No |
| IMG3 | Default media allowance | 500 MB per business | $0 at current volume | Yes | No |
| N1 | Sedra-Apple notice for B3 (PR #34) | Approve: unpaid lists may get shorter | $0 | Yes | No |
| N2 | Sedra-Apple notice for B1 (PR #39) | Approve: checkout settings screen and route, `checkout` field, possible 401 `sign_in_required` | $0 | Yes | No |
| NA1 | Verified monthly included Claude API credit amount | Set it from the Anthropic Console figure; execution stays off until set (80% ceiling, 20% reserve decided) | Included credits only, no reload | Yes | No |
| NA2 | Default per-business cap and per-run cap | Keep $5 per business per month and $1 per run for the internal test phase | Inside the 80% ceiling | Yes | No |
| NA3 | First allow-listed internal test businesses | **APPROVED 2026-11-30:** exactly one explicitly allow-listed internal test business initially | $0 beyond the caps | Yes | No |
| NA4 | Plan limits for Sedra AI assignments | Keep 20 open and 10 recurring per business during the test phase; map to plans later | $0 | Yes | No |
| NA5 | Person's approval before costly runs | **APPROVED 2026-11-30:** configurable threshold, initially $0.25, checked against the estimated cost before a run starts; separate from the 80% ceiling | $0 | Yes | No |
| NA6 | Managed Agents (not ZDR-eligible) with merchant data | No. Evaluate only with synthetic data from internal test businesses | Inside the caps | Yes | No |

---

## 0. Current release blocker

### R0. Marketplace publishable key for core-acceptance

- **Question.** The onboarding release `2f7d34dfa6` runs core-acceptance. Its marketplace checks read the public
  tenant response of the Sedra Marketplace (`foulad-market`) with that store's publishable key. Provide the key as
  `QA_PK_FOULAD_MARKET`, or approve deploying with that one check unrunnable?
- **Recommendation.** Provide the key. It is a publishable (`pk_...`) key, public by design. Store it as a secret
  in the protected `production-qa` environment, so it sits with the other QA values and stays out of logs.
- **Rationale.** The check proves the marketplace still resolves and that test businesses stay out of it. Releasing
  without it leaves one production behaviour unverified.
- **Alternatives.** Deploy with the check marked unrunnable and run it later, accepting one unverified area.
- **Cost.** $0.
- **Architecture.** None. It is one more QA value next to the existing QA credentials.
- **Code today.** `foulad/tools/e2e/core-acceptance.mjs` on the release branch uses the `foulad-market` key for the
  marketplace tenant checks. Without the key, that check cannot run.

---

## 1. The five constitution corrections

Source: PR #36 (`docs/governance-ai-policy-2026-11-30`). It restores `foulad/docs/constitution.md` unchanged from
the WIP branch, amends §4 (AI and spending), and lists five places where the recovered text contradicts the code or
your rules. Each correction is a text change to the constitution only.

### C1. Role names: `staff` or `operator`

- **Question.** §7 lists the roles as "owner, manager, staff, viewer". The code and the app contracts use
  `operator`. Which name is right?
- **Recommendation.** Change the constitution to "owner, manager, operator, viewer". Keep `operator` everywhere.
- **Rationale.** The code, the API contracts, the MCP descriptions and the Sedra app already use `operator`.
  Renaming the code would break the additive-only API rule in the constitution itself (§1).
- **Alternatives.**
  - Rename the code to `staff`: a breaking API change that needs a version, an Apple release and migrations.
  - Show "Staff" as a display label in the app while keeping `operator` in the API: possible, and it is an app
    wording choice, not a constitution matter.
- **Cost.** $0.
- **Architecture.** None. The documentation matches the system.
- **Code today.** `authz.ts`: `Role = "viewer" | "operator" | "manager" | "owner"` with ranks 1 to 4.

### C2. Where secrets live

- **Question.** §7 says secrets live only in Railway variables, Wrangler secrets or gitignored files. ADR 0014
  adds protected GitHub Actions environments. Should the constitution list them?
- **Recommendation.** Yes. Amend §7: secrets live only in:
  - Railway variables;
  - Wrangler (Worker) secrets;
  - the protected GitHub environments **`production-qa`** (QA-only credentials, required reviewer, `foulad/main`
    only) and **`production-deploy`**;
  - cloud development environment secrets for non-production values;
  - gitignored local files.
  Never in the repository, logs or chat.
- **Rationale.**
  - Production acceptance runs in GitHub Actions (PR #32), so cloud sessions never hold production credentials.
    That is safer than copying them into sessions.
  - Protected environments give a reviewer gate and a branch restriction.
  - The Mac-only secrets file is lost, so a durable, audited home is needed.
- **Alternatives.**
  - Keep the old text and run production checks only from a trusted machine: there is no such machine now.
  - A private repository: on GitHub Free it has no environments or reviewers (PR #32 explains why it was rejected).
- **Cost.** $0. Environments and reviewers are free on a public repository.
- **Architecture.**
  - One more secret store to rotate.
  - Every workflow that uses it must be dispatch-only, pinned to `foulad/main`, with redacted logs (as PR #32
    does).
- **Code today.** PR #32 (not merged) adds the `foulad-production-acceptance` workflow using `production-qa`.
  `production-deploy` does not exist yet. You set up both environments, the reviewer and the secrets.

### C3. Developer sign-in in production

- **Question.** §7 says production developer sign-in is allowed for reserved test domains. Your rule says
  development authentication must never be reachable in production. Which applies?
- **Recommendation.** Your rule. Replace the sentence with: "Development authentication is never reachable in
  production. Production QA uses only the separate, narrowly scoped QA credential (hash-only, reserved test
  identities, test businesses only, audited)." Then the CI and acceptance suites switch to that credential.
- **Rationale.**
  - Today, a leak of the one development secret opens a sign-in path on production. The restrictions
    (reserved test emails, test businesses only, never platform admin) limit the damage but do not remove the path.
  - A QA-only credential can be rotated alone. It is stored only as a SHA-256 hash in Railway, and every session
    it creates is tagged and audited.
- **Alternatives.**
  - Keep the restricted developer sign-in (status quo).
  - No production QA at all: loses the production regression that gates every release.
- **Cost.** $0.
- **Architecture.**
  - Two clearly separated mechanisms: a development secret that works only in a positively identified local
    process, and a QA secret for production that is narrowly scoped.
  - The production regression suites need the QA secret through `production-qa` (C2).
- **Code today.**
  - Main: `POST /sedra/app/auth/dev` is enabled whenever `FOULAD_DEV_AUTH_SECRET` (32 or more characters) is set.
    In production (`NODE_ENV=production`) it accepts only reserved test addresses, never makes platform admins,
    and confines sessions to test businesses (`test-accounts.ts`).
  - Branch `feat/qa-scoped-auth` (commit `0046ec8401`, not merged) adds `qa-auth.ts`: the hash-only
    `SEDRA_QA_AUTH_SECRET_SHA256`, a development secret that is refused outside local development, sessions with
    provider `qa`, and audit tagging.

### C4. The `feeds.ts` adapter

- **Question.** §5 lists `feeds.ts` as the product-feed adapter. No such file exists. What should it say?
- **Recommendation.** Remove the file name. Say "product feeds (planned)". Add the real name when the feed lands
  (it is App Store item AS12, first in line).
- **Rationale.** The constitution must describe what exists. The developer portal follows the same rule.
- **Alternatives.** Build the feed first and keep the text: that couples a documentation fix to feature work.
- **Cost.** $0.
- **Architecture.** None now. When built, the feed is an adapter like the others (read-only `catalog:read`).
- **Code today.** No `feeds.ts` on main. A draft `apps/storefront/src/feeds.ts` (Google Merchant XML and a JSON
  feed) is preserved on `wip/main-checkout-2026-11-30` (group B5), not ported.

### C5. compat-check against production

- **Question.** "How to apply" step 3 says to run `compat-check.mjs` against production before and after deploying.
  Agents may not call production. Where should it run?
- **Recommendation.** In the `production-qa` workflow, before and after each deploy, with QA credentials only.
  Amend the text to say so.
- **Rationale.**
  - It keeps the check, which protects Sedra-Apple from breaking changes.
  - It removes production credentials and production calls from development sessions.
  - It gives one audited place with redacted logs.
- **Alternatives.**
  - Run it from the owner's machine: manual and not repeatable.
  - Drop it: loses the only automated "additive only" guard.
- **Cost.** $0 (GitHub Actions minutes on a public repository are free).
- **Architecture.** Release flow: merge, Railway deploys, the `production-qa` workflow runs compat-check and the
  regression. The release runbook (PR #32) describes it.
- **Code today.** `foulad/tools/e2e/compat-check.mjs` exists and has been run manually. The workflow in PR #32 runs
  the production checklist and regression; check that compat-check is in its suite list when you review PR #32.

---

## 2. AI Business Partner (Q1 to Q8)

Source: `foulad/docs/ai-business-partner.md` §9 on `feat/ai-business-partner-architecture` (`b5e053480a`, WIP,
not reviewed, not deployed). "Code today" means that branch; production has none of it.

### BP1. Memory access for AI connections

- **Question.** Should new AI connections get access to business memory by default, and should existing
  connections be offered it?
- **Recommendation.** New "Read only" connections get `memory:read`; new "Assistant" connections also get
  `memory:write`. Existing connections are **offered** the new access in the app, never given it automatically.
- **Rationale.**
  - Nobody gains access silently; the consent page shows the new scopes.
  - Deciding is never a scope (BP3), so `memory:write` only proposes.
- **Alternatives.**
  - Never by default (owner ticks it per connection): safest, more friction.
  - Grant to every connection automatically: silent widening, not recommended.
- **Cost.** $0.
- **Architecture.** Additive scope values in `GET /sedra/app/ai/permissions`. The app needs an "offer new
  permissions" action.
- **Code today.** `memory:read` and `memory:write` are in `ALL_SCOPES`. "Read only" gets every `*:read` scope;
  the operator preset gets both. Existing connections are unchanged. There is no offer flow yet.

### BP2. Memory about individual customers

- **Question.** Should assistants remember things about individual customers (for example a regular customer's
  delivery preference)?
- **Recommendation.** Not now. Business memory stays about the business, and personal data is removed before
  storage.
- **Rationale.** Customer data in a store that every connected assistant reads needs its own masking, deletion
  and privacy disclosure (the same minimum-necessary rule as Address v2).
- **Alternatives.** A separate customer-memory table linked to `customer`, masked in AI output and deleted with the
  customer.
- **Cost.** $0.
- **Architecture.** None now. Choosing the alternative later adds a table and a deletion hook.
- **Code today.** Every free-text field is screened. Emails, phone numbers, long digit runs, card numbers and IBANs
  are replaced, and the row records what was removed. Names are not detected.

### BP3. Who decides

- **Question.** Who may approve assistant proposals: decisions, objective status, policies, plans,
  recommendations and settings?
- **Recommendation.** Manager or owner, as built. Add an optional per-person `memory.decide` permission later if
  owners want to restrict it further.
- **Rationale.**
  - Deciding is always a person's act: an assistant's call becomes an approval request that runs as the approver,
    with the role checked again at execution.
  - These are business-plan choices; money actions keep their own permission checks.
- **Alternatives.** Owner only (tighter, slower for teams); the `memory.decide` permission now (more app work).
- **Cost.** $0.
- **Architecture.** None now. The permission is additive later.
- **Code today.** Seven deciding capabilities have `minRole: "manager"` and `humanApproval: true`. There is no
  `memory.decide` permission.

### BP4. Approval expiry

- **Question.** Approval requests expire after 24 hours. Is that right for assistant proposals?
- **Recommendation.** Keep 24 hours. The approval expires, but the proposal stays "proposed" and can still be
  decided in the app.
- **Rationale.**
  - Short-lived approvals avoid acting on stale intent.
  - An approval that runs after the item changed fails safely with a conflict.
- **Alternatives.** 7 days for business-memory approvals only.
- **Cost.** $0.
- **Architecture.** None.
- **Code today.** `APPROVAL_TTL_MS` is 24 hours for every capability.

### BP5. Tasks for assistants and people

- **Question.** May a task be owned by an assistant, and may an assistant give a task to a person without approval?
- **Recommendation.** Assistants may own tasks. An assistant giving a task to a **person**, or moving a person's
  task, needs approval.
- **Rationale.**
  - Without approval, an assistant could fill people's task lists unasked (a nuisance, and spam once task
    notifications exist).
  - This matches the decided "no automatic retries" and heartbeat rules for the shared assignment model.
- **Alternatives.** Allow both without approval (as built for new tasks); people-only tasks.
- **Cost.** $0.
- **Architecture.** One more approval path in the shared assignment model that Living Office and native execution
  use.
- **Code today.** Assignee types: person, assistant, role, unassigned. An assistant **can** create a new task for a
  person without approval (a gap). Only reassigning or cancelling a person's task is refused.

### BP6. Retention and "forget"

- **Question.** How long is old memory kept, and can an owner permanently delete an entry?
- **Recommendation.** Keep by default, with an optional per-business retention period (30 days to 10 years). Add an
  owner-only, audited "forget" that permanently deletes one entry and its history, for something stored by mistake.
- **Rationale.** "Forget" is needed when personal or secret data is stored by mistake. Assistants can never use it.
  Keeping by default preserves the audit trail.
- **Alternatives.** A fixed platform purge (for example 24 months); keep forever with no forget.
- **Cost.** $0 (small Postgres tables).
- **Architecture.** A people-only capability, listed as human-only. An export capability goes with it.
- **Code today.** `retention_days` setting exists (default: keep). The daily job purges only when a business sets
  it. No forget, no export.

### BP7. Sedra's own assistant: DECIDED

- **Decision.** Yes, native server-side execution, for internal test businesses first. The AI budget, heartbeat
  and retry rules are in "Already decided" at the top.
- **What it means.**
  - It uses the same capabilities, approvals and audit as MCP assistants.
  - Each specialist has its own identity per business, never a person's session.
  - A server-side allowlist refuses any other business before a model call.
  - Model calls count as product intelligence, inside the 80% budget with a 20% reserve and no auto-reload. Usage
    is measured per business, specialist, assignment and model. Tests use fakes, never the API.
- **Cost.** Inside the included Claude credits only, under the decided budget. No auto-reload, so no overage.
- **Architecture.**
  - Text to update: the design doc's "no LLM calls inside Sedra" and the constitution §4 (PR #36 already amends
    §4).
  - Living Office (specialists, `office.assignment.report`, personalization, notification origin) must be agreed
    with Sedra-Apple. It is a large shared contract.
- **Code today.** Not built. The branch makes no model call, and its scheduled review job is deterministic.

### BP8. Approval screen for business decisions

- **Question.** Does the app need a dedicated "business decision" approval screen?
- **Recommendation.** Not now. Use the generic approval screen with the new English and Arabic summaries. Plan a
  dedicated screen with Sedra-Apple after Living Office is agreed.
- **Rationale.** Same security either way, and no app change now.
- **Alternatives.** A dedicated approval kind now: a new enum value older app builds must handle, plus a screen.
- **Cost.** $0.
- **Architecture.** Additive later.
- **Code today.** The generic `config_change` kind with summaries for the eight `memory.*` approvals.

---

## 3. App Store and extension ecosystem (14)

Source: `foulad/docs/app-store.md` §18 on `feat/app-store-architecture` (`24954ebcd5`, WIP, unreviewed, not
deployed). The App Store makes no AI model call; recommendations are keyword matches.

### AS1. Third-party code

- **Question.** Where does third-party app code run?
- **Recommendation.** Only on the developer's own servers ("external"). Sedra sends them signed events and they call
  Sedra's API with a scoped key. Do not buy Workers for Platforms now.
- **Rationale.** No outside code ever runs in Sedra's backend or storefront. Outbound calls are guarded against
  internal-network abuse.
- **Alternatives.** Cloudflare Workers for Platforms for Sedra-hosted ("isolated") apps.
- **Cost.** $0. The alternative is **$25/month plus usage** and needs approval.
- **Architecture.** The app contract is HTTP-first, so an app can later move into Workers for Platforms without an
  API change.
- **Code today.** External delivery works. "Isolated" is reserved and refused.

### AS2. Who may install apps

- **Question.** Owner only, or managers too?
- **Recommendation.** Owner only.
- **Rationale.** Installing gives a third party access to business data, like adding a payment account.
- **Alternatives.** Managers with a per-person `apps.manage` permission.
- **Cost.** $0.
- **Architecture.** None. The alternative adds one permission.
- **Code today.**
  - Owner: install, activate, permissions, upgrade, uninstall, private apps.
  - Manager: settings and pause.
  - Operator: test events and retries.

### AS3. How public apps get their credentials

- **Question.** How does a published third-party app receive its key for a business?
- **Recommendation.** Standard OAuth 2.1 authorization code exchange on the existing MCP gateway (consent on the
  web).
- **Rationale.** It is standard and bound to one app and one business. The key never passes through a person or an
  AI. The connect-code alternative trains owners to paste codes into third-party sites.
- **Alternatives.** The connect-code pattern used for AI connections.
- **Cost.** $0 (existing Worker, KV and Durable Objects within included amounts).
- **Architecture.** The gateway gains an app-authorization flow next to the MCP one.
- **Code today.** Not built. Private apps get their key once through an owner-only route; calling it again rotates
  the key.

### AS4. App access for AI connections

- **Question.** Should AI connections see and propose App Store actions by default?
- **Recommendation.** The same rule as BP1: new connections by preset (read for all; propose for "Assistant");
  existing connections offered. The AI can only **propose**. Installing and every change is an approval that runs as
  the person.
- **Rationale.**
  - Discovery and comparison help merchants.
  - Secrets never pass through AI.
  - Apps can never receive business-memory scopes.
- **Alternatives.** Never by default.
- **Cost.** $0.
- **Architecture.** Additive scopes `apps:read` and `apps:write`.
- **Code today.** As recommended.

### AS5. Categories

- **Question.** Which categories does the App Store use?
- **Recommendation.** Your list plus `operations` (bookings, address intelligence) and `other`.
- **Rationale.** Existing Sedra modules need a home.
- **Alternatives.** Your list only.
- **Cost.** $0.
- **Architecture.** The app reads category labels (English and Arabic) from the API, so changes need no app release.
- **Code today.** Eleven categories: payments, accounting/ERP/CRM, shipping and delivery, marketing and
  communications, analytics, AI and MCP, sales channels, themes and components, hardware and devices, operations,
  other.

### AS6. App approval screen

- **Question.** Dedicated "install app" review screen, or the generic approval screen?
- **Recommendation.** Generic now. Its preview already shows what will be granted, the pricing model and an
  explanation. Decide a dedicated screen together with BP8.
- **Rationale.** No app change now.
- **Alternatives.** A dedicated `app_install` kind.
- **Cost.** $0.
- **Architecture.** Additive later.
- **Code today.** Generic `config_change`; `destructive` for uninstall.

### AS7. Plan gate for third-party installs

- **Question.** Should installing third-party apps require a plan feature?
- **Recommendation.** Yes: require the existing `features.ai_integrations`. Add a separate `features.app_store`
  only if priced plans need to separate them.
- **Rationale.** It limits third-party access to plans that already allow external integrations, with no new plan
  field.
- **Alternatives.** A new entitlement; no gate.
- **Cost.** $0. Plans are not charged today, so this is policy, not revenue.
- **Architecture.** A small check at install. The app shows the existing "upgrade plan" state.
- **Code today.** Recorded in the design, not enforced.

### AS8. Business country

- **Question.** Businesses have no stored country; the App Store assumes Bahrain. Add one?
- **Recommendation.** Yes. Add `country_code` at onboarding, default `BH`, editable by the owner.
- **Rationale.** The same field serves app availability, storefront network eligibility (MD4) and payment
  providers.
- **Alternatives.** Keep assuming Bahrain.
- **Cost.** $0.
- **Architecture.** An additive column and an optional field in the onboarding contract.
- **Code today.** Catalog entries list countries (default BH). The business itself has none.

### AS9. Delivering events to apps at scale

- **Question.** How are app events delivered as volume grows?
- **Recommendation.** The in-process job now (a Postgres outbox every minute, retries, auto-disable after 25
  failures). Move to Cloudflare Queues only when volume requires.
- **Rationale.** Simplest, already built and tested.
- **Alternatives.** Cloudflare Queues now.
- **Cost.** $0. Queues are included up to 1 million operations a month on Workers Paid (E3).
- **Architecture.** Delivery is at least once; apps deduplicate on the event id.
- **Code today.** In-process job. Only app lifecycle events are produced so far.

### AS10. Does Sedra sell apps

- **Question.** Should Sedra sell any apps itself?
- **Recommendation.** Not now. The App Store shows free, included and developer-billed apps as information only,
  with no prices or buy buttons.
- **Rationale.**
  - Live payments are off.
  - Apple's rules (3.1.1 in-app purchase; 3.2.2 on app-store-like interfaces) make selling add-ons in the iOS app a
    separate review question.
- **Alternatives.** In-app purchase on iOS; Sedra billing outside the app.
- **Cost.** $0.
- **Architecture.** None now. Selling later adds app plans, subscriptions and invoices through the existing billing
  module.
- **Code today.** Pricing metadata only. No charges.

### AS11. Revenue share and listing fees

- **Question.** What do third-party developers pay?
- **Recommendation.** Decide later, after AS10 changes.
- **Rationale.** Nothing is sold, so there is nothing to share.
- **Alternatives.** Set percentages now.
- **Cost.** $0.
- **Architecture.** When decided, the rate is stored on each sale, as marketplace commission is.
- **Code today.** None.

### AS12. First integrations for Bahrain

- **Question.** Which external integrations come first?
- **Recommendation.**
  1. Google Merchant Center product feed: free, read-only, and the draft exists.
  2. WhatsApp Business notifications through the merchant's **own** account (the merchant pays Meta).
  3. A local courier, once one offers an API.
  4. Zoho Books or Odoo.
- **Rationale.** Most useful first, at no cost to Sedra.
- **Alternatives.** Any order you prefer.
- **Cost.** $0 to Sedra, as long as each is billed to the merchant by the provider.
- **Architecture.** Each is an external app with least-privilege scopes. None gets payment scopes.
- **Code today.** Three first-party entries are "planned" (not installable).

### AS13. Developer programme

- **Question.** What are the developer terms, review time and certification tiers?
- **Recommendation.** Private apps only for now (a merchant's own integrations work fully). Write the terms, review
  checklist and privacy rules before accepting any public app. Defer certification tiers.
- **Rationale.** No public third-party app reaches merchants without review.
- **Alternatives.** Open public submissions now.
- **Cost.** $0.
- **Architecture.** A submission and review API later.
- **Code today.** No submission API. Private app registration works.

### AS14. "Coming soon" entries in TestFlight

- **Question.** Should planned apps appear as "Coming soon"?
- **Recommendation.** Hide them.
- **Rationale.** App Review dislikes placeholder features, and Sedra shows only what works.
- **Alternatives.** Show them with a badge.
- **Cost.** $0.
- **Architecture.** None.
- **Code today.** Hidden unless a caller asks for them (`include_planned` defaults to false).

---

## 4. Multi-domain storefronts (7)

Source: `foulad/docs/multi-domain-storefronts.md` §17 on `feat/multi-domain-storefronts` (`c736547b25`, slice 1
ready for QA, not deployed).

### MD1. Refuse merchant subdomains and deploy slice 1

- **Question.** May we tell Sedra-Apple that adding `<name>.sedra.one` (or any platform-domain subdomain) is now
  refused, and deploy slice 1 after that?
- **Recommendation.** Yes, in this order:
  1. Sedra-Apple notice;
  2. QA;
  3. a read-only production check (through the QA workflow) that no current address uses a newly reserved word;
  4. deploy.
- **Rationale.** Production today still accepts `<label>.sedra.one` without ownership proof, against your rule "no
  merchant subdomains on platform domains". It also prevents takeover of platform service names.
- **Alternatives.** Hold slice 1.
- **Cost.** $0.
- **Architecture.** A new platform-domain registry (no domain hard-coded) and shared slug and routing rules.
  Sedra-Apple behaviour change:
  - 409 with reason `platform_subdomain_reserved`;
  - 400 for the apex;
  - the app hides any "free subdomain" option;
  - existing subdomain rows keep working.
- **Code today.** On the branch: refusal implemented, 21 routing tests, smoke-tested on a cloned database. Main
  still accepts subdomains.

### MD2. Sales channel per network

- **Question.** When a store appears on several networks (sedra.one, made.bh), does each get its own sales channel?
- **Recommendation.** No. One shared channel per business, and each order records which storefront it came from. A
  dedicated channel only when a network sells a subset of products.
- **Rationale.** One catalog, one stock and one order book with no drift. Reports still split by storefront.
- **Alternatives.** One channel per network, always: more keys, product links and drift.
- **Cost.** $0.
- **Architecture.** `order.metadata.sedra_storefront` becomes a reporting dimension. Stock reservations prevent
  overselling across channels.
- **Code today.** Not built (slice 2). The marketplace already uses the dedicated-channel pattern.

### MD3. Default content on a second network

- **Question.** Does a store on a second network copy the main store or stand alone?
- **Recommendation.** Copy by default ("mirror"): the same storefront, with search engines pointed to the main URL.
  A merchant picks "independent" for a different language, country or assortment.
- **Rationale.** It avoids duplicate-content penalties in search, and the pages still work for shoppers on that
  network.
- **Alternatives.** Independent by default.
- **Cost.** $0.
- **Architecture.** Canonical and hreflang rules per membership.
- **Code today.** The canonical and hreflang helpers exist on the branch. Memberships are slice 2.

### MD4. made.bh settings

- **Question.** How should made.bh run as a network?
- **Recommendation.**
  - Keep it "planned" (serves nothing) until you confirm E6.
  - Then: membership by **application** (Platform Admin reviews), country BH, languages Arabic and English
    (Arabic default).
  - **No fees** while live payments are off.
- **Rationale.** A curated start at no cost.
- **Alternatives.** Automatic membership; invite-only; fees.
- **Cost.** $0. The zone is on the Free plan; no domain purchase.
- **Architecture.** A registry row plus a Worker route when activated.
- **Code today.** No made.bh row. A cloned-database test confirmed `*.made.bh` subdomains are refused.

### MD5. Retire foulad.sedra.one and midad.sedra.one

- **Question.** Retire the two old per-brand subdomains?
- **Recommendation.** Yes. Permanent redirects to `sedra.one/fouladstore` and `sedra.one/midadstore`; remove the
  Workers after 30 days without traffic.
- **Rationale.** It removes the last merchant subdomains and two Workers.
- **Alternatives.** Keep them.
- **Cost.** $0 (a Worker change, no DNS change).
- **Architecture.** The legacy subdomain branch in customer sign-in can then be removed.
- **Code today.** Both Workers are live (about 1,700 and 1,950 requests in November).

### MD6. Slug per network

- **Question.** May a store use a different short name on each network?
- **Recommendation.** Yes. The default is the same name; up to 5 old names redirect.
- **Rationale.** A name may be taken on one network but free on another.
- **Alternatives.** One name everywhere.
- **Cost.** $0.
- **Architecture.** Slugs are unique per network and domain.
- **Code today.** Shared slug rules exist. Memberships are slice 2.

### MD7. Storefront analytics

- **Question.** Count page views, or orders only?
- **Recommendation.** Orders only for now. Add a free server-side page-view counter later, with aggregate counts and
  no personal data, after a line in the privacy text.
- **Rationale.** sedra.one promises no cookies, scripts or tracking.
- **Alternatives.** A counter now; Cloudflare Web Analytics (adds a script, not recommended).
- **Cost.** $0.
- **Architecture.** The storefront Worker would count, not the browser.
- **Code today.** No page-view counting. Test businesses are excluded from reports.

---

## 5. Cloudflare security and email configuration

Sources:

- `foulad/docs/cloudflare-capability-audit.md` (branch `docs/cloudflare-capability-audit`);
- the detailed plan `api-behind-cloudflare.md`;
- the checklist `auth-configuration-remaining.md` (both in this folder);
- PR #40.

Facts marked "verify in dashboard" could not be confirmed with the audit's read-only access.

### E1. Put api.sedra.one behind Cloudflare

- **Question.** Should the API get Cloudflare's protection (DDoS, firewall rules, rate limiting)? Today it is not
  behind Cloudflare at all.
- **Recommendation.** Yes, but only after E2 is deployed. Follow the 11-step plan in `api-behind-cloudflare.md`:
  1. read-only inventory;
  2. rehearsal on a test hostname;
  3. backend change;
  4. secret header rule;
  5. per-hostname settings;
  6. rehearsal tests;
  7. rules in log mode;
  8. Sedra-Apple notice;
  9. switch;
  10. enforce;
  11. aftercare.
  Free-plan features only:
  - **Bot Fight Mode stays off** (on Free it is zone-wide and cannot be skipped);
  - no challenges on the API, only blocks;
  - caching bypassed for the API;
  - the one free rate limiting rule on email sign-in code requests.
- **Rationale.** Main risks and their handling:
  - **Client IPs collapse onto Cloudflare's** and users share rate limits (handled by E2 first).
  - **Railway's certificate renewal behind the proxy is unconfirmed** (rehearse first, track expiry; stopgap SSL
    "Full").
  - **Webhooks, the iOS app and MCP must never be challenged** (handled by the settings and log mode).
  - **The Free plan cuts responses idle for 100 s** (none today; streaming lives on mcp.sedra.one).
  - **Possible certificate pinning in the iOS app** (Sedra-Apple must confirm before the switch).
- **Alternatives.**
  - Stay DNS-only (no edge protection; Core's own limits only).
  - Cloudflare Pro for the full managed firewall: a paid zone plan, needs approval, not recommended.
- **Cost.** $0 on the Free plan. Pro would be a recurring charge and needs approval.
- **Architecture.**
  - Cloudflare becomes the API's front door.
  - Rollback is setting the record back to DNS-only, effective in about 5 minutes. The backend works in both
    states.
  - The go/no-go checklist is in the plan.
- **Code today.** Nothing configured. Core trusts `x-real-ip` (proven to be overwritten by Railway) and refuses
  `cf-connecting-ip` as a trusted header on purpose.

### E2. Backend change for the real client IP

- **Question.** May we build the change that lets Core read the real client IP from Cloudflare safely?
- **Recommendation.** Yes. Core trusts `CF-Connecting-IP` only when all of these hold:
  - `SEDRA_CLOUDFLARE_EDGE=1`;
  - the connecting address is in Cloudflare's published ranges;
  - a secret header added by Sedra's own zone rule matches `SEDRA_EDGE_AUTH_SECRET`.
  Otherwise it behaves exactly as today. Ship it, with tests, **before** the DNS switch.
- **Rationale.**
  - Without the ranges check, anyone reaching Railway directly could choose their own IP.
  - Without the secret, any Cloudflare customer could route traffic through their own zone.
  - With both, rollback is safe.
- **Alternatives.** Set the trusted header to `cf-connecting-ip` (unsafe; the code refuses it); ranges only; secret
  only.
- **Cost.** $0. The Transform Rule that adds the header is on the Free plan (verify the count in the dashboard).
- **Architecture.**
  - A new IP source, "cloudflare", in `client-ip.ts`.
  - A constant list of Cloudflare ranges, refreshed monthly.
  - Two secrets during rotation.
  - The MCP gateway's signed client IP still wins.
- **Code today.** `client-ip.ts` order: gateway-signed IP, then the configured header (`x-real-ip`), then the
  right-most forwarded entry, then the socket. Not built.

### E3. Workers Paid

- **Question.** Is the Cloudflare account on Workers Paid?
- **Recommendation.** Confirm it in Cloudflare, Billing, Subscriptions (read-only). If it is **not** active, stop:
  buying it is new spending and needs a separate decision.
- **Rationale.** Email to arbitrary recipients (E5) and the included Queues amounts depend on it. Strong indirect
  evidence says it is active (Worker CPU times above the Free limit; the cost report).
- **Alternatives.** None. It is a fact to confirm.
- **Cost.** $5/month if already active (existing spend, not new). Buying it would be new spending (approval).
- **Architecture.** The plan is account-wide and shared with Midad, Dudo and Foulad web, including the 3,000
  included emails.
- **Code today.** Not readable with the audit's token.

### E4. DMARC for sedra.one

- **Question.** sedra.one has no DMARC record. Email onboarding adds a strict one (`p=reject`) if none exists. What
  policy do we want?
- **Recommendation.** Before onboarding, create `v=DMARC1; p=quarantine; adkim=r; aspf=r;
  rua=mailto:dmarc@sedra.one`, plus an Email Routing rule for `dmarc@sedra.one`. Move to `p=reject` after two clean
  weeks of reports.
- **Rationale.** It protects the domain from spoofing without losing mail if anything else sends as `@sedra.one`
  during the first weeks.
- **Alternatives.** Accept the automatic `p=reject` now (fine if only Cloudflare will ever send as `@sedra.one`);
  `p=none` (monitor only, weak).
- **Cost.** $0 (a DNS record).
- **Architecture.** The apex MX and SPF used by Email Routing are unchanged.
- **Code today.** No DMARC record (public DNS, 2026-11-29/30).

### E5. Email provider, sender, token and switch-on (also answers PR #40, B2)

This one item answers both the Cloudflare email question and the decisions PR #40 asks for. It is not asked twice.

- **Question.** Four parts:
  1. Which provider sends sign-in codes and notifications: Cloudflare Email Service or Resend?
  2. Which sender address?
  3. What token scope?
  4. When is `SEDRA_EMAIL_PROVIDER` set?
- **Recommendation.**
  1. **Provider: Cloudflare Email Service** (your stated preference), through the inert adapter in PR #40
     (Cloudflare REST API). It is conditional on E3: Workers Paid must already be active. Workers **Free** sends
     only to verified addresses in the account, so real customers would get `recipient_plan_restricted`.
  2. **Sender:** `SEDRA_EMAIL_FROM=Sedra <no-reply@sedra.one>`. Separate senders (`orders@`, `support@`) come later,
     when notifications and support replies are added.
  3. **Token:** a custom API token `CLOUDFLARE_EMAIL_API_TOKEN` with only **Account, Email Sending, Edit** on the
     Sedra account. No zone or other permissions. Stored only in Railway. `CLOUDFLARE_EMAIL_ACCOUNT_ID` is not
     secret.
  4. **Switch-on:** set `SEDRA_EMAIL_PROVIDER=cloudflare` last, after all of these:
     - PR #40 is merged and deployed;
     - Workers Paid is confirmed (E3);
     - DMARC is decided (E4);
     - sedra.one is onboarded in Email Sending with all records healthy;
     - one test code sent to your own address shows `spf=pass`, `dkim=pass` and `dmarc=pass`.

  Later hardening: the audit's `sedra-email` Worker, so no Cloudflare token is in Railway and Core can request only
  fixed templates.
- **Rationale.**
  - No new vendor or account, and no recurring cost inside Workers Paid.
  - The adapter is already tested and changes nothing until chosen: setting the Cloudflare variables alone does
    nothing, and there is no silent fallback.
  - The send-only token limits a leak to sending mail.
- **Alternatives.**
  - **Resend:** works with today's code. It is an external vendor with a free tier of 3,000 a month and 100 a day,
    needs its own DNS records and API key, and is set with `SEDRA_EMAIL_PROVIDER=resend` plus `RESEND_API_KEY`.
    Use it if Workers Paid is **not** active and you do not want to buy it.
  - The `sedra-email` Worker first: safer token handling, about one more day of work.
- **Cost.**
  - Cloudflare on Workers Paid: $0 up to 3,000 emails a month per account. The allowance is shared with Midad, Dudo
    and Foulad web if they send.
  - Above that, $0.35 per 1,000, which **needs approval**. Set a usage alert.
  - Buying Workers Paid if it is not active: $5 a month, **approval**.
  - Resend free tier: $0.
  - Email Sending is beta, and a launch spike could hit the starting daily quota. The connect code and Apple and
    Google sign-in remain fallbacks.
- **Architecture.**
  - Email becomes a replaceable adapter. The provider is chosen explicitly, with no automatic fallback.
  - Railway variables: `SEDRA_EMAIL_PROVIDER`, `SEDRA_EMAIL_FROM`, `CLOUDFLARE_EMAIL_ACCOUNT_ID`,
    `CLOUDFLARE_EMAIL_API_TOKEN`, or `RESEND_API_KEY` for Resend.
- **Code today.** Main supports Resend only and it is not configured, so production refuses to send email and the
  sign-in page hides email codes. PR #40 (`feat/email-provider-adapter`) is not merged.

### E6. made.bh ownership

- **Question.** Is made.bh Sedra's domain, with its registration current, and will its zone stay on Sedra's
  Cloudflare account?
- **Recommendation.** Please confirm all three. Until then made.bh stays "planned" (MD4).
- **Rationale.** A network must not go live on a domain whose ownership or renewal is uncertain.
- **Alternatives.** Use only sedra.one for now.
- **Cost.** $0. Domain renewal is an existing cost, if any; nothing new is bought.
- **Architecture.** Nothing until activation.
- **Code today.** The zone is in the account on the Free plan (audit). No registry row.

### E7. Google web client for MCP direct sign-in

- **Question.** Create the Google web sign-in client so merchants can connect Claude or ChatGPT with "Continue with
  Google"?
- **Recommendation.** Yes, in the Google Cloud project of the iOS client (project `159424665790`):
  - type "Web application";
  - JavaScript origin `https://mcp.sedra.one`;
  - redirect URI `https://mcp.sedra.one/authorize/google`.
  Then add the id to Core `GOOGLE_AUDIENCES` **first**, then set the gateway `GOOGLE_WEB_CLIENT_ID`.
- **Rationale.** The same project means the same consent brand. The same Google account maps to the same Sedra user.
- **Alternatives.** Keep the connect code only (works, more steps for merchants).
- **Cost.** $0.
- **Architecture.**
  - The gateway shows the button only when both sides are configured.
  - The docs in the portal branch stay unpublished until this and E8 are verified in production (decided).
- **Code today.** Gateway and Core support it on main (fixed redirect URI, nonce-bound). The client does not exist.

### E8. Apple Services ID for MCP direct sign-in

- **Question.** Create the Apple Services ID so merchants can use "Continue with Apple" on the web?
- **Recommendation.** Yes:
  - Services ID `com.sedra.web`;
  - primary App ID `com.sedra.app`;
  - domain `mcp.sedra.one`;
  - return URL `https://mcp.sedra.one/authorize/apple`.
  Then add it to Core `APPLE_AUDIENCES` **first**, then set the gateway `APPLE_SERVICES_ID`.
- **Rationale.** It groups with the app, so the same Apple ID should reach the same Sedra user. Verify once; if a new
  empty account appears, stop and report.
- **Alternatives.** Connect code only.
- **Cost.** $0 (existing Apple Developer membership).
- **Architecture.** No Apple key is needed for MCP. Shopper web sign-in, later, reuses the same Services ID plus a
  key.
- **Code today.** Supported on main. The Services ID does not exist.

---

## 6. Storefront architecture (B5)

Sources:

- `foulad/docs/storefront-recovery-b5.md` on branch `docs/storefront-recovery-b5` (assessment of WIP group B5 from
  `wip/main-checkout-2026-11-30`, `f838a06ad8`; nothing ported);
- ADR 0006 on `foulad/main`.

**The rule.** ADR 0006 (accepted): storefronts are server-rendered HTML with plain forms, which allows the content
security policy `script-src 'none'`. Every store shares the `sedra.one` origin under `/<address>`, so "no script"
is a tenant-isolation control. A bug that lets a merchant inject HTML cannot run code in another store's pages. The
default for every B5 question below keeps ADR 0006 intact.

**Code today (main).** The storefront Worker (`apps/storefront`) sends `script-src 'none'`. It has none of the B5
features: no `/policies`, `/contact`, feeds, `llms.txt`, browse options, colour scheme or phone page. The sedra.one
site Worker has no sitemap index. All B5 code exists only on the WIP branch, kept as an archive.

### SF1. Store policies and contact pages

- **Question.** Add a `/policies` page (shipping, returns, privacy, terms, live delivery options and payment facts)
  and a `/contact` page (WhatsApp, phone, email, address) to every store?
- **Recommendation.** Yes, as server-rendered pages with no JavaScript (branch `feat/storefront-policies-contact`).
  Conditions:
  - Delivery lines use the B4 truthful rule: an unpriced option is never shown as "Free"
    (`lib/foulad/website-claims.ts`).
  - Port it after multi-domain lands (SF8).
- **Rationale.**
  - Shoppers and marketplaces expect policy and contact pages, and product pages link to them.
  - Fully compatible with ADR 0006.
- **Alternatives.** Policies as plain footer text only; postpone.
- **Cost.** $0.
- **Architecture.**
  - An additive `policies` field in the website config (`SiteConfig`).
  - Sedra-Apple notice: new optional website fields to edit in the app.
- **Code today.** Not on main. On the WIP branch, in `storefront/index.tsx` and `website.ts`.

### SF2. Product feeds (Google Merchant Center and an ACP-style JSON feed)

- **Question.** Publish `/feeds/google.xml` and `/feeds/products.json` per store?
- **Recommendation.** Yes, server-rendered (branch `feat/storefront-feeds`), with these conditions:
  - item links use the canonical `website_url`, not the request origin (multi-domain mirrors point to the primary);
  - **no exact stock**: publish only in stock or out of stock;
  - the JSON feed keeps `enable_checkout: false` and says "not enabled" until a real integration is approved.
  This is also App Store item AS12 (Google Merchant Center first) and fixes constitution item C4.
- **Rationale.**
  - Free reach for merchants (Google Shopping listings) from public Store API data only.
  - Feeds are data files, not pages, so ADR 0006 is unaffected.
- **Alternatives.**
  - Google feed only.
  - Exact stock as a per-merchant opt-in.
  - Postpone.
- **Cost.** $0 (Worker requests within the included amounts).
- **Architecture.** A feeds adapter in the storefront Worker, cached per store. It names the real file for C4.
- **Code today.** Not on main. The WIP has `storefront/src/feeds.ts`, which publishes `inventory_quantity` (to be
  removed).

### SF3. `llms.txt` per store

- **Question.** Serve a plain-text `/llms.txt` summarising the store for AI assistants?
- **Recommendation.** Yes (with SF2). Merchant-facing content only: name, description, and links to policies, the
  feed and the sitemap. No internal routes, contracts or engineering rules (owner rule). Use canonical links.
- **Rationale.** It helps AI shopping assistants find the store at no cost. It is a text file, so ADR 0006 is
  unaffected.
- **Alternatives.** Skip it.
- **Cost.** $0.
- **Architecture.** None beyond one route.
- **Code today.** Not on main. On the WIP branch (`storefront/index.tsx`).

### SF4. sedra.one sitemap index

- **Question.** Port the WIP's sitemap index of every sedra.one store?
- **Recommendation.** Do not port the WIP. Rebuild it on the multi-domain membership registry, after multi-domain
  slice 2 (branch `feat/platform-sitemap-index`):
  - one index per network;
  - only self-canonical memberships;
  - no hard-coded hosts.
- **Rationale.** The WIP version reads `foulad_website.address` and hard-codes `api.sedra.one` and `sedra.one`. It
  would list stores that multi-domain marks as non-canonical (mirrors), and would have to be redone for made.bh.
- **Alternatives.** Port the WIP now and rewrite it later (double work, wrong canonical signals meanwhile).
- **Cost.** $0.
- **Architecture.** It comes from the registry (multi-domain §8). The backend route name `/sedra/sites/directory`
  must be agreed against the reserved network path `directory`.
- **Code today.** Not on main. On the WIP branch (`apps/site/src/index.ts` plus `GET /sedra/sites/directory`).

### SF5. Phone sign-in page on the web

- **Question.** Add the `/account/phone` page that signs shoppers in with Firebase phone codes?
- **Recommendation.** No, not now. Keep ADR 0006 unchanged. Phone sign-in stays in the native app; the web uses
  email, Apple and Google.
- **Rationale.**
  - The page loads Google's Firebase SDK and reCAPTCHA (scripts from `gstatic.com`, `google.com`,
    `apis.google.com`, `recaptcha.net`, frames from `firebaseapp.com`) under the **shared** `sedra.one` origin, on
    a sign-in page. That is the riskiest place for third-party script.
  - It also depends on real SMS, which is paid and not approved (Firebase Blaze).
- **Alternatives.**
  - Later, a new ADR for one sign-in page with third-party scripts on a **separate origin** (for example an
    accounts host), after Firebase and SMS are approved.
  - A server-side phone verification without client script: would need a different SMS provider (paid).
- **Cost.** $0 now. Real SMS is a per-message cost and needs approval.
- **Architecture.** Unchanged. The alternative adds an origin and an ADR.
- **Code today.** Not on main. On the WIP branch (`storefront/account.tsx`, the backend `phone_web` provider
  field). Merchant phone verification in the app exists on main but is off (`SEDRA_PHONE_VERIFICATION` unset).

### SF6. `/s.js` add-to-cart script

- **Question.** Add the small script that adds to cart without leaving the page, updates the cart badge and adds a
  share button?
- **Recommendation.** Drop it. The plain add-to-cart form already works.
- **Rationale.** It changes `script-src 'none'` to `'self'` on **every** store page. Any script served from
  `sedra.one` would then run in every store, which removes the defence that makes HTML-injection bugs harmless.
- **Alternatives.** A new ADR allowing exactly one first-party, hash-pinned script (`script-src 'sha256-...'`) with
  no merchant-controlled input, reviewed by QA for the shared origin.
- **Cost.** $0.
- **Architecture.** Unchanged. The alternative amends ADR 0006 and the multi-domain shared-origin rules.
- **Code today.** Not on main. On the WIP branch (`/s.js`, `ENHANCE_JS`, `address.ts` script prefixing).

### SF7. Browsing improvements and colour scheme

- **Question.** Add the browsing improvements and the colour scheme option?
  - Browsing: sort, "in stock" filter, stock-aware cards, search suggestions, recent searches and recently viewed
    (HttpOnly cookies), related products, product structured data.
  - Colour scheme: light, automatic or dark.
- **Recommendation.** Yes. All server-rendered or CSS only (`feat/storefront-browse`,
  `feat/storefront-color-scheme`).
- **Rationale.**
  - Better shopping with no script: suggestions use the HTML `<datalist>` element; dark mode uses CSS
    `prefers-color-scheme`.
  - ADR 0006 intact.
- **Alternatives.** Postpone.
- **Cost.** $0.
- **Architecture.**
  - Two HttpOnly cookies, path-scoped to the store (as multi-domain requires).
  - An additive `branding.color_scheme` field, with a Sedra-Apple notice.
- **Code today.** Not on main. On the WIP branch.

### SF8. Overlap with multi-domain (`website.ts`) and order

- **Question.** In what order do B5 and multi-domain land, given they touch the same files?
- **Recommendation.** Multi-domain slice 1 first (MD1). Then the B5 branches, each rebased onto it. The sitemap
  index (SF4) waits for multi-domain slice 2.
- **Rationale.** The overlaps:
  - **`lib/foulad/website.ts`:** multi-domain changes the reservation and domain logic; B5 adds `policies` and
    `color_scheme` to `SiteConfig`. Different hunks, but the same file in the same release window.
  - **`apps/storefront/src/address.ts`:** multi-domain changes the cache keys to `host|slug`. B5's script
    prefixing is dropped with SF6.
  - **Canonical URLs:** feeds and `llms.txt` must use multi-domain's canonical rules (SF2, SF3).
  - **Path names:** multi-domain reserves `directory`, `feed` and `sitemaps` as network pages (SF4).
- **Alternatives.** B5 first: multi-domain would then have to be re-tested and re-fitted against B5's changes.
- **Cost.** $0.
- **Architecture.** One storefront engine and one source of canonical URLs.
- **Code today.** Multi-domain slice 1 is on `feat/multi-domain-storefronts` (awaiting QA). B5 is unported.

## 7. Ported WIP groups (B1, B3, B6) and Sedra-Apple notices

Sources: the descriptions of PR #39 (B1), PR #41 (B6) and PR #34 (B3). The B2 email decisions are answered by E5;
the B5 decisions by section 6 (SF5 phone sign-in, SF6 `/s.js`).

### CK1. When to require customer sign-in by default (B1)

- **Question.** PR #39 lets each business require customers to sign in before ordering. The platform default stays
  "guest checkout allowed" until `SEDRA_SIGN_IN_REQUIRED_DEFAULT=1` is set. When should it be set?
- **Recommendation.** Only after customer sign-in works in production: at least one method (email codes, Apple or
  Google on the web) is live and tested end to end through the QA workflow. Until then, leave it unset. A business's
  own explicit choice always wins over the default.
- **Rationale.** Requiring sign-in before shoppers can sign in would stop orders. Merchants who want it can still opt
  in per business once a method is live.
- **Alternatives.**
  - Never switch the default; per-business opt-in only.
  - Switch immediately (blocked by CK2's fail-safe anyway).
- **Cost.** $0. Sign-in methods depend on E5 (email) and E7/E8 plus shopper web sign-in, all $0 within the plans
  above.
- **Architecture.**
  - The rule is enforced in Core at cart completion, so every channel obeys it: the website, the app, MCP and the
    Agent API.
  - The public store tenant response tells clients which sign-in methods exist.
- **Code today.**
  - Main: no checkout sign-in policy; every order may be a guest order.
  - PR #39 (not merged): `checkout-policy.ts`, `checkoutSignInGuard`, the capabilities `checkout.settings.get` and
    `checkout.settings.set` (the latter needs approval for AI), and the app route `checkout-settings`. The default
    stays "guest allowed".

### CK2. "Sign-in required" while no sign-in method is live (B1)

- **Question.** If a business requires sign-in but no customer sign-in method is live, should checkout be blocked?
- **Recommendation.** No. Keep the fail-safe as built:
  - sign-in is not enforced, reported as `not_enforced_reason: "no_sign_in_method_live"`;
  - setting `guest_checkout=false` is refused with `invalid_input` while no method is live.
- **Rationale.** Customers are never locked out of ordering by a configuration gap.
- **Alternatives.** Enforce anyway (orders stop until sign-in is configured).
- **Cost.** $0.
- **Architecture.** The enforcement depends on live provider configuration (`customerProviders()`), so turning on a
  sign-in method can start enforcement for businesses that opted in. The app should show this state.
- **Code today.** Implemented in PR #39 (new in porting, not in the WIP). Not on main.

### IMG1. Writing derived catalog images to R2, and who runs it (B6)

- **Question.** May responsive WebP sizes (480, 960 and 1600 px) be generated from imported product photos and
  written to the existing media R2 bucket? Who runs the script?
- **Recommendation.** Approve, in this order:
  1. A **dry run first** (the default), whose report you review. It must show the number of images, the expected
     extra storage and the expected bandwidth saving per page view. That is your condition before any production
     asset is modified.
  2. The apply run (`SEDRA_CATALOG_IMAGES_APPLY=1`), optionally limited with `SEDRA_CATALOG_IMAGES_TENANTS` and
     `SEDRA_CATALOG_IMAGES_MAX`.
  Who runs it: you, or the protected `production-qa`/`production-deploy` workflow with a reviewer. Never a
  development session, and never automatically at deploy.
- **Rationale.**
  - Phones currently download full-size photos.
  - Originals and product records are never changed: the ingest only accepts the `-w480/-w960/-w1600.webp` names.
  - The script is a manual operator step, not a deploy-time migration.
- **Alternatives.**
  - Cloudflare Image Transformations: 5,000 free a month, then $0.50 per 1,000. Not recommended (audit §5.5).
  - Do nothing.
- **Cost.** $0. R2 storage stays within the 10 GB free tier (Sedra uses about 275 MB of the account's 3.7 GB; three
  WebP sizes are much smaller than the originals). Writes and reads stay far below the free operation counts. The
  dry run must confirm this before applying.
- **Architecture.** The media Worker's ingest accepts only the size names. The storefront offers `srcset` only when
  IMG2's flag is set, and the original always stays the `src`.
- **Code today.**
  - Main: no derived catalog images.
  - PR #41 (not merged): `catalog-images.ts`, `scripts/optimise-catalog-images.ts` (dry run by default, never run),
    the media Worker pattern and the storefront gate.
  - Note: ADR 0006 is unaffected, because `srcset` is HTML, not script.

### IMG2. When to turn on catalog image sizes (B6)

- **Question.** When should `CATALOG_IMAGE_SIZES=1` be set on the storefront Workers?
- **Recommendation.** Only when both hold:
  - the apply run reported **0 errors**;
  - a **later dry run** reports **`missing_sizes: 0`**.
- **Rationale.** Setting it earlier would show broken images for products without generated sizes.
- **Alternatives.** Per-store enablement (more code); never.
- **Cost.** $0.
- **Architecture.** A Worker variable. Unset means exactly today's behaviour; unsetting it again is an instant
  rollback.
- **Code today.** PR #41 gates `srcset` on the variable; it is unset by default.

### IMG3. Default media allowance (B6)

- **Question.** Confirm 500 MB as the default media storage allowance per business.
- **Recommendation.** Confirm 500 MB. Plans may set more (`limits.media_storage_mb`).
- **Rationale.**
  - It matches what is enforced today, so nobody is affected.
  - 20 businesses at the full allowance would use the whole free R2 tier together with the account's other
    projects. Watch it as businesses grow.
- **Alternatives.** 250 MB (tighter, protects the free tier longer); 1 GB (more generous, may reach paid R2 storage
  sooner).
- **Cost.** $0 at current volume. R2 beyond 10 GB costs about $0.015 per GB-month, which needs approval when
  approached.
- **Architecture.** The allowance becomes visible in the entitlement catalog, so the app and admins can show it.
- **Code today.**
  - Main: `media-library.ts` enforces a hard-coded `DEFAULT_ALLOWANCE_MB = 500` (or the plan's value).
  - PR #41 moves the default into the entitlement catalog.

### N1. Sedra-Apple notice for B3: unpaid lists may get shorter

- **Question.** Approve telling Sedra-Apple about PR #34?
  - Canceled orders and reservations no longer appear in "not paid" or "partially paid" transaction lists.
  - A new optional `include_canceled=true` brings them back.
- **Recommendation.** Approve the notice, then merge and deploy PR #34 after QA.
- **Rationale.** A canceled order is never "waiting for payment". The input is additive and the response shape is
  unchanged, so the app needs no change; only counts may drop.
- **Alternatives.** Hold the change.
- **Cost.** $0.
- **Architecture.** The same rule applies to the MCP capability and both app routes.
- **Code today.** Main lists canceled rows under unpaid filters. PR #34 is not merged.

### N2. Sedra-Apple notice for B1: checkout settings

- **Question.** Approve telling Sedra-Apple about PR #39?
  - a new settings screen and app route `GET/POST /sedra/app/businesses/{tenant}/checkout-settings`;
  - an additive `checkout` object (`guest_checkout`, `sign_in_required`, `sign_in_methods`) in
    `GET /store/sedra/tenant`;
  - a possible `401` with `code: sign_in_required` from cart completion for businesses that opt in.
- **Recommendation.** Approve, and send the notice before PR #39 is deployed.
- **Rationale.** The app should decode the new field as optional and handle the 401 by offering sign-in. Nothing
  changes for any business until it opts in (and CK2 prevents lockout).
- **Alternatives.** Hold PR #39 until the app screen is ready (the backend change is harmless without it).
- **Cost.** $0.
- **Architecture.** The app gains one settings screen. Assistants change the setting only through approval.
- **Code today.** PR #39 is not merged.

## 8. Native AI execution parameters

Source: `foulad/docs/native-ai-execution.md` and `living-office-contracts.md` on branch `feat/living-office-core`
(PR #45). That branch is not merged, not deployed and makes no model calls.

Already decided (see the table at the top):

- Q7 yes, for internal test businesses first;
- at most 80% of the verified monthly included credits, with a 20% reserve and no auto-reload;
- one shared budget;
- costs measured by business, specialist, assignment and model;
- a 5-minute configurable heartbeat;
- no automatic retries;
- suspension that stops only `sedra_ai` work.

**How a run is admitted today (PR #45).** All of these must hold:

1. the environment switch `SEDRA_NATIVE_AI=enabled`;
2. the runtime switch is on;
3. the business is allow-listed **and** is an internal test business;
4. the budget is not suspended;
5. the verified credits are configured;
6. the worst-case cost is within the per-run cap;
7. the shared pool plus the worst case stays within the effective cap;
8. the business total plus the worst case stays within the business cap.

The reservation is atomic under a Postgres lock. Warnings fire at 50%, 75% and 90% of the cap. Suspension is
automatic and sticky until a platform administrator resumes it. Prices are defaults in `pricing.ts`, marked "to
verify" against Anthropic's current price list.

### NA1. The verified monthly included Claude API credit amount

- **Question.** How much Claude API credit is included each month? Native execution stays off until this figure is
  configured.
- **Recommendation.**
  - Read the figure in the Anthropic Console (Billing) for the "Sedra production" workspace and set it in the
    execution control (`POST /sedra/app/admin/native-ai/control`, platform administrators only).
  - Set the Console workspace's own spend limit at or below 80% of it, as a second, provider-side guard.
  - Re-verify at the start of each period and after any plan change.
- **Rationale.** Every ceiling is derived from this figure, and the system never assumes one. A provider-side limit
  protects against a bug in Sedra's ledger.
- **Alternatives.** A lower figure than the real one (more conservative); leave it unset (execution stays off).
- **Cost.** Included credits only. No auto-reload and no extra usage. The 20% reserve is never touched.
- **Architecture.** Effective cap = the lower of your optional platform ceiling and (credits minus reserve). Warnings
  at 40%, 60% and 72% of the credits.
- **Code today.** PR #45: credits are configuration in `foulad_ai_execution_control`. No value means no execution.
  Main: nothing.

### NA2. Default per-business cap and per-run cap

- **Question.** Keep the implemented defaults of **$5 per business per month** and **$1 per run**?
- **Recommendation.** Keep both for the internal test phase. Raise a single business's cap with a per-business
  override only after you have seen its usage report.
- **Rationale.** At the default Opus prices ($4 input and $20 output per million tokens, to verify), $1 covers about
  100,000 input plus 30,000 output tokens, enough for one substantial run. $5 lets a test business run about 5 to 50
  times a month, depending on the model route. Small caps limit both a runaway loop and tenant cross-subsidy.
- **Alternatives.**
  - Smaller caps ($2 and $0.50): safer, may cut useful runs short.
  - Larger caps ($20 and $2): more room, more exposure.
  - No per-business cap: not recommended (isolation).
- **Cost.** Always inside the 80% ceiling. A run's worst case is reserved before the call. A failed or abandoned run
  is charged its full reservation, because its usage is unknown.
- **Architecture.**
  - Per-business `ai_budget_exhausted` stops only that business's Sedra AI work.
  - The shared ceiling suspends all `sedra_ai` work and nothing else.
- **Code today.** PR #45: `tenant_ceiling_usd_e4` defaults to $5, the per-run ceiling to $1, both overridable.

### NA3. Which internal test businesses are allow-listed first

- **Question.** Which businesses may use native execution first?
- **Recommendation.**
  - Start with **one dedicated internal test business** that has a `qa-` handle and realistic synthetic data, used
    only for Living Office validation.
  - Add a second after a week with no incidents and the usage report checked.
  - Name the handles in your reply; the control refuses any business that is not an internal test business.
- **Rationale.**
  - It keeps usage attributable and small.
  - It keeps acceptance-suite fixtures separate, so QA runs never spend credits by accident.
  - Real merchants stay out until a new decision.
- **Alternatives.**
  - All `qa-` businesses: too broad; QA fixtures would spend credits.
  - A real pilot merchant: needs a new owner decision, privacy wording and Sedra-Apple readiness.
- **Cost.** Within NA2's caps.
- **Architecture.** `allowed_tenants` in the execution control. `capabilities.assign_work` stays false for every
  other business.
- **Code today.** PR #45: allow-list plus a test-business check (`qa-` handle or the `test_business` flag). The list
  is empty by default.

### NA4. Plan limits for Sedra AI assignments

- **Question.** Keep the implemented limits of **20 open and 10 recurring** Sedra AI assignments per business, and
  how do they map to plans?
- **Recommendation.** Keep 20 and 10 for the test phase as a platform default. Map them to commercial plans (as
  entitlements) when free-plan values are decided; that is still open from the handoff.
- **Rationale.**
  - The limits bound scheduled spending: 10 recurring runs times the per-run cap is the most a schedule can commit.
  - Mapping to plans before plans are priced would be guesswork.
- **Alternatives.** Lower limits (10 and 5) for the first test business; plan-based limits now.
- **Cost.** $0 by itself. It bounds credit use together with NA2.
- **Architecture.** A `409 plan_limit_reached` on creation. Assignments run by external MCP assistants are not
  counted here.
- **Code today.** PR #45: 20 open and 10 recurring per business, enforced on creation.

### NA5. A person's approval before costly runs

- **Question.** Should a run whose estimated cost is above a threshold wait for a person's approval, and should this
  apply to all runs or only above an amount?
- **Recommendation.** Only above an amount: any run whose worst-case reservation exceeds **$0.25** needs approval
  by a manager or owner of that business, using the existing approval flow. Runs at or below $0.25 proceed within
  the caps. Scheduled runs follow the same rule, so a recurring run above the threshold asks each time.
- **Rationale.**
  - Small runs (briefs, short recommendations) stay seamless.
  - Expensive ones (long reviews, Opus with a large context) get a human check.
  - It matches "AI proposes, people decide" and the no-automatic-retries rule.
- **Alternatives.**
  - Approval for every run: safest, too much friction.
  - No approval, caps only: simplest, but one business can use its whole cap in a few runs.
  - A different threshold.
- **Cost.** $0. It reduces the risk of spend.
- **Architecture.**
  - A new admission step before reservation: an approval request of kind `config_change`, with a cost preview.
  - An approved run is admitted again at execution, against the current budget.
- **Code today.** Not in PR #45's admission checks. The rule exists only in the `sedra-ai-credits` skill. It needs
  a small change once you decide.

### NA6. Managed Agents and merchant data

- **Question.** Claude Managed Agents are on the list of allowed evaluation purposes but are **not eligible for zero
  data retention (ZDR)**. May merchant data be processed there?
- **Recommendation.** No. Evaluate Managed Agents only with synthetic data from internal test businesses: no
  customer personal data and no real merchant data. Revisit if they become ZDR-eligible or the privacy policy and
  merchant terms say so explicitly.
- **Rationale.**
  - Merchant and customer data would be retained by a third party beyond Sedra's control.
  - That conflicts with the minimum-necessary AI disclosure rule (Address v2) and would need new disclosure.
- **Alternatives.**
  - Allow with merchant opt-in and updated terms.
  - Do not evaluate Managed Agents at all.
- **Cost.** Evaluation runs come from the same shared budget, inside the caps.
- **Architecture.** If ever allowed, Managed Agents calls go through the same ledger and allow-list, plus a
  per-business opt-in.
- **Code today.** Not built (PR #45 §9). The purpose `managed_agents_evaluation` exists in `PURPOSES`.

---

## Reference documents (detail, not needed to decide)

- [business-partner-questionnaire.md](business-partner-questionnaire.md)
- [app-store-questionnaire.md](app-store-questionnaire.md)
- [multi-domain-questionnaire.md](multi-domain-questionnaire.md)
- [api-behind-cloudflare.md](api-behind-cloudflare.md): the 11-step plan, Free-plan table, Sedra-Apple notice and
  go/no-go checklist.
- [auth-configuration-remaining.md](auth-configuration-remaining.md): exact owner steps and variable names for
  Google, Apple, email, shopper sign-in and phone.
- PR #36 (`docs/governance-ai-policy-2026-11-30`): constitution, ADR 0012-0014, continuity policy.
- PR #32 (`chore/production-acceptance-workflow`): the `production-qa` workflow and release runbook.
- PR #34 (B3 unpaid lists), PR #39 (B1 checkout sign-in policy), PR #40 (B2 email provider adapter), PR #41 (B6
  catalog image sizes), PR #44 (`docs/storefront-recovery-b5`, the B5 assessment), PR #45 (`feat/living-office-core`,
  `native-ai-execution.md` and `living-office-contracts.md`).
- `foulad/docs/storefront-recovery-b5.md` on branch `docs/storefront-recovery-b5`: the B5 assessment and the
  recommended branch split.
- `foulad/docs/adr/0006-storefront-hono-ssr-no-js.md` on `foulad/main`.
