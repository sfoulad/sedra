# Living Workforce engine (D11, wave 1; D12 skills below)

One shared, server-side engine runs every specialist's skills. It depends on no device: the Sedra app does not need
to be open and the merchant's phone may be offline. It is deterministic. The one optional AI step is off by default
and goes through the native-AI controls.

- Code: `src/lib/foulad/workforce/` (engine, skills), `src/modules/workforce/` (state), `src/jobs/living-workforce.ts`,
  `src/subscribers/living-workforce.ts`, `src/lib/foulad/capabilities/workforce.ts`.
- On by default (owner directive 2026-12-05). Kill switch `SEDRA_DISABLE_LIVING_WORKFORCE=1`: while it is set, the `workforce.*` capabilities answer 403
  `feature_disabled` and are not listed, the job writes nothing (not even a job-health row), and the subscriber
  returns at once.
- With the flag on, a skill runs for a business only when it has a stored setting that is enabled: a manager or owner
  enables it (`workforce.skills.configure`), or the default skill configuration below stored it. Safe skills start on
  for every business with no owner action (owner decision 2026-12-03); a manager can switch any of them off.
- Tests: `integration-tests/http/living-workforce.spec.ts` (real Postgres) and
  `src/lib/foulad/__tests__/living-workforce.unit.spec.ts`.
- Production acceptance: `foulad/tools/e2e/workforce-acceptance-production.mjs`.

## How it works

| Concern | Mechanism |
| --- | --- |
| Triggers | Schedules and deadlines: `foulad_workforce_skill.next_run_at`, claimed with `FOR UPDATE SKIP LOCKED` by the job (every 5 minutes). A monitor brings `next_run_at` forward to its next known deadline, for example an order's preparation time. Events (see the table below) wake the skills that listen to them. A manual run is a person's "run now" or a dry run. |
| Runs | One row per execution in `foulad_workforce_run`, unique per (business, skill, `dedupe_key`). A schedule slot, an event window or a manual request runs at most once, whichever worker sees it. The run state is persisted: queued, running (leased for 5 minutes), then succeeded, failed or skipped. |
| Retries and recovery | Errors retry with a backoff of 1, 5 and 15 minutes, up to 3 attempts, and then fail visibly. The failure goes into the continuity log and into the daily briefing. A run whose worker died (expired lease) is re-queued, or failed once its attempts are used up, by the next tick. Retrying is safe because episodes, notification claims and the pipeline's idempotency keys are all exactly-once. |
| Thresholds | `foulad_workforce_episode` has one open episode per (business, `subject_key`) across all specialists, enforced by a partial unique index. An episode notifies once when it opens (a compare-and-set on `notified_at`). It escalates at most once per level (a compare-and-set on `escalation_level`). It resolves when the condition clears, and then re-arms for the next crossing. |
| Collaboration | The skill that opened an episode owns it. Another skill that meets the same open subject adds itself to `links` and does not send a second alert. The daily briefing reports the specialists' open alerts and does not repeat them. |
| Actions | Every action calls an existing capability through the normal pipeline as the specialist's system actor: `type: system`, id `sedra_workforce:<tenant>:<role key>`, channel `workflow`. The actor has the role operator (manager only while calling a read capability that requires it) and only the scopes of the skill's declared capabilities. It has no people permissions and no platform powers. The pipeline audits each call, and the run records its `audit_id`. |
| Sensitive actions | Skills cannot declare sensitive, people-only or approval-gated capabilities (`assertLeastPrivilege`): money, refunds, customer messages, publishing, prices and cancellations. For these a skill creates a task or an approval for a person. Wave 1 skills create tasks (`memory.assignments.save`) and notifications only. |
| Budgets | Each business has a rolling budget of 40 workforce notifications per 24 hours; over it, notifications are suppressed and the suppression is recorded. Events are coalesced per business and skill into 30-second windows, with one trailing run per window. Work per tick is bounded: 100 due skills and 100 retries. |
| Test businesses | Every workforce notification is sent through `notifyUsers`, so the QA isolation of approvals and activity applies: for a test business (`settings.test_business`, such as qa-shop) only QA identities receive them, and a real owner or administrator on it hears nothing. The specialists' system actors may read the test business's own approvals to monitor them; `workforce.specialists.status` hides approvals and approval alerts of a test business from callers who are not QA actors. |
| Token accounting | Every run records `usage`. Deterministic runs record `mode: deterministic` with zero tokens. The optional AI step, `ctx.ai`, runs only when the skill's `ai_assist` parameter is on and native AI admits the business. Native AI checks the kill switches, the allow-list, the per-business cap and the platform ceiling. It reserves the worst case before the call and settles afterwards from the provider's usage. Any denial falls back to the deterministic text. |
| Dry runs | `workforce.skills.run { mode: "dry_run" }` evaluates the skill and records a run with `dry_run: true`, listing `would_open`, `would_resolve`, `would_escalate` and `would_send`. It changes nothing and sends nothing, and it also works before a skill is enabled. Outcome figures never count dry runs. |
| Tenant isolation | The engine reads only through tenant-scoped capabilities. Every engine row carries `tenant_id`, and every read filters on it. The actor is a member of one business only. |
| Audit | There are three audit records: the run row (decision, actions with audit ids, outcome, usage); the pipeline audit row of every capability call; and continuity-log rows (`entity_type: alert`, actions `workforce_alert_opened`, `_escalated`, `_resolved`, `workforce_run_failed`). The continuity-log rows feed the Living Office. |

