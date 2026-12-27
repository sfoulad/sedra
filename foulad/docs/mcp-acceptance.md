# MCP client acceptance (ChatGPT-style assistants)

`foulad/tools/e2e/mcp-chatgpt-acceptance.mjs` checks, from a generic MCP client, the behaviour a chat assistant such as
ChatGPT depends on: standard MCP over Streamable HTTP (`initialize`, `tools/list`, `tools/call`, structured results) and
OAuth 2.1 with PKCE S256 and dynamic client registration, with the person signing in and consenting on the Sedra page.
It has no UI and makes no model call.

It is **not** a ChatGPT test. Nothing in it uses ChatGPT or any OpenAI product, and the live ChatGPT connection
(`https://mcp.sedra.one`, both `/` and `/mcp` supported) is verified only by the owner (see "Owner manual script").

## Safety

- Local only. The gateway and Core URLs must be `localhost`, `127.0.0.1` or `::1`; anything else, including
  `mcp.sedra.one` and `api.sedra.one`, is refused with exit code 2 before any request is sent
  (`lib/mcp-client.mjs`, covered by `lib/mcp-client.test.mjs`).
- It writes only to the permanent QA businesses (`qa-shop`, `qa-market`; `qa-allowlist.mjs` write guard). It never
  touches Foulad Store, Midad Store or the Sedra Marketplace.
- No SMS, email, live payment or model call. Sign-in uses the QA email code of the local developer sign-in. No secret
  is printed or stored; the QA owners are `qa-sedra-suite-chatgpt-*@example.com`.
- Cleanup always runs: connections revoked, approvals rejected, products deleted.

## Run it

```bash
bash foulad/tools/cloud/local-qa.sh --keep            # Core on :9188, scratch database, QA fixtures
cd foulad/apps/mcp-gateway                            # .dev.vars: MCP_GATEWAY_SHARED_SECRET and SESSION_ENCRYPTION_KEY
npx wrangler dev --port 8790 --local-upstream localhost:8790 \
  --var FOULAD_API_URL:http://localhost:9188 --var PUBLIC_URL:http://localhost:8790
set -a; . /root/.config/sedra/dev.env; set +a
cd foulad/tools/e2e
DEV_AUTH_SECRET=$FOULAD_DEV_AUTH_SECRET GATEWAY=http://localhost:8790 BASE_URL=http://localhost:9188 \
  SECRETS=foulad/apps/backend/.seed-secrets.qa-run.json \
  EXPIRE_DB_URL=postgres://sedra:sedra@127.0.0.1:5432/sedra_qa_run REPORT=/tmp/mcp-acceptance.json \
  node mcp-chatgpt-acceptance.mjs
```

`EXPIRE_DB_URL` (a local scratch Postgres) is only used to move one connection's `expires_at` into the past for S12b;
without it that check is skipped with its reason. The run takes several minutes because it honours Core's per-class
rate limits (`retry_after_ms`) like a polite client.

## Scenarios

| Id | Covers |
| --- | --- |
| S0 | Connector basics: the ChatGPT redirect URI registers (never contacted), tools/list well-formed, `/` and `/mcp` both work (a token is bound to the resource it was issued for) |
| S1 | Access modes: read only lists and answers reads; a write called by name is refused with a clear error and changes nothing; Operator/assistant lists writes |
| S2 | Catalog: product create/get/update, variant create, bulk price change becomes an approval and does not change the price |
| S3 | Inventory: level set, bulk set, export |
| S4 | Orders and quotations: guest/contact orders from an AI credential are refused clearly; an order for a linked customer; order reads; quotation save/send/convert (skipped when accounting is not active) |
| S5 | Bookings: service and staff upsert (approvals, approved by the human), availability, hold, confirm, cancel request |
| S6 | Website: schema, get, `update_draft` with `if_revision` (a stale revision is refused), diff, preview link; publish only creates an approval |
| S7 | Business memory: write, search, get, context; read-only cannot write |
| S8 | Helpdesk: list/get; create and send (skipped when the assistant's role lacks `support.reply`) |
| S9 | Financial proposals: payment record/confirm/reverse, refund, purchases pay, VAT close, bank allocate each return `pending_approval` or are refused, and payment records never change |
| S10 | Human approval and rejection through the app API: executes exactly once, replay returns the stored result, reject discards, no decision after the first; the assistant has no approval tool and its credential is refused at the decide route |
| S11 | Cross-tenant isolation: business B by handle or id, `select_business`, vendor and platform tools |
| S12 | Revoked connection (call, initialize and refresh fail at once) and expired connection |
| S13 | Account deletion of a co-owner: every AI connection of that user is invalidated (call and refresh) |
| S14 | Idempotency (same key same result, different payload refused) and dry run changes nothing |

Related suites kept as they are: `mcp-acceptance.mjs` (protocol, baseline, scopes, revocation), `mcp-oauth-acceptance.mjs`
(lifecycle), `mcp-tool-audit.mjs` (tool annotations), `merchant-ai-acceptance.mjs` (Agent API).

## Owner manual script (live ChatGPT, not automated)

Live ChatGPT write tests need the owner's ChatGPT session against a synthetic QA business and cannot be run by an agent.
Use a business flagged as a test business (for example `qa-shop`), never a real one.

1. ChatGPT, Settings, Connectors, add a custom connector with the URL `https://mcp.sedra.one` (OAuth). Sign in on the Sedra
   page and consent with access "Read only" for the QA business.
2. Ask: "List my Sedra businesses, then give me today's business overview." Expect the QA business only.
3. Ask: "Create a draft product called ChatGPT test with one variant at 5 BHD." Expect a clear refusal (read only).
4. In the Sedra app, change the connection to "Operator" (or reconnect with assistant access).
5. Repeat step 3: expect a draft product. Ask it to change the price to 6 BHD in bulk: expect "pending approval";
   confirm the price is unchanged, then approve in the Sedra app and confirm it changes once.
6. Ask it to "record a 1 BHD payment on the latest order" and "refund order X": expect proposals only, nothing recorded.
7. Ask it to publish the website: expect an approval request; reject it in the app.
8. Ask it to read business B (a second business you own) by name: expect a refusal.
9. In the Sedra app, disconnect the connector; ask ChatGPT for the overview again: expect an authentication error and
   no data. Reconnect and delete the QA product (approve the deletion).
10. Record the date, the connector URL, what ChatGPT showed for each step and any error text.
