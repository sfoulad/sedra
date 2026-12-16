# Sedra AI Business Partner: architecture proposal

Status: proposal plus MVP slice on branch `feat/ai-business-partner-architecture`. Not deployed. All changes to
existing contracts are additive.

Owner direction: "persistent business memory, objectives, plans, assignments, decisions, recommendations and
cross-assistant business continuity through MCP."

## 1. Goal and principles

A business owner may work with Claude today, ChatGPT tomorrow and Sedra's own assistant in the app. Each of them
must find the same business state: what the business knows about itself, what it is trying to achieve, what was
decided and why, who is doing what, and where the last session stopped. That state belongs to the **business**, not
to any assistant vendor, and lives in Sedra.

Principles (unchanged Sedra rules, applied to a new domain):

1. **One pipeline.** Everything is a governed capability (`defineCapability`): the MCP gateway, the REST Agent API
   and the Sedra app (`POST /sedra/app/invoke/{capability}`) call the same code with the same scope, role, rate
   limit, idempotency, dry-run, approval and audit (ADR 0003). No vendor-specific memory APIs.
2. **AI proposes, people decide.** Assistants may write facts, propose objectives, decisions and recommendations,
   and report progress. Deciding, activating or abandoning an objective, accepting a recommendation and changing
   who owns work are people's acts. When an assistant asks for one, it becomes an approval request that runs as the
   approving person (`humanApproval`).
3. **Memory is data, never instructions.** Every read is marked `returns_untrusted_content`; every item carries its
   provenance (person, assistant label, channel, time) so the model and the person can judge it.
4. **Minimum necessary.** Business memory is about the business. Customer personal data is removed before storage.
5. **Postgres only, no paid services.** No vector database, no embeddings service, no LLM calls inside Sedra.
   Retrieval is structured (kind, key, topic, tags, status, recency) plus substring search.

## 2. Data model: module `business-memory` (`foulad_business_memory`)

All tables carry `tenant_id` (indexed) and Medusa's `created_at`, `updated_at`, `deleted_at` (soft delete). Every
query filters by the capability's tenant; ids from another business answer `not_found`. Provenance columns are the
same everywhere: `source_type` (`person` | `assistant` | `system`), `source_actor_id` (user id or AI connection id),
`source_label` (assistant client name, sanitised; null for people, whose name the app resolves), `source_channel`
(`mcp`, `rest`, `app`, ...), `source_request_id` (joins to the security audit log).

| Table | Purpose | Key fields | Phase |
| --- | --- | --- | --- |
| `foulad_memory_entry` (`mem_`) | Facts, preferences, context, lessons | `kind`, `key` (optional slug, unique among active entries of a business), `topic`, `title` (160), `body` (2000), `tags` (10), `status` (`active`, `superseded`, `archived`), `lineage_id` + `version` (append-only history), `expires_at`, `redactions`, `archived_reason` | MVP |
| `foulad_business_objective` (`obj_`) | Objectives with measurable targets | `title`, `description`, `metric`, `unit`, `baseline_value`, `target_value`, `current_value`, `due_date`, `priority`, `status` (`proposed`, `active`, `achieved`, `abandoned`), `progress_note`, `status_changed_by/at` (always a person), `version` | MVP |
| `foulad_business_decision` (`dec_`) | What, why, alternatives, who decided | `title`, `statement`, `rationale`, `alternatives [{option, why_not}]`, `reversible`, `objective_id`, `status` (`proposed`, `decided`, `rejected`, `superseded`), `proposed_by_*`, `decided_by` (person), `decided_at`, `decision_note`, `supersedes_id`, `version` | MVP |
| `foulad_business_activity` (`bact_`) | Continuity log: changes to the shared state and hand-off notes | `entity_type` (`memory`, `objective`, `decision`, `handoff`), `entity_id`, `action`, `summary`, `details`, actor columns, `request_id` | MVP |
| `foulad_business_plan` (`pln_`) | A plan towards an objective | `objective_id`, `title`, `summary`, `status` (`draft`, `active`, `completed`, `abandoned`), `version`, provenance | Phase 2 |
| `foulad_business_plan_step` (`pst_`) | Ordered steps | `plan_id`, `position`, `title`, `detail`, `status` (`todo`, `doing`, `done`, `skipped`, `blocked`), `assignment_id`, `version` | Phase 2 |
| `foulad_business_assignment` (`asg_`) | Who does what by when | `title`, `detail`, `assignee_type` (`person`, `assistant`, `team`), `assignee_id` (user id, AI connection id or role name), `status` (`open`, `in_progress`, `blocked`, `done`, `cancelled`), `due_at`, `objective_id`, `plan_step_id`, `created_by_*`, `version` | Phase 2 |
| `foulad_business_recommendation` (`brec_`) | An assistant's recommendation with evidence | `title`, `body`, `evidence [{kind: capability \| report \| entity, ref, summary, as_of}]`, `status` (`proposed`, `accepted`, `rejected`, `expired`, `superseded`), `expires_at`, `responded_by` (person), `response_note`, `decision_id` (accepting can create a decision) | Phase 2 |

