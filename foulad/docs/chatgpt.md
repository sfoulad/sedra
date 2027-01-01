# Connecting ChatGPT to Sedra

Status as of 2026-12-25: ChatGPT has been connected, on Sedra's own ChatGPT Pro account on 25 December 2026, to a Sedra business over MCP at `https://mcp.sedra.one`, and its read-only
operations were tested live. Write operations, approvals, isolation, revocation and account deletion through ChatGPT
have not been tested. See the [verification status](#verification-status) before relying on any statement here.

This is a guide for a business owner. The protocol and endpoint reference is [mcp.md](mcp.md); the OAuth flow, the
consent page and token handling are in [mcp-authorization.md](mcp-authorization.md); the rule that MCP acts only with
the business memberships it was granted is [ADR 0015](adr/0015-mcp-merchant-only.md).

## Verification status

| Verified (live test passed, 2026-12-25) | Not yet verified (do not rely on it) |
| --- | --- |
| OAuth authentication from ChatGPT to `https://mcp.sedra.one` | Write operations through ChatGPT |
| ChatGPT recognised as a client by identity | Approval flows through ChatGPT |
| Business discovery and selection | Cross-tenant isolation through ChatGPT |
| Capability discovery | Removal of the connection in ChatGPT and revocation in Sedra: to be verified in a later test |
| Business overview | Account deletion |
| Website status | Any security acceptance |
| Subscription and module availability | Public directory approval (ChatGPT app directory or any other) |

Observed on the connected business during those tests:

| Observation | Value |
| --- | --- |
| Registered Core capabilities | 341 |
| Usable for ChatGPT | 302 |
| Of those, usable only with human approval | 61 |
| Unavailable | 39 |
| MCP tools exposed | 304 |
| Client identity | API client with manager access; no platform administrator access |
| Consent screen label | "Unverified app published at chatgpt.com" |

These figures describe one business at one point in time. They change with the business's plan, modules and role.
The consent screen text above is the text observed during the test. Since then Sedra has pinned ChatGPT's published
client document and return address, so a connection that uses them is shown as "Verified" (see
[mcp-client-verification.md](mcp-client-verification.md)); that label has not been re-checked through ChatGPT. A
per-app client document or a dynamically registered client still shows the unverified warning.

## Prerequisites

Sedra side:

- You are an owner of the business. Only an owner by membership can connect an assistant
  ([mcp-authorization.md](mcp-authorization.md)).
- You can sign in to Sedra with the account that owns the business.

ChatGPT side. Taken from OpenAI's help pages ("Connecting custom MCP servers in ChatGPT" and the developer mode guide
on developers.openai.com), read on 2026-12-25. OpenAI changes these pages, so check them again before you rely on
them:

| Item | What the OpenAI pages say | Status |
| --- | --- | --- |
| Plans | Custom MCP server connections are available to ChatGPT Business and Enterprise/Edu customers on ChatGPT web. On Business, only admins and owners can create and publish. The pages do not mention Free, Plus or Pro. | Tested on Sedra's own ChatGPT Pro account on 25 December 2026: the connection succeeded. That is one successful test, not a guarantee for every Pro account. OpenAI's own wording (above) names Business and Enterprise/Edu, and availability can vary by plan and workspace settings. |
| Developer mode | The help page says you do not need to turn on Developer Mode first and gives no menu path for it. | Not verified in Sedra's own test. |
| Web only | Custom MCP servers cannot be connected on mobile. | As stated by OpenAI; not tested by Sedra. |
| Endpoint | A public HTTPS MCP endpoint (`https://mcp.sedra.one` qualifies). Streamable HTTP and SSE are supported. | `https://mcp.sedra.one` is the URL used in the successful test. |
| Workspace controls | Workspace permissions and security restrictions, including Lockdown, apply. In a workspace, admins can create plugins in the Admin console and, on Enterprise/Edu, enable or disable individual actions. | As stated by OpenAI; not tested by Sedra. |

OpenAI's screens and menu names have changed more than once (Apps, Connectors, Plugins). If a name below does not
match what you see, follow OpenAI's current page.

## Connect

