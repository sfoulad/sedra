# Sedra Living Workforce: e-commerce skill catalogue (planning only)

Status: **architecture and catalogue only. No implementation.** This extends `living-workforce-core.md` (PR #47).
It uses that proposal's registry, runs-as-assignments, outbox and subscriber, run log, identities and notification
contract, and PR #45's assignment lifecycle, permissions, approvals, budget controls and activity feed. Nothing here
creates a competing system. Every skill is event- or condition-driven, with relative deadlines created dynamically
as `next_run_at` on its run. There is no fixed cron.

Ownership:
- **Core** owns the skill registry, specialist identities, event processing, execution, permissions and state.
- **Sedra-Apple** owns the native workspaces, skill discovery and the configuration UI, execution history,
  notifications and the Office presentation.

Premium and professional, never a game: POLICY §2a, `sedra-apple-development`, `sedra-living-office`.

## 1. Benchmark

Public documentation read on 2026-11-30 (no paid calls). Medusa material is read from the local docs in this
repository (`www/apps/resources/app/recipes/commerce-automation`, `www/apps/book/app/learn/fundamentals/
events-and-subscribers`).

| Source | Established capabilities | What Sedra takes from it |
| --- | --- | --- |
| Shopify Flow (product page and workflow examples) | Trigger → condition → action model; conditions that compare with prior values so a workflow fires only when a threshold is first crossed; templates. Examples: low-stock alerts, hide or republish by inventory, demand for out-of-stock items, flag large quantities, fulfillment holds, risk-based capture or cancel and restock, payment reminders on or after the due date, abandoned checkout recovery, welcome discounts, post-purchase follow-ups, lifetime-spend tiers, large-discount alerts, alerts on negative reviews, alerts on workflow errors | Threshold-crossing semantics (fire once per episode); payment reminders; holds on risky or large orders; error-monitoring skill; templates as starter skills |
| Klaviyo flows | Flows triggered by list, segment, metric (e.g. order placed), date property, price drop or low inventory; time delays; branching; profile filters; smart sending (frequency control); statuses draft / manual / live; recipient activity "waiting / needs review"; welcome, abandoned cart, post-purchase, win-back and birthday flows | Relative delays as deadlines; frequency control (Sedra dedupe and quiet hours); "needs review" maps to approval_required; marketing flows gated on consent |
| Gorgias (help centre landing page returned no text; product features page read) | One inbox across email, chat, SMS, WhatsApp and social; ticket routing and assignment; order actions inside the conversation (cancel, discount); an AI agent for routine tickets with hand-off to people; revenue attribution | Support skills need a support inbox Sedra does not have (BLOCKED); order actions stay approvals; AI drafts replies only with a person's approval |
| Medusa commerce automation recipe | Event subscribers and scheduled jobs; restock notifications from product and inventory events; automated customer notifications for orders, returns and exchanges through the Notification Module; third-party ticketing through custom modules and workflows | Subscribe to Medusa events (verified below); notifications through Sedra's push and inbox (the email provider is inactive) |
| Medusa events and subscribers | Asynchronous subscribers per event, outside the original flow; payloads carry ids; the list of emitted events | The Living Workforce dispatcher consumes these through the continuity-log outbox |
| Stripe payments features | Payment methods; Radar fraud scores and rules; automated dispute handling; full and partial refunds; payouts and reconciliation reports; smart retries for failed recurring payments; accounting integrations | Reconciliation and settlement monitoring skills; fraud and risk signals are BLOCKED until a live provider gives them; no automatic retries of charges (owner rule) |
| Odoo reordering rules | Min/max on forecasted stock; automatic or manual trigger; vendor lead time and horizon days; quantity multiples; preferred vendor; a replenishment report listing what to reorder now | Reorder point = statistics (velocity x lead time + safety stock), not AI; a replenishment report skill; purchase orders BLOCKED (no supplier or purchasing data) |

Contracts published from this catalogue use Sedra names only.

## 2. Conventions

### 2.1 Event sources (verified against the code)

Medusa events below are declared in `packages/core/utils/src/core-flows/events.ts` **and** emitted by
`packages/core/core-flows`, checked in this repository:

- **Orders:** `order.placed`, `order.updated`, `order.canceled`, `order.completed`, `order.fulfillment_created`,
  `order.fulfillment_canceled`, `order.return_requested`, `order.return_received`, `order.claim_created`,
  `order.exchange_created`, `order-edit.requested`.
- **Shipping:** `shipment.created`, `delivery.created`.
- **Payments:** `payment.captured`, `payment.refunded`.
- **Carts and customers:** `cart.created`, `cart.updated`, `customer.created`, `customer.updated`.
- **Inventory:** `inventory-level.created`, `inventory-level.updated`, `inventory-item.*`, `reservation-item.*`.
- **Catalogue and promotions:** `product.updated`, `product-variant.updated`, `promotion.*`, `price-list.*`.

Sedra events (emitted by Core today): `foulad.approval.created`, `foulad.booking.status_changed`,
`foulad.customer.request` (cancel or return request from a customer account), `foulad.application.*`. Living
Office activity rows: `order_placed`, `order_fulfilled`, `payment_received`, `refund`, `assignment_*`,
`recommendation_*`, `review_*`.

**Not emitted anywhere** (marked where a skill needs them):
- payment failure / authorisation failure (no `payment.failed` event; live gateways are off);
- cart abandonment (no event; derived as a deadline after `cart.updated` with no `order.placed`);
- offline payment recorded by Sedra (`payments.record`; no event today: NEW activity row);
- support ticket events, review events, courier tracking events, purchase order or supplier events (no such modules).

### 2.2 Field legend (every skill block uses these lines)

- **Id**: `specialist_area.skill@major`; runs pin the version (core §6.1).
- **Class**:
  - `deterministic` uses rules, templates, queries and statistics only;
  - `hybrid` is deterministic with one optional AI step that has a deterministic fallback;
  - `AI` means the main value needs judgement, and it still has a deterministic fallback.
- **Authority** (default; merchants can lower it, and raise it only within delegation):
  - `observe` records and informs;
  - `recommend` proposes a recommendation (`memory.recommendations.propose`);
  - `prepare` drafts the action or record for a person;
  - `approval_required` requests the action through the existing approval flow;
  - `delegated` executes within the specialist's delegated capabilities without a per-action approval.
- **Config**: only the eight native parameter types of core §6.1.1. Each entry is `name (type, default)`.
- **Dedupe**: the open-run dedupe key (core §5.3). **Fail**: the safe failure mode.
- **Notify**: `category / urgency / template id`. Urgency follows core §7.1: `time_sensitive` only for payment
  failures, approvals about to expire and stock-outs of selling items.
- **Office**: the lifecycle states the run shows. Each state maps to real work. A run waiting for a deadline is
  `queued` with `next_run_at`, never "working".
- **Outcome / Success criteria / Metric (source)**: the business value, how success is judged, and the metric with
  how it is computed from genuine Sedra data (orders, payments and payment records, inventory levels, approvals,
  the continuity log, the run log), with its baseline and comparison window. "Not measurable" is stated with the
  reason where there is no honest measure. No attribution is invented; attribution rules (e.g. a payment counts as
  recovered only if paid after the follow-up and within a configurable, disclosed window) follow core §15.
- **Audit**: the run log (core §6.3) always records the inputs, decision, outputs and cost. Only extras are listed.
- **Prio / Cov**:
  - Priority P0-P3.
  - Coverage `EXISTS` (the behaviour exists today; the skill wraps it), `REUSE` (built from existing capabilities
    and events), `NEW` (new Core logic, no external dependency), `BLOCKED` (needs a missing capability, named).

High-impact actions are `approval_required` by default, with these safeguards: amount and recipient in the
approval preview, the per-business cap, and an audit trail. High-impact here means spending, refunds, external
customer communication, pricing and customer data. Deterministic skills keep running when AI credits are
exhausted; only AI steps are gated, and they fall back.

## 3. Catalogue

### 3.1 Khalid (manager): management, performance, coordination, approvals, risk, strategy

#### `manager.daily_briefing@1` · Daily business briefing
- **Purpose**: one morning summary per business day: yesterday's sales, open orders, bookings today, pending
  approvals, stock alerts. **Benefit**: the owner starts the day with real numbers, without opening several screens.
- **Triggers**: relative deadline, `next_run_at` = next business day at `briefing_time` in business time. Each
  completed run creates the next deadline. Skipped on days with no activity since the last briefing.
- **Needs**: `reports.daily_briefing` (EXISTS), `approvals.list`, dashboard attention items; no integration.
- **Class** deterministic · **Authority** observe · **Prio** P0 · **Cov** EXISTS (capability exists; the skill
  schedules and delivers it)
- **Config**: `briefing_time (time_of_day, 07:00)`, `skip_quiet_days (boolean, true)`, `include_bookings (boolean, true)`
- **Approval/escalation**: none.
- **Outputs**: a briefing record (memory entry, kind context) and a link to the brief.
- **Dedupe**: `manager.daily_briefing:<local_date>` · **Fail**: report error → run `failed`, no partial briefing.
- **Notify**: workforce / passive / `tpl.manager.daily_briefing.ready`
- **Office**: queued (waiting for the time) → started → completed (reading animation).
- **Outcome**: owner informed daily. **Success criteria**: briefing delivered by `briefing_time` on >= 95% of active business days.
- **Metric (source)**: on-time delivery rate = briefings completed by briefing_time / active days (run log); baseline: first 30 days; window: rolling 30 days. Business effect: not measurable (no honest attribution of decisions to a briefing).
- **Audit**: figures and their source report ids.

#### `manager.weekly_review@1` · Weekly or monthly performance review
- **Purpose**: the review pack per `review_cadence`. **Benefit**: a regular look at objectives and KPIs.
- **Triggers**: relative deadline from the business's last completed period (EXISTS job logic, moved into the skill
  runner).
