# Sedra MCP: Anthropic Connectors Directory submission package

Status: **draft, not submitted.** Submit only after the owner approves this package. Prepared on 2026-11-29 from
Anthropic's current docs: connectors/building/authentication, submission, review-criteria and testing, and the
Software Directory Policy. The portal page claude.ai/directory/manage requires a signed-in account and could not be
read automatically; field names below follow the documented form.

## 1. Readiness audit

| Area | Status | Evidence / notes |
| --- | --- | --- |
| Remote HTTPS server, Streamable HTTP | Ready | `https://mcp.sedra.one` (canonical, Cloudflare Workers). `https://mcp.sedra.one/mcp` remains supported for existing connections. |
| OAuth 2.1 + PKCE S256 | Ready (code); deploy pending | `/.well-known/oauth-authorization-server`, `code_challenge_methods_supported: ["S256"]` |
| Protected resource metadata (RFC 9728), 401 + `WWW-Authenticate resource_metadata` | Ready (code); deploy pending for the root | `https://mcp.sedra.one/.well-known/oauth-protected-resource` (`resource` = `https://mcp.sedra.one`) and, live today, `https://mcp.sedra.one/.well-known/oauth-protected-resource/mcp` (`resource` = `https://mcp.sedra.one/mcp`). Tokens are audience-bound to one of them. |
| Dynamic client registration | Ready (live today) | `/register`; existing DCR clients keep working |
| Client ID Metadata Documents | Ready (code); deploy pending | `client_id_metadata_document_supported: true` and `none` in `token_endpoint_auth_methods_supported` (Claude's selection rule). Tested with Claude Code's published document and loopback redirects on any port. |
| SSRF and malicious metadata | Ready | Metadata is fetched over the public internet only (Cloudflare `global_fetch_strictly_public`, which also applies after redirects). Limits: 5 KB, 10 s, https only. `client_id` must equal the URL; no secrets or private keys; redirect URIs validated. Client logos and links are never rendered. Private addresses and mismatched documents are refused in tests. |
| Strict redirect URIs | Ready | Exact match against the registered or metadata list. On top of that: https only, loopback http for native apps, or a reverse-domain app scheme. `javascript:` and similar schemes are refused at registration. |
| Token audience | Ready | Tokens bound to `…/mcp` (RFC 8707). Other audiences are refused. |
| Refresh tokens | Ready | 1 h access tokens; 30-day refresh tokens rotated on every use; superseded tokens return `invalid_grant`. The library honours the immediately previous refresh token once, so a lost response does not lock the client out. |
| Revocation | Ready | RFC 7009 at the token endpoint. Disconnecting in Sedra, or the connection expiring, makes the next refresh return `invalid_grant` and removes the grant. Tool calls stop immediately. |
| Standard login and consent | Ready (code); **production sign-in prerequisite** | Sedra account sign-in (email code, Google, Apple, phone when enabled). Consent covers business, assistant, access level, granular scopes, expiry and deny. **In production, email delivery, the Google web client and the Apple Services ID are not configured yet** (see Blockers). |
| No codes, keys or headers for merchants | Ready (code) | The connect code and API credentials remain only as alternatives |
| Tool titles and annotations | Ready | 140 tools: every tool has a title, `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`. 19 are destructive (delete, cancel, refund, publish, unpublish, rollback, stock overwrite, sensitive). Enforced by `mcp-gateway/test/tool-annotations.test.mjs` and `tools/e2e/mcp-tool-audit.mjs`. |
| Tool names of 64 characters or fewer, narrow descriptions | Ready | Audit: 0 static problems |
| Read and write separated | Ready | 75 read-only and 65 write tools. No catch-all tool; no free-form method, path or SQL parameters. |
| Every tool works for valid input | Ready | Read tools: 62 OK, 4 correctly handled (module not active, invalid input), 9 need specific ids. Writes are exercised by the lifecycle suite (dry-run, approvals). |
| Tenant isolation and granular permissions | Ready | One business per connection. Owner-only consent. Scopes are a subset of the access level and are re-checked by Sedra Core on every call. Cross-tenant access is refused (tests). |
| Human approval for sensitive operations | Ready | Money (record, confirm, refund, reverse), publishing, bulk prices, deletions and cancellations become approvals carried out by a person in the Sedra app. `payments:sensitive` is never granted to AI. |
| No money transfers by AI | Ready | Sedra MCP cannot move money. Payment tools create records or proposals that a person approves. Merchant payouts are disabled platform-wide. |
| Rate limiting and errors | Ready | 120 calls per minute per connection at the gateway, plus Core per-IP limits. Errors are structured (`code`, `message`, `user_message` en/ar, `details.reason`); no generic 500s in the audit. |
| Untrusted content and prompt injection | Ready | Results containing merchant- or customer-authored text are wrapped with a data-only notice. Tool descriptions contain no instructions to call other tools. |
| Conversation data | Ready | Sedra receives only tool arguments; no chat history or memory. Arguments are audited with personal data redacted. |
| Privacy policy | Partly ready | https://sedra.one/privacy covers AI assistants. Proposed connector additions are in `privacy-and-support-additions.md` (to publish). |
| Terms | Ready | https://sedra.one/terms |
| Support contact | **Owner decision** | https://sedra.one/support lists only privacy@sedra.one. Confirm a support mailbox (for example support@sedra.one) or keep privacy@sedra.one. |
| Public documentation | Ready (to publish after deploy) | https://developers.sedra.one/ai/claude/ (updated guide on portal branch `feat/mcp-oauth-login-docs`), plus /ai/merchant-guide/ and /ai/mcp-tools/ |
| Reviewer test account with sample data | **Owner decision** | See `reviewer-environment.md` |
| Domain ownership | Ready | sedra.one is ours (Cloudflare zone); first-party API (Sedra Core) |
| Branding | Ready | Icon: https://media.sedra.one/media/brand/sedra-icon-final.png (512 px variant available). The consent page uses the Sedra design. |

## 2. Blockers before submission (owner)

1. **Approve deployment** of branch `feat/mcp-oauth-login`: backend through `foulad/main`, and the gateway Worker (`npm run deploy` in `foulad/apps/mcp-gateway`).
2. **At least one production sign-in method for reviewers and merchants.** Free options:
   - **Google web client** (Google Cloud console, no cost). JavaScript origin `https://mcp.sedra.one`, authorized redirect URI exactly `https://mcp.sedra.one/authorize/google`. Add its client id to Core `GOOGLE_AUDIENCES` (Core always requires the hashed nonce for the Sedra MCP web client; a different web client id also goes in `GOOGLE_WEB_AUDIENCES`), and set gateway `GOOGLE_WEB_CLIENT_ID`.
   - **Sign in with Apple Services ID** (existing Apple Developer account). Domain `mcp.sedra.one`, return URL `https://mcp.sedra.one/authorize/apple`. Add to Core `APPLE_AUDIENCES` and set gateway `APPLE_SERVICES_ID`.
   - **Email codes** need an email sender (`RESEND_API_KEY`, `SEDRA_EMAIL_FROM`). This is an external service: approve it explicitly, even on a free tier.
3. **Support contact** (above).
4. **Reviewer environment** (`reviewer-environment.md`).
5. **Publish** the privacy additions and the updated Claude guide.

## 3. Form answers (draft)

**Connection**
- Server URL: `https://mcp.sedra.one`. Single URL (not a URL pattern). (`https://mcp.sedra.one/mcp` also works, for existing connections.)

**Tools**
- Synced from the server; see `tools.md` (140 tools; read and write separated, all annotated).

**Listing**
- Server name: `Sedra`
- One-liner (200 max): *Run your Sedra store or service business from Claude: sales and stock reports, products, orders, bookings and your website, with your approval for anything sensitive.*
- Description (2,000 max):
  > Sedra is a commerce platform for independent businesses in Bahrain and the Gulf: online stores, marketplaces and appointment-based services, managed from the Sedra app.
  >
  > Connect Sedra to Claude to work on your business in plain language. Claude can:
  > - read your dashboard, sales, stock, orders, customers (contact details masked), bookings and website;
  > - prepare product listings, Arabic and English descriptions, website drafts with a private preview link, promotions and stock updates;
  > - propose sensitive actions, such as publishing the website, bulk price changes, refunds, payment records and cancellations. A person always approves those in the Sedra app before anything happens.
  >
  > You sign in with your Sedra account, choose the business and grant only the permissions you want. Claude sees only that business. You can change permissions or disconnect at any time in the Sedra app, and every action is recorded in your business's activity history. Sedra never moves money on Claude's behalf.
- Categories: Business operations; E-commerce; Productivity
- Documentation URL: https://developers.sedra.one/ai/claude/
- Privacy policy URL: https://sedra.one/privacy
- Support contact: *(owner to confirm)*
- Icon: `foulad/brand/sedra-icon-final.png`
- URL slug (permanent): `sedra`

**Use cases** (at least three example prompts)
1. "How is my business doing this month, and what needs my attention today?" (reads: dashboard, sales, stock, orders)
2. "Which products are low on stock or missing Arabic descriptions? Prepare the missing descriptions as drafts." (read, then draft writes)
3. "Redesign my homepage for the Eid season and send me a preview link." (website draft; publishing needs approval)
4. "Show unpaid cash-on-delivery orders from this week and prepare payment records for the ones I confirm." (proposals that a person approves)
5. "What bookings do I have tomorrow, and which staff member is busiest?" (bookings, read)
- Prerequisites: a Sedra business account. The owner connects; staff use the Sedra app.
- Reads, writes or both: **both**. Sensitive writes become human approvals.

**Company**
- Name: Foulad (operator of Sedra), Kingdom of Bahrain. Website: https://sedra.one. Primary contact: *(owner)*

**Authentication**
- Requirement: Always required.
- Method: OAuth sign-in (the authorization server advertises DCR and CIMD). No Anthropic-held credentials needed.

**Data handling**
- API: our own (Sedra Core, first-party).
- Personal health data: no. Sponsored content: no.

**Test & launch**
- Every tool was run through MCP (`tools/e2e/mcp-tool-audit.mjs`, `tools/e2e/mcp-oauth-acceptance.mjs`). Run the custom-connector check in Claude (web or iPhone) after deploy; see `evidence.md`.

**Compliance acknowledgments** (all seven apply as follows)
- Directory guidelines: yes.
- First-party API: yes.
- Financial transactions: Sedra MCP does not transfer money. Payment-related tools only create records or proposals that a person approves.
- AI media generation: none.
- Prompt injection: tool descriptions are factual; untrusted results are marked as data.
- Conversation data: not collected beyond tool arguments.
- Public documentation: yes.

**Allowed link URIs (optional)**
- `https://sedra.one` (merchant websites and account pages)
- `https://developers.sedra.one`

## 4. Keeping future capabilities compliant

Every new capability goes through these checks:
1. **Core:** `mcp-coverage.unit.spec.ts`. Every merchant route has a capability or a documented human-only exemption.
2. **Gateway:** `test/tool-annotations.test.mjs`. Annotations come from the capability action plus the destructive and open-world rules. Core may set `destructive` / `open_world` explicitly.
3. **Release check:** run `tools/e2e/mcp-tool-audit.mjs` (static problems = 0, no failed reads) and `tools/e2e/mcp-oauth-acceptance.mjs`, then regenerate `tools.md`.
4. **Anthropic:** notify Anthropic of material changes to tools, data practices or endpoints, as the directory terms require.