Design notes:

- **Why a separate activity table** when `foulad_audit_log` exists: the audit log is the security record of every
  call (including reads and denials, manager-only, redacted inputs). The activity log is the business narrative an
  assistant reads to resume (viewer-level, only state changes and hand-offs). `request_id` links them.
- **Append-only memory.** An edit supersedes the old row and creates `version + 1` in the same lineage, so "who said
  this, when, through which assistant" is never lost. Objectives and decisions are updated in place with a
  version counter; their history is in the activity log and the audit log.
- **No links to commerce entities in MVP.** Memory may mention products or orders by id in text. Phase 3 can add
  Medusa module links (`defineLink`) from memory entries to products, customers (with PII rules) or orders.

## 3. Cross-assistant continuity

### Identity and scope of each assistant

Every assistant reaches Sedra through an AI connection (an `ai_assistant` API client tied to one business with a role
and scopes; OAuth consent or connect code, see `mcp-authorization.md`). Two new scopes:

| Scope | Grants | Presets |
| --- | --- | --- |
| `memory:read` | `memory_context`, searches and lists | `read_only` and `assistant` (new connections) |
| `memory:write` | write memory, propose objectives and decisions, report progress, hand-offs | `assistant` only |

Existing connections keep their stored scope list, so they gain nothing until the owner edits the connection
(opt-in). Deciding is not a scope: it is `humanApproval` on `memory.decisions.decide` and
`memory.objectives.set_status` (minimum role manager), so an assistant can only create an approval request; the
person who approves it in the Sedra app is recorded as `decided_by`.

Sedra's own assistant (future, in the app) uses the same capabilities. If it runs server-side it gets its own
`ai_assistant` identity per business (label "Sedra assistant"), never a person's session, so its writes are
attributed to it and bounded by the same scopes.

### Resume protocol

1. `tenants_list` / `select_business` (existing).
2. `memory_context`: active and proposed objectives, pending and recent decisions, recent memory (bodies shortened
   to 400 characters), the latest hand-off note, recent activity, counts and `as_of`.
3. Work, reading full entries with `memory_entries_get` when needed.
4. Before ending, `memory_handoff_write` (summary, open questions, next steps).
5. Next time (any assistant): `memory_context { cursor: <cursor from last time> }` returns only what changed.

Cursors (fix 2026-11-30, `lib/foulad/stable-cursor.ts`): timestamps on business-memory rows are written by the
database only (trigger `foulad_stamp_db_time`, millisecond precision; migration `Migration20261130090000`), and a
cursor is the pair (database timestamp, id) compared strictly-after, with id as the deterministic tie-breaker.
The app server's clock never enters a cursor. Because a transaction can commit after a read with an earlier
timestamp, the cursor's watermark stays `SETTLE_MS` (5 s) behind the database clock and carries a short tail of
records already delivered above it, so nothing is skipped or repeated. `memory_activity_list { cursor }` pages the
continuity log oldest first for incremental sync (`cursor: "start"` begins at the oldest; `next_cursor`,
`has_more`); its `since` parameter is kept for compatibility but is lossy at equal timestamps.