- **Needs**: `memory.reviews.prepare` (EXISTS), KPI measurement (EXISTS).
- **Class** deterministic · **Authority** prepare · **Prio** P1 · **Cov** EXISTS
- **Config**: `cadence (enum weekly|monthly|off, weekly)`
- **Approval/escalation**: a manager completes the review (`memory.reviews.complete`).
- **Outputs**: review pack; notification to managers and owners.
- **Dedupe**: `manager.weekly_review:<period_start>` · **Fail**: retried as idempotent (unique per period).
- **Notify**: workforce / active / `tpl.manager.review.ready`
- **Office**: queued → started → completed (deliver one-shot to the manager's desk).
- **Outcome**: regular performance review. **Success criteria**: pack ready the first day after each period; completed by a manager within 7 days.
- **Metric (source)**: completion rate and days-to-complete (foulad_business_review prepared_at, reviewed_at); window: last 12 periods.
- **Audit**: period, measured KPIs.

#### `manager.approval_expiry_watch@1` · Approval about to expire
- **Purpose**: warn once before a pending approval expires. **Benefit**: no AI or assistant proposal is lost silently.
- **Triggers**: `foulad.approval.created` → deadline `expires_at - expiry_lead`. At the deadline: still pending
  and not viewed in the last 2 hours (core §7.1).
- **Needs**: `approvals.list`; ADDITIVE `viewed_at` on the approval request (core §7.1).
- **Class** deterministic · **Authority** observe · **Prio** P0 · **Cov** NEW (needs the viewed fields)
- **Config**: `expiry_lead (duration, 2h)`
- **Approval/escalation**: escalates to owners if the approver role is manager and no manager is reachable.
- **Outputs**: one notification; nothing changes on the approval.
- **Dedupe**: `approval_expiring:<approval_id>` · **Fail**: skipped if already decided.
- **Notify**: approvals / time_sensitive / `tpl.manager.approval.expiring` (specialist per capability routing)
- **Office**: queued (until deadline) → completed; the specialist shows needsMerchant while the approval is pending.
- **Outcome**: fewer expired approvals. **Success criteria**: expired approvals fall versus baseline.
- **Metric (source)**: expired share = approvals with status expired / approvals created (foulad_approval_request); baseline: 30 days before enabling; comparison: 30 days after.
- **Audit**: approval id, viewed_at checked.

#### `manager.approval_backlog@1` · Pending approvals digest
- **Purpose**: one digest when pending approvals pile up. **Benefit**: decisions are not left waiting.
- **Triggers**: event `foulad.approval.created`; condition: pending count >= `backlog_threshold` or the oldest is
  older than `max_age`.
- **Needs**: `approvals.list`.
- **Class** deterministic · **Authority** observe · **Prio** P1 · **Cov** REUSE
- **Config**: `backlog_threshold (integer, 5, 1-50)`, `max_age (duration, 24h)`
- **Approval/escalation**: none.
- **Outputs**: digest grouped by specialist.
- **Dedupe**: `manager.approval_backlog:<local_date>` · **Fail**: no digest.
- **Notify**: approvals / active / `tpl.manager.approvals.backlog`
- **Office**: started → completed.
- **Outcome**: faster decisions. **Success criteria**: median time to decide falls.
- **Metric (source)**: median decided_at − created_at (foulad_approval_request); baseline 30 days before; comparison 30 days after.
- **Audit**: approval ids included.

#### `manager.workforce_health@1` · Workforce run monitor
- **Purpose**: report skill runs that failed, stalled or disconnected. **Benefit**: automation errors are seen and
  fixed (benchmark: workflow error alerts).
- **Triggers**: events `assignment_failed`, `assignment_stalled`, `assignment_disconnected` (EXISTS, PR #45).
- **Needs**: `office.feed`, `office.assignments.retry` (people only).
- **Class** deterministic · **Authority** observe · **Prio** P0 · **Cov** REUSE
- **Config**: `notify_on_failed (boolean, true)`, `notify_on_stalled (boolean, true)`
- **Approval/escalation**: a person retries or cancels; never automatic.
- **Outputs**: notification with the affected run and its last step.
- **Dedupe**: `workforce_health:<assignment_id>:<state>` · **Fail**: none (observe only).
- **Notify**: workforce / active / `tpl.manager.workforce.issue`
- **Office**: the affected specialist shows failed/stalled (EXISTS); this skill only notifies.
- **Outcome**: automation problems resolved quickly. **Success criteria**: failed or stalled runs resolved (retried, cancelled or completed) within 24 h.
- **Metric (source)**: median time from assignment_failed/stalled to the next lifecycle event (foulad_business_activity); rolling 30 days.
- **Audit**: run id, state, state_since.

#### `manager.objective_pace_watch@1` · Objective pace
- **Purpose**: tell the owner when an active objective falls behind its expected pace. **Benefit**: early
  correction.
- **Triggers**: events `payment_received`, `order_placed` (debounced to one evaluation per business per hour);
  condition: progress < expected pace − `tolerance`, crossing (fires once per crossing).
- **Needs**: `memory.objectives.progress` (EXISTS KPI measurement).
- **Class** deterministic · **Authority** recommend · **Prio** P1 · **Cov** REUSE
- **Config**: `tolerance (percentage, 10)`
- **Approval/escalation**: recommendations are accepted or rejected by a person (EXISTS).
- **Outputs**: a recommendation linked to the objective.
- **Dedupe**: `objective_pace:<objective_id>:<week>` · **Fail**: KPI unavailable → skipped.
- **Notify**: workforce / active / `tpl.manager.objective.behind`
- **Office**: started → completed.
- **Outcome**: early correction of objectives. **Success criteria**: alerts issued while recovery is still possible (before 50% of the period).
- **Metric (source)**: share of alerts raised before mid-period (run log + objective period). Objective attainment: not measurable as an effect of the alert (no attribution).
- **Audit**: measured value, expected value, formula.

#### `manager.sales_anomaly_watch@1` · Sales anomaly
- **Purpose**: detect an unusual drop or spike in daily sales against a moving average (statistics, not AI).
  **Benefit**: notices a broken checkout or a viral product the same day.
- **Triggers**: relative deadline at `check_time` business time each day there was any activity in the last 14
  days; condition: |today − 28-day same-weekday mean| > `sigma` x std.
- **Needs**: `reports.sales_summary`.
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** REUSE
- **Config**: `sigma (decimal, 2.5, 1-5)`, `check_time (time_of_day, 14:00)`
- **Approval/escalation**: none.
- **Outputs**: alert with the figures.
- **Dedupe**: `sales_anomaly:<local_date>` · **Fail**: insufficient history (< 4 weeks) → skipped.
- **Notify**: workforce / active / `tpl.manager.sales.anomaly`
- **Office**: started → completed.
- **Outcome**: same-day detection of sales problems. **Success criteria**: true anomalies confirmed by the owner.
- **Metric (source)**: alerts and owner dismissals (run log + recommendation responses); precision = confirmed / alerts, rolling 90 days.
- **Audit**: series used, mean, std.

#### `manager.large_order_review@1` · Large order review
- **Purpose**: flag orders above an amount or quantity threshold, and optionally hold fulfilment for a manager's
  look. **Benefit**: protects against costly mistakes and fraud (benchmark: flag large orders).
- **Triggers**: `order.placed`; condition: total >= `amount_threshold` or any line quantity >= `qty_threshold`.
- **Needs**: `orders.get`; a fulfilment hold uses an order note and an assignment for sales (no Medusa hold state).
- **Class** deterministic · **Authority** prepare (hold = approval_required) · **Prio** P1 · **Cov** REUSE
- **Config**: `amount_threshold (decimal, 200 BHD)`, `qty_threshold (integer, 20)`, `request_hold (boolean, false)`
- **Approval/escalation**: hold release by a manager.
- **Outputs**: note on the order, a sales assignment "review before fulfilment".
- **Dedupe**: `large_order:<order_id>` · **Fail**: order not found → skipped.
- **Notify**: orders / active / `tpl.manager.order.large`
- **Office**: queued → completed.
- **Outcome**: costly mistakes and fraud avoided. **Success criteria**: every order above threshold reviewed before fulfilment.
- **Metric (source)**: review coverage = large orders with a completed review before order.fulfillment_created / large orders (orders + run log); losses avoided: not measurable (counterfactual).
- **Audit**: thresholds and values.

#### `manager.setup_readiness@1` · Business setup readiness
- **Purpose**: guide the owner through incomplete setup (verification, payments, delivery options, website).
  **Benefit**: faster time to first sale.
- **Triggers**: events on the business (`business.profile.update`, payment account changes, website publish);
  condition: `business.setup.status` has open steps; relative deadline of 2 days after the last progress.
- **Needs**: `business.setup.status`.
- **Class** deterministic · **Authority** recommend · **Prio** P2 · **Cov** REUSE
- **Config**: `reminder_after (duration, 2d)`
- **Approval/escalation**: none.
- **Outputs**: next-step recommendation.
- **Dedupe**: `setup_readiness:<step>` · **Fail**: none.
- **Notify**: workforce / passive / `tpl.manager.setup.next_step`
- **Office**: queued → completed.
- **Outcome**: faster time to first sale. **Success criteria**: setup steps completed sooner than baseline.
- **Metric (source)**: days from business creation to setup complete and to first order (tenant, business.setup.status history, orders); baseline: businesses before enabling (platform-level, test businesses excluded).
- **Audit**: open steps.

#### `manager.policy_guard@1` · Policy guard
- **Purpose**: check proposed changes (discounts, prices, publishing) against the business's active policies before
  approval. **Benefit**: consistent decisions.
- **Triggers**: `foulad.approval.created` for capabilities in scope.
- **Needs**: `memory.policies.check` (EXISTS).
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** REUSE
- **Config**: `scope (choice from capability list, pricing and promotions)`
- **Approval/escalation**: adds a policy warning to the approval preview; a person decides.
- **Outputs**: warning attached to the approval.
- **Dedupe**: `policy_guard:<approval_id>` · **Fail**: policy check unavailable → no warning, logged.
- **Notify**: none (shown in the approval).
- **Office**: completed (no animation for an instant check).
- **Outcome**: consistent policy-compliant decisions. **Success criteria**: every in-scope approval carries a policy check.
- **Metric (source)**: coverage = in-scope approvals with a check / in-scope approvals (approvals + run log).
- **Audit**: policy ids evaluated.

#### `manager.handoff_coordinator@1` · Cross-specialist hand-off
- **Purpose**: start the dependent skill run when another completes (for example a reorder report → a purchasing
  approval). **Benefit**: coordinated work without manual steps.
- **Triggers**: dependency (`assignment_completed` of a run another skill depends on).
- **Needs**: registry dependency triggers (core §6.1).
- **Class** deterministic · **Authority** delegated (starts runs only) · **Prio** P2 · **Cov** NEW
- **Config**: none beyond the skills involved.
- **Approval/escalation**: the started run follows its own authority.
- **Outputs**: new run with `depends_on`.
- **Dedupe**: `handoff:<from_assignment_id>:<to_skill>` · **Fail**: target skill disabled → recorded, no run.
- **Notify**: none.
- **Office**: Apple `handover` one-shot on the real `assignment_completed` event.
- **Outcome**: no manual hand-offs. **Success criteria**: dependent runs start within one tick of completion.
- **Metric (source)**: median gap between assignment_completed and the dependent run's creation (activity rows).
- **Audit**: both run ids.

#### `manager.strategic_insights@1` · Monthly strategic insights
- **Purpose**: a short narrative of what changed and three recommendations, from the monthly review pack.
  **Benefit**: strategic perspective for an owner without an analyst.
- **Triggers**: dependency on `manager.weekly_review@1` completing a monthly period.
- **Needs**: review pack, native AI (internal test business first).
- **Class** AI (fallback: the deterministic pack with rule-based highlights) · **Authority** recommend · **Prio** P3
  · **Cov** REUSE
- **Config**: `enabled (boolean, false)`
- **Approval/escalation**: the run's approval threshold (EXISTS, $0.25); recommendations decided by people.
- **Outputs**: narrative and recommendations (`memory.recommendations.propose`).
- **Dedupe**: `strategic_insights:<period>` · **Fail**: budget denied → fallback highlights.
- **Notify**: workforce / passive / `tpl.manager.insights.ready`
- **Office**: started → in_progress (heartbeats) → completed.
- **Outcome**: strategic perspective. **Success criteria**: recommendations accepted by the owner.
- **Metric (source)**: acceptance rate = accepted / proposed recommendations (foulad_business_recommendation); business impact: not measurable (no attribution).
- **Audit**: AI run id, cost, fallback used.

### 3.2 Sara (sales): sales, orders, bookings, fulfilment, delivery, pickup, exceptions

#### `sales.new_order_check@1` · New order check
- **Purpose**: on every new order, check what could block it: delivery address completeness, payment status,
  stock reservation, delivery option. **Benefit**: problems found at order time, not at packing time.
- **Triggers**: `order.placed`.
- **Needs**: `orders.get`, `orders.delivery_location.get`, `inventory.levels.list`.
- **Class** deterministic · **Authority** observe · **Prio** P0 · **Cov** REUSE
- **Config**: `check_address (boolean, true)`, `check_stock (boolean, true)`
- **Approval/escalation**: creates a sales assignment when a check fails.
- **Outputs**: pass (no notification) or an assignment with the exact blocker.
- **Dedupe**: `new_order_check:<order_id>` · **Fail**: retried (idempotent read), then failed.
- **Notify**: orders / active / `tpl.sales.order.issue` (only on a failed check)
- **Office**: completed on pass; blocked with the note when something is missing.
- **Outcome**: problems found at order time. **Success criteria**: issues found before fulfilment.
- **Metric (source)**: issues detected / orders, and share resolved before order.fulfillment_created (run log + orders); rolling 30 days.
- **Audit**: checks and results.

#### `sales.preparation_deadline@1` · Preparation deadline
- **Purpose**: make sure orders and bookings are prepared in time (core §6.5).
- **Triggers**: `order.placed` → deadline `placed + prep_window`; `foulad.booking.status_changed` to confirmed →
  deadline `starts_at − booking_lead`. Stopped by `order.fulfillment_created` or check-in.
- **Needs**: `orders.get`, `bookings.get`.
- **Class** deterministic · **Authority** observe · **Prio** P0 · **Cov** NEW (deadline dispatch)
- **Config**: `prep_window (duration, 24h)`, `booking_lead (duration, 2h)`
- **Approval/escalation**: none.
- **Outputs**: reminder; paper stacks (EXISTS attention item).
- **Dedupe**: `prep_deadline:<order_or_booking_id>` · **Fail**: cancelled order → cancelled run.
- **Notify**: orders / active / `tpl.sales.prep.due`
- **Office**: queued (deadline) → completed; the open order is shown as paper stacks, not as typing.
- **Outcome**: orders and bookings prepared on time. **Success criteria**: on-time preparation rate rises.
- **Metric (source)**: on-time rate = orders fulfilled before the deadline / orders (order.placed, order.fulfillment_created times); baseline 30 days before; comparison 30 days after.
- **Audit**: deadline, stop event.

#### `sales.fulfilment_backlog@1` · Fulfilment backlog
- **Purpose**: one alert when unfulfilled orders cross a threshold. **Benefit**: capacity problems seen early.
- **Triggers**: `order.placed`, `order.fulfillment_created`; condition: unfulfilled count crosses
  `backlog_threshold` upward (once per crossing).
- **Needs**: dashboard attention `unfulfilled_orders` (EXISTS).
- **Class** deterministic · **Authority** observe · **Prio** P1 · **Cov** REUSE
- **Config**: `backlog_threshold (integer, 10)`
- **Approval/escalation**: none.
- **Outputs**: alert with the oldest orders.
- **Dedupe**: `fulfilment_backlog:<episode_start>` · **Fail**: none.
- **Notify**: orders / active / `tpl.sales.backlog`
- **Office**: completed; paper stacks show the count (EXISTS).
- **Outcome**: backlog kept under control. **Success criteria**: backlog episodes shorter than baseline.
- **Metric (source)**: episode duration from crossing above to back below threshold (run log + unfulfilled counts).
- **Audit**: counts.

#### `sales.delivery_confirmation@1` · Delivery confirmation follow-up
- **Purpose**: ask the team to confirm delivery when a shipment has no delivery after N days. **Benefit**: accurate
  order states and faster settlement of cash on delivery.
- **Triggers**: `shipment.created` → deadline `+ confirm_after`; stopped by `delivery.created`.
- **Needs**: `orders.get`, `orders.delivery.mark_delivered` (a person or delegated).
- **Class** deterministic · **Authority** prepare · **Prio** P1 · **Cov** REUSE
- **Config**: `confirm_after (duration, 3d)`
- **Approval/escalation**: marking delivered is done by a person (or delegated by the owner).
- **Outputs**: assignment "confirm delivery" with the order.
- **Dedupe**: `delivery_confirm:<fulfillment_id>` · **Fail**: order cancelled → cancelled.
- **Notify**: orders / active / `tpl.sales.delivery.confirm`
- **Office**: queued → waiting for the person (assignment todo).
- **Outcome**: accurate delivery states. **Success criteria**: share of shipments confirmed delivered within 5 days rises.
- **Metric (source)**: shipment.created → delivery.created delay (fulfillment records); baseline 30 days before.
- **Audit**: shipment and delivery event ids.

#### `sales.courier_tracking@1` · Courier tracking sync
- **Purpose**: update delivery status from the courier and flag delays. **Benefit**: proactive delay handling.
- **Triggers**: courier webhook events.
- **Needs**: a courier integration with tracking numbers and webhooks.
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** BLOCKED (no courier integration or
  tracking data in Core)
- **Config**: `delay_after (duration, 2d)`
- **Approval/escalation**: none.
- **Outputs**: delivery state updates, delay alerts.
- **Dedupe**: `tracking:<tracking_number>:<status>` · **Fail**: webhook verification failure → rejected.
- **Notify**: orders / active / `tpl.sales.delivery.delayed`
- **Office**: carrying/handover one-shots on real tracking events.
- **Outcome**: proactive delay handling. **Success criteria**: delays detected before the customer asks.
- **Metric (source)**: not measurable yet: no courier data (BLOCKED).
- **Audit**: courier event ids.

#### `sales.pickup_ready@1` · Ready for pickup
- **Purpose**: tell the customer an order is ready for pickup. **Benefit**: fewer calls and faster collection.
- **Triggers**: `order.fulfillment_created` with a pickup delivery option.
- **Needs**: a customer channel (email, SMS or WhatsApp) with transactional consent; `delivery.options.list`.
- **Class** deterministic · **Authority** approval_required (external communication) · **Prio** P2 · **Cov**
  BLOCKED (no active customer messaging channel: email adapter inactive, no SMS or WhatsApp provider)
- **Config**: `send_automatically (boolean, false)`, `pickup_window (duration, 3d)`
- **Approval/escalation**: per message until the owner delegates it.
- **Outputs**: customer message (template), reminder at the end of the window.
- **Dedupe**: `pickup_ready:<fulfillment_id>` · **Fail**: channel unavailable → assignment for the team to call.
- **Notify**: orders / passive / `tpl.sales.pickup.sent`
- **Office**: waiting_approval → completed.
- **Outcome**: faster collection. **Success criteria**: median time from ready to collected falls.
- **Metric (source)**: fulfilment to delivery.created for pickup orders; not measurable until a channel exists (BLOCKED).
- **Audit**: message template id and recipient channel (no message body with personal data).

#### `sales.booking_reminders@1` · Booking reminders (team)
- **Purpose**: remind staff of upcoming appointments. **Benefit**: fewer missed appointments.
- **Triggers**: booking confirmed → deadline `starts_at − lead` (replaces the polling job with deadlines).
- **Needs**: `bookings.get` (EXISTS job `booking-reminders`).
- **Class** deterministic · **Authority** delegated (team notifications only) · **Prio** P0 · **Cov** EXISTS
- **Config**: `lead (duration, 1h)`
- **Approval/escalation**: none.
- **Outputs**: staff notification.
- **Dedupe**: `booking_reminder:<booking_id>:<lead>` · **Fail**: booking cancelled → cancelled.
- **Notify**: bookings / active / `tpl.sales.booking.upcoming`
- **Office**: queued → completed.
- **Outcome**: fewer missed appointments. **Success criteria**: no-show rate falls.
- **Metric (source)**: no-show rate = bookings no_show / bookings (booking module); baseline 60 days before; comparison 60 days after; attribution: rate change only, not per booking.
- **Audit**: booking id.

#### `sales.order_exception_watch@1` · Order exceptions
- **Purpose**: open a sales task for every order exception: edit requested, claim, exchange, cancelled fulfilment.
  **Benefit**: no exception is forgotten.
- **Triggers**: `order-edit.requested`, `order.claim_created`, `order.exchange_created`, `order.fulfillment_canceled`.
- **Needs**: `orders.get`.
- **Class** deterministic · **Authority** observe · **Prio** P1 · **Cov** REUSE
- **Config**: `include_edits (boolean, true)`
- **Approval/escalation**: none.
- **Outputs**: assignment per exception.
- **Dedupe**: `order_exception:<order_id>:<event>:<event_id>` · **Fail**: none.
- **Notify**: orders / active / `tpl.sales.order.exception`
- **Office**: queued (todo for the team) → completed when resolved.
- **Outcome**: no forgotten exceptions. **Success criteria**: every exception resolved within 3 days.
- **Metric (source)**: share of exception runs completed within 3 days (run log).
- **Audit**: event ids.

#### `sales.cancellation_request@1` · Customer cancellation request
- **Purpose**: prepare the decision on a customer's cancellation request. **Benefit**: fast, consistent answers.
- **Triggers**: `foulad.customer.request` with kind cancel.
- **Needs**: `orders.get`, `orders.cancel` (approval for AI; people decide).
- **Class** deterministic · **Authority** approval_required · **Prio** P0 · **Cov** REUSE
- **Config**: `auto_prepare (boolean, true)`
- **Approval/escalation**: a manager approves or rejects; reminder at 24 hours.
- **Outputs**: an approval request to cancel, with order state and refund implications.
- **Dedupe**: `cancel_request:<order_id>:<request_id>` · **Fail**: order already shipped → assignment with the
  reason, no approval.
- **Notify**: orders / active / `tpl.sales.cancel.requested`
- **Office**: waiting_approval → completed or cancelled.
- **Outcome**: fast, consistent answers. **Success criteria**: decision within 24 h.
- **Metric (source)**: median request → decision time (foulad.customer.request + approval decided_at).
- **Audit**: request id, decision.

#### `sales.booking_no_show@1` · No-show follow-up
- **Purpose**: record no-shows and recommend a deposit policy when they repeat. **Benefit**: fewer lost slots.
- **Triggers**: `foulad.booking.status_changed` to `no_show`; condition: customer no-shows >= `repeat_threshold`
  in 90 days.
- **Needs**: `bookings.list`, `customers.notes.update`.
- **Class** deterministic · **Authority** recommend · **Prio** P2 · **Cov** REUSE
- **Config**: `repeat_threshold (integer, 2)`
- **Approval/escalation**: policy recommendation decided by a person.
- **Outputs**: note on the customer (business-private), recommendation.
- **Dedupe**: `no_show:<booking_id>` · **Fail**: none.
- **Notify**: bookings / passive / `tpl.sales.booking.no_show`
- **Office**: completed.
- **Outcome**: fewer lost slots. **Success criteria**: repeat no-shows fall after a deposit policy.
- **Metric (source)**: repeat no-show customers per quarter (bookings); attribution only to policies the owner adopted, disclosed.
- **Audit**: booking ids counted.

#### `sales.vendor_fulfilment_sla@1` · Marketplace vendor SLA
- **Purpose**: for marketplace operators, flag vendor shares not fulfilled within the SLA. **Benefit**: protects
  the marketplace's service level.
- **Triggers**: `order.placed` (vendor shares created) → deadline `+ vendor_sla`; stopped by fulfilment.
- **Needs**: `marketplace.vendor_orders.list`.
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** REUSE
- **Config**: `vendor_sla (duration, 48h)`
- **Approval/escalation**: repeated breaches → recommendation to the operator.
- **Outputs**: alert per late vendor share.
- **Dedupe**: `vendor_sla:<vendor_order_id>` · **Fail**: none.
- **Notify**: orders / active / `tpl.sales.vendor.late`
- **Office**: queued → completed.
- **Outcome**: marketplace service level. **Success criteria**: vendor on-time rate rises.
- **Metric (source)**: vendor shares fulfilled within SLA / vendor shares (marketplace vendor orders); baseline 30 days before.
- **Audit**: vendor order ids.

#### `sales.daily_demand_outlook@1` · Tomorrow's demand outlook
- **Purpose**: estimate tomorrow's orders and bookings from moving averages and confirmed bookings, with an optional
  short narrative. **Benefit**: staffing and preparation planned ahead.
- **Triggers**: dependency on `manager.daily_briefing@1`.
- **Needs**: `reports.sales_summary`, `bookings.calendar`.
- **Class** hybrid (statistics; optional AI narrative; fallback: the table) · **Authority** observe · **Prio** P3 ·
  **Cov** REUSE
- **Config**: `include_narrative (boolean, false)`
- **Approval/escalation**: AI step under the approval threshold and budget.
- **Outputs**: outlook table (and narrative).
- **Dedupe**: `demand_outlook:<local_date>` · **Fail**: fallback table.
- **Notify**: workforce / passive / `tpl.sales.outlook.ready`
- **Office**: started → completed.
- **Outcome**: better preparation. **Success criteria**: forecast error within tolerance.
- **Metric (source)**: MAPE of forecast vs actual orders next day (orders + run log outputs); rolling 30 days.
- **Audit**: averages used, AI run id if any.

### 3.3 Zain (finance): payments, reconciliation, refunds, controls, settlement, profitability

#### `finance.unpaid_followup@1` · Unpaid order follow-up
- **Purpose**: follow up orders that are still unpaid (offline methods, payment on delivery) (core §6.5).
  **Benefit**: cash collected sooner; fewer forgotten receivables.
- **Triggers**: `order.placed` with an unpaid or offline payment status → deadline `placed + remind_after`; second
  deadline `+ escalate_after`; stopped by `payment.captured`, the offline-payment activity row (NEW) or
  `order.canceled`.
- **Needs**: `orders.get`, `payments.records.list`; NEW activity row when `payments.record` is confirmed.
- **Class** deterministic · **Authority** observe (team reminders) · **Prio** P0 · **Cov** NEW (offline payment
  event, deadlines)
- **Config**: `remind_after (duration, 2d)`, `escalate_after (duration, 5d)`, `min_amount (decimal, 0 BHD)`
- **Approval/escalation**: escalation to owners; customer-facing reminders are a separate, later step
  (approval_required, BLOCKED on channels).
- **Outputs**: reminder with order and amount; escalation.
- **Dedupe**: `finance.unpaid_followup:<order_id>` · **Fail**: payment state unknown → skipped, logged.
- **Notify**: payments / active / `tpl.finance.unpaid.reminder`
- **Office**: queued (deadline) → completed or cancelled (paid); paper stack of unpaid orders.
- **Outcome**: cash collected sooner. **Success criteria**: followed-up orders paid within the attribution window.
- **Metric (source)**: recovered = orders paid after the first reminder and within `attribution_window` (default 7 days, configurable, disclosed) / orders reminded; amount = sum of those payments (payments, payment records, run log). Example statement: "12 unpaid orders followed up; 9 paid, BHD 412 collected".
- **Audit**: reminder times; stop event.

#### `finance.offline_payment_confirmation@1` · Offline payment confirmation
- **Purpose**: chase offline payments a customer reported (bank transfer, BenefitPay transfer) that nobody has
  confirmed. **Benefit**: orders are not stuck waiting for confirmation.
- **Triggers**: offline payment selected or recorded (`payments.record`, NEW activity row) → deadline
  `+ confirm_within`; stopped by `payments.confirm`.
- **Needs**: `payments.records.list`, `payments.confirm` (approval for AI; people decide).
- **Class** deterministic · **Authority** prepare · **Prio** P0 · **Cov** REUSE
- **Config**: `confirm_within (duration, 24h)`
- **Approval/escalation**: confirmation is a person's act (EXISTS rule); escalation to owner after 2x the window.
- **Outputs**: assignment "confirm payment" with the attachment link.
- **Dedupe**: `offline_confirm:<payment_record_id>` · **Fail**: record reversed → cancelled.
- **Notify**: payments / active / `tpl.finance.offline.confirm`
- **Office**: queued → waiting for the person → completed.
- **Outcome**: orders not stuck. **Success criteria**: median time to confirm offline payments falls.
- **Metric (source)**: payment record created → confirmed (foulad payment records); baseline 30 days before.
- **Audit**: record id, confirmer.

#### `finance.daily_reconciliation@1` · Daily reconciliation
- **Purpose**: reconcile orders, recorded payments and refunds after each business day. **Benefit**: discrepancies
  found within a day.
- **Triggers**: relative deadline at `close_time` each business day with payment activity.
- **Needs**: `finance.reconciliation` (EXISTS).
- **Class** deterministic · **Authority** observe · **Prio** P0 · **Cov** REUSE
- **Config**: `close_time (time_of_day, 23:30)`, `tolerance (decimal, 0.010 BHD)`
- **Approval/escalation**: discrepancies → finance assignment.
- **Outputs**: reconciliation summary; discrepancy list.
- **Dedupe**: `reconciliation:<local_date>` · **Fail**: report error → failed, no partial result.
- **Notify**: payments / active (only with discrepancies) else passive / `tpl.finance.reconciliation`
- **Office**: queued → started → completed (reading).
- **Outcome**: discrepancies found within a day. **Success criteria**: every business day reconciled; discrepancies resolved within 3 days.
- **Metric (source)**: days reconciled / active days; discrepancy age (run log).
- **Audit**: totals per method, discrepancy ids.

#### `finance.refund_review@1` · Refund preparation
- **Purpose**: prepare the refund decision when a return is received. **Benefit**: correct refunds, in time.
- **Triggers**: `order.return_received`; dependency from `support.return_received_followup@1`.
- **Needs**: `orders.get`, `orders.refund` (sensitive) or `payments.refund_record` (offline).
- **Class** deterministic · **Authority** approval_required · **Prio** P1 · **Cov** REUSE (offline and sandbox
  refunds; live gateway refunds wait for live payments)
- **Config**: `restocking_fee (percentage, 0)`, `refund_shipping (boolean, false)`
- **Approval/escalation**: a manager approves with the exact amount (Face ID and diff in the app).
- **Outputs**: approval request with the computed amount.
- **Dedupe**: `refund_review:<return_id>` · **Fail**: amount cannot be computed → assignment with reason.
- **Notify**: approvals / active / `tpl.finance.refund.prepare`
- **Office**: waiting_approval → completed.
- **Outcome**: correct, timely refunds. **Success criteria**: refund within N days of return received; no corrected refunds.
- **Metric (source)**: return_received → payment.refunded / refund record time; count of reversed refunds (payments).
- **Audit**: computation inputs, approver.

#### `finance.payment_failure_alert@1` · Payment failure
- **Purpose**: alert immediately when an online payment fails or a capture fails. **Benefit**: save the sale.
- **Triggers**: a payment failure signal from the gateway.
- **Needs**: live gateways (BENEFIT, Credimax, Tap adapters exist but live payments are disabled,
  `SEDRA_LIVE_PAYMENTS_ENABLED`); a failure event (not emitted today).
- **Class** deterministic · **Authority** observe · **Prio** P1 · **Cov** BLOCKED (live payments off; no failure
  event)
- **Config**: `min_amount (decimal, 0 BHD)`
- **Approval/escalation**: none.
- **Outputs**: alert with order and reason code.
- **Dedupe**: `payment_failure:<payment_id>` · **Fail**: none.
- **Notify**: payments / time_sensitive / `tpl.finance.payment.failed` (policy case 1)
- **Office**: completed; finance shows a red "!" only while an assignment is open.
- **Outcome**: sales saved after failures. **Success criteria**: failed payments later paid.
- **Metric (source)**: not measurable yet: no failure events (BLOCKED).
- **Audit**: gateway reference.

#### `finance.settlement_monitor@1` · Settlement monitoring
- **Purpose**: compare captured gateway payments with settlements and fees. **Benefit**: missing payouts caught.
- **Triggers**: settlement or payout report from the gateway.
- **Needs**: live gateways and their settlement reports.
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** BLOCKED (live payments off; no payout data)
- **Config**: `expected_delay (duration, 2d)`
- **Approval/escalation**: discrepancies → owner.
- **Outputs**: settlement reconciliation.
- **Dedupe**: `settlement:<payout_id>` · **Fail**: report missing → alert after expected delay.
- **Notify**: payments / active / `tpl.finance.settlement.mismatch`
- **Office**: started → completed.
- **Outcome**: no missing payouts. **Success criteria**: all captures settled within expected delay.
- **Metric (source)**: not measurable yet: no settlement data (BLOCKED).
- **Audit**: payout ids.

#### `finance.cod_collection@1` · Cash on delivery collection
- **Purpose**: delivered orders paid on delivery but not marked paid. **Benefit**: cash with drivers is collected.
- **Triggers**: `delivery.created` for a pay-on-delivery order → deadline `+ collect_within`; stopped by payment
  confirmation.
- **Needs**: `orders.get`, `payments.record` / `payments.confirm` (people).
- **Class** deterministic · **Authority** prepare · **Prio** P1 · **Cov** REUSE
- **Config**: `collect_within (duration, 1d)`
- **Approval/escalation**: owner after 3 days.
- **Outputs**: collection task listing the orders.
- **Dedupe**: `cod_collection:<order_id>` · **Fail**: none.
- **Notify**: payments / active / `tpl.finance.cod.collect`
- **Office**: queued → completed.
- **Outcome**: cash collected from deliveries. **Success criteria**: COD orders marked paid within 2 days of delivery.
- **Metric (source)**: delivery.created → payment confirmation for COD orders; baseline 30 days before.
- **Audit**: delivery event id.

#### `finance.refund_rate_watch@1` · Refund rate watch
- **Purpose**: detect an unusual refund rate (statistics). **Benefit**: quality or fraud issues spotted early.
- **Triggers**: `payment.refunded`; condition: 7-day refund rate > 28-day mean + `sigma` x std (once per crossing).
- **Needs**: `finance.transactions`.
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** REUSE
- **Config**: `sigma (decimal, 2)`
- **Approval/escalation**: none.
- **Outputs**: alert with top refunded products.
- **Dedupe**: `refund_rate:<week>` · **Fail**: little history → skipped.
- **Notify**: payments / active / `tpl.finance.refund.rate`
- **Office**: completed.
- **Outcome**: quality or fraud issues spotted early. **Success criteria**: alerts confirmed as real by the owner.
- **Metric (source)**: precision = confirmed / alerts (recommendation responses).
- **Audit**: rates used.

#### `finance.discount_control@1` · Discount control
- **Purpose**: flag orders whose discount share exceeds the business's policy. **Benefit**: margin protection.
- **Triggers**: `order.placed`; condition: discount / subtotal > `max_discount`.
- **Needs**: `orders.get`, `memory.policies.check`.
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** REUSE
- **Config**: `max_discount (percentage, 30)`
- **Approval/escalation**: none (the order already exists); repeated codes → recommendation to marketing.
- **Outputs**: alert per order.
- **Dedupe**: `discount_control:<order_id>` · **Fail**: none.
- **Notify**: payments / active / `tpl.finance.discount.high`
- **Office**: completed.
- **Outcome**: margin protection. **Success criteria**: share of orders above the discount limit falls.
- **Metric (source)**: orders with discount share > limit / orders (order totals); baseline 30 days before.
- **Audit**: discount lines.

#### `finance.month_end_pack@1` · Month-end pack
- **Purpose**: sales, refunds, payment methods and VAT (Bahrain 10%, from recorded tax lines) for the accountant.
  **Benefit**: faster month-end close.
- **Triggers**: relative deadline: first business day after month end.
- **Needs**: `finance.sales_report`, `finance.transactions`, `finance.offline_summary`.
- **Class** deterministic · **Authority** prepare · **Prio** P2 · **Cov** REUSE
- **Config**: `include_marketplace (boolean, true)`
- **Approval/escalation**: owner reviews; sharing externally is a person's act.
- **Outputs**: pack (stored, downloadable).
- **Dedupe**: `month_end:<period>` · **Fail**: failed, retried by a person.
- **Notify**: payments / passive / `tpl.finance.month_end.ready`
- **Office**: started → completed (deliver one-shot).
- **Outcome**: faster month-end. **Success criteria**: pack ready on the first business day.
- **Metric (source)**: on-time rate (run log).
- **Audit**: report ids and totals.

#### `finance.product_profitability@1` · Product profitability
- **Purpose**: margin per product and channel. **Benefit**: price and range decisions on real margin.
- **Triggers**: dependency on `finance.month_end_pack@1`.
- **Needs**: cost of goods per variant (not stored today), fees per payment method.
- **Class** hybrid (margin table; optional AI commentary) · **Authority** recommend · **Prio** P3 · **Cov** BLOCKED
  (no cost-of-goods data)
- **Config**: `min_margin (percentage, 20)`
- **Approval/escalation**: recommendations decided by people.
- **Outputs**: margin table, recommendations.
- **Dedupe**: `profitability:<period>` · **Fail**: missing costs → products listed as "cost unknown".
- **Notify**: workforce / passive / `tpl.finance.profitability.ready`
- **Office**: started → completed.
- **Outcome**: margin-based decisions. **Success criteria**: products with known margin.
- **Metric (source)**: not measurable yet: no cost data (BLOCKED).
- **Audit**: cost sources.

#### `finance.marketplace_commission_check@1` · Marketplace commission check
- **Purpose**: for marketplace operators, verify commissions and vendor payouts against vendor orders.
  **Benefit**: correct payouts.
- **Triggers**: relative deadline at each payout period end.
- **Needs**: `marketplace.payouts.summary`, `finance.marketplace`.
- **Class** deterministic · **Authority** observe · **Prio** P3 · **Cov** REUSE
- **Config**: `tolerance (decimal, 0.010 BHD)`
- **Approval/escalation**: payouts remain people-recorded (EXISTS).
- **Outputs**: discrepancy list.
- **Dedupe**: `commission_check:<period>` · **Fail**: none.
- **Notify**: payments / active (only with discrepancies) / `tpl.finance.commission.check`
- **Office**: started → completed.
- **Outcome**: correct vendor payouts. **Success criteria**: zero unexplained discrepancies.
- **Metric (source)**: discrepancies found and resolved per period (run log).
- **Audit**: vendor order ids.

### 3.4 Ali (inventory): inventory, replenishment, purchasing, reservations, balancing, efficiency

#### `inventory.low_stock_watch@1` · Low-stock watch and reorder report
- **Purpose**: core §6.5 starter skill. **Benefit**: fewer stock-outs.
- **Triggers**: `inventory-level.updated`; condition: available crosses below the threshold (once per episode).
- **Needs**: `inventory.levels.list`, `reports.inventory`, `reports.product_performance`.
- **Class** hybrid (deterministic list and reorder quantities; optional AI narrative) · **Authority** recommend ·
  **Prio** P1 · **Cov** REUSE
- **Config**: `default_threshold (integer, 5)`, `per_product_thresholds (choice from catalog.products.search)`
- **Approval/escalation**: AI step under threshold and budget.
- **Outputs**: report memory entry; recommendation.
- **Dedupe**: `low_stock:<inventory_item_id>:<episode_start>` · **Fail**: AI denied → deterministic table.
- **Notify**: inventory / active / `tpl.inventory.low_stock`
- **Office**: started → completed (reading).
- **Outcome**: fewer stock-outs. **Success criteria**: stock-out episodes of watched items fall.
- **Metric (source)**: stock-out episodes per 100 active items (inventory levels + episode log); baseline 30 days before; comparison 30 days after.
- **Audit**: levels, thresholds, AI run id.

#### `inventory.stockout_alert@1` · Stock-out of a selling item
- **Purpose**: immediate alert when an item that sells runs out (core §7.1). **Benefit**: lost sales minimised.
- **Triggers**: `inventory-level.updated`; condition: available crosses to <= 0 and the item sold in the last 30
  days (real sales only).
- **Needs**: `inventory.levels.list`, order lines (non-cancelled, non-test).
- **Class** deterministic · **Authority** observe · **Prio** P0 · **Cov** NEW (episode tracking)
- **Config**: `sold_within (duration, 30d)`
- **Approval/escalation**: none.
- **Outputs**: alert; optional hand-off to `inventory.hide_out_of_stock@1`.
- **Dedupe**: `stock_out:<inventory_item_id>:<episode_started_at>` · **Fail**: none.
- **Notify**: inventory / time_sensitive / `tpl.inventory.stock_out` (policy case 3, daily cap applies)
- **Office**: completed; inventory shows the alert while the episode lasts.
- **Outcome**: lost sales minimised. **Success criteria**: time out of stock for selling items falls.
- **Metric (source)**: median stock-out episode duration (episode start → back above zero; inventory levels); baseline 30 days before.
- **Audit**: episode start, sales counted.

#### `inventory.reorder_points@1` · Reorder point calculation
- **Purpose**: compute reorder points per item: average daily sales x lead time + safety stock (z x std of demand x
  √lead time). Statistics, not AI. **Benefit**: thresholds grounded in real demand.
- **Triggers**: relative deadline weekly after the first sale of the week; `order.placed` volume change > 50%.
- **Needs**: order lines (90 days), `inventory.levels.list`.
- **Class** deterministic · **Authority** recommend · **Prio** P1 · **Cov** NEW
- **Config**: `lead_time (duration, 7d)`, `service_level (percentage, 95)`, `history (duration, 90d)`
- **Approval/escalation**: a manager accepts the new thresholds (recommendation).
- **Outputs**: proposed thresholds per item.
- **Dedupe**: `reorder_points:<week>` · **Fail**: < 14 days history → item skipped.
- **Notify**: inventory / passive / `tpl.inventory.reorder_points`
- **Office**: started → completed.
- **Outcome**: thresholds grounded in demand. **Success criteria**: accepted points reduce stock-outs without excess.
- **Metric (source)**: acceptance rate; stock-outs and days of cover after acceptance (inventory levels, orders).
- **Audit**: formula inputs per item.

#### `inventory.replenishment_report@1` · Replenishment report
- **Purpose**: list what to reorder now and how much, with packaging multiples (benchmark: Odoo replenishment).
  **Benefit**: one actionable buying list.
- **Triggers**: dependency from `inventory.low_stock_watch@1`; manual.
- **Needs**: `reports.inventory`, reorder points.
- **Class** deterministic · **Authority** prepare · **Prio** P1 · **Cov** REUSE
- **Config**: `order_multiple (integer, 1)`, `max_cover (duration, 30d)`
- **Approval/escalation**: none (purchasing is out of Core today).
- **Outputs**: report (memory entry, exportable).
- **Dedupe**: `replenishment:<local_date>` · **Fail**: none.
- **Notify**: inventory / passive / `tpl.inventory.replenishment`
- **Office**: started → completed (deliver).
- **Outcome**: one actionable buying list. **Success criteria**: items listed restocked within lead time.
- **Metric (source)**: share of listed items whose level rises within lead time (inventory levels).
- **Audit**: items and quantities.

#### `inventory.purchase_order_draft@1` · Purchase order draft
- **Purpose**: draft purchase orders to the preferred supplier from the replenishment report. **Benefit**: faster
  buying.
- **Triggers**: dependency on `inventory.replenishment_report@1`.
- **Needs**: suppliers, purchase orders, supplier lead times and prices (no such data in Core).
- **Class** deterministic · **Authority** approval_required (spending) · **Prio** P2 · **Cov** BLOCKED (no
  supplier or purchasing module)
- **Config**: `send_to_supplier (boolean, false)`
- **Approval/escalation**: owner approves each order (amount in the preview).
- **Outputs**: draft PO.
- **Dedupe**: `po_draft:<supplier>:<date>` · **Fail**: supplier unknown → draft without supplier.
- **Notify**: approvals / active / `tpl.inventory.po.draft`
- **Office**: waiting_approval → completed.
- **Outcome**: faster buying. **Success criteria**: PO cycle time.
- **Metric (source)**: not measurable yet: no purchasing data (BLOCKED).
- **Audit**: PO lines.

#### `inventory.oversell_guard@1` · Oversell guard
- **Purpose**: detect negative available stock (oversold). **Benefit**: customers are contacted before shipping
  fails.
- **Triggers**: `inventory-level.updated` or `reservation-item.created`; condition: available < 0.
- **Needs**: `inventory.levels.list`, open orders with the item.
- **Class** deterministic · **Authority** observe · **Prio** P1 · **Cov** REUSE
- **Config**: none.
- **Approval/escalation**: sales assignment for affected orders.
- **Outputs**: list of affected orders.
- **Dedupe**: `oversell:<inventory_item_id>:<episode_start>` · **Fail**: none.
- **Notify**: inventory / active / `tpl.inventory.oversold`
- **Office**: blocked assignment for sales until resolved.
- **Outcome**: customers contacted before shipping fails. **Success criteria**: oversold orders resolved before fulfilment deadline.
- **Metric (source)**: oversell episodes resolved (run log, orders).
- **Audit**: levels, orders.

#### `inventory.stale_reservations@1` · Stale reservations
- **Purpose**: find reservations held for cancelled or completed orders. **Benefit**: stock freed for sale.
- **Triggers**: `order.canceled`, `order.completed` → deadline `+ grace`; condition: reservation still exists.
- **Needs**: reservation items (Medusa inventory module), `inventory.levels.set` (approval).
- **Class** deterministic · **Authority** recommend · **Prio** P2 · **Cov** REUSE
- **Config**: `grace (duration, 1h)`
- **Approval/escalation**: releasing stock is approved by a manager.
- **Outputs**: list and an approval to release.
- **Dedupe**: `stale_reservation:<reservation_id>` · **Fail**: none.
- **Notify**: inventory / passive / `tpl.inventory.stale_reservations`
- **Office**: waiting_approval → completed.
- **Outcome**: stock freed for sale. **Success criteria**: stale reservations released within 1 day.
- **Metric (source)**: count and age of reservations for cancelled/completed orders (inventory module).
- **Audit**: reservation ids.

#### `inventory.dead_stock@1` · Slow and dead stock
- **Purpose**: items with stock and no sales in N days. **Benefit**: cash tied in stock released (hand-off to a
  marketing promotion).
- **Triggers**: relative deadline monthly after any sale in the month.
- **Needs**: `reports.product_performance`, `inventory.levels.list`.
- **Class** deterministic · **Authority** recommend · **Prio** P2 · **Cov** REUSE
- **Config**: `no_sale_for (duration, 90d)`, `min_value (decimal, 20 BHD)`
- **Approval/escalation**: promotion decided by a person.
- **Outputs**: list; recommendation; dependency to marketing.
- **Dedupe**: `dead_stock:<month>` · **Fail**: none.
- **Notify**: inventory / passive / `tpl.inventory.dead_stock`
- **Office**: started → completed.
- **Outcome**: cash released from stock. **Success criteria**: value of dead stock falls.
- **Metric (source)**: stock value of items with no sale in N days (inventory levels x price, orders); month over month.
- **Audit**: items and values.

#### `inventory.location_balancing@1` · Stock balancing across locations
- **Purpose**: recommend transfers when one location is short and another has surplus. **Benefit**: fewer
  stock-outs without buying.
- **Triggers**: `inventory-level.updated` at a location crossing below threshold while another location has
  > reorder point x 2.
- **Needs**: `inventory.stock_locations.list`, `inventory.levels.list` (multi-location businesses only).
- **Class** deterministic · **Authority** recommend · **Prio** P3 · **Cov** REUSE
- **Config**: `min_transfer (integer, 1)`
- **Approval/escalation**: transfer done by people.
- **Outputs**: transfer recommendation.
- **Dedupe**: `balancing:<inventory_item_id>:<episode_start>` · **Fail**: single location → skill not offered.
- **Notify**: inventory / passive / `tpl.inventory.balance`
- **Office**: completed.
- **Outcome**: fewer stock-outs without buying. **Success criteria**: recommended transfers carried out.
- **Metric (source)**: recommendations accepted and stock-outs at the short location after transfer (levels).
- **Audit**: levels per location.

#### `inventory.back_in_stock_waitlist@1` · Back-in-stock notices
- **Purpose**: notify customers who asked to be told when an item is back. **Benefit**: recovered demand
  (benchmark: Medusa restock recipe, Shopify waitlist).
- **Triggers**: `inventory-level.updated` crossing above zero.
- **Needs**: waitlist records (not stored today), a customer channel with consent.
- **Class** deterministic · **Authority** approval_required (external communication) · **Prio** P2 · **Cov**
  BLOCKED (no waitlist data; no active customer channel)
- **Config**: `send_automatically (boolean, false)`
- **Approval/escalation**: per batch until delegated.
- **Outputs**: messages to waitlisted customers.
- **Dedupe**: `waitlist:<inventory_item_id>:<episode_start>:<customer_id>` · **Fail**: channel unavailable →
  report only.
- **Notify**: inventory / passive / `tpl.inventory.waitlist.sent`
- **Office**: waiting_approval → completed.
- **Outcome**: recovered demand. **Success criteria**: orders from notified customers.
- **Metric (source)**: not measurable yet: no waitlist or channel (BLOCKED).
- **Audit**: recipients count (no personal data in the log).

#### `inventory.hide_out_of_stock@1` · Hide and republish out-of-stock items
- **Purpose**: hide a product on the storefront while out of stock and republish it when back (benchmark: Shopify).
  **Benefit**: no orders for unavailable items.
- **Triggers**: dependency from `inventory.stockout_alert@1`; `inventory-level.updated` crossing above zero.
- **Needs**: `catalog.products.update`.
- **Class** deterministic · **Authority** approval_required (default; owner may delegate) · **Prio** P2 · **Cov** REUSE
- **Config**: `delegate (boolean, false)`
- **Approval/escalation**: approval per change until delegated.
- **Outputs**: product status change (reversible).
- **Dedupe**: `hide_oos:<product_id>:<episode_start>` · **Fail**: product edited meanwhile → no change, reported.
- **Notify**: inventory / passive / `tpl.inventory.product.hidden`
- **Office**: waiting_approval → completed.
- **Outcome**: no orders for unavailable items. **Success criteria**: orders placed for items with stock <= 0 fall.
- **Metric (source)**: oversold orders for items with this skill enabled (orders, levels); baseline 30 days before.
- **Audit**: before and after status.

#### `inventory.count_discrepancy@1` · Stock count discrepancy
- **Purpose**: recommend a recount when manual adjustments on an item are frequent or large. **Benefit**: accurate
  stock.
- **Triggers**: `inventory-level.updated` by a manual adjustment (`inventory.levels.set`); condition: >= 3
  adjustments in 30 days or |change| > `max_adjust`.
- **Needs**: audit log of `inventory.levels.set` (EXISTS pipeline audit).
- **Class** deterministic · **Authority** recommend · **Prio** P3 · **Cov** REUSE
- **Config**: `max_adjust (integer, 10)`
- **Approval/escalation**: none.
- **Outputs**: recount task.
- **Dedupe**: `count_discrepancy:<inventory_item_id>:<month>` · **Fail**: none.
- **Notify**: inventory / passive / `tpl.inventory.recount`
- **Office**: queued (task) → completed.
- **Outcome**: accurate stock. **Success criteria**: fewer manual adjustments after recount.
- **Metric (source)**: adjustments per item per month (pipeline audit of inventory.levels.set).
- **Audit**: adjustment audit ids.

### 3.5 Maryam (marketing): marketing, retention, abandoned checkout, segmentation, campaigns, content

All customer-facing marketing messages require recorded marketing consent (`foulad_customer_relationship.
marketing_consent`, EXISTS) and are approval_required by default.

#### `marketing.abandoned_checkout@1` · Abandoned checkout recovery
- **Purpose**: remind a consenting customer who left items in the checkout. **Benefit**: recovered sales
  (benchmark: Shopify, Klaviyo).
- **Triggers**: `cart.updated` with items and a known customer → deadline `+ wait`; stopped by `order.placed` for
  that cart. Abandonment is derived (no event, §2.1).
- **Needs**: consent, an active customer channel (email/SMS/WhatsApp), `promotions.create` for an optional code.
- **Class** deterministic · **Authority** approval_required · **Prio** P1 · **Cov** BLOCKED (no active customer
  channel)
- **Config**: `wait (duration, 4h)`, `include_discount (boolean, false)`, `discount (percentage, 5)`
- **Approval/escalation**: owner approves the template once (delegation) or each batch.
- **Outputs**: one message per cart.
- **Dedupe**: `abandoned:<cart_id>` · **Fail**: no consent → skipped (recorded, no message).
- **Notify**: marketing / passive / `tpl.marketing.abandoned.sent`
- **Office**: queued (deadline) → waiting_approval → completed.
- **Outcome**: recovered sales. **Success criteria**: carts recovered after the message.
- **Metric (source)**: recovered = carts converted to orders after the message and within `attribution_window` (default 3 days, disclosed); not measurable until a channel exists (BLOCKED).
- **Audit**: consent record id per recipient.

#### `marketing.welcome_series@1` · Welcome message
- **Purpose**: welcome a new customer who opted in. **Benefit**: first-to-second order conversion.
- **Triggers**: `customer.created` + consent recorded.
- **Needs**: consent, customer channel.
- **Class** deterministic · **Authority** approval_required · **Prio** P2 · **Cov** BLOCKED (no active customer
  channel)
- **Config**: `delay (duration, 1h)`, `welcome_discount (percentage, 0)`
- **Approval/escalation**: template approval, then delegated.
- **Outputs**: welcome message.
- **Dedupe**: `welcome:<customer_id>` · **Fail**: no consent → skipped.
- **Notify**: marketing / passive / `tpl.marketing.welcome.sent`
- **Office**: queued → completed.
- **Outcome**: second orders. **Success criteria**: second-order rate.
- **Metric (source)**: not measurable until a channel exists (BLOCKED).
- **Audit**: consent id.

#### `marketing.winback@1` · Win-back
- **Purpose**: reach consenting customers who have not ordered for N days. **Benefit**: reactivation.
- **Triggers**: deadline `last_order + inactive_for`, created by each `order.placed` (reset on each order).
- **Needs**: consent, channel, segments.
- **Class** hybrid (rule selection; optional AI copy variant; fallback template) · **Authority** approval_required
  · **Prio** P3 · **Cov** BLOCKED (no active customer channel)
- **Config**: `inactive_for (duration, 90d)`, `offer (percentage, 10)`
- **Approval/escalation**: batch approval.
- **Outputs**: messages.
- **Dedupe**: `winback:<customer_id>:<last_order_id>` · **Fail**: fallback template.
- **Notify**: marketing / passive / `tpl.marketing.winback.sent`
- **Office**: queued → waiting_approval → completed.
- **Outcome**: reactivated customers. **Success criteria**: win-back orders within window.
- **Metric (source)**: not measurable until a channel exists (BLOCKED).
- **Audit**: segment rule, AI run id if any.

#### `marketing.customer_segments@1` · Customer segmentation (RFM)
- **Purpose**: segment customers by recency, frequency and monetary value (statistics). **Benefit**: targeted
  campaigns; no AI needed.
- **Triggers**: `order.placed` (debounced daily per business).
- **Needs**: `customers.list`, orders (non-cancelled, non-test).
- **Class** deterministic · **Authority** observe · **Prio** P1 · **Cov** NEW (segment storage)
- **Config**: `recency_window (duration, 365d)`
- **Approval/escalation**: none; segments are business-private data.
- **Outputs**: segment per customer (business-private), segment counts.
- **Dedupe**: `segments:<local_date>` · **Fail**: none.
- **Notify**: none (visible in the workspace).
- **Office**: started → completed.
- **Outcome**: targeted campaigns. **Success criteria**: segments current.
- **Metric (source)**: segment counts and freshness (run log); business effect: not measurable by itself.
- **Audit**: thresholds per segment.

#### `marketing.promotion_report@1` · Promotion results
- **Purpose**: report a promotion's results when it ends. **Benefit**: decisions based on results.
- **Triggers**: `promotion.updated` to inactive or the end date as deadline.
- **Needs**: `promotions.performance` (EXISTS).
- **Class** deterministic · **Authority** observe · **Prio** P1 · **Cov** REUSE
- **Config**: none.
- **Approval/escalation**: none.
- **Outputs**: report (orders, revenue, discount cost).
- **Dedupe**: `promotion_report:<promotion_id>` · **Fail**: none.
- **Notify**: marketing / passive / `tpl.marketing.promotion.report`
- **Office**: started → completed (deliver).
- **Outcome**: decisions based on results. **Success criteria**: report for every ended promotion.
- **Metric (source)**: coverage (promotions, run log); the report itself states orders, revenue and discount cost (promotions.performance).
- **Audit**: promotion id, figures.

#### `marketing.promotion_watch@1` · Promotion ending or unused
- **Purpose**: warn before a promotion ends, and when an active promotion has had no use for N days.
  **Benefit**: no wasted campaign.
- **Triggers**: `promotion.created` / `promotion.updated` → deadlines `end − lead` and `start + idle_for`.
- **Needs**: `promotions.list`, `promotions.performance`.
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** REUSE
- **Config**: `lead (duration, 1d)`, `idle_for (duration, 3d)`
- **Approval/escalation**: none.
- **Outputs**: alert.
- **Dedupe**: `promotion_watch:<promotion_id>:<kind>` · **Fail**: none.
- **Notify**: marketing / active / `tpl.marketing.promotion.watch`
- **Office**: queued → completed.
- **Outcome**: no wasted campaign. **Success criteria**: idle promotions fixed or stopped.
- **Metric (source)**: idle promotions acted on within 2 days (promotion events).
- **Audit**: usage counts.

#### `marketing.product_content_check@1` · Product content quality
- **Purpose**: find products missing images, descriptions, Arabic text or categories. **Benefit**: better
  conversion and search.
- **Triggers**: `product.created`, `product.updated`.
- **Needs**: `catalog.products.get`.
- **Class** deterministic · **Authority** observe · **Prio** P1 · **Cov** REUSE
- **Config**: `require_arabic (boolean, true)`, `min_images (integer, 1)`
- **Approval/escalation**: none.
- **Outputs**: task per product with the missing items.
- **Dedupe**: `content_check:<product_id>:<missing_hash>` · **Fail**: none.
- **Notify**: marketing / passive / `tpl.marketing.content.missing`
- **Office**: queued (task) → completed when fixed.
- **Outcome**: better conversion. **Success criteria**: share of complete product pages rises.
- **Metric (source)**: complete products / published products (catalog); conversion effect: not measurable (no product-page analytics).
- **Audit**: missing fields.

#### `marketing.product_description_draft@1` · Product description drafts
- **Purpose**: draft English and Arabic descriptions from product attributes. **Benefit**: content in minutes.
- **Triggers**: dependency from `marketing.product_content_check@1`; manual.
- **Needs**: native AI; `catalog.products.update` (approval).
- **Class** AI (fallback: structured template from attributes) · **Authority** approval_required · **Prio** P2 ·
  **Cov** REUSE
- **Config**: `tone (enum formal|friendly, formal)`
- **Approval/escalation**: the merchant approves the exact text (diff).
- **Outputs**: draft text.
- **Dedupe**: `description_draft:<product_id>:<version>` · **Fail**: fallback template.
- **Notify**: approvals / active / `tpl.marketing.description.ready`
- **Office**: started → in_progress → waiting_approval → completed; "Sedra AI" marker on the AI step.
- **Outcome**: content in minutes. **Success criteria**: drafts approved with few edits.
- **Metric (source)**: approval rate, edit distance between draft and approved text (approvals, run log), AI cost per approved draft (ledger).
- **Audit**: AI run id, cost, approved text hash.

#### `marketing.website_change_review@1` · Website draft review
- **Purpose**: remind the owner to review a website draft changed by an assistant before publishing. **Benefit**:
  nothing unreviewed goes live.
- **Triggers**: website draft change by an assistant (EXISTS `last_changed_by`); deadline `+ review_within`.
- **Needs**: `website.diff`, `website.publish` (approval).
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** REUSE
- **Config**: `review_within (duration, 1d)`
- **Approval/escalation**: publish stays an approval.
- **Outputs**: reminder with the diff link.
- **Dedupe**: `site_review:<draft_revision>` · **Fail**: none.
- **Notify**: marketing / active / `tpl.marketing.site.review`
- **Office**: queued → completed.
- **Outcome**: nothing unreviewed goes live. **Success criteria**: AI-made drafts reviewed before publishing.
- **Metric (source)**: drafts by assistants published with a diff review / published (website versions).
- **Audit**: revision.

#### `marketing.campaign_brief@1` · Campaign brief
- **Purpose**: a campaign plan for a season (e.g. Ramadan, Eid, National Day) from top products and last year's
  sales. **Benefit**: planned campaigns.
- **Triggers**: relative deadline `season_start − lead` (seasons as configured dates); manual.
- **Needs**: `reports.product_performance`, segments; native AI optional; `memory.plans.save`.
- **Class** hybrid (data pack; optional AI plan; fallback: template plan) · **Authority** prepare · **Prio** P3 ·
  **Cov** REUSE
- **Config**: `lead (duration, 21d)`
- **Approval/escalation**: plan approved by a person (EXISTS plans).
- **Outputs**: draft plan.
- **Dedupe**: `campaign_brief:<season>:<year>` · **Fail**: fallback.
- **Notify**: marketing / passive / `tpl.marketing.campaign.brief`
- **Office**: started → completed.
- **Outcome**: planned campaigns. **Success criteria**: briefs turned into approved plans.
- **Metric (source)**: plans approved / briefs (memory plans).
- **Audit**: data used, AI run id.

#### `marketing.consent_hygiene@1` · Consent hygiene
- **Purpose**: keep marketing audiences consistent with consent: report opt-outs and exclude customers without
  consent. **Benefit**: compliance and trust.
- **Triggers**: consent change (`setMarketingConsent`, NEW activity row).
- **Needs**: `foulad_customer_relationship` consent fields (EXISTS).
- **Class** deterministic · **Authority** delegated (exclusion only) · **Prio** P1 · **Cov** REUSE
- **Config**: none.
- **Approval/escalation**: none.
- **Outputs**: audience exclusions; monthly opt-out count.
- **Dedupe**: `consent:<customer_id>:<consent_updated_at>` · **Fail**: none.
- **Notify**: none.
- **Office**: none (no animation for bookkeeping).
- **Outcome**: compliance and trust. **Success criteria**: zero messages to non-consenting customers.
- **Metric (source)**: messages sent to customers without consent at send time (run log consent checks) = 0.
- **Audit**: consent source and time.

### 3.6 Noor (support): support, enquiries, returns, feedback, delivery issues, experience

#### `support.return_request@1` · Return request check
- **Purpose**: check a customer's return request against the return policy and prepare the decision.
  **Benefit**: quick, consistent answers.
- **Triggers**: `order.return_requested`; `foulad.customer.request` with kind return.
- **Needs**: `orders.get`; return window from the business's policy.
- **Class** deterministic · **Authority** approval_required (accept or decline is communicated to the customer) ·
  **Prio** P0 · **Cov** REUSE
- **Config**: `return_window (duration, 14d)`
- **Approval/escalation**: a person accepts or declines; reminder at 24 hours.
- **Outputs**: approval request with policy check result.
- **Dedupe**: `return_request:<order_id>:<request_id>` · **Fail**: none.
- **Notify**: orders / active / `tpl.support.return.requested`
- **Office**: waiting_approval → completed.
- **Outcome**: quick, consistent answers. **Success criteria**: decision within 24 h.
- **Metric (source)**: median request → decision (approvals).
- **Audit**: window check.

#### `support.return_received@1` · Return received
- **Purpose**: when a return arrives, check items and hand over to the refund review. **Benefit**: no returned item
  waits.
- **Triggers**: `order.return_received`.
- **Needs**: `orders.get`.
- **Class** deterministic · **Authority** prepare · **Prio** P1 · **Cov** REUSE
- **Config**: none.
- **Approval/escalation**: hands off to `finance.refund_review@1`.
- **Outputs**: inspection task; dependency.
- **Dedupe**: `return_received:<return_id>` · **Fail**: none.
- **Notify**: orders / passive / `tpl.support.return.received`
- **Office**: completed; Apple `handover` to finance.
- **Outcome**: returned items processed. **Success criteria**: refund review started within 1 day of receipt.
- **Metric (source)**: order.return_received → refund review run creation (activity).
- **Audit**: return id.

#### `support.delivery_issue@1` · Delivery issue watch
- **Purpose**: open a support task when an order is late or a fulfilment was cancelled. **Benefit**: proactive
  contact before the customer complains.
- **Triggers**: `sales.preparation_deadline@1` overdue; `order.fulfillment_canceled`; shipment without delivery
  after `late_after`.
- **Needs**: `orders.get`.
- **Class** deterministic · **Authority** observe · **Prio** P1 · **Cov** REUSE
- **Config**: `late_after (duration, 3d)`
- **Approval/escalation**: contacting the customer is a person's act until a channel exists.
- **Outputs**: support task with order context.
- **Dedupe**: `delivery_issue:<order_id>:<kind>` · **Fail**: none.
- **Notify**: orders / active / `tpl.support.delivery.issue`
- **Office**: queued (task) → completed.
- **Outcome**: proactive contact. **Success criteria**: issues handled before a complaint.
- **Metric (source)**: tasks completed within 1 day; complaint reduction: not measurable (no inbox).
- **Audit**: trigger event.

#### `support.enquiry_inbox@1` · Enquiry inbox routing
- **Purpose**: route customer enquiries to the right person with order context. **Benefit**: faster answers
  (benchmark: helpdesk ticketing).
- **Triggers**: inbound message events.
- **Needs**: a support inbox or ticketing module and inbound channels.
- **Class** deterministic · **Authority** observe · **Prio** P1 · **Cov** BLOCKED (no support inbox or ticketing)
- **Config**: `business_hours (time_of_day range)`
- **Approval/escalation**: unassigned → owner after SLA.
- **Outputs**: assigned enquiries.
- **Dedupe**: `enquiry:<message_id>` · **Fail**: unroutable → owner.
- **Notify**: support / active / `tpl.support.enquiry.new`
- **Office**: queued → completed.
- **Outcome**: faster answers. **Success criteria**: first response time.
- **Metric (source)**: not measurable yet: no inbox (BLOCKED).
- **Audit**: routing rule.

#### `support.reply_drafts@1` · Reply drafts
- **Purpose**: draft replies to routine enquiries with order facts. **Benefit**: faster, consistent replies
  (benchmark: helpdesk AI agent with hand-off).
- **Triggers**: dependency from `support.enquiry_inbox@1`.
- **Needs**: inbox; native AI.
- **Class** AI (fallback: saved reply templates) · **Authority** approval_required (external communication) ·
  **Prio** P2 · **Cov** BLOCKED (no support inbox)
- **Config**: `tone (enum formal|friendly, formal)`
- **Approval/escalation**: a person sends the reply.
- **Outputs**: draft.
- **Dedupe**: `reply_draft:<message_id>` · **Fail**: template.
- **Notify**: support / passive / `tpl.support.reply.draft`
- **Office**: in_progress → waiting_approval → completed; AI marker.
- **Outcome**: consistent replies. **Success criteria**: drafts sent with few edits.
- **Metric (source)**: not measurable yet: no inbox (BLOCKED).
- **Audit**: AI run id.

#### `support.response_sla@1` · Response time watch
- **Purpose**: warn when an enquiry has no answer within the target time. **Benefit**: service level kept.
- **Triggers**: enquiry received → deadline `+ target`.
- **Needs**: inbox.
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** BLOCKED (no support inbox)
- **Config**: `target (duration, 4h)`
- **Approval/escalation**: owner after 2x.
- **Outputs**: alert.
- **Dedupe**: `sla:<conversation_id>` · **Fail**: none.
- **Notify**: support / active / `tpl.support.sla`
- **Office**: queued → completed.
- **Outcome**: service level kept. **Success criteria**: share answered within target.
- **Metric (source)**: not measurable yet: no inbox (BLOCKED).
- **Audit**: timestamps.

#### `support.post_delivery_feedback@1` · Post-delivery feedback request
- **Purpose**: ask consenting customers for feedback after delivery. **Benefit**: service quality signal.
- **Triggers**: `delivery.created` → deadline `+ wait`.
- **Needs**: customer channel; a feedback or review store.
- **Class** deterministic · **Authority** approval_required · **Prio** P3 · **Cov** BLOCKED (no channel; no
  feedback store)
- **Config**: `wait (duration, 2d)`
- **Approval/escalation**: template approval, then delegated.
- **Outputs**: request message.
- **Dedupe**: `feedback:<order_id>` · **Fail**: skipped without consent.
- **Notify**: support / passive / `tpl.support.feedback.sent`
- **Office**: queued → completed.
- **Outcome**: service quality signal. **Success criteria**: response rate.
- **Metric (source)**: not measurable yet: no channel or feedback store (BLOCKED).
- **Audit**: consent id.

#### `support.negative_feedback_alert@1` · Negative feedback alert
- **Purpose**: alert on a low rating or negative review (benchmark: Shopify alert on negative reviews).
  **Benefit**: fast recovery.
- **Triggers**: feedback or review submitted with rating <= `threshold`.
- **Needs**: feedback or review store.
- **Class** hybrid (rule on rating; optional AI summary of the text) · **Authority** observe · **Prio** P3 · **Cov**
  BLOCKED (no feedback store)
- **Config**: `threshold (integer, 2, 1-5)`
- **Approval/escalation**: none.
- **Outputs**: alert and task.
- **Dedupe**: `negative_feedback:<feedback_id>` · **Fail**: rule only.
- **Notify**: support / active / `tpl.support.feedback.negative`
- **Office**: queued → completed.
- **Outcome**: fast recovery. **Success criteria**: negative feedback answered within 1 day.
- **Metric (source)**: not measurable yet: no feedback store (BLOCKED).
- **Audit**: rating.

#### `support.repeat_issue_customer@1` · Repeat issues
- **Purpose**: note customers with repeated returns, claims or cancellations. **Benefit**: careful handling and
  abuse detection.
- **Triggers**: `order.return_requested`, `order.claim_created`, `order.canceled`; condition: >= `count` in 90 days.
- **Needs**: `customers.notes.update`.
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** REUSE
- **Config**: `count (integer, 3)`
- **Approval/escalation**: none.
- **Outputs**: private note; alert.
- **Dedupe**: `repeat_issue:<customer_id>:<quarter>` · **Fail**: none.
- **Notify**: support / passive / `tpl.support.repeat_issue`
- **Office**: completed.
- **Outcome**: careful handling. **Success criteria**: repeat-issue customers flagged before the next order.
- **Metric (source)**: flags raised / customers meeting the rule (orders, run log).
- **Audit**: counted order ids.

#### `support.data_request@1` · Customer data request
- **Purpose**: prepare a customer's data export or erasure request for this business. **Benefit**: privacy
  obligations met on time.
- **Triggers**: customer data request (account centre; NEW activity row).
- **Needs**: customer relationship (EXISTS `status` erased), export.
- **Class** deterministic · **Authority** approval_required (customer data) · **Prio** P1 · **Cov** REUSE
- **Config**: `respond_within (duration, 30d)`
- **Approval/escalation**: owner approves; reminders before the deadline.
- **Outputs**: approval with what will be exported or erased.
- **Dedupe**: `data_request:<request_id>` · **Fail**: none.
- **Notify**: approvals / active / `tpl.support.data_request`
- **Office**: waiting_approval → completed.
- **Outcome**: privacy obligations met. **Success criteria**: every request answered within the deadline.
- **Metric (source)**: requests decided before deadline / requests (approvals).
- **Audit**: request, decision.

#### `support.claim_exchange_followup@1` · Claim and exchange follow-up
- **Purpose**: make sure claims and exchanges are resolved by a deadline. **Benefit**: no open claims.
- **Triggers**: `order.claim_created`, `order.exchange_created` → deadline `+ resolve_within`; stopped by fulfilment
  of the replacement or refund.
- **Needs**: `orders.get`.
- **Class** deterministic · **Authority** observe · **Prio** P2 · **Cov** REUSE
- **Config**: `resolve_within (duration, 5d)`
- **Approval/escalation**: owner after the deadline.
- **Outputs**: reminder.
- **Dedupe**: `claim_followup:<claim_or_exchange_id>` · **Fail**: none.
- **Notify**: orders / active / `tpl.support.claim.followup`
- **Office**: queued → completed.
- **Outcome**: no open claims. **Success criteria**: claims resolved within the deadline.
- **Metric (source)**: claim/exchange → resolution time (order events).
- **Audit**: event ids.

## 4. Dependency and gap analysis

Checked against the code on `feat/living-office-core` (2026-11-30).

What exists today:
- **Payments.** BENEFIT, Credimax and Tap gateway adapters, a sandbox gateway, offline payment methods with
  records, confirmation and reversal, refunds through `orders.refund` and `payments.refund_record`, reconciliation
  and finance reports. Live payments are disabled (`SEDRA_LIVE_PAYMENTS_ENABLED` unset), and there is no Stripe
  adapter.
- **Delivery.** Delivery options, delivery address snapshots and shared location links; shipments and deliveries
  through Medusa fulfilments (`shipment.created`, `delivery.created`).
- **Inventory.** Medusa inventory levels, reservations and their events, `inventory.levels.*`, `reports.inventory`.
- **Consent.** Per-business marketing consent with source and time (`foulad_customer_relationship`), set by
  customers (`POST /sedra/customer/account/preferences`).
- **Notifications.** Push (APNs) and the in-app inbox to the business's team.
- **Customer requests.** Cancel and return requests from customer accounts (`foulad.customer.request`).

| Missing capability | Skills it blocks | What would unblock it | Owner decision? |
| --- | --- | --- | --- |
| Support inbox and ticketing (inbound messages, conversations, assignment) | `support.enquiry_inbox`, `support.reply_drafts`, `support.response_sla` | A Sedra support inbox module (or an approved helpdesk integration) with inbound channels | Yes: build vs integrate, and any paid service (`sedra-cost-control`) |
| Customer messaging channel (consent exists; the sending channel does not) | `sales.pickup_ready`, `marketing.abandoned_checkout`, `marketing.welcome_series`, `marketing.winback`, `inventory.back_in_stock_waitlist`, `support.post_delivery_feedback` | An active email sender (the Resend adapter exists but is inactive: no key; PRs #40, #46), and/or SMS or WhatsApp providers; transactional vs marketing separation and opt-out handling | Yes: provider approval and cost; SMS stays off until approved |
| Courier integration and tracking | `sales.courier_tracking` | Courier accounts (local Bahrain couriers), tracking numbers on fulfilments, signed webhooks | Yes: which couriers, contracts |
| Live payments, failure events and payouts | `finance.payment_failure_alert`, `finance.settlement_monitor` | Live gateway activation (owner-gated), gateway failure webhooks into an event, settlement or payout reports | Yes: live payments are an owner decision |
| Purchasing and suppliers | `inventory.purchase_order_draft` | Supplier, purchase-order and lead-time data (module) | Yes: scope (simple PO list vs ERP integration) |
| Back-in-stock waitlist | `inventory.back_in_stock_waitlist` (also needs a channel) | Waitlist records from the storefront ("notify me") | No for data (product); yes for the channel |
| Feedback and review store | `support.post_delivery_feedback`, `support.negative_feedback_alert` | Feedback or review records (storefront and app) | Yes: whether Sedra hosts public reviews |
| Cost of goods per variant | `finance.product_profitability` | A cost field per variant with history | No (product decision); owner confirms scope |

Prerequisite capabilities in priority order (by how many P1/P2 skills each unblocks and the merchant value):
1. Customer messaging channel (6 skills).
2. Support inbox (3).
3. Live payments with failure events and payouts (2).
4. Feedback store (2).
5. Courier integration (1).
6. Purchasing and suppliers (1).
7. Cost of goods (1).
8. Waitlist (1, after the channel).

**Do not implement BLOCKED skills.** They stay in the registry as `available: false` with the missing capability
named, until the owner approves and the capability exists.

## 5. Prioritised roll-up

Counts: 70 skills (Khalid 12, Sara 12, Zain 12, Ali 12, Maryam 11, Noor 11); classification: 61 deterministic,
6 hybrid, 3 AI; coverage: 3 EXISTS, 45 REUSE, 7 NEW, 15 BLOCKED; priority: 12 P0, 23 P1, 25 P2, 10 P3.

**Wave 1 starts with the business capabilities contract** (core §19, the first Wave 1 item) and operating hours with workforce office hours (core §19.1), then **the 12 P0 skills.** All are deterministic, need no new integration and send no external communication.
- **EXISTS or REUSE (8):** `manager.daily_briefing`, `manager.workforce_health`, `sales.new_order_check`,
  `sales.booking_reminders`, `sales.cancellation_request`, `finance.offline_payment_confirmation`,
  `finance.daily_reconciliation`, `support.return_request`.
- **NEW (4), Core-internal only:**
  - `manager.approval_expiry_watch` (the approval `viewed` fields, core §7.1);
  - `sales.preparation_deadline` (deadline dispatch);
  - `finance.unpaid_followup` (an activity row for offline payments);
  - `inventory.stockout_alert` (stock-out episodes).

Core prerequisites for wave 1:
- the skill registry and parameter types (core §6.1, §6.1.1);
- runs as assignments (core §6.2);
- the run log (core §6.3);
- merchant configuration (core §6.4);
- the outbox subscriber with transactional emission (core §5);
- the identity table and notification payload with urgency policy, quiet hours and dedupe (core §4, §7, §7.1);
- the skill lifecycle and management contracts (core §13, §14);
- outcome reporting (core §15);
- feed additions requested by Sedra-Apple: plain-language event `title {en, ar}` with `specialist` and
  `specialist_id`, and the optional per-specialist attention breakdown with `records` targets (core §16.1);
- per-specialist filters (core §16).

**Wave 2: P1 minus BLOCKED (20 skills).**
- **Khalid:** `manager.weekly_review`, `manager.approval_backlog`, `manager.objective_pace_watch`,
  `manager.large_order_review`.
- **Sara:** `sales.fulfilment_backlog`, `sales.delivery_confirmation`, `sales.order_exception_watch`.
- **Zain:** `finance.refund_review`, `finance.cod_collection`.
- **Ali:** `inventory.low_stock_watch` (hybrid; AI step only on the allow-listed test business),
  `inventory.reorder_points`, `inventory.replenishment_report`, `inventory.oversell_guard`.
- **Maryam:** `marketing.customer_segments`, `marketing.promotion_report`, `marketing.product_content_check`,
  `marketing.consent_hygiene`.
- **Noor:** `support.return_received`, `support.delivery_issue`, `support.data_request`.

Core prerequisites for wave 2: everything in wave 1, plus inventory-level event handling (core §5.1), dependency
triggers (core §6.1), segment storage (business-private), and the native AI path for hybrid steps (PR #45,
`native-ai-execution.md`).

**Later.** The remaining P2 and P3 skills, and every BLOCKED skill only after its capability exists and is approved
(§4).

**Owner decisions for the roll-up.**
- Approve wave 1 and its defaults: the time thresholds and limits in each skill's Config.
- The attribution windows used in outcomes (core §15; e.g. 7 days for unpaid follow-up).
- The prerequisite capabilities to fund, in the order above.
- Delegation defaults (none) and which wave-2 skills may be delegated.

## 6. On-device candidates (core §18; planning only)

Only the 6 hybrid and 3 AI skills have model steps. Deterministic skills stay deterministic. Financial calculations,
transactions, permission checks and anything authoritative stay in Core in every case. Device results are inputs to
Core's validation (core §18.2), never effects on their own.

| Skill | Device candidates (placement) | Stays in Core |
| --- | --- | --- |
| `manager.strategic_insights@1` (AI) | none at first: summarising a whole review pack needs a large model; candidate for `device_foundation` only after the benchmark gate | KPI figures, recommendations recorded, the deterministic fallback highlights |
| `sales.daily_demand_outlook@1` (hybrid) | short narrative from the computed table (`device_foundation`) | forecast statistics (moving averages), the table |
| `finance.product_profitability@1` (hybrid, BLOCKED) | wording of the commentary only (`device_foundation`) | all margin calculations (financial) |
| `inventory.low_stock_watch@1` (hybrid) | Arabic/English normalisation of product names in the report (`device_framework`); short narrative (`device_foundation`) | thresholds, velocities, reorder quantities |
| `marketing.winback@1` (hybrid, BLOCKED) | copy variant in Arabic/English (`device_foundation`), then human approval | segment selection, consent checks, sending |
| `marketing.campaign_brief@1` (hybrid) | outline wording (`device_foundation`) | sales data pack, plan record |
| `marketing.product_description_draft@1` (AI) | attribute extraction and labelling from product images (`device_framework` image/label checks); Arabic/English normalisation (`device_framework`); draft text (`device_foundation` when approved, else cloud within budget) | approval and publishing; product update |
| `support.negative_feedback_alert@1` (hybrid, BLOCKED) | sentiment or topic classification of feedback text (`device_model` small classifier) | the rating rule that triggers the alert |
| `support.reply_drafts@1` (AI, BLOCKED) | intent classification (`device_model`); draft reply (`device_foundation`) | order facts, sending (a person), audit |
