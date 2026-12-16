# Workforce prepared actions: shared lifecycle contract

Status: implemented in Core (branch `feat/workforce-prepared-action-lifecycle`), additive. Applies to every Living Workforce specialist, current and future, so later rounds add skills only, not new mechanics.

Sources of truth: `lib/foulad/workforce/actions.ts` (lifecycle), `workforce/targets.ts` (navigation), `capabilities/workforce.ts` (`workforce.actions.get`, `workforce.actions.run`), `docs/contracts/workforce-notification-examples.json` (real builder output with synthetic inputs and placeholder ids, checked by a unit test).

## 1. Notification payload

Every workforce notification has `data.type = "workforce"`, `data.specialist` (role key), `data.skill_key` (for example `manager.team_watch`), `data.route`, `data.deep_link`.

- New intelligence notices (all Khalid monitors and insights) also carry `data.advice[]`. Legacy notices (approvals watch, daily briefing, large order review and the earlier wave) do not. The app opens the rich detail only when `advice` or `prepared_actions` is present; otherwise it shows the existing notice.
- `advice[]` items: `what`, `why`, `recommend`, `action` (all `{en, ar}`, always both languages), `specialist`, optional `target`, optional `prepared[]` (array of objects, never ids), optional `supporting[]` (facts `{label, value}` in both languages, with an optional `source`: `"accounting"` for ledger figures or `"commerce_estimate"` for figures computed from orders; absent for plain facts).
- `prepared_actions[]` is the flat list of the same objects, each with `advice_index` = position in `advice[]`.
- A prepared action: `{ id, kind, state, label, preview, capability, input, requires_approval, expires_at, target? }`. `id` is a server record id (`wfact_...`). Text is rendered by Core; money is a decimal string; the app renders, never composes.
- `state` in the payload is the state when the notification was sent. Read the current state with `workforce.actions.get` when the detail opens.

## 2. States

`prepared`, `executing`, `awaiting_approval`, `executed`, `failed`, `declined`, `expired`.

| State | Meaning | App shows |
|---|---|---|
| prepared | Ready, not run | Button with `label`, confirmation text `preview` |
| executing | Another device or tap holds the claim | Spinner; read again shortly |
| awaiting_approval | An approval request exists (`approval_id`) | "Waiting for approval", opens Approvals (Face ID there) |
| executed | Ran as a person (`executed_by`, `executed_at`, redacted `result`) | Done, no button |
| failed | The capability refused or errored (`error_reason`) | Error text and a Retry button (retryable) |
| declined | The approval was rejected (`closed_reason: approval_rejected`) | Declined, no button |
| expired | Passed `expires_at` (7 days) or the condition cleared (`closed_reason: condition_cleared`) | Expired, no button |

Approvals follow the approval request: approved or executed means `executed`, rejected means `declined`, expired means `expired`, failed means `failed`. This is reconciled on every `workforce.actions.get`.

## 3. Reading and running

Read: `POST /sedra/app/invoke/workforce.actions.get` with `{ tenant, input: { ids: [..1 to 30] } }` returns `{ actions: [...], unknown_ids: [...] }` (same fields as above plus `attempts`, `episode_id`, `result`).

Run: `POST /sedra/app/invoke/workforce.actions.run` with `{ tenant, input: { action_id }, idempotency_key, reason? }`.

- Send a fresh `idempotency_key` per user tap. Reuse the same key only when retrying after a network drop.
- Do NOT post the prepared `input` to the underlying capability. That bypasses the record, so duplicate protection, expiry and completion state would not apply. This replaces the earlier instruction on issue 39.
- `reason` defaults to the action label.
- Only a signed-in person can run an action (`forbidden`, `human_only` for assistants and API clients). It runs as that person, so role, scope, rate limits, approval and audit are unchanged. The business is the one in `tenant`; another business gets `action_not_found` (404).

Outcomes:

| Response | App behaviour |
|---|---|
| ok, state `executed` | Show done, refresh |
| ok with `already_executed: true` | Same as done (another device finished first) |
| `pending_approval` / state `awaiting_approval` with `approval_id` | Show waiting; open Approvals |
| ok with `already_requested: true` | Approval already exists; open Approvals |
| 409 `action_in_progress` | Another device is running it; read again in a moment |
| 409 `action_expired` | Show expired, remove button |
| 409 `action_declined` | Show declined |
| 404 `action_not_found` | Hide the action |
| error with `details.reason`, `details.retryable: true` | State is `failed`; show message; Retry allowed |

An action claimed but never finished (crashed request) becomes claimable again after 2 minutes. A single conditional update decides the claim, so two devices never both run it.

### Editable text (`editable` and `edits`)

An action that carries wording for a customer or a task lists the text a person may rewrite before running it, in `editable` (on the notification payload and on `workforce.actions.get`):

```json
"editable": [
  { "field": "subject", "label": { "en": "Subject", "ar": "الموضوع" }, "min": 3, "max": 140 },
  { "field": "text", "label": { "en": "Message", "ar": "الرسالة" }, "min": 1, "max": 4000 }
]
```

