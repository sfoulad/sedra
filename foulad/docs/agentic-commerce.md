# Agentic commerce standards (assessment, November 2026)

| Standard | Status found | Sedra position |
| --- | --- | --- |
| **MCP** | Stable, widely supported | **Implemented**: remote MCP gateway with OAuth 2.1 (administration). |
| **OpenAPI 3.1** | Stable | **Implemented**: generated from the capability registry. `/sedra/openapi` is unauthenticated and describes only the approved public operations (`public-agent-operations.ts`); platform administrators get the complete specification at `GET /sedra/app/admin/openapi`. |
| **OAuth 2.1 / OIDC / PKCE** | Stable | **Implemented** for MCP. App sign-in uses Apple/Google OIDC ID tokens; central SSO is not in scope. |
| **Webhooks** | Stable | **Implemented** for payments (HMAC-verified sandbox). Outbound business webhooks: extension point (event bus). |
| **ACP** (Agentic Commerce Protocol, OpenAI + Stripe) | Spec still labelled beta; dated versions (latest seen 2026-04-17), each release deprecating the previous one; requires `API-Version` and `Idempotency-Key` headers; delegated payment relies on PSP support (e.g. Stripe). | **Extension interface, not implemented.** No Bahrain PSP in scope supports ACP delegated payments yet. |
| **UCP** (Universal Commerce Protocol, Google + Shopify and others) | Business profile at `/.well-known/ucp`, server-selects versioning; dated versions moving (2026-01-11 → 2026-01-23 in Google's own docs). | **Extension interface, not implemented.** We do not publish `/.well-known/ucp` until checkout, identity linking and payments can be honoured. |
| **A2A** (agent-to-agent) | Evolving | Not implemented. The capability registry is the natural A2A "skills" source. |

## Separation of concerns

- **Administration agents** (MCP gateway, Agent API) act for a business and hold
  Foulad credentials with tenant roles.
- **Shopping agents** must only ever use the **Store API with a publishable key**
  (or a future ACP/UCP adapter that wraps it). They never receive administration
  credentials, and the adapter must not import the capability pipeline.

## Extension interface

An ACP/UCP adapter is a separate Medusa plugin (e.g. `foulad/packages/agentic-shopping`):

1. Discovery document (`/.well-known/ucp` or ACP product feed) built from the
   tenant's published catalog (Store API data only).
2. Checkout-session endpoints mapped 1:1 onto Medusa cart workflows
   (`createCartWorkflow`, `addToCartWorkflow`, shipping and payment collection
   workflows, `completeCartWorkflow`). This is the same path the storefront uses.
3. Payment via a provider that supports the protocol's delegated-payment model,
   registered as a Medusa payment provider.
4. Per-tenant enablement flag in `foulad_tenant.settings.agentic_commerce`.

A community Medusa plugin exists (`@financedistrict/medusa-plugin-agentic-commerce`,
v0.1.x, built around x402 stablecoin payments). It was evaluated and **not adopted**:
it is early-stage, and its payment model does not fit BHD card and BENEFIT payments.
Re-evaluate when ACP/UCP stabilise and a GCC PSP supports them.
