# Sedra Architecture Constitution

These are the permanent rules for building Sedra. Every change, whether made by a person or an AI agent, follows them. Changing a rule needs an ADR in `docs/adr/` and the owner's approval. Before you add a dependency, a service or a pattern, check whether Sedra already has one that does the job (see [architecture.md](architecture.md) and the ADRs).

## 1. Headless and API-first

- Sedra is a headless commerce platform on Medusa 2. Business logic lives in the backend (`apps/backend`). Interfaces only consume it: Sedra Apple, storefronts, MCP, the Agent API and integrations.
- Every new feature ships as an API first, and the API is the contract: `/sedra/app/*` for the native app, `/sedra/*` for agents and integrations, the Store API for shoppers.
- API changes are **additive only**. Fields are added, never renamed or removed. A breaking change needs a new version, an announcement to Sedra Apple before deployment, and a passing `compat-check.mjs` run.

## 2. Native app first

- Merchants and platform administrators manage everything through **Sedra Apple**. Sedra has no merchant web dashboard (ADR 0010).
- Every merchant control the backend gains is coordinated with the Sedra Apple session before release. The app always gets readable labels (en/ar), never raw keys.

## 3. AI-native capability coverage

- Merchant operations are **capabilities**, declared with `defineCapability` (ADR 0003). The same capability serves the app routes, the Agent API, OpenAPI and MCP.
- Every merchant capability is either available to AI or listed as a documented exemption in `lib/foulad/mcp-coverage.ts`. The `mcp-coverage` unit test fails the build when a capability has neither. The generated matrix is `docs/mcp-coverage.md`.
- Money movement (recording, confirming, refunding or reversing payments, payouts) and publishing are `humanApproval` capabilities. AI may only **propose** them. A person approves in Sedra Apple, and the action runs as that person, checked against that person's permissions.
- AI never receives unrestricted platform administrator access.

## 4. AI provider independence and zero additional spending

- Sedra does not depend on any one AI vendor. Standard protocols (MCP, OpenAPI, OAuth) expose its capabilities, so any compliant assistant works: Claude, ChatGPT, Gemini or local models.
- The rule is **zero additional spending**, not a ban on AI inference that uses included subscription benefits (amended 2026-11-30 by the owner, [ADR 0012](adr/0012-ai-inference-zero-additional-spend.md)). Sedra may use the verified Claude API credits included in the existing Claude subscription for product intelligence, and only for: the AI Business Partner, Living Office specialist assignments, native merchant conversations, scheduled business reviews, intelligent recommendations, and evaluation of Claude Managed Agents.
- These credits are never used for software development, automated coding or QA.
- No automatic credit purchases, no extra usage and no additional paid inference.
- Required controls: strict usage accounting, cost ceilings, tenant isolation, and automatic suspension of execution before the available credits are exhausted. Model calls go through a provider interface (Claude is the first implementation), and every feature keeps working deterministically when no model runs. Merchants can still bring their own assistant through MCP.

## 5. Open standards and replaceable adapters

- Prefer open standards: MCP, OAuth 2.1/OIDC/PKCE, OpenAPI 3.1, schema.org, sitemaps, Open Graph and webhooks.
- External systems are reached through **adapters**: payment gateways (`lib/foulad/gateways/*`), identity providers (`customer-auth.ts`), email (`email.ts`), edge provisioning (`edge.ts`). An adapter can be swapped or switched off without touching business logic. Adapters stay off until configured, and their state is visible in the API.
- Emerging protocols (ACP, UCP, A2A) are tracked in [agentic-commerce.md](agentic-commerce.md). Sedra publishes a discovery document only when it can honour the protocol end to end.

## 6. Shared business logic

- Rules live once, in `lib/foulad/*`, and every surface calls them. Examples: offline payment rules, permissions, the website schema, reports and delivery eligibility.
- Storefronts render published data. They never re-implement pricing, stock, eligibility or authorization decisions. Rules such as checkout authentication or payment-method eligibility are enforced in Core, even when an interface also checks them.
- Customer identity is central: one Sedra customer account across every store and domain. Providers such as Apple, Google and Firebase phone codes only **prove** an identity. Customer sign-in is a mobile number with a one-time code, Sign in with Apple and Sign in with Google; email codes, email and password, and guest checkout are retired for customers ([ADR 0019](adr/0019-customer-authentication-v2.md), once its release flag is on). Merchant, vendor and platform-administrator sign-in is separate. Sedra mints its own sessions and stays the authoritative account system.

## 7. Security, tenant isolation, permissions and approvals

- Every request resolves a tenant, and every query is scoped to it (ADR 0002, [tenant-isolation.md](tenant-isolation.md)). Cross-tenant reads are refused with `tenant_forbidden`.
- Roles (owner, manager, operator, viewer) plus per-person permission overrides (`lib/foulad/permissions.ts`) decide what a person or assistant may do. Sensitive actions are audited.
- Secrets live only in Railway variables, Wrangler secrets, the protected GitHub Actions environments `production-qa` and `production-deploy`, or gitignored files. They are never stored in the repository, in logs or in chat. Merchant gateway credentials are sealed with `SEDRA_SECRETS_KEY`.
- Development authentication is never reachable in production. Production QA uses a dedicated QA-scoped credential, and QA sessions are confined to test businesses ([ADR 0014](adr/0014-credentials-ci-identity-and-safety-gates.md)).
- Accounts link on the identity provider's verified subject (`sub`). Email-based automatic linking happens only when the provider is authoritative for that verified email (see the Provider identity linking policy, owner-approved 2026-11-30); otherwise linking happens from an authenticated Sedra session. Never on an unverified email or phone number.

## 8. Event-driven integration and automation

- Changes that other parts of the system care about are emitted on Medusa's event bus (orders, payments, stock, website publishing). Integrations, notifications, feeds and automations subscribe to those events instead of being called inline.
- Webhooks in and out are verified (HMAC), idempotent and retried safely.

## 9. Medusa upstream compatibility

- Sedra is a fork that builds from npm packages (ADR 0001). Custom code stays in `foulad/`. Core Medusa packages are never patched. Sedra extends through modules, links, workflows, subscribers and middlewares.
- Medusa workflows are used for commerce operations (carts, orders, payments, refunds) so totals and history stay consistent. `docs/upstream-sync.md` describes how upgrades are done.

## 10. Infrastructure portability and cost

- Infrastructure is replaceable: Postgres, Redis, S3-compatible storage (R2), Cloudflare Workers and any Node host. Nothing depends on a feature that only one paid tier offers.
- Cost target: about $5–10 a month above the existing plans. Paid services, plan upgrades, billing accounts and real SMS stay off until the owner approves them. Free tiers are preferred (Cloudflare, Firebase Spark).
- Storefronts are server-rendered on the edge with minimal or no client JavaScript (ADR 0006), so they stay fast and crawlable, and they work for AI shopping agents.

## How to apply

1. Read the relevant ADR and doc before changing an area.
2. Put the rule in `lib/foulad`. Expose it as a capability, and give it AI coverage or a documented exemption.
3. Add tests (unit plus an `e2e` acceptance suite). Production validation (including `compat-check.mjs`) runs only as authorized QA execution in the protected `production-qa` environment, never from a development session.
4. Update `docs/`, the developer portal and the changelog, and tell Sedra Apple about every new field or control.