Show each as an editable text field prefilled with the value in the action's `input[field]`, with the label and the length limits. To send the person's own wording, run with `input: { action_id, edits: { "text": "..." } }`. The server merges the edits into the stored input and runs that. Rules (code-declared per capability, never the client's choice):

| Capability | Editable fields |
|---|---|
| `support.conversations.create` (customer message) | `subject` (3 to 140), `text` (1 to 4000) |
| `memory.assignments.save` (task) | `title` (1 to 160), `detail` (0 to 1500) |

Required fields (Zain, Round 3): an editable entry may carry `required: true`, `empty: true` and `format` (`reference` or `date_not_future`). Such a field starts empty in `input` and the run is refused with 400 `invalid_input`, `details.reason: "edit_required"` (and `details.field`) until `edits` supplies it; a bad value is `edit_invalid`. Current required fields: `finance.vat.close_period.return_reference` and `finance.bank.clear.date`. See `workforce-finance-controller.md` section 2.

Anything else (order, amounts, prices, categories, ids, and every price or budget action) cannot be edited; a refused edit is 400 `invalid_input` with `details.reason` `edit_not_allowed`, `edit_invalid`, `edit_too_short` or `edit_too_long` and `details.field`, and it does not use an attempt or run anything. Text is trimmed. The edited input is kept on the record, so a retry or another device shows what was actually sent, and a repeat run returns the original outcome (`already_executed`), ignoring new edits. The action's `label`, `preview` and `capability` do not change. An action with an empty `editable` array has nothing to edit; omit `edits`.

## 4. When the condition clears

Executed, awaiting and declined actions keep their state. Unrun actions of a resolved episode expire with `closed_reason: condition_cleared`; the notification stays in the Inbox, with no button. A resolved recommendation is not repeated.

## 5. Navigation targets

`target = { screen, id?, capability? }`. Authoritative list (`workforce/targets.ts`). Every screen below is an existing Apple destination; no new screen is required.

| screen | Existing destination | id |
|---|---|---|
| approvals.detail | Approvals, request detail | approval id |
| orders.list | Orders list | none |
| catalog.products | Catalog, Products | product id (optional) |
| reports.sales | Reports, Sales | none |
| reports.inventory | Reports, Inventory | none |
| finance.installments | Finance, instalments outstanding | none |
| accounting.status | Accounting, sync status | none |
| subscription | Settings, Subscription | none |
| business.setup | Business, setup checklist | none |
| business.profile | Business, Profile | none |
| business.verification | Business, Verification | none |
| campaigns.list | Commerce Calendar | campaign id (optional) |
| payments.settings | Payment Methods | none |
| orders.detail | Orders, order detail (fallback: Orders list) | order id |
| bookings.detail | Bookings, booking detail (fallback: booking calendar) | booking id |
| customers.list | Customers list | none |
| customers.detail | Customers, customer detail (fallback: Customers list) | customer id |
| quotations.detail | Finance, Quotations, quotation detail (ledger only) | quotation id |
| finance.reports | Finance, Reports (fallback: Finance) | report name (optional) |
| finance.invoices | Finance, Invoices | none |
| marketplace.vendor_orders | Marketplace, Vendor orders | vendor id (optional) |
| products.list | Catalog, Products | none |
| promotions.list | Promotions | none |
| workforce.performance | Team and Access, AI Team, Performance | specialist key (optional) |
| assignments.detail | The specialist's Activity, task highlighted | task id |
| objectives.detail | AI Team, Performance | objective id (informational) |
| workforce.runs | AI Team, Performance | run id (informational) |

An unknown value falls back to `deep_link`. A unit test fails when a skill emits a screen that is not in this table, so the list cannot drift.

## 6. For later specialist rounds

A new skill declares prepared actions through the same helpers (`taskAction`, `PreparedAction`) and a `target` from the table. The engine binds them to records, expires them and reports state. A new capability needs no app change beyond its own result display; a new screen string needs an entry in `targets.ts`.

## 7. Security

No new execution path. Core runs the stored capability and input as the signed-in person through the normal pipeline. Skills still cannot declare sensitive capabilities. The record stores the input Core prepared, not client input; the run request carries only `action_id`. Results stored on the record are redacted to `{status, audit_id, output?}`.

## 8. Request and response schemas

Both are ordinary capabilities invoked through `POST /sedra/app/invoke/{capability}` (envelope, error shape and idempotency rules: `docs/api.md`, `docs/app-api.md`). Their request schemas are published in the generated OpenAPI document (`/sedra/openapi`) with the rest of the registry, and listed in `docs/mcp-coverage.md`.

`workforce.actions.get` (read, viewer, MCP: yes)
- Request `input`: `{ ids: string[1..30] }` (each id 8 to 60 characters).
- Response: `{ actions: Action[], unknown_ids: string[] }`.
- `Action`: `{ id, kind, state, label{en,ar}, preview{en,ar}, capability, requires_approval, expires_at|null, executed_at|null, executed_by|null ("user:<id>"), approval_id|null, result|null, error_reason|null, closed_reason|null, attempts, episode_id|null, editable: [{ field, label{en,ar}, min, max }] }`.
- `closed_reason`: `condition_cleared`, `approval_rejected`, or null. `result`: `{ status, audit_id, output? }` (redacted).

`workforce.actions.run` (write, manager or above, humanOnly, MCP: exempt)
- Request: `{ tenant, input: { action_id, edits?: { [field]: string } }, idempotency_key (8 to 128 characters), reason?, dry_run? }`. `dry_run: true` returns `{ will_run, preview, requires_approval, state }` and changes nothing.
- Response (HTTP 200): `{ action: Action, already_executed?: true, already_requested?: true }`, with `state` `executed` or `awaiting_approval`.
- Idempotency: the same key with the same request replays the stored response with status `replayed`; the same key with a different request is 409 `idempotency_conflict`. Different keys on one action are still protected by the record claim (section 3).
- Errors: 404 `not_found` (`action_not_found`), 409 `conflict` with `details.reason` `action_in_progress`, `action_expired` or `action_declined`, 403 `forbidden` with `details.reason` `human_only`, and 400 `invalid_input` for a refused edit (`details.reason` `edit_not_allowed`, `edit_invalid`, `edit_too_short`, `edit_too_long`), and a failed run returns the underlying error plus `details.prepared_action` and `details.retryable: true`.

## 9. Skill registry (documentation per skill)

Each skill below is registered in `lib/foulad/workforce` and listed by `workforce.skills.list`. All are deterministic; `ai_assist` (daily briefing and strategic insights only) is off by default and falls back to the deterministic text. Notification payloads follow section 1; every skill's `advice[]` text is Core-rendered in English and Arabic.

| Skill key | Trigger | Capabilities read | Prepared actions (approval) | Targets |
|---|---|---|---|---|
| manager.team_watch | every 60 min | workforce.performance.get, memory.assignments.list | extend_due (no), raise_priority (no) via memory.assignments.save | assignments.detail, workforce.performance |
| manager.objective_pace_watch | every 120 min, order.placed, payment.captured | memory.objectives.list, .progress | recovery task (no) | objectives.detail |
| manager.sales_anomaly_watch | daily at check_time | reports.sales_summary | comeback_draft: promotions.create, inactive (no) | orders.list, reports.sales |
| manager.financial_health_watch | every 180 min, payment.captured | finance.installments.outstanding, accounting.sync_status, reports.sales_summary | retry_failed: accounting.retry_failed (yes); follow-up tasks (no) | finance.installments, accounting.status, reports.sales |
| manager.setup_readiness | every 360 min | business.setup.status, accounting.setup_status | follow-up task (no) | business.setup, accounting.status, target from the setup item |
| manager.continuity_watch | every 360 min | subscription.get, business.verification.status | follow-up task (no) | subscription, business.verification |
| manager.policy_guard | every 30 min, foulad.approval.created | memory.policies.check | none (supporting facts only) | approvals.detail |
| manager.strategic_insights | daily at time_of_day, first days of month | reports.sales_summary | follow-up task per insight (no) | reports.sales, campaigns.list |
| sales.* (14 skills) | see `workforce-sales-intelligence.md` for triggers, subjects, prepared actions and targets per skill | orders, bookings, customers, finance quotations and receivables, reports | tasks with drafts (no); orders.delivery.mark_delivered, orders.customer_requests.decide, orders.ready, customers.notes.update run as the person | orders.detail, bookings.detail, customers.*, quotations.detail, finance.invoices, marketplace.vendor_orders, products.list, promotions.list |
| manager.ledger_financial_insights | every 360 min | finance.erp_report (profit_and_loss, cash_flow, commitments, receivables_ageing, budget_vs_actual) | follow-up tasks (no); see `workforce-finance-intelligence.md` | finance.reports, finance.invoices |
| manager.approvals_watch, daily_briefing, large_order_review | legacy notices (no `advice`) | see living-workforce-engine.md | none | existing notice |
| sales.preparation_watch, inventory.stock_watch, marketing.product_content_check, finance.unpaid_followup | legacy notices | see living-workforce-engine.md | task only | existing notice |

Per-skill purpose, thresholds and parameters: `docs/living-workforce-engine.md`. Real payloads: `workforce-notification-examples.json` (team_watch overdue and blocked, sales drop, books out of sync, past due subscription).

## 10. Documentation is part of done for every round

A specialist round is not complete until, in the same PR: this contract and the skill table are updated; new `target.screen` values are in `workforce/targets.ts` and section 5; new prepared action kinds have their capability, preview and approval stated; example payloads for each new skill are added to `workforce-notification-examples.json` (regenerate with `WRITE_FIXTURES=1`, run the unit test); `docs/mcp-coverage.md` lists any new capability; changes are additive and keep existing field names, with a breaking change needing a new version. Issue comments tell Apple what changed and never replace these documents.
