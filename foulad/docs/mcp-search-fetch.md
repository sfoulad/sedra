# MCP search and fetch (knowledge.search, knowledge.fetch)

Read-only tools for deep-research and company-knowledge assistants. Core capabilities `knowledge.search` and `knowledge.fetch`
(lib/foulad/knowledge.ts); the MCP gateway lists them as the tools `search` and `fetch` (apps/mcp-gateway/src/knowledge-tools.ts).

## Contract (OpenAI, read 2026-12-25 from developers.openai.com/api/docs/mcp)

- Tools `search` (input: one `query` string) and `fetch` (input: one `id` string), both read-only.
- `search` returns an object with one key `results`: an array of `{ id, title, url }`. `fetch` returns one object `{ id, title, text, url, metadata? }`.
- Return the object as `structuredContent` and also as the JSON-encoded string in one `text` content item. ChatGPT creates a citation only when `url` is a non-empty string.
- UNVERIFIED: whether extra keys (`type`, `snippet`, `untrusted_content`, `notice`, `skipped`) are tolerated by every client (they are additive; remove them if a client rejects them); whether a `sedra://` URL earns a citation (no https form exists yet); the error shape clients expect (the gateway returns an MCP tool error with the Sedra error envelope as text).

## Behaviour

- One business: the selected one (tool argument `tenant`, else `select_business`, else the only business of the connection; several and none selected is an error). Nothing is ever searched across businesses.
- Each source is an existing read capability called through the pipeline as the caller: products (`catalog.products.search`), orders (`orders.list`), customers (`customers.search` for people, `customers.get` by id for assistants), bookings (`bookings.list`/`get`), invoices (`finance.invoices.list`/`get`, manager), support conversations, business memory, objectives and policies. A source the caller cannot read is skipped and named in `skipped` with a reason (not_permitted, lookup_restricted, not_active, not_enabled, unavailable).
- Assistants cannot look people up by name, email or phone (ai-disclosure.ts): orders match by order number or id, customers by `cus_` id. Names and contact details stay withheld in `fetch` text exactly as in `orders.get` and `customers.get`.
- Ids are `type:id` and stable. `fetch` re-runs the owning `*.get` capability, so a malformed, unknown-type, other-business or missing id answers the same `not_found`.
- Bounds: 20 results (default 10), 5 per source, titles 160 characters, `text` 12000 characters, query 200 characters (clipped to each source's own limit). Money is formatted from the source value at the currency's decimals (BHD 3) or shown verbatim when the source already returns a decimal string; nothing is summed.
- Arabic: Arabic-Indic digits and alef/ya/ta-marbuta variants are folded for local matching; for an Arabic query the product's Arabic title and description (kept in product metadata, which the catalog text search does not read) are matched over the 100 most recently changed products.

## Links

`sedra://business/{tenant id}/{products|orders|customers|bookings|invoices|support|memory|objectives|policies}/{record id}`. Only some of these routes exist in the Sedra app today; the rest need an owner/Apple decision (and universal links for an https form). No https URL is invented.

## Gaps (deferred)

- No https citation URLs (no universal links or web app routes for merchant records).
- Invoice, booking, conversation, objective and policy matching is local over a bounded recent window (no source search input exists); older records are found by id.
- Product text search does not do word-level multi-token matching beyond what the catalog search does.
- The mcp-tools-baseline.json (recorded against a live server) is not updated here; additions are allowed.

## Business memory and workspace: gaps found and what was done

Read from capabilities/memory.ts, workspace.ts and business-brief.ts (shared memory, objectives, policies, plans, decisions, recommendations, reviews, hand-off, `memory.context` with a change cursor for cross-assistant continuity).

Fixed (additive):
1. `memory.objectives` and `memory.policies` had no read-by-id (plans, entries and reviews do). Both lists now accept an optional `id` (policies by id return any status). Used by `knowledge.fetch`.
2. `memory.entries.search` matched with plain lower-casing, so an Arabic query missed spelling variants (alef, ya, ta marbuta, diacritics, Arabic-Indic digits). It now uses the shared fold in lib/foulad/text-normalize.ts.

Deferred, with reasons:
- `memory.entries.search` loads at most 1000 entries and filters in memory; a database text index is a schema change and needs its own review.
- Plans, decisions, recommendations and reviews are not search sources yet; each needs its own result type and link route.
- Objective progress values are numbers (not decimal strings); changing the stored type is a contract change.
- Business-wide ranking across sources is interleaved, not scored; relevance ranking needs a real index.
