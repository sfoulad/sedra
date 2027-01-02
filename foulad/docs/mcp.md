# AI administration and MCP (bring your own AI)

Sedra does not embed an AI assistant and needs no AI vendor account or API key.
External assistants operate it through **MCP** (Model Context Protocol) or the
equivalent **REST Agent API**. Both call the same governed capabilities.

- MCP endpoint: `https://mcp.sedra.one` (Streamable HTTP). `https://mcp.sedra.one/mcp` remains supported for existing connections.
- OAuth 2.1 authorization server on the same origin: `/.well-known/oauth-authorization-server`,
  dynamic client registration `/register`, PKCE S256, protected-resource metadata (RFC 9728)
- REST: `POST https://api.sedra.one/sedra/agent/invoke/<capability>`
  ([OpenAPI](https://api.sedra.one/sedra/openapi))
- Tools: [mcp-tool-catalog.md](mcp-tool-catalog.md)

## 1. Connect an assistant (business owner, once per assistant)

Add `https://mcp.sedra.one` in the assistant (Claude, ChatGPT or another MCP client). The assistant opens the Sedra
authorization page: sign in with your Sedra account (email code, Google or Apple), choose the business, the access level
(Read only or Assistant) and the permissions, and select Allow. Nothing is pasted: the assistant receives an OAuth token
and the credential stays inside Sedra. Only the owner of a business can connect an assistant. Details and what the page
shows: [mcp-authorization.md](mcp-authorization.md). Change permissions or disconnect at any time in the Sedra app
(AI & Integrations); revocation is immediate.

A one-time connect code from the Sedra app, or an `sdr_ai_...` credential for developers, remain alternatives.

## 2a. Claude (claude.ai / Claude Desktop) with your existing subscription

Settings → Connectors → **Add custom connector** → URL `https://mcp.sedra.one`. Claude opens the Sedra authorization
page (see step 1). Claude then holds only an OAuth token, never a credential. Availability of custom connectors
depends on your Claude plan and client version.

## 2b. Claude Code

```bash
claude mcp add --transport http foulad-os https://mcp.sedra.one --header "Authorization: Bearer sdr_ai_..."
```

(Or omit `--header` and complete the OAuth flow with `/mcp` inside Claude Code.)

## 2c. ChatGPT

See [chatgpt.md](chatgpt.md): connection steps, what the consent page shows, how to revoke, limits, and a table of what
has and has not been verified. In short, ChatGPT connected to `https://mcp.sedra.one` over OAuth on Sedra's own Pro account (25 December 2026) and
passed read-only live tests; writes,
approvals through ChatGPT, isolation, removal and revocation, and account deletion are not yet verified.

## 2d. Any other MCP client (Gemini, local models, future tools)

Point it at the same URL with OAuth, or with the Bearer credential if the client
supports custom headers. Clients without MCP can call the REST Agent API directly.

## How a session looks

1. `tenants_list`: which businesses you may operate.
2. `select_business`: sets the default `tenant` for the session.
3. Read freely; for writes pass an `idempotency_key` and try `dry_run: true` first. It is accepted everywhere and never executes; a real preview is available on the tools whose description says "Supports dry_run."
   The tool's `reason` (offered on tools that need approval) is the request reason shown to the approver. A reason that belongs
   to the record itself (why an order is cancelled, why a payment is reversed) has its own argument on the tool, named for what it
   is (`cancellation_reason`, `reversal_reason`, ...), and is never filled from the request reason.
4. Sensitive tools (refunds, deletions, bulk price changes) return
   `pending_approval`; a human approves in Medusa Admin → Sedra → Approvals.
5. Business identity: `business_profile_get` returns the central business profile (trading and legal name, CR,
   registered address, public contact, opening hours, logo, social links) with each field's verification status and
   source. `business_profile_update` with contact, brand, name or legal fields is only a proposal a person approves
   (legal identity: the owner); nothing an assistant proposes is ever marked verified. See
   [contracts/business-profile.md](contracts/business-profile.md).

## Guarantees

- No SQL, shell, raw database or arbitrary admin commands exist as tools.
- Every call is authorized by scope and role and audited, with redacted input.
- Results containing business- or customer-authored text are marked untrusted, with
  a notice telling the model not to follow embedded instructions.
- Rate limits: 120 tool calls per minute per identity at the edge, plus backend per-class limits.

## Regression suite

`foulad/tools/e2e/mcp-acceptance.mjs` checks the MCP surface on every release: OAuth discovery metadata,
DCR and CIMD clients through PKCE (QA email code with consent, and a connect code), the `tools/list`
compatibility baseline (`mcp-tools-baseline.json`, per access level), one read per domain, idempotent
writes that clean up after themselves, scope and role enforcement, tenant isolation, human-only and
approval-required tools, untrusted-content markers, gentle rate limiting and revocation.

- CI: the `foulad-ci` backend job runs it against a local `wrangler dev` gateway in front of the
  production-mode server, with the per-run QA secret.
- Production: on test businesses only (`qa-*`, confirmed by Core), with the QA secret and
  `ALLOW_DEMO_MUTATIONS=1`, paced at 700 ms per MCP call; every connection, approval and draft
  product it creates is removed. `--discovery-only` needs no credential and makes no writes.
- A removed tool, removed argument, changed type or new required argument fails the run. Re-record
  the baseline only as a deliberate, reviewed change: `node mcp-acceptance.mjs --write-baseline`
  against a local stack.

## Honest limits

- Interactive Claude subscriptions are for interactive use. They are not a licence
  for unlimited unattended automation; long-running unattended agents should use
  an API plan or another runtime you control.
- The authorization page signs the owner in with their Sedra account; a pasted `sdr_ai_…` credential is only the
  developer alternative (see [mcp-authorization.md](mcp-authorization.md)).
- Verified with the official MCP TypeScript SDK client (Streamable HTTP, Bearer and
  full OAuth + PKCE flows) against the live gateway. A run through the `claude` CLI
  on this machine was blocked by an expired local Claude login; run the 2b
  command yourself to confirm.
