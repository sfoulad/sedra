# Maryam (Customer Support): proactive support intelligence

Status: implemented in Core (branch `feat/maryam-intelligence`), additive. Ten skills for specialist `support` (Maryam). They use the shared notification and prepared-action contract (`workforce-prepared-actions.md`), so Apple adds no new endpoints: only the new skill keys, two navigation targets (section 2), the editable fields (section 3) and the labels below.

Sources: `lib/foulad/workforce/skills/support-*.ts`, `support-kit.ts`, `support-metrics.ts`, `actions.ts` (editable fields), `targets.ts`. Examples (real output on synthetic data): `maryam-notification-examples.json`. Tests: `maryam-skills.unit.spec.ts`, `maryam-examples.unit.spec.ts`. Helpdesk contract: `helpdesk.md`.

## 0. Principles

- Lifecycle of every skill: Detect (read the helpdesk, orders and customer requests) -> Analyse (deterministic rules; thresholds are skill parameters) -> Recommend (`advice.recommend`) -> Prepare (`advice.prepared[]`, at most 2) -> Preview (`prepared[].preview`) -> Approve (a person edits the text and runs the action in the app) -> Execute (`workforce.actions.run`, as that person, through the normal capability pipeline) -> Follow up (the episode resolves when the condition clears; action states `executed`, `failed`, `declined`, `expired`).
- Maryam never sends, decides or pays. A skill declares only read capabilities (`support.conversations.list`, `support.conversations.get`, `orders.get`, `orders.customer_requests.list`). A reply to a customer, a status change, an escalation, a return decision and a refund exist only as prepared actions the person runs as themselves; permissions (`support.reply`, `support.manage`, manager role for decisions, approval for refunds) are unchanged. Nothing is ever sent automatically. A draft Maryam's triage already wrote keeps its own path (`support.drafts.send`, in the conversation); the skills never create or send drafts.
- Reply texts are deterministic templates, in both languages in one message (the person keeps the language the customer reads). They contain only the business name and an order number, never anything the customer wrote. `support.messages.send` `text` is editable (1 to 4000 characters); `conversation_id`, `visibility` and every id stay fixed.
- Privacy: a notice, the stored episode data and the examples carry counts, ages, categories, tags, order numbers, product names and Core ids. Never a customer name, contact detail, conversation subject, message preview, return-request reason or internal escalation reason (all customer- or staff-authored text).
- Silent without data: when `support.conversations.list` (or `orders.customer_requests.list` for the backlog) cannot be read, the skill reports nothing. A measure that cannot be known (a long thread whose first reply is not in the page read, fewer conversations than `min_conversations`) is not judged and never shown as zero.
- Division of work: Sara announces new return and cancellation requests (`sales.order_exception_watch`, `sales.cancellation_request`) and sends nothing; Maryam picks up return requests aged `aged_after_days` (default 3, Sara's owner reminder is at 48 hours) and prepares the decision and refund, and never touches cancellations. Zain keeps ledger and credit risk; Khalid keeps management-level counts and approvals; Ali keeps stock and purchasing; Noor keeps marketing and content. Subject keys of Maryam are prefixed `support.`.
- Not duplicated with the helpdesk's own notifications (`conversation.new`, `conversation.message`, `conversation.handoff`, `conversation.escalated`): those tell people a message arrived; Maryam tells them what has been waiting too long and prepares the next step.

## 1. Additive change to the helpdesk contract

`GET .../helpdesk/conversations` and `.../conversations/{id}` (business and Sedra views only, never the customer view) gain three nullable ISO timestamps: `last_customer_message_at`, `last_business_reply_at` (a public message of the business, person or Maryam; a draft is not a reply) and `status_changed_at`. They are the response clocks the skills need; `due_at` and `breached` stay reserved and null.

## 2. Navigation targets (additive)

`support.conversations` (the helpdesk inbox, "Customer Messages", no id) and `support.conversation` (`id` = conversation id; if the app has no direct link, open the list). Orders, customers and products use the existing `orders.detail`, `customers.detail`, `products.list`.

## 3. Prepared actions and editable fields

| Capability | Prepared by | Editable | Notes |
|---|---|---|---|
| `support.messages.send` | unanswered, unresolved, escalation candidates, escalation follow-up, resolution ready | `text` | public message as the person; the preview shows the text |
| `support.conversations.update` | take (`assignee: "me"`), resolve (`status: "resolved"`) | `reason` (3-300) | resolve needs `support.manage`; the customer is not messaged and a new message reopens it |
| `support.conversations.escalate` | escalation candidates | `reason` (3-300) | needs `support.manage`; the customer sees that Sedra support joined, not the reason |
| `orders.customer_requests.decide` | return backlog | `reason` (3-500) | accept, decline or resolve; manager; moves no money and sends nothing |
| `orders.refund` | return backlog (accepted return only) | `note` (3-500) | `requires_approval: true`; the amount is what was paid and not yet refunded in the currency's decimals and cannot be edited; the preview says to decline and refund from the order for a partial return, and lists the order's line items (name, quantity, value from `orders.get`) so a manager can see what is being refunded |
| `memory.assignments.save` | all | `title`, `detail` | a task for the team |

## 4. The ten skills

All: specialist `support`, classification `safe`, default `on` (Beta), notify managers and owners, deterministic (no AI), no events (schedules only). Params are rendered by Core. "Task" means prepared `memory.assignments.save`.

| Skill | Schedule | Episode subject | Severity | Prepared |
|---|---|---|---|---|
| `support.unanswered_conversations` | 30 min | `support.unanswered:<conversation id>` | warning / critical (>= `urgent_after_hours` or urgent priority); owners reminded at `owner_after_hours` | reply (holding, or apology when long), take |
| `support.unresolved_ageing` | 6 h | `support.unresolved:<conversation id>` | info (customer silent) / warning (open long) | check-in reply + resolve; or take + task |
| `support.repeat_contact` | daily | `support.repeat_contact:customer:<customer id>`, `support.repeat_contact:order:<order id>` | warning | task (+ take the latest open conversation) |
| `support.complaint_patterns` | daily | `support.pattern:tag:<tag>`, `support.pattern:product:<slug>` | warning / critical (twice the threshold) | task |
| `support.escalation_candidates` | 1 h | `support.escalation_candidate:<conversation id>` | warning / critical (3 signals or urgent) | reply, escalate (editable reason) |
| `support.escalation_followup` | 2 h | `support.escalation_overdue:<conversation id>` | critical (no update to the customer) / warning; owners at twice `overdue_after_hours` | update reply + take; or task + take |
| `support.return_refund_backlog` | 6 h | `support.return_backlog:<request id>`, `support.refund_conversation:<conversation id>` | warning / critical (twice `aged_after_days`); owners reminded | accept + decline; accepted: refund approval + close; refund conversation: task + take |
| `support.resolution_ready` | 6 h | `support.resolution_ready:<conversation id>` | info | confirmation reply + resolve |
| `support.service_quality` | daily | `support.service_quality:<ISO week>` | warning | task |
| `support.weekly_briefing` | daily at `time_of_day`, sends on `weekday` (business time) | none (notification only) | info | none |

### Per-skill Apple requirements

Common: render `advice[]` (what, why, recommend, action, supporting) as the existing intelligence notice; one button per prepared action with `label`, the `preview` as its confirmation text, the `editable` fields as text inputs (pre-filled), its state and `requires_approval` per `workforce-prepared-actions.md`; open `target` on tap. A failed run (for example 403 `missing_permission` for a person without `support.reply`) leaves the action retryable until it expires (7 days) or the condition clears, which closes it.

1. `support.unanswered_conversations`. Purpose: a customer message has no business reply after `respond_within_hours` (4). Facts: waiting time, category, priority, linked order (number, fulfilment, payment), "Suggested reply waiting" when Maryam's own draft exists (open the conversation to send or discard it). Follow-up: resolves when the business replies. Params `respond_within_hours`, `urgent_after_hours` (24), `owner_after_hours` (48). Escalated conversations are not included.
2. `support.unresolved_ageing`. Customer silent `waiting_customer_days` (7) after the business replied, or open `open_days` (5) with the business engaged. Customers waiting for a reply and escalated conversations are not included (items 1 and 6). Resolve action text: the preview says the customer is not messaged.
3. `support.repeat_contact`. A customer with `min_customer_conversations` (3) or an order with `min_order_conversations` (2) conversations started in `window_days` (30). Customer episodes open `customers.detail`, order episodes `orders.detail`. No message is prepared.
4. `support.complaint_patterns`. `min_cases` (3) conversations in `window_days` (14) with the same complaint tag (`complaint`, `damaged_item`, `wrong_item`, `late_delivery`, `payment_issue`, `refund_request`, `return_request`), or one product in `min_cases` complaint conversations (at most 30 linked orders are read). Facts: count, complaint label or product title.
5. `support.escalation_candidates`. At least two signals: high or urgent priority, a complaint-type tag, a Maryam handoff (`complaint`, `refund_or_money`, `customer_asked_for_person`), a wait of `wait_hours` (36), a thread of `long_thread_messages` (12) messages. `episode data.signals` lists them. Escalation needs `support.manage`; the person edits the reason.
6. `support.escalation_followup`. Escalated, not de-escalated, open: no business reply since the escalation for `reply_after_hours` (24) (critical), or open for `overdue_after_hours` (48) (warning).
7. `support.return_refund_backlog`. Open return requests older than `aged_after_days` (3); requested or in review: accept and decline; accepted: the refund approval (only when an amount is left to refund) and closing the request. Also a conversation about a refund or return (tag or category) open more than a day with no request on file for the order: a task and take. Refund approval failure and follow-up states are the standard ones; the episode resolves when the request closes.
8. `support.resolution_ready`. A delivery, order or return conversation the business answered, where the order was delivered `delivered_after_hours` (24) ago and the customer wrote nothing since, or the return request is resolved. At most 20 conversations are checked per run.
9. `support.service_quality`. Over the last 7 days: median first-reply time (`first_response_hours`, 8), median resolution time (`resolution_hours`, 72) and reopen rate (`reopen_pct`, 20), each judged only with `min_conversations` (5) behind it. `episode data.quality`: `{ sample, created, responded, median_first_response_hours, within_target_pct, resolved, median_resolution_hours, reopened, reopen_pct }`. At most 60 conversations are read per run; times are null when unknown.
10. `support.weekly_briefing`. Notification only: `data.briefing` `{ kind: "support_weekly", period_days: 7, quality, open, waiting, escalated, open_returns }`. Not sent when there was no support activity. Params `time_of_day`, `weekday` (default Sunday), `first_response_hours`.

## 5. Definitions

First response: creation to the first public message of the business (person or Maryam). Resolution: creation to the first move to resolved or closed. Reopen: a status change from resolved or closed back to open, among the conversations active in the window; reopen rate is the reopened share of conversations that were resolved in the window or reopened. Conversation history keeps the last 200 entries.

## 6. ERP and other coordination

Nothing from ERP is read. For a future version, dispute and refund status per invoice and credit-note documents (see `workforce-erp-coverage.md`, Maryam row) are not available yet; Maryam does not invent them and shows the order's payment and refund figures from Core instead. The helpdesk has no SLA fields or product links on conversations (`due_at` and `breached` are reserved); response targets are skill parameters, and product patterns are derived from the linked order's lines.

Deviations: the original catalogue for Maryam is not stored in this repository, so the list follows the owner's requirements (monitoring, drafts and resolutions, ageing, repeat contact and complaint patterns, escalations, returns and refunds, service quality, weekly briefing). Sara's `sales.order_exception_watch` also lists open return requests (task only); the overlap is by design (section 0).