Events that wake skills: `order.placed`, `order.canceled`, `order.fulfillment_created`, `payment.captured`,
`foulad.order.preparation_changed`, `foulad.approval.created` and `inventory.inventory-level.updated`.

## Wave 1 skills

Catalogue ids are those of `docs/proposals/living-workforce-skill-catalogue.md` (branch `docs/living-workforce-proposal`). Each skill declares them in its definition (`covers`), and `workforce.skills.list` returns them. No catalogue skill is added by wave 1.

| Skill | Specialist | Covers (catalogue) | Trigger | Action |
| --- | --- | --- | --- | --- |
| `inventory.stock_watch` | inventory | `inventory.low_stock_watch@1`, `inventory.stockout_alert@1` | Stock changes, orders, every 30 minutes | Alerts once per item and location when it falls to the threshold (default 5) or runs out. Adds a restock task for items that run out. Escalates to the owners once if the item is still out after 24 hours. Resolves on restock and closes the task. |
| `sales.preparation_watch` | sales | `sales.preparation_deadline@1`, `sales.fulfilment_backlog@1` (the overdue-preparation part only) | Order and preparation events, each order's deadline, every 30 minutes | Alerts once when an order is not ready within the preparation time (default 24 hours) and adds a "prepare order" task. Escalates to the owners after a further 24 hours. Resolves when the order is ready, fulfilled or canceled. |
| `finance.unpaid_followup` | finance | `finance.unpaid_followup@1`, `finance.cod_collection@1` | Orders, payments, cancellations, hourly | Alerts once when a cash-on-delivery order (or, by setting, any order) is still unpaid after the follow-up time (default 48 hours) and adds a "collect and record the payment" task. Escalates to the owners after a further 72 hours. Never records money itself. |
| `manager.approvals_watch` | manager | `manager.approval_backlog@1`, `manager.approval_expiry_watch@1` (consolidated into one skill) | New approvals, deadlines, every 15 minutes | Tells the owners once when an approval has waited past the delay (default 4 hours), and once more shortly before it expires (default 2 hours before). Never repeats the existing "approval needed" notification. Resolves when the approval is decided or expires. |
| `manager.daily_briefing` | manager | `manager.daily_briefing@1`; in part `manager.sales_anomaly_watch@1` (the sales-drop flag), `manager.approval_backlog@1` (the digest line, the alerts stay with `manager.approvals_watch`), `manager.workforce_health@1` (failed checks), `sales.fulfilment_backlog@1` (orders to prepare) | Daily at the chosen time in the business's time zone (default 08:00) | One briefing: yesterday against last week, a flag on a sharp drop (default 40 %), orders to prepare, low stock, approvals waiting, open alerts per specialist, and failed checks. Optional AI focus line (off). |

