qa: MCP client acceptance harness for ChatGPT-style assistants

- New `foulad/tools/e2e/mcp-chatgpt-acceptance.mjs` (with `lib/mcp-client.mjs`): a generic MCP client over Streamable HTTP
  and OAuth 2.1 with PKCE that checks access modes, catalog, inventory, orders, bookings, website drafts, business memory,
  helpdesk, financial approval proposals, human approval and rejection, cross-tenant isolation, revoked and expired
  connections, account deletion and idempotency on the QA businesses. Local stack only (it refuses any non-loopback URL,
  including mcp.sedra.one). Documented in `docs/mcp-acceptance.md`, with the manual script for a live ChatGPT run by the
  owner. No product behaviour changes.
