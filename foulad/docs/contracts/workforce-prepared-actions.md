# Workforce prepared actions: shared lifecycle contract

Status: implemented in Core (branch `feat/workforce-prepared-action-lifecycle`), additive. Applies to every Living Workforce specialist, current and future, so later rounds add skills only, not new mechanics.

Sources of truth: `lib/foulad/workforce/actions.ts` (lifecycle), `workforce/targets.ts` (navigation), `capabilities/workforce.ts` (`workforce.actions.get`, `workforce.actions.run`), `docs/contracts/workforce-notification-examples.json` (real builder output with synthetic inputs and placeholder ids, checked by a unit test).

## 1. Notification payload

Every workforce notification has `data.type = "workforce"`, `data.specialist` (role key), `data.skill_key` (for example `manager.team_watch`), `data.route`, `data.deep_link`.

- New intelligence notices (all Khalid monitors and insights) also carry `data.advice[]`. Legacy notices (approvals watch, daily briefing, large order review and the earlier wave) do not. The app opens the rich detail only when `advice` or `prepared_actions` is present; otherwise it shows the existing notice.
- `advice[]` items: `what`, `why`, `recommend`, `action` (all `{en, ar}`, always both languages), `specialist`, optional `target`, optional `prepared[]` (array of objects, never ids), optional `supporting[]`.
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
| workforce.performance | Team and Access, AI Team, Performance | specialist key (optional) |
| assignments.detail | The specialist's Activity, task highlighted | task id |
| objectives.detail | AI Team, Performance | objective id (informational) |
| workforce.runs | AI Team, Performance | run id (informational) |

An unknown value falls back to `deep_link`. A unit test fails when a skill emits a screen that is not in this table, so the list cannot drift.

## 6. For later specialist rounds

A new skill declares prepared actions through the same helpers (`taskAction`, `PreparedAction`) and a `target` from the table. The engine binds them to records, expires them and reports state. A new capability needs no app change beyond its own result display; a new screen string needs an entry in `targets.ts`.

## 7. Security

No new execution path. Core runs the stored capability and input as the signed-in person through the normal pipeline. Skills still cannot declare sensitive capabilities. The record stores the input Core prepared, not client input; the run request carries only `action_id`. Results stored on the record are redacted to `{status, audit_id, output?}`.
