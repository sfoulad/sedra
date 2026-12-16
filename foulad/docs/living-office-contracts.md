# Living Office: Core contracts for Sedra-Apple

Status: **implemented on branch `feat/living-office-core` (PR #45), not merged, not deployed.** Nothing here is live
on api.sedra.one. Shipping needs an independent review and an owner-approved release, and each business is then
switched on only through the activation checklist (§10). Sedra-Apple's Build 11 keeps these contracts gated off
until Core sends the deployed SHA and the business passes that checklist.

Contract authority: Sedra-Apple's approved skill `sedra-living-office` (1.2.0) and Sedra-Apple's confirmed contract
and answers of 2026-11-30 (states, feed fields, retry, ai-usage, rollout, budget isolation, the ten answers to §11).
Core implements it on its **existing** assignment model (`memory.assignments.*`, table `foulad_business_assignment`)
and continuity log (`memory.activity.list`, table `foulad_business_activity`), extended additively. One model: no
parallel assignment table and no agent table. Specialists are a view over Core records.

Related: `docs/native-ai-execution.md` (budget, ledger, approval threshold, suspension), `docs/ai-business-partner.md`
(business memory), `lib/foulad/stable-cursor.ts` (cursors), `lib/foulad/office.ts`, `lib/foulad/capabilities/office.ts`,
`lib/foulad/office-commerce.ts` (implementation), `__tests__/living-office.unit.spec.ts` (the contract as tests).

## 1. Principles

- **Genuine activity only.** Every feed event is a row Core wrote when the change happened (an assignment created,
  started, completed; a condition Core detected; a commerce event Core received; a skipped schedule). Core never
  synthesises filler, invents progress or animates an assistant that is not executing.
- **Heartbeats are lightweight.** Executors send one every 60 s while working. A heartbeat updates liveness fields
  only: no feed event, no version bump, no AI invocation, no credit use. Condition detection is one indexed query
  bounded to running assignments; idle and finished work causes no processing and no repeated events; each state
  transition emits exactly one event (tested).
- **Three execution modes, one model.** External MCP assistants (`assistant`), Sedra's native AI (`sedra_ai`) and
  deterministic Core workflows (`scheduled_workflow`) share the same assignments, specialist identities,
  permissions, business memory and audit trail. People's own tasks use the same table but are not in the office feed
  (v1).
- **Core is the source of truth** for `stalled`, `disconnected` and `long_running`; the app never derives them (its
  30-minute safety net applies only when Core omits a state).
- **The AI budget only gates `sedra_ai` work.** A suspended or exhausted native AI budget stops creating, retrying
  and running Sedra AI work only. External assistants, workflows and commerce events keep running and reporting;
  `ai-usage.state` never blocks them (tested).
- **Rollout.** The Living Office serves a business only after activation (§10). `capabilities.assign_work` is true
  only where native AI is also enabled: the allow-listed businesses (owner decision 2026-12-03; internal test businesses first, then legitimate ones).

## 2. Data model additions (additive)

`foulad_business_assignment` (generated migration `Migration20261130062559`), all nullable or defaulted:

| Field | Type | Meaning |
| --- | --- | --- |
| `specialist` | text | Specialist key (§4). Null for work not given to a specialist (legacy rows). |
| `kind` | text | `general`, `report`, `fulfilment`, `briefing`, `review`. |
| `lifecycle` | enum | `queued`, `started`, `in_progress`, `waiting_approval`, `blocked`, `failed`, `completed`, `cancelled`. |
| `execution_mode` | text | `person`, `external_assistant`, `sedra_ai`, `workflow`. Null rows derive it from `executor`. |
| `collaborators` | json | Specialist keys working on it (meeting). Set by the executor's report or the workflow definition; unknown keys are dropped. |
| `schedule`, `next_run_at`, `recurrence_of` | json, timestamptz, text | `{ at }` or `{ rrule }` + `timezone`; next occurrence; source of an occurrence. |
| `last_report_at` | timestamptz | Last report or heartbeat (database time). Exposed as `last_heartbeat_at`. |
| `started_at` | timestamptz | When the executor reported `started`. |
| `expected_duration_s` | integer | Reported by the executor with `started`. Without it there is no `long_running`. |
| `lease_owner`, `lease_expires_at` | text, timestamptz | Worker lease for `sedra_ai` and `workflow` runs. |
| `condition`, `condition_at` | text, timestamptz | Condition Core last recorded, once per episode. |
| `retry_count` | integer | Retries a person requested. |

Indexes: `(next_run_at)` and `(lifecycle, last_report_at)` (the job's two queries). Other additions:
`foulad_business_activity.entity_type` gains `alert` and `commerce`; `foulad_business_workspace_settings` gains
`office` (personalisation); business-memory timestamps are written by the database (§6). New module `ai-execution`
(ledger, execution control, activations): native-ai-execution.md.

### Mapping onto the existing status (one model)

`status` stays the compatible summary that `memory.assignments.*`, the brief and existing clients read:

| lifecycle | status | Note |
| --- | --- | --- |
| queued | todo | |
| started, in_progress | in_progress | |
| waiting_approval | blocked | `blocker` note; the approval id is in `refs` (`{ type: "approval", id }`). |
| blocked | blocked | `blocker` required. |
| failed | blocked | `blocker` = failure note (consolidation decision C1). |
| completed | done | `completed_at`, `progress` 100. |
| cancelled | cancelled | |

Reading rule: a stored lifecycle is used when it maps to the stored status; otherwise (rows from before the Living
Office, or a later status change through `memory.assignments.save`) it is derived from the status. A status change
through `memory.assignments.save` also rewrites `lifecycle`.

### Backward compatibility (how it was checked)

Every change is additive: new optional fields and tables, new routes, new capabilities. No existing field, route,
input or enum value was removed or retyped.
- `memory.assignments.save` / `.list` keep their inputs and outputs; `assignmentView` gains `lifecycle`,
  `specialist`, `kind`, `execution_mode` only. Old clients keep reading `status` (mapped above). The existing
  business-memory unit tests pass unchanged, and a test writes and reads tasks through the old capability.
- `memory.activity.list` gains `cursor` paging; its newest-first default and `since` are unchanged.
- The brief's change log excludes commerce events, so its content is as before.
- Notifications gain `data.specialist` (an extra key in an object).
- The recorded API baseline (`foulad/tools/e2e/compat-baseline.json`, checked by `compat-check.mjs`) contains no
  business-memory or office endpoint, and none of its endpoints changed shape in this branch. The live compat check
  was not run here (it needs a running server); it is part of the release runbook.

## 3. App-facing states (exact strings)

`state` is exactly one of `queued`, `started`, `in_progress`, `waiting_approval`, `blocked`, `failed`, `completed`,
`stalled`, `disconnected`, `long_running`, `cancelled` (the app accepts and ignores `cancelled`). It is a
Core-derived condition while running, else the stored lifecycle.

Heartbeat: executors send `heartbeat` every **60 s**. Timeout **5 minutes** (configurable,
`SEDRA_OFFICE_HEARTBEAT_TIMEOUT_MIN`, 1-60). Worker lease for `sedra_ai` and `workflow`: **15 minutes**
(3 x timeout), renewed by every report or heartbeat.

Conditions apply only while running (lifecycle `started` or `in_progress`) and never to people's tasks. In order:

| State | Rule |
| --- | --- |
| `disconnected` | Evidence the executor is gone. External assistant: its AI connection is revoked, disabled or no longer on the business. Sedra AI / workflow: the lease expired (no heartbeat for 15 min) or was released on shutdown. |
| `stalled` | No report or heartbeat within 5 minutes, without evidence of loss. |
| `long_running` | Heartbeats still arrive, and time since `started_at` exceeds `expected_duration_s`. Not a warning (event severity `info`). No expected duration: never long_running. |
| `failed` | Terminal error reported by the executor, with a note. Final for the executor. |
| `completed` | Reported with evidence (a note or refs). |

`state_since` gives when the condition began.

Transitions: queued → started | waiting_approval | blocked | failed | completed; started/in_progress → heartbeat |
progress | waiting_approval | blocked | failed | completed; waiting_approval/blocked → started | progress |
blocked/waiting_approval | failed | completed; failed, completed, cancelled → nothing (409 `invalid_transition`,
from failed 409 `retry_requires_person`). Any report or heartbeat clears a condition. A person cancels (any
non-final state) or retries (failed | stalled | disconnected → queued). Core's job (every 5 minutes) records each new
condition once per episode. **No automatic retries.**

## 4. Specialists (confirmed)

Keys: `manager`, `sales`, `marketing`, `finance`, `inventory`, `support`.

| Specialist | Dashboard attention kinds | Approvals (by capability) | Notifications (`data.type`) |
| --- | --- | --- | --- |
| manager | domain_issue, subscription_issue, marketplace_application | everything not listed below | business_review, application, onboarding |
| sales | unfulfilled_orders, upcoming_bookings | orders.*, bookings.* | order, booking |
| marketing | | website.* (publishing), promotions.* | |
| finance | awaiting_offline_payment, pending_payments | refunds, payments.*, finance.*, office.ai_run.start | |
| inventory | out_of_stock, low_stock | catalog.*, inventory.*, price changes | |
| support | | customers.*, support.* | |

Notifications carry `data.specialist` with these keys where known (approvals: by their capability).

Personalisation (validated): `display_name` 1-24 characters (no control characters); palette `skin` 0-5, `hair`
0-5, `shirt` 0-9, `hair_style` `short` | `long` | `bald` | `ghutra` | `hijab`, `accessory` `none` | `glasses` |
`headset`; `seasonal_decorations` on/off. Anything else is a 400.

## 5. HTTP contract (field level)

All routes are at `/sedra/app/businesses/{t}/office/...` and the legacy `/foulad/...` alias, use the app session and
run through the capability pipeline (same scopes, roles, tenancy, idempotency and audit as MCP). Errors use
`{ error: { code, message, details: { reason, ... } } }`. Every route except `…/report` returns 403
`living_office_not_enabled` for a business that is not activated (§10).

### 5.1 GET …/office/feed?cursor&limit — `office.feed` (viewer+)

- Without `cursor` (first load): events of the **last 24 hours, at most 50, newest first**, and a `next_cursor`
  positioned after them.
- `cursor=start`: the full history from the oldest. With a cursor: events strictly after it, **oldest first**.
- `limit` 1-100 (default 50).

```
{
  as_of, business_time: { timezone, local_date, local_time, weekday, period: morning|afternoon|evening|night },
  heartbeat: { interval_seconds: 60, timeout_minutes: 5, lease_minutes: 15 },
  capabilities: { living_office, assign_work, cancel_work, retry_work, personalise, report_progress, view_ai_usage },
  ai_execution: { available, reason }, ai_usage: { period, state, reason },
  specialists: [{
    key, role: { en, ar }, name, default_name: { en, ar }, palette,
    assistant: { connected, sedra_ai, external },
    attention_kinds, notification_types,
    counts: { queued, active, waiting_approval, blocked, failed, stalled, disconnected, long_running, completed_today, upcoming, approvals_pending },
    assignments: [Assignment],          // all open ones plus those completed in the last 24 hours
    upcoming: [{ id, title, next_run_at, schedule }]
  }],
  unassigned_open_assignments, approvals: { pending, linked_to_assignments }, seasonal_decorations,
  events: [Event], next_cursor, has_more
}
```

`specialists[].assistant.connected` (an empty desk when false) is separate from an assignment's `disconnected`.

**Assignment**: `{ id, version, specialist, title, instruction, kind, state, state_since, lifecycle, status, progress,
started_at, last_heartbeat_at, expected_duration_s, retry_count, blocker, execution_mode, source, executor,
assignee: { type, id }, collaborators, recurring, schedule, next_run_at, recurrence_of, priority, due_at,
completed_at, result_note, refs, created_by: { type, label }, created_at, updated_at }`. `source` is `assistant`,
`sedra_ai` or `scheduled_workflow`.

**Event**: `{ id, at, type, entity: { type, id }, summary, specialist, state, lifecycle, progress, kind, severity,
note, refs, data /* commerce events */, source, origin, actor: { type, id, label } }`.

- `type` (underscore form):
  - Assignments: `assignment_queued`, `assignment_scheduled`, `assignment_started`, `assignment_progress`,
    `assignment_waiting_approval`, `assignment_blocked`, `assignment_failed`, `assignment_completed`,
    `assignment_cancelled`, `assignment_retry_requested`, `assignment_due`, `assignment_stalled`,
    `assignment_disconnected`, `assignment_long_running`.
  - Alerts: `alert_occurrence_skipped`.
  - Commerce: `order_placed`, `order_fulfilled`, `payment_received`, `refund`.
  - Records written by assistants, Sedra AI or Core jobs: `recommendation_*`, `review_*`, `plan_*`, `decision_*`.
- `source`: `commerce_event` | `scheduled_workflow` | `assistant` | `sedra_ai`. An assignment event takes its
  assignment's stream (a person cancelling Sedra AI work is a `sedra_ai` event with `actor.type` person). Records
  outside these streams (people's own tasks, memory edits) are not office events. A page can hold fewer events than
  `limit`: keep paging while `has_more` is true.
- `origin`: `system` | `ai_recommendation` | `assistant`. Commerce events and Core jobs are `system`. Unknown values
  mean assistant, never Sedra.

**Commerce events** (`source` commerce_event, `origin` system, tenant-scoped, written by subscriber
`office-commerce` only from events Core already receives, idempotent per business, kind and entity; no customer
personal data):

| type | From | Specialist | `data` |
| --- | --- | --- | --- |
| `order_placed` | `order.placed` | sales | order_id, display_id, total, currency_code |
| `order_fulfilled` | `order.fulfillment_created` | sales | order_id, display_id, fulfillment_id |
| `payment_received` | `payment.captured` | finance | payment_id, order_id, display_id, amount, currency_code |
| `refund` | `payment.refunded` | finance | same as payment_received |

Not written yet, because Core emits no such event today: `stock_low`, `stock_out`, `ticket_opened`,
`ticket_replied`, `achievement`. Stock levels remain visible through the dashboard attention items
(`low_stock`, `out_of_stock` → inventory).

**Ordering and cursor**: (database timestamp, id), strictly after the cursor, ties by id in byte order; the watermark
stays 5 s behind the database clock and carries the ids of newer events already delivered, so late commits are
delivered once and nothing twice. Malformed cursors: 400 `invalid_input`.

### 5.2 POST …/office/assignments — `office.assignments.create` (manager+, people only)

Body `{ specialist, instruction (1-2000), title?, kind?, schedule?: { at | rrule, timezone }, priority?, due_at? }`;
send `Idempotency-Key`. Returns `{ assignment }` (state `queued`, `execution_mode` `sedra_ai`). RRULE subset:
`FREQ=DAILY|WEEKLY|MONTHLY`, `INTERVAL`, `BYDAY` (weekly), `BYMONTHDAY` 1-28 (monthly), `BYHOUR`, `BYMINUTE`, in the
schedule's timezone (daily briefing at 07:00 business time: `FREQ=DAILY;BYHOUR=7;BYMINUTE=0`).

Errors: 403 `living_office_not_enabled`; 403 `native_ai_unavailable` (`details.detail`: `disabled_by_environment`,
`disabled`, `not_allowed`, `not_activated`, `credits_unverified`); 409 `ai_budget_suspended`;
409 `ai_budget_exhausted`; 409 `plan_limit_reached` (20 open, 10 recurring per business until plan entitlements
exist); 400 `invalid_schedule`.

When a queued Sedra AI assignment is started, its worst-case cost is compared with the **human-approval
threshold** ($0.25, configurable): above it the assignment shows `waiting_approval` with a linked approval
(capability `office.ai_run.start`, routed to finance) and runs only after a person approves; a rejection cancels it
with no cost (native-ai-execution.md §5). The threshold applies at exactly the configured amount (an estimate of
$0.25 needs approval). `office.ai_run.start` is people only (never offered to assistants or MCP) and takes only
`{ assignment_id }`: an approved run reads the approved estimate from Sedra's own stored approval record, never from
the caller's input or idempotency key.

Sedra AI and workflow assignments change only through the people-only office actions: `memory.assignments.save`
refuses an assistant's edit, re-queue or cancel of one (403 `person_required`), and an assistant cannot create a
scheduled (workflow) task. Text not written by a person reaches the model only as quoted, labelled untrusted data.

### 5.3 POST …/office/assignments/{id}/cancel — `office.assignments.cancel` (manager+, people only)

Body `{ if_version?, reason? }`. Any non-final assignment → `cancelled`; a recurring one stops. 409
`invalid_transition` when already completed or cancelled.

### 5.4 POST …/office/assignments/{id}/retry — `office.assignments.retry` (manager+, people only)

Body `{ reason (required), if_version? }`. Only from `failed`, `stalled` or `disconnected`; otherwise 409
`retry_not_allowed` with `details.state`. Back to `queued`, `retry_count` + 1; event `assignment_retry_requested`.
For Sedra AI work the budget gate applies (`ai_budget_suspended`, `ai_budget_exhausted`, `native_ai_unavailable`).

### 5.5 POST …/office/assignments/{id}/report — `office.assignment.report` (operator+)

Body `{ event: started|heartbeat|progress|waiting_approval|blocked|failed|completed, progress?, note?, approval_id?,
refs?, collaborators?, expected_duration_s?, if_version? }`. An external assistant reports only on assignments given
to it (403 `not_executor`), Sedra AI only on `sedra_ai` assignments. `blocked` and `failed` need `note`;
`completed` needs `note` or `refs`; `waiting_approval` needs a pending `approval_id` of this business.
`collaborators` keeps only valid specialist keys. Not gated by activation: it writes only the shared assignment
model.

### 5.6 GET …/office/ai-usage — `office.ai_usage` (manager+)

```
{ period: "YYYY-MM", used: "12.40", cap: "50.00", unit: "usd", state: active|warning|suspended, reason?,
  breakdown: { actual, reserved, remaining, simulated: { amount, runs, fake: true } },
  credit_pool: { ceiling_share: 0.8, reserve_share: 0.2, suspended },
  approval_threshold: "0.25", native_ai: { available, reason }, as_of }
```

The stable contract is `{ period, used, cap, unit, state }`. Amounts are decimal strings in US dollars (two decimals,
spend rounded up). `used` = settled actual cost + open reservations, real spend only. The additive breakdown keeps
apart:
- `actual`: settled from the provider's usage fields;
- `reserved`: pre-flight worst-case estimates of runs not yet settled;
- `simulated`: fake-provider activity, flagged `fake`, never real spend;
- `credit_pool`: the platform's 80% ceiling and 20% reserve, as shares (absolute platform credits are shown only
  to platform administrators).

`state`: `suspended` (platform suspension, `ai_budget_suspended`; or this business's cap reached,
`ai_budget_exhausted`), `warning` (>= 80% of the business cap, or a platform warning level), else `active`. It
concerns `sedra_ai` work only.

### 5.7 Specialist names and looks: `office.personalisation.get` / `.set`

Specified and released separately in PR #48: see `docs/specialist-identity.md`. That covers the identities (key,
`specialist_id`, role, default name, display name, resolved name, look), `revision` and `if_revision`, the name
validation rules, `only_if_default`, the audit, and the rollback rules.

It is not AI and has no activation gate. The Living Office reads the same stored values (`office` JSON in the
workspace settings) for `specialists[].name` and `palette`, and never redefines these capabilities.

### MCP

`office.feed` and `office.assignment.report` are ordinary capabilities (scopes `memory:read` / `memory:write`).
Creating, cancelling, retrying and personalisation are people-only (exemptions in `mcp-coverage.ts`);
`office.ai_run.start` is an approval for assistants. Gateway listing and merchant wording need the owner's approval
before release.

## 6. Timestamps and cursors

Business-memory timestamps are written by Postgres only (trigger `foulad_stamp_db_time`, millisecond precision,
`Migration20261130090000`), verified on a real Postgres. Feed ordering and cursors never mix app and database clocks.

## 7. Permissions and audit

| Capability | Action | Scope | Min role | AI |
| --- | --- | --- | --- | --- |
| `office.feed` | read | memory:read | viewer | yes |
| `office.assignment.report` | write | memory:write | operator | own work only |
| `office.assignments.create` / `.cancel` / `.retry` | write | memory:write | manager | no (people only) |
| `office.ai_run.start` | write, approval | memory:write | manager | approval request only |
| `office.ai_usage` | read | memory:read | manager | read |
| `office.personalisation.get` / `.set` | read / write | memory:read / write | viewer / manager | read / no |

The pipeline audits every call; every change also writes a continuity-log row with provenance (person, assistant or
system; channel `sedra_ai` for native execution; `commerce` for commerce events). Text is screened for customer
personal data. Reads are marked untrusted content.

## 8. Owner decisions needed

1. Plan limits for Sedra AI assignments (now 20 open, 10 recurring per business).
2. Default per-business AI cap (now $5 per month) and per-run cap (now $1): native-ai-execution.md §9.
3. Whether to add Core events for stock thresholds, support tickets and achievements (none exist today).

## 9. Sedra-Apple's answers (2026-11-30), as implemented

1. Specialist keys and the attention, approval and notification mapping: §4.
2. Heartbeat 60 s, stalled after 5 min, lease 15 min; `expected_duration_s` only from the executor: §3.
3. Event kinds `assignment_disconnected`, `assignment_long_running`; long_running is not a warning. All event kinds
   now use the underscore form for consistency (§5.1).
4. Personalisation lists and display name: §4.
5. People's own tasks are not in the feed (v1).
6. Commerce events: the four Core can derive from its own events (§5.1); five are not possible yet.
7. First load: last 24 hours, at most 50, newest first; assignments open plus completed in 24 hours.
8. ai-usage: `unit` "usd", `used` and `cap` as decimal strings.
9. waiting_approval: blocker note plus approval id (in `refs`).
10. Collaborators: from the executor's report or the workflow definition; unknown keys dropped.

## 10. Availability

Owner directive 2026-12-05 (enable by default; `sedra-internal-contracts/owner/enable-by-default-directive-2026-12-05.md`):
the Living Office and the Business Workspace are on for every business that is not suspended. There is no
per-business owner approval and no Sedra-Apple confirmation step any more.

**Kill switches only.** `SEDRA_DISABLE_LIVING_OFFICE=1` turns the office off for the deployment: the office
capabilities (`office.feed`, `office.assignment.report`, `office.assignments.*`, `office.ai_run.start`,
`office.ai_usage`) answer 403 `forbidden` (`details.reason: feature_disabled`) and are not listed, and the
commerce-event subscriber and the lifecycle job do no work. `SEDRA_DISABLE_BUSINESS_WORKSPACE=1` does the same for every
`memory.*` capability, the `memory:read` / `memory:write` scopes and the workspace housekeeping job. Unset means on.
The older enable variables (`SEDRA_LIVING_OFFICE`, `SEDRA_BUSINESS_WORKSPACE`) are ignored. The specialist
personalisation (`office.personalisation.*`) has never been behind a switch.

**Platform release gate (automatic, per build).** The business-independent Core checks are re-run for every build with
no human step. They cover schema columns, database-time triggers, registered office capabilities and whether the
running build's SHA is known. They run on every tick of the Living Office job, and lazily on the first request after a
deploy (at most once a minute per build while the gate is not passing). The result is stored with the build's SHA in
its own control row (`key = "office_build_gate"`; visible as `office_build_gate` and `office_gate_open`). The gate fails
closed: a failing build serves nobody until a passing build is deployed. This is an automatic health check, not an
approval.

**Per-business Core checks (informational).** The `office_activations` records and the
`activation: { tenant_id, ... }` calls on `POST …/native-ai/control` still work. Existing records are kept and the job
still refreshes their Core checks. They no longer decide whether a business is served.
`POST …/native-ai/activation-check { tenant_id, deployed_sha }` still runs the checks by hand.

**AI spend is separate and unchanged.** Native AI keeps its own controls (native-ai-execution.md §6), and the office
never allows AI spend by itself:
- the deploy switch;
- the platform control;
- the AI allow-list;
- verified credits;
- the platform, business and run ceilings;
- cost approvals.

## 11. Questions for Sedra-Apple

All ten questions of 2026-11-30 are answered (§9). Open:
1. Underscore event kinds: Core renamed every event kind to the underscore form (`assignment_started`, ...) to match
   your `assignment_disconnected` / `assignment_long_running`. Please confirm.
2. Commerce events not yet possible (`stock_low`, `stock_out`, `ticket_opened`, `ticket_replied`, `achievement`):
   keep using the dashboard attention items for stock until Core emits stock events.
