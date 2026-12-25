# MCP protocol position and roadmap

Status: audit of 2026-12-25 against foulad/main e6754aa474. Owner: Sedra Core (MCP gateway). Source of truth for what
the gateway speaks, what the latest official specifications ask for, and what is deliberately not done yet. Items marked
UNVERIFIED could not be confirmed from an official page in this audit and must not be relied on.

## 1. What the gateway speaks today (measured from the repository)

| Item | Finding | Evidence |
| --- | --- | --- |
| Transport | Streamable HTTP at `/` (canonical) and `/mcp`, through `agents` 0.34.1 `McpAgent` (one Durable Object per session) | `apps/mcp-gateway/src/index.ts`, `package.json` |
| Protocol versions answered | `2025-11-25` (latest), `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07` (SDK constant `SUPPORTED_PROTOCOL_VERSIONS`) | `@modelcontextprotocol/sdk` 1.32.2 `dist/esm/types.js:2-4`; the `agents` transport rejects any other `mcp-protocol-version` header |
| Era | Legacy (handshake plus `Mcp-Session-Id`); not `2026-07-28` | see section 2 |
| Declared capabilities | `tools.listChanged`, `resources`, `prompts`; no `extensions`, no tasks, no elicitation, no subscriptions | `newServer()` in `index.ts` |
| Unused dependency | `@modelcontextprotocol/server` 2.4.0 is declared but imported nowhere. Its bundle references `2026-07-28`, so it is the likely route to a modern implementation (UNVERIFIED: not exercised) | `grep` of `src/` and `test/`; `dist` of the package |
| Tools | 2 gateway tools plus one per merchant capability usable by the credential, built by `toMcpTool` | `src/tools.ts` |
| Results | `content[0].text` is compact JSON; `structuredContent` is the full Core envelope for every status; `isError = !ok`; `outputSchema` on every tool (#465) | `toToolResult` |
| Catalogue cache | 60 s per credential inside the session object; `list_changed` sent when the usable set changes | `catalog()` |
| Auth | OAuth 2.1, PKCE S256, DCR and CIMD, RFC 9728 metadata, RFC 8707 audience per resource; see `mcp-authorization.md` | `index.ts` |

## 2. The latest official specification and what it means for Sedra

Sources: https://modelcontextprotocol.io/specification/versioning (current revision `2026-07-28`),
https://modelcontextprotocol.io/specification/2026-07-28/changelog.

The current revision (the spec has no "2.0" name; this is the first stateless one) is stateless. No `initialize` handshake, no `Mcp-Session-Id`, every
request carries `io.modelcontextprotocol/protocolVersion` and client capabilities in `_meta`, `server/discover` is
mandatory, `tools/list` must not vary per connection (it may vary by the authorization on the request), all results
carry `resultType`, server-initiated requests (elicitation, sampling, roots) become multi round-trip results
(`input_required`), tasks moved to an official extension, `subscriptions/listen` replaces resource subscribe and the GET
stream, and DCR is deprecated in favour of Client ID Metadata Documents (CIMD stays supported by Sedra).

Compatibility matrix (spec, "Backward Compatibility"): a legacy server serves legacy and dual-era clients; a modern-only
client cannot use a legacy-only server. Claude Code states it uses a client runtime that supports `2026-07-28` and
"servers that don't support that revision connect with the earlier handshake"
(https://code.claude.com/docs/en/mcp, v2.1.323 or later; the stated behaviour of other vendors is UNVERIFIED).

Decision: the gateway stays legacy-era for now. Reasons: (a) every shipping client we know of still connects to a legacy
server; (b) becoming dual-era rewrites the session and credential binding (`session-binding.ts`, the session Durable
Object, `select_business` state); that is an R3 change on its own. Trigger to revisit: any target client (ChatGPT, Claude
web or desktop, Claude Code) stops connecting to a legacy-only server, or the owner decides to ship `@modelcontextprotocol/server`.
The `tenant` argument on every tool is already the stateless alternative to `select_business`, which keeps a later
migration small. Optional features below are never required for a legacy client.

## 3. Feature evaluation

| Feature | Official status | Decision | Fallback and notes |
| --- | --- | --- | --- |
| `outputSchema` plus `structuredContent` | Core spec. Servers MUST conform to a declared schema; a tool returning structured content SHOULD also return the JSON as text (tools page 2026-07-28). OpenAI recommends an output schema (https://developers.openai.com/apps-sdk/build/mcp-server) | Implement now, additive: one envelope schema valid for every status (success, dry_run, pending_approval, replayed, error and gateway-made errors). Typed `data` per capability is deferred: Core has no per-capability output schemas | `content[0].text` unchanged, so clients ignoring the schema see no difference |
| Tool annotations | Hints, untrusted unless the server is trusted. OpenAI and Anthropic directory checks require `readOnlyHint`, `destructiveHint`, `openWorldHint` (https://developers.openai.com/apps-sdk/build/mcp-server, https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy) | Implement now: `idempotentHint` was always true; made meaningful | Annotations never replace server-side checks |
| `dry_run` | Sedra convention, not MCP | Argument stays on every write (additive-only); the description says where a real preview exists and otherwise that the call is only validated; Core honours `dry_run` on every write (nothing executes) | Removing it is an owner decision with a compat-baseline change |
| Elicitation (form, URL) | Core client feature; in `2026-07-28` delivered through multi round-trip results (https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) | Deferred. Sedra's human steps (approvals, sign-in, money) already happen in the Sedra app. URL mode is the only fit for sensitive steps and needs a modern-era transport | Tool-based: `pending_approval` envelope with `approval_id`; `approvals_list`, `approvals_revise` |
| Tasks and background work | Official extension `io.modelcontextprotocol/tasks`; both sides must opt in (https://modelcontextprotocol.io/extensions/tasks/overview). Client support: UNVERIFIED (matrix cells could not be read) | Deferred. No Sedra tool is long-running: writes either finish or become approvals | Approvals are the durable handle |
| Progress and cancellation | Core utilities, request-scoped | Not needed: calls are short; the edge rate limit and Core timeouts apply | None |
| Resource subscriptions | Replaced by `subscriptions/listen` in `2026-07-28` | Not implemented; `list_changed` for tools is | Re-list |
| Resource links | Core tool-result content type (tools page) | Use for large results when a stable resource exists. None exists yet for exports, so not emitted | Inline truncated result plus cursor |
| File upload and download | No core feature | Existing tool-based flow: `media_upload_url_create` (PUT), `media_import_url`; documents through `finance_invoices_document_link`. Nothing new | Unchanged |
| Deep links | None in MCP; ChatGPT `openExternal`, MCP Apps `ui/open-link` | Blocked on Core and Apple (https links and universal links for approvals, orders, invoices); not invented here | The envelope carries `approval_id`; people open the Sedra app |
| Multiple accounts | OpenAI: `_meta["openai/profile"]` on a read-only tool identifies accounts (apps-sdk/build/mcp-server) | `platform_whoami` and `tenants_list` serve this; marking one with the OpenAI key is a plugin decision | Already available as tools |
| MCP Apps (SEP-1865, extension `io.modelcontextprotocol/ui`) | Official extension. Clients declare `capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes`; servers SHOULD check it; without support "tool behaves as standard tool"; UI MIME `text/html;profile=mcp-app`; default CSP is `default-src 'none'` and `connect-src 'none'` (https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx) | Separate PR (widget hosting), negotiated, additive | See the widget request in the plugin repository |
| Stale list caching (`ttlMs`, `cacheScope`) | Required on `2026-07-28` list results | Deferred with the modern era | n/a |
| Tool ordering | `2026-07-28`: SHOULD be deterministic | Registry order today (stable between calls, not pinned by a test) | n/a |

ChatGPT specifics (https://developers.openai.com/apps-sdk/build/mcp-server): tools without UI metadata work; important
server instructions belong in the first 512 characters; no documented size limit (UNVERIFIED beyond that). Whether
ChatGPT declares `io.modelcontextprotocol/ui` at initialize is not stated on that page: UNVERIFIED.
Claude Code: results over 50,000 characters are saved to a file unless the server raises the tool's own limit, and
`MAX_MCP_OUTPUT_TOKENS` warns on large output (from search summaries of https://code.claude.com/docs/en/mcp; exact key
names UNVERIFIED), so the gateway keeps results compact and capped.

## 4. Rules this gateway follows

- Optional or experimental protocol features are never required. Every Sedra operation is reachable with `tools/list` and `tools/call` only.
- Backward compatibility: field names, tool names and the envelope are additive only (`sedra-api-contracts`). `mcp-tools-baseline.json` is re-recorded deliberately by its owner when `tools/list` changes.
- Annotations are derived from Core metadata, never from the client. Authorization never depends on the client name: verified-client status changes only the consent display.
- A tool is listed only if the credential can use it (scope, role, not human-only, not platform-only, and, since #469, not a capability that needs a business permission machines never hold). Core re-authorizes every call. A call to a human-only capability by name gets Core's `forbidden` refusal ("reserved for signed-in humans"), not `not_found`.

## 5. Deferred, with reasons

| Deferred | Why | Trigger |
| --- | --- | --- |
| Dual-era (`2026-07-28`) server | Rewrites session and credential binding; R3; no client needs it yet | A target client drops legacy support, or owner decision |
| Typed `outputSchema` per capability | Core has no output schemas; generating them is a Core project | Core adds `output` to `defineCapability` |
| Elicitation, tasks, subscriptions, `ttlMs` | Need the modern era; no Sedra flow requires them | Same as above |
| Deep links | Needs Core link targets and an Apple universal-link decision | Owner and Apple |
| Description rewrite of the longest capabilities | Descriptions live in Core capability files owned by other branches; a length-budget test ratchets instead | Owners trim, then lower the budget |

## 6. Tool contract (what `tools/list` and `tools/call` return)

- Every tool has `title`, `inputSchema`, `outputSchema` and the four annotations. `outputSchema` is the Core envelope
  (`ok`, `status`, optional `approval_id`, `data`, `error`, `meta`), valid for every status and for gateway-made errors;
  `data` is untyped until Core has per-capability output schemas. `structuredContent` always satisfies it, and
  `content[0].text` carries the same JSON for clients that ignore structured output.
- Annotations come from Core metadata. `readOnlyHint` is true exactly for reads. `destructiveHint` is true for sensitive,
  approval-gated and delete/cancel/publish/overwrite capabilities (a proposal is how an assistant asks a person for
  something irreversible). `idempotentHint` is true for reads and set/replace writes (update, delete, publish, cancel,
  state transitions) and false for creates and records, even though every write takes an `idempotency_key`.
  `openWorldHint` is true for URL imports.
- `dry_run` is accepted by every write (removing an argument from a published tool is a breaking change). Preview is
  available on the tools whose description says "Supports dry_run." (Core implements a preview: `dry_run_preview` in the
  capability descriptor; an older Core falls back to `supports_dry_run`). On the others the description says the call is
  only validated and never executed. Removing the argument later is an owner decision with a compat-baseline change.
- Errors and approvals: an error has a stable `error.code`, `message`, optional `details.reason` and a bilingual
  `user_message` (Core and gateway alike: `rate_limited`, `not_found`, `invalid_input`, `result_too_large`,
  `upstream_error`). A pending approval is `status: pending_approval` with `approval_id`, `data.preview` and
  `data.message`; the person decides in the Sedra app, and `approvals_list` shows the queue.
- Results are never silently truncated. A result over 256 KiB is refused with `result_too_large` and a hint to narrow
  the request (filters, limit, cursor); pagination (cursor, `has_more`) is owned by Core.
- Measured on the registry at the time of the audit (308 tools; #469 later stopped listing 10 Helpdesk tools that every AI connection was refused, so the live count is lower and `mcp-coverage.md` is the generated source): `tools/list` is 579 KB, of which the output schema adds 127 KB (about 0.4 KB
  per tool). 40 of 163 writes have no real preview: they keep the `dry_run` argument and their description says it only validates
  (never executes); the server instructions say to dry-run "on tools that offer a preview".
- Untrusted content: capabilities that return business- or customer-authored text are flagged; the notice is in the text
  and in `structuredContent.meta`.

## 7. Drift protection

- Core: `src/lib/foulad/__tests__/mcp-tools-drift.unit.spec.ts` runs the gateway's `toMcpTool` over the real registry and
  fails on: a human-only or platform-only capability listed; a missing title, output schema or annotation; a read that is
  not read-only, idempotent and non-destructive; a sensitive or approval-gated tool not marked destructive; a write without the `dry_run`
  argument or whose description disagrees with `cap.preview`; a write without `idempotency_key`; a description over the length budget.
- Gateway: `test/tool-quality.test.mjs` (hints, dry_run, output schema validated with the SDK's JSON Schema validator for
  every status, size cap, error shapes, tenant argument) next to `tool-annotations.test.mjs` and
  `tool-list-changed.test.mjs`.

## 8. Status on foulad/main (after #465, #467, #469)

Fixed on main:
- `idempotentHint` meaning, `outputSchema`/`structuredContent`, `dry_run` honesty and standard error shapes (#465; the `dry_run` argument stays on every write, only the description says where a preview exists).
- Human-only capabilities are never listed and a call by name is refused with Core's `forbidden` shape (#465).
- Revocation: a disconnected connection is refused on the next `initialize`, `tools/list`, `resources/list`, `resources/read`, `prompts/list` and `prompts/get` (#467; resources and prompts previously could lag up to 60 s). `tools/call` is re-authorized by Core on every call. Measured by code reading and the gateway test harness, not against a live deployment.
- Tools every AI connection always refused are no longer listed; the registry, catalogue, tool list and docs are reconciled by a generated table in `mcp-coverage.md` (#469).

Still open (unchanged from the sections above): dual-era (`2026-07-28`) support, elicitation, tasks, subscriptions, typed per-capability output schemas, deep links, description trimming, and the items under section 5. Refresh-token reuse detection (SEC-01) is a proposal in `mcp-refresh-token-reuse.md`, not implemented.