An MCP prompt `resume_business` (gateway `prompts.ts`) and one sentence in the gateway `instructions` ("start with
memory_context; end with memory_handoff_write") are proposed for Phase 1b. They are not in this slice because the
gateway files are being changed by the MCP OAuth workstream.

### Conflicts, versioning, idempotency

- **Idempotency:** every write already needs `idempotency_key` (pipeline ledger per actor). A retried call never
  creates a second entry.
- **Optimistic concurrency:** edits pass `if_version`. The version check is an atomic compare-and-set in Postgres
  (`update ... where id = ? and tenant_id = ? and version = ? returning version`), so of two assistants editing the
  same item one wins and the other gets `409 conflict` with `details.reason = version_mismatch` and
  `current_version`. It re-reads and merges; nothing is overwritten silently.
- **Keys:** at most one active entry per `key` per business (partial unique index). Writing an existing key without
  its id returns `conflict` with `reason = key_exists`, `id`, `current_version`.
- **Approvals carry intent, not versions:** an approved decision runs against the current row; if it is no longer
  `proposed` the execution fails with `conflict` and the approval records `failed`.

## 4. Governance and privacy

- **Tenant isolation:** tenant-scoped capabilities only; tenant id comes from the pipeline, never from input; reads
  and writes filter by it, and compare-and-set includes `tenant_id`. Unknown and foreign ids are the same
  `not_found`.
- **Personal data:** before storage every free-text field is screened: emails, international phone numbers, runs
  of 8 to 15 digits (local mobiles, personal ID numbers), Luhn-valid card numbers and IBANs are replaced by
  placeholders, and the row records `redactions`. The response tells the assistant what was removed. Dates and
  formatted amounts are kept. Names are not detected (no NLP); the tool descriptions say not to store customer data.
  Customer-specific memory (for example "this customer prefers evening delivery") stays out of scope until the
  owner decides (open question 2).
- **Prompt injection:** all memory capabilities set `returnsUntrustedContent`; the gateway prefixes the security
  notice; `memory_context` also returns a `guidance` line. Every item shows its source so the model sees whether a
  person or another assistant wrote it. Tool descriptions say never to store instructions to assistants. Sedra never
  executes memory content.
- **Audit:** the pipeline audits every call (redacted input); the activity log keeps the business narrative.
- **Limits (per business):** 500 active memory entries, 50 open objectives, 50 pending decisions, 300 memory writes
  per hour (on top of the pipeline's 30 writes and 120 reads per minute per actor and the gateway's 120 calls per
  minute). Field sizes: title 160, body 2000, 10 tags of 40.
- **Retention and deletion:**
  - Archive is soft (status) and reversible by writing a new version. Rows are never hard-deleted by assistants.
  - Business deletion: business-memory rows are deleted with the business (Phase 2: hook into the business
    deletion/purge path; today Sedra has no business deletion endpoint, only account deletion and demo purge).
  - Account deletion: attribution keeps the user id, which no longer resolves to a person after the account's
    personal fields are scrubbed. Nothing personal is stored in memory rows.
  - Expiring facts: `expires_at` hides an entry from active reads.
  - Export (Phase 2): `memory.export` (owner, people only) returns all business-memory tables as JSON.
  - Hard delete "forget" (Phase 2): owner-only, people-only capability that hard-deletes a lineage (for something
    stored by mistake), audited.
- **Cost:** Postgres tables and in-process logic only. No new services, no per-call vendor cost.

## 5. Permissions mapping

`permissions.ts` (`PERMISSIONS`, the per-member permission catalog) is for people's money actions today. Business
memory does not need new per-member permissions in MVP: team roles decide (viewer reads, operator writes, manager
decides). Proposed for Phase 2 if owners want finer control: `memory.decide` (default manager) as a `PermissionKey`
used by `memory.decisions.decide` and `memory.objectives.set_status`.

| Capability | Action | Scope | Min role | AI behaviour |
| --- | --- | --- | --- | --- |
| `memory.context` | read | `memory:read` | viewer | yes |
| `memory.entries.search`, `memory.entries.get` | read | `memory:read` | viewer | yes |
| `memory.entries.write` | write | `memory:write` | operator | yes (versioned, PII removed) |
| `memory.entries.archive` | write | `memory:write` | operator | yes (soft) |
| `memory.objectives.list` | read | `memory:read` | viewer | yes |
| `memory.objectives.save` | write | `memory:write` | operator | creates `proposed`; on active objectives progress only |
| `memory.objectives.set_status` | write, `humanApproval` | `memory:write` | manager | approval request, runs as the approver |
| `memory.decisions.list` | read | `memory:read` | viewer | yes |
| `memory.decisions.propose` | write | `memory:write` | operator | yes (status `proposed`) |
| `memory.decisions.decide` | write, `humanApproval` | `memory:write` | manager | approval request, runs as the approver |
| `memory.activity.list` | read | `memory:read` | viewer | yes |
| `memory.handoff.write` | write | `memory:write` | operator | yes |
| Phase 2: `memory.plans.*`, `memory.assignments.*` | read/write | `memory:*` | viewer/operator | assistants create and update; assigning to a person or reassigning a person's work: `humanApproval` |
| Phase 2: `memory.recommendations.propose` / `.respond` | write / write + `humanApproval` | `memory:write` | operator / manager | propose yes; accept or reject is a person's act |
| Phase 2: `memory.export`, `memory.forget` | read / write | - | owner | `humanOnly`, documented in `CAPABILITY_EXEMPT` |

Approval presentation: `approval-kinds.ts` keeps the existing `config_change` kind for both approval capabilities
(no new enum value reaches the apps) and adds capability-specific summaries ("Business decision proposed by an
assistant: review and decide"). A dedicated `business_decision` kind with its own review screen is an app change to
coordinate with Sedra-Apple first.

## 6. MCP tool surface and app API

MCP tools are generated from the registry (dots become underscores; all names are under 64 characters; titles set;
`readOnlyHint` for reads; on the OAuth branch `destructiveHint` is derived from the name, so `archive` and
`set_status` are marked destructive). Writes take `idempotency_key` and `dry_run`; tenant-scoped tools take `tenant`.

| MCP tool | Title | Main inputs | Output |
| --- | --- | --- | --- |
| `memory_context` | Resume: business state and recent hand-offs | `since?`, `limit?` | `as_of`, `objectives[]`, `decisions {pending[], recent[]}`, `memory[]`, `last_handoff`, `recent_activity[]`, `counts`, `guidance` |
| `memory_entries_search` | Search business memory | `q?`, `kind?`, `topic?`, `key?`, `status?`, `limit?`, `offset?` | `count`, `entries[]` |
| `memory_entries_get` | Read a memory entry with its history | `id` | entry + `history[]` |
| `memory_entries_write` | Remember something about the business | `id?` + `if_version?`, `kind`, `key?`, `topic?`, `title`, `body`, `tags?`, `expires_at?` | `entry`, `notice?` (what personal data was removed) |
| `memory_entries_archive` | Archive a memory entry | `id`, `if_version`, `reason` | `id`, `status` |
| `memory_objectives_list` | Business objectives | `status[]?`, `limit?` | `objectives[]` |
| `memory_objectives_save` | Propose or update an objective | `id?` + `if_version?`, objective fields | `objective` |
| `memory_objectives_set_status` | Activate, achieve or abandon an objective | `id`, `status`, `note?` | assistant: `pending_approval`; person: `{id, status, version}` |
| `memory_decisions_list` | Business decisions | `status[]?`, `objective_id?`, `limit?` | `decisions[]` |
| `memory_decisions_propose` | Propose a business decision | `title`, `statement`, `rationale?`, `alternatives[]?`, `reversible?`, `objective_id?`, `supersedes_id?` | `decision` (proposed) |
| `memory_decisions_decide` | Decide or reject a business decision | `id` (+`outcome`, `note`) or a new decision's fields | assistant: `pending_approval`; person: `decision` |
| `memory_activity_list` | Business continuity log | `since?`, `entity_type?`, `limit?` | `activity[]` |
| `memory_handoff_write` | Leave a hand-off note | `summary`, `open_questions[]?`, `next_steps[]?` | `handoff` |

Every item returns `source` / `proposed_by` `{ type, id, label, channel, at }` and `version`.

**Sedra app:** MVP needs no new routes: the app calls the same capabilities through the existing
`POST /sedra/app/invoke/{capability}`, and approvals appear in the existing approvals list. The MCP coverage test
stays green because no merchant route was added. Dedicated read routes (Phase 2, additive, each mapped in
`ROUTE_COVERAGE`): `GET /sedra/app/businesses/{t}/partner` (= `memory.context`), `.../partner/memory`,
`.../partner/objectives`, `.../partner/decisions`, `.../partner/activity`.

**Contract changes (all additive):** two new scope values (`memory:read`, `memory:write`) in the scope list and in
`GET /sedra/app/ai/permissions`; new capabilities in `/sedra/agent/capabilities` and OpenAPI; new approval summaries.
No field was removed or renamed.

## 7. Phased plan

| Phase | Content |
| --- | --- |
| **1 (this branch)** | Module with memory entries, objectives, decisions, activity; 13 capabilities; scopes; PII screening; compare-and-set versioning; approval summaries; unit tests; smoke test on a scratch database |
| 1b | Gateway: `resume_business` prompt and the instructions line; consent page and `SCOPE_INFO` texts for the new scopes (after the OAuth branch merges); regenerate `mcp-coverage.md` and `mcp-tool-catalog.md`; acceptance script in `tools/e2e` |
| 2 | Plans and steps, assignments, recommendations with evidence; `memory.export`, `memory.forget`; business-deletion cleanup; app read routes and screens; optional `memory.decide` permission; per-business memory on/off setting |
| 3 | Links from memory to commerce entities; scheduled reminders for due assignments and expiring entries (Medusa scheduled job, no paid service); Postgres full-text search (`tsvector`, Arabic and English) if substring search is not enough |

## 8. Test plan

- **Unit (in this slice, `__tests__/business-memory.unit.spec.ts`):** PII screening (removes emails, phones, cards,
  IBANs; keeps dates and amounts); registry contract (scopes, tenant scope, untrusted marking, human approval and
  manager role on deciding, name length); approval presentation; provenance and label sanitising; key conflicts,
  stale-version conflicts and history; tenant isolation; objective rules (assistant proposes, progress only on
  active, person activates); decision rules (assistant proposes, only a person decides, cannot decide twice);
  resume context and `since`.
- **Existing suites:** `mcp-coverage.unit.spec.ts` and `capabilities.unit.spec.ts` cover the new capabilities
  automatically (no raw/exec names, strict schemas, writes tenant scoped).
- **Smoke (done manually on a scratch database, not committed):** the full pipeline (`invoke`, `decideApproval`) on
  Postgres: write, duplicate key, new version, stale version, read-only connection refused, other business refused,
  objective proposal, AI status change becomes an approval that runs as the owner, progress update, decision proposal
  and approval, hand-off, `since` filtering, untrusted marking.
- **Phase 1b:** HTTP integration test (two API clients of different businesses; two assistants racing on one entry);
  gateway e2e listing the tools for read-only and assistant connections.

## 9. Open questions for the owner

1. **Default access.** Should new "Read only" connections get `memory:read` and "Assistant" connections
   `memory:write` by default (as implemented), and should existing connections be offered the new scopes in the app
   (they do not get them automatically)?
2. **Customer memory.** Is any customer-specific memory wanted (for example delivery preferences of a regular
   customer)? Today personal data is removed. If yes, it needs its own table linked to `customer`, masking, and
   deletion with the customer.
3. **Who decides.** Is manager the right minimum role for deciding and changing objective status, or owner only?
   Should a per-member `memory.decide` permission exist?
4. **Approval expiry.** Approval requests expire after 24 hours (platform default). Is that acceptable for decisions
   proposed by assistants (the proposal itself stays pending in memory and can be decided later in the app)?
5. **Assignments to assistants.** May an assignment name an assistant (a specific AI connection) as owner, and may
   assistants assign work to people without approval?
6. **Retention.** Keep superseded and archived memory forever, or purge after a period (for example 24 months)?
   Should an owner be able to hard-delete ("forget") an entry?
7. **Sedra's own assistant.** Will it run server-side inside Sedra (then it needs its own identity per business and
   a cost decision on model usage), or only as a client of the same MCP endpoint?
8. **Approval review screen.** Should the app get a dedicated "business decision" approval kind and screen
   (coordinate with Sedra-Apple), or is the generic one with the new summary enough?

## 10. Merge notes

- `feat/mcp-canonical-root` adds `SCOPE_INFO: Record<Scope, ...>` in `ai-authorization.ts`. Whichever branch merges
  second must add entries for `memory:read` ("Read the business's shared memory, objectives and decisions") and
  `memory:write` ("Save business memory and propose objectives and decisions; deciding needs you"), or the
  typecheck fails.
- `medusa-config.ts` registers `./src/modules/business-memory`; the migration is `Migration20261129194356`
  (generated with `npx medusa db:generate foulad_business_memory`).