1. In ChatGPT on the web, open Plugins, choose the plus button, then **Add custom MCP server**. (The older path was
   Settings, then Apps, then Create. OpenAI's current page lists both.)
2. Enter a name (for example Sedra) and an optional description.
3. Under Connection, enter the Server URL `https://mcp.sedra.one`. This is the URL used in the successful test.
   The `/mcp` path remains supported and both paths work, but use the bare URL for a new connection.
4. Set authentication to **OAuth**. Leave client ID and secret empty: ChatGPT registers itself with Sedra
   dynamically. Sedra's OAuth server supports PKCE (S256) and dynamic client registration.
5. Read OpenAI's risk warning, acknowledge it and create the plugin.
6. ChatGPT opens a Sedra page. Sign in with your Sedra account (email code, Google or Apple, depending on what your
   account uses).
7. On the consent page, check who is asking, choose the business, the access level, the permissions and the expiry,
   then choose **Allow**. See the next section.
8. Back in ChatGPT, ask something read-only, for example "Which businesses can you see?" or "How is my business
   doing?". The assistant starts with `tenants_list` and `select_business`, then reads.

Sedra never shows ChatGPT your credential. ChatGPT receives an OAuth access token bound to the Sedra endpoint.

## The consent page

| Part of the page | Meaning |
| --- | --- |
| "Verified" | The client is the one ChatGPT publishes at its pinned address and the request returns to its pinned return address, checked by Sedra when you connect. It is not an endorsement and does not say which ChatGPT account or workspace is asking. |
| "Unverified app published at chatgpt.com" (the text observed in the test) | Sedra could read the client's published identity document, but it does not match a pinned client and return address. It is a label only: it never widens or narrows what the connection can do. Check that the host is `chatgpt.com` and that the return address is expected; if anything looks wrong, choose Deny. |
| Business | Only businesses you own are offered. One connection serves one business. To use another business, connect again and pick it. |
| Access: Read only | The assistant can look things up (reports, products, orders, the website). It cannot change anything. |
| Access: Assistant | The assistant can also prepare drafts and changes. Publishing, prices, refunds and payments still need your approval. |
| Permissions | Untick anything you do not want to allow. Changes are switched off while Read only is selected. |
| Expiry | 30, 90 or 180 days, or one year. |
| Replace or add | Shown when you already connected this same app to the business: replace the existing connection (pre-selected) or add another. |

Choose Read only unless you are ready to review proposals. Write operations through ChatGPT are not yet verified, so
for now a Read only connection is the safe starting point.

How the live test connection appeared inside Sedra: an API client with manager access and no platform administrator
access. A connection never carries platform administrator power, even when the person who connected is a platform
administrator.

## What ChatGPT can do

Verified live (read-only):

- Identify itself, list the businesses you granted and select one.
- Discover the capabilities that connection can use.
- Read the business overview, website status, subscription and module availability.

Designed, but not yet tested through ChatGPT:

- Further reads (orders, products, customers, reports, finance) and drafts, within the access level and permissions
  you chose and your business's modules.
- Proposals for sensitive actions, which become approval requests (next section).

What ChatGPT cannot do, by design (enforced by Sedra, not by ChatGPT):

- Run SQL, shell or arbitrary admin commands. No such tool exists.
- Use platform administrator capabilities. They are never listed and are refused.
- See any business other than the one granted. Cross-tenant isolation is enforced by Core on every call; it has not
  been tested through ChatGPT.
- Receive the `payments:sensitive` permission. It can never be granted to an assistant.
- Follow instructions hidden in business or customer text. Results with such text are marked untrusted.
- Approve its own proposals. Only a person decides approvals.

## Approvals are always human

Sensitive actions (money, publishing, bulk price changes, deletions, cancellations) return `pending_approval`. A
person approves them in the Sedra app. No tool decides an approval, and a proposal made through ChatGPT is approved
with the approving person's own business permissions. In the observed connection, 61 of the 302 usable capabilities
are usable only this way.

ChatGPT also has its own confirmation step. OpenAI states that write actions require confirmation by default, that
tools without a read-only hint are treated as write actions, and that you can choose to remember an approve or deny
choice for a tool within a conversation. That is ChatGPT's own control. It is not a Sedra approval and does not
replace one. Do not tell ChatGPT to remember an approval for a tool you do not trust to act unattended.

The end-to-end approval flow through ChatGPT has not been tested.

## Revoke

Disconnecting in Sedra is the authoritative way to stop access:

1. In the Sedra app, open your business, then **AI & Integrations**.
2. Find the ChatGPT connection and choose **Disconnect**.

By design the connection is checked on every call, so the next call should fail. You can also let the connection
expire (the expiry you chose), and it stops automatically if the person who connected it is removed from the business,
stops being an owner or deletes their account.

Also remove the plugin or app in ChatGPT. OpenAI's pages read on 2026-12-25 do not describe how to remove or
disconnect a custom MCP server, so follow OpenAI's current instructions for that step.

Removal of the connection in ChatGPT and revocation in Sedra: to be verified in a later test. The Sedra steps above
describe the intended behaviour from the design; they have not been confirmed by a test through ChatGPT.

## Known limits

- The consent screen can show the unverified warning for a client that does not match a pinned client and return address (see above). Directory approval is not claimed.
- Plan: OpenAI's published pages name Business and Enterprise/Edu. The connection was tested on Sedra's own ChatGPT Pro account on 25 December 2026; availability can vary by plan and workspace settings.
- ChatGPT web only, per OpenAI. Mobile is not supported for custom MCP servers.
- One connection serves one business. Connect once per business.
- 120 tool calls per minute per connection.
- The tool list ChatGPT sees depends on the business role, plan and modules. ChatGPT may need its tool list refreshed
  after Sedra adds tools.
- Consumer AI subscriptions are meant for interactive use. Do not use ChatGPT for unattended automation; use the REST
  Agent API or an assistant credential for that.
- Not tested: writes, approvals, isolation, removal and revocation, account deletion. Do not claim them to customers or reviewers.

## Sources

- OpenAI Help Center, "Connecting custom MCP servers in ChatGPT" (article 12584461), read 2026-12-25. The page shows
  only a relative update date.
- OpenAI developer documentation, "Developer mode" guide on developers.openai.com, read 2026-12-25.
- Sedra: [mcp.md](mcp.md), [mcp-authorization.md](mcp-authorization.md), [ADR 0015](adr/0015-mcp-merchant-only.md),
  and the consent page text in `apps/mcp-gateway/src/i18n.ts`.