## D12 skills (existing capabilities, deterministic, zero running cost)

Same engine, same switch (on by default; kill switch `SEDRA_DISABLE_LIVING_WORKFORCE`), same rules: on through the default skill configuration below (or by a manager's choice), least privilege, one episode per subject, notify once, resolve when the condition clears. No model call, no new capability: both skills only read and notify.

| Skill | Specialist | Covers (catalogue) | Trigger | Action |
| --- | --- | --- | --- | --- |
| `manager.large_order_review` | manager | `manager.large_order_review@1` | Order and preparation events, every 30 minutes | Reads `orders.list`. Tells the managers and owners once when an order at or above the merchant's amount (`amount`, business currency, default 500) is still being prepared. Resolves when the order is ready, fulfilled or canceled. Orders in another currency are skipped, never converted or added. Sandbox orders of a real business are ignored. Changes nothing. |
| `marketing.product_content_check` | marketing | `marketing.product_content_check@1` | Daily | Reads `catalog.products.search` (published products, up to 500). Tells the team once about products with no photo (`check_images`) or no or a very short description (`check_description`, `min_description_length`, default 30). Resolves when the product is fixed, unpublished or deleted. Never edits a product and never writes text. |

## Khalid round 1 skills (Business Operations; deterministic, reads plus tasks and recommendations)

Round 1 of the specialist intelligence layer. Same engine, same switch, same rules (least privilege, notify once per episode, resolve when the condition clears, per-business notification budget). Every notification and recommendation says what happened, why it matters, what Khalid recommends, which specialist can help and what the merchant can do, in plain business language and both languages (`workforce/advice.ts`). The structured form travels in the notification data (`advice`, `related_specialist`, `target`) next to the existing `route` and `deep_link`, so the existing Inbox, Activity, Talk, task, approval and performance screens present them without a new contract. Recommendations are recorded through `memory.recommendations.propose` (a person accepts or declines; nothing is executed). Nothing is said without enough real data.

| Skill | Covers (catalogue) | Trigger | Reads | Output |
| --- | --- | --- | --- | --- |
| `manager.team_watch` | `manager.workforce_health@1`, `manager.handoff_coordinator@1` (coordination: blocked and overdue work, specialists missing a target) | Hourly | `workforce.performance.get`, `memory.assignments.list` | Owner and manager notice per issue; never retries, cancels or reassigns |
| `manager.objective_pace_watch` | `manager.objective_pace_watch@1` | Orders, payments, every 2 hours | `memory.objectives.list`, `memory.objectives.progress` | Owner notice, recommendation, firmer reminder at 75% of the period |
| `manager.sales_anomaly_watch` | `manager.sales_anomaly_watch@1` | Daily (09:30) | `reports.sales_summary` | Owner notice and recommendation for an unusually low (risk) or high (opportunity) day |
| `manager.financial_health_watch` | additional (accounting and refunds) | Payments, every 3 hours | `finance.installments.outstanding`, `accounting.sync_status`, `reports.sales_summary` | Overdue instalments, books out of sync, refunds waiting to post, high refund share; silent where accounting is not active |
| `manager.setup_readiness` | `manager.setup_readiness@1` plus accounting readiness | Every 6 hours | `business.setup.status`, `accounting.setup_status` | One reminder per open required step after a grace period; follows up accounting that stayed unresolved |
| `manager.continuity_watch` | additional (subscription and verification) | Every 6 hours | `subscription.get`, `business.verification.status` | Past due, ending trial or period, expiring or expired verification; changes and charges nothing |
| `manager.policy_guard` | `manager.policy_guard@1` | New approvals, every 30 minutes | the business's pending approvals, `memory.policies.check` | Owner notice when a pending request breaks a policy; advisory only |
| `manager.strategic_insights` | `manager.strategic_insights@1` | First days of each month | `reports.sales_summary` | Monthly summary and up to three recommendations; optional AI sentence (`ai_assist`, off by default) only where native AI admits the business |

Coverage of the twelve original Khalid skills: daily briefing (`manager.daily_briefing`), approval expiry and pending approvals digest (`manager.approvals_watch`), large order review (`manager.large_order_review`), and the eight above cover eleven; the weekly and monthly review is the existing Business Workspace job (`sedra-business-workspace`, `prepareReview`, one pack per period, managers notified), kept as is. Workforce health failures also appear in the daily briefing line. Not built: starting a dependent skill run automatically when another completes (no skill declares a dependency today).

## Default skill configuration (owner decision 2026-12-03)

One reusable configuration for every business (Midad, Sedra Marketplace, Foulad Store, qa-shop and every future
business), so no owner configures the same setting per business. Code: `src/lib/foulad/workforce/defaults.ts`
(`WORKFORCE_DEFAULTS_VERSION`, `WORKFORCE_DEFAULT_SKILLS`). No new skill and no behaviour change to any skill.

**Resolution.** The engine never falls back to the table: it reads the stored `foulad_workforce_skill` row only, as
before. The defaults are materialised into stored rows (enabled, the skill's own parameter defaults, `version` 1,
`updated_by` `default v1`), so a stored row is always the truth and a manager's "off" is an ordinary row. Changing
the table later changes no existing row; a new version only adds settings that are missing. The optional AI step of
`manager.daily_briefing` (`ai_assist`) stays off: the defaults spend no AI credits.

**Classification.** Every registered skill must be listed; an unlisted skill is never switched on (a unit test and a
check before every apply fail otherwise).

| Skill | Class | Default | Reason |
| --- | --- | --- | --- |
| `inventory.stock_watch` | safe | on | Reads stock; restock task for the team. |
| `sales.preparation_watch` | safe | on | Reads orders; late-preparation alert and task. |
| `sales.new_order_check` | safe | on | Reads orders and stock; flags a missing delivery address or phone and oversold items; task with a draft. See contracts/workforce-sales-intelligence.md. |
| `sales.delivery_confirmation` | safe | on | Reads shipped orders; asks the merchant to confirm delivery, never infers it. See contracts/workforce-sales-intelligence.md. |
| `sales.order_exception_watch` | safe | on | Orders needing action and open return requests; resolution task. See contracts/workforce-sales-intelligence.md. |
| `sales.cancellation_request` | safe | on | Open cancellation requests; prepares accept or decline for the manager. See contracts/workforce-sales-intelligence.md. |
| `sales.pickup_ready` | safe | on | Preparing too long (mark ready) and ready but uncollected (task). See contracts/workforce-sales-intelligence.md. |
| `sales.booking_no_show` | safe | on | Repeat no-shows; prepares a customer note. See contracts/workforce-sales-intelligence.md. |
| `sales.booking_reminders` | safe | on | Appointments with no staff or unconfirmed. See contracts/workforce-sales-intelligence.md. |
| `sales.vendor_fulfilment_sla` | safe | on | Marketplace vendor orders late. See contracts/workforce-sales-intelligence.md. |
| `sales.daily_demand_outlook` | safe | on | Tomorrow's expected demand. See contracts/workforce-sales-intelligence.md. |
| `sales.quotation_followup` | safe | on | Sent quotations expiring or unanswered (ledger). See contracts/workforce-sales-intelligence.md. |
| `sales.sales_trend` | safe | on | Weekly growth or decline. See contracts/workforce-sales-intelligence.md. |
| `sales.customer_opportunities` | safe | on | Quiet good customers and products bought together. See contracts/workforce-sales-intelligence.md. |
| `sales.receivables_followup` | safe | on | Instalments due and customer credit exposure (ledger). See contracts/workforce-sales-intelligence.md. |
| `sales.discount_impact` | safe | on | Discount share of sales. See contracts/workforce-sales-intelligence.md. |
| `finance.unpaid_followup` | safe | on | Reads transactions; tells the team and adds a task. Never records money; no customer reminder. |
| `manager.approvals_watch` | safe | on | Reads pending approvals; reminds owners; never decides one. |
| `manager.daily_briefing` | safe | on | Reads the briefing report; sends it to managers and owners; AI step off. |
| `manager.large_order_review` | safe | on | Reads orders; tells managers and owners. |
| `marketing.product_content_check` | safe | on | Reads the catalogue; edits and publishes nothing. |
| `manager.team_watch` | safe | on | Reads performance and tasks; tells managers and owners. Never retries, cancels or reassigns. |
| `manager.objective_pace_watch` | safe | on | Reads objective progress; tells owners; records a recommendation. |
| `manager.sales_anomaly_watch` | safe | on | Reads the sales summary; tells owners; records a recommendation. |
| `manager.financial_health_watch` | safe | on | Reads instalments, accounting sync and refunds; moves no money. |
| `manager.setup_readiness` | safe | on | Reads the setup checklist and accounting setup status. |
| `manager.continuity_watch` | safe | on | Reads subscription and verification state; changes and charges nothing. |
| `manager.policy_guard` | safe | on | Checks pending approvals against policies; advisory. |
| `manager.ledger_financial_insights` | safe | on | Authoritative accounting reports: loss, commitments above cash, old customer balances, budgets. See contracts/workforce-finance-intelligence.md. |
| `manager.strategic_insights` | safe | on | Monthly summary; AI sentence off by default. |

Safe means internal, read-only or deterministic (reads plus `memory.assignments.save` tasks and `memory.recommendations.propose` recommendations), notifies only the
business's own managers and owners (never vendor seats), and moves no money, contacts no customer, takes no external
action. Sensitive skills (money, customer messages, external actions) are `off`, or `propose_only` only where the skill
already routes the action through an approval the pipeline enforces; a sensitive skill can never be `on`. None of the
current skills is sensitive: `assertLeastPrivilege` already forbids sensitive, people-only and approval-gated
capabilities in any skill.

**Applied.**
- New businesses: `provisionTenant` (the one creation path) stores the defaults while the workforce is on (its kill switch unset);
  it never blocks creation. Source `default v1`, one continuity-log row per skill (actor `system:provision`).
- Existing businesses: the platform-admin action `POST /sedra/app/admin/workforce/defaults`
  `{ mode: "preview" | "apply", handles: [...] | all: true }` (`GET` returns the table). `mode` has no default and
  exactly one of `handles` / `all` is required, so Foulad Store can be applied first
  (`{ "mode": "apply", "handles": ["foulad-store"] }`) after a `preview`. Idempotent: only missing settings are created,
  an existing setting (a manager's on, off or parameters, or an earlier default) is never touched, version and all. Each
  created setting writes a continuity-log row (source, classification, before/after); each call writes the platform
  audit row `workforce.defaults.apply`. With the flag off nothing is written. No deploy-time migration applies it, so a
  deploy never switches on skills for a business the owner has not authorised.
- Tenant isolation: every read and write carries the business id; settings, runs and notifications stay per business.
  Vendor seats (marketplace) are not recipients and cannot read or change skills (`workforce.skills.*` is not
  vendor-aware); they get nothing extra.
- Tests: `src/lib/foulad/__tests__/workforce-defaults.unit.spec.ts`, `integration-tests/http/workforce-default-skills.spec.ts`.

## Contract (Sedra app and MCP: one set of capabilities)

The app calls `POST /sedra/app/invoke/{capability}`; MCP and API clients use the same capabilities.

| Capability | Role | MCP | Returns |
| --- | --- | --- | --- |
| `workforce.specialists.status` | viewer | yes | For each specialist: its role key and merchant-set name; its responsibilities (skills and whether each is on); its activity (`state`: working, queued, attention or idle, with `since`, runs in progress with their real `started_at`, the queue, `next_run_at` and `last_finished`); what it completed; what needs attention (open alerts with their tasks, open tasks, approvals routed to it); and outcomes for the period (alerts raised and resolved, median minutes to resolve, escalations, tasks created and completed, runs, notifications, AI usage). The Apple specialist animations read this. Nothing in it is simulated. |
| `workforce.performance.get` | viewer | yes | Performance per specialist over `period_days` (1 to 365, default 30) and over the equal period before it, with the change between them: runs (total, succeeded, failed, success rate, average duration), alerts (raised, resolved, resolution rate, escalated, median minutes to resolve), tasks (created, completed) and AI runs with cost. Real runs only; a rate is `null` when there is nothing to divide by. Called as `POST /sedra/app/invoke/workforce.performance.get`. |
| `workforce.skills.list` | viewer | yes | Skills with en/ar title, description and trigger text, a parameter schema (integer, hours, percentage, boolean, time_of_day, enum, with en/ar labels), current values, state and last run. |
| `workforce.runs.list` | viewer | yes | Run history, newest first: trigger, `dry_run`, status, attempts, timestamps, decision, actions (with audit ids), outcome and usage. Page with `before`. |
| `workforce.skills.configure` | manager, people only | exempt | Enables or disables a skill and sets its parameters (`if_version`). Disabling resolves the skill's open alerts. Audited, with a continuity-log row recording the values before and after. |
| `workforce.performance.targets.set` | manager, people only | exempt | Sets or clears per-specialist targets (success_rate_min, resolution_rate_min, tasks_completed_min, ai_cost_usd_max); `workforce.performance.get` returns `targets` and `vs_target` (met, not met, or null while unknown). |
| `workforce.skills.run` | manager, people only | exempt | `mode: dry_run \| execute`; returns the recorded run. |

**Notifications.** Type `workforce`, category `workforce` ("Specialist updates" / "تحديثات المختصين"), which is
additive in the profile's notification categories.
- `data` carries `specialist` and `sender_role` (the role key), `sender` (from the identity endpoint: the
  merchant's name and look for that specialist), `skill_key`, `run_id`, `kind` (opened, escalated, resolved or
  briefing), `episode_ids`, `deep_link` (`sedra://business/{t}/workforce/{role key}`) and
  `i18n: { title: {en, ar}, body: {en, ar} }`.
- The stored title and body are in each person's profile language, falling back to the business's default locale.

## Rollout

1. Merge and deploy. The workforce is on by default (owner directive 2026-12-05; kill switch `SEDRA_DISABLE_LIVING_WORKFORCE=1`).
2. Skills run only for businesses that have an
   enabled setting; new businesses get the defaults, existing ones through the default-configuration action above.
3. On qa-shop, a QA person with a manager or owner seat runs `workforce-acceptance-production.mjs`
   (`BASE_URL`, `ALLOW_DEMO_MUTATIONS=1`, `DEV_AUTH_SECRET` or `QA_AUTH_SECRET_FILE`, `QA_EMAIL`). That script enables the five skills and records a dry run, a persisted run,
   exactly-once and escalation evidence, run history with audit ids, specialist status, inbox notifications, and two
   resolutions on QA data (an overdue order made ready and an out-of-stock item restocked). It writes the evidence
   (run ids, episode ids and audit ids) to a JSON report.
4. Merchants switch skills on or off in the app. Tasks need the Business Workspace; while its kill switch `SEDRA_DISABLE_BUSINESS_WORKSPACE` is set, the task step
   is recorded as refused (`feature_disabled`) and the notification is still sent.

Specialist role: decided per call. The system actor holds the operator role, raised to manager only while it calls a READ capability that requires it (for example `finance.installments.outstanding`, `accounting.sync_status`, `finance.erp_report`); its other calls, writes included, stay operator. Sensitive and human-only capabilities are never callable by a skill.

### Prepared actions (actionable intelligence standard)

A piece of advice may carry up to two prepared actions (`advice.prepared`, also sent as `prepared_actions` in the notification data, each with `advice_index`): `{id, label, preview, capability, input, requires_approval, target}`. Khalid never runs them. The merchant runs the exact capability and input as themselves through the normal pipeline, so permissions, approvals, Face ID and financial controls apply unchanged; `requires_approval: true` tells the app the capability goes through an approval. The first prepared action is also recorded on the recommendation as `proposed_action` (policy-checked by `memory.recommendations.propose`).

Prepared today (only real capabilities, only from verified data):

| Advice | Prepared action | Approval |
|---|---|---|
| Overdue task (team watch) | `memory.assignments.save` moves the due date three days out | no |
| Objective behind pace | `memory.assignments.save` creates a recovery task linked to the objective | no |
| Sales drop | `promotions.create` draft 10 percent code, inactive until the merchant turns it on | no |
| Books out of sync | `accounting.retry_failed` for the failed records | yes (manager approval) |

Everything else (blocked task, subscription, setup, licence, policy findings, refund share) carries a navigation `target` only: no action is invented where no capability fits.

### Apple contract: actionable notifications (required for Khalid round 1)

Every Khalid notification (inbox and push) arrives through the existing Inbox and Activity feeds with the usual `type: "workforce"`, `specialist`, `skill_key`, `deep_link` and `route`. Additive fields in `data` (all optional; older clients ignore them):

```
advice[]            { what, why, recommend, specialist, action, target?, prepared?[], supporting?[] }   (L10n = { en, ar }; at most 5)
related_specialist  role key of the specialist who can help (the app shows the merchant's own name for them)
target              { screen, id?, capability? }  the main place to open
prepared_actions[]  { id, label, preview, capability, input, requires_approval, target?, advice_index }
supporting[]        { label, value, advice_index }  real figures the advice rests on
```

Presentation (existing Inbox and Talk detail, no new screen): show `what`, `why`, `recommend`, the `supporting` rows, then one button per prepared action labelled `label` with `preview` as its confirmation text, and an "Open" button for `target`.

Executing a prepared action, one tap plus the confirmation: `POST /sedra/app/invoke/workforce.actions.run` with `{ tenant, input: { action_id }, idempotency_key }`. Do NOT post the prepared `input` to the underlying capability: Core stores the capability and input server-side (`foulad_workforce_action`), claims the record once, runs it verbatim as the signed-in person through the normal pipeline, and records the outcome, so two devices or two taps never run it twice. When the action needs approval the record moves to `awaiting_approval` with the `approval_id`, which the person completes in the existing Approvals screen with the existing Face ID step. Full lifecycle, states, errors, target mapping and payload examples: `docs/contracts/workforce-prepared-actions.md` and `docs/contracts/workforce-notification-examples.json`.

Navigation: every `target.screen` is listed with its existing Apple destination in `workforce/targets.ts` (a unit test fails when a skill emits a screen that is not listed).

Prepared actions today: reschedule an overdue task, mark a blocked task urgent, recovery task for an objective behind pace, draft comeback code after a sales drop, retry failed accounting records (approval), follow-up tasks for overdue instalments, reconciliation review, refund investigation, setup steps, accounting setup, subscription payment or plan choice, licence renewal, and a follow-up task for each monthly insight. Subscription payment and licence renewal are tasks only: the payment and the upload stay in their own screens.
