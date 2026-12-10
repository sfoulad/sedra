# Sara: sales intelligence skills (Round 2)

Authoritative contract for the fourteen skills of the sales specialist (Sara). Read it together with `workforce-prepared-actions.md` (payload, prepared actions, lifecycle, targets) and `workforce-notification-examples.json` (real example payloads in English and Arabic). Nothing here requires reading Core's implementation. No endpoint, schema or notification field is added beyond what the shared contract already defines; the only additive change is `supporting[].source` on facts (below).

## Principles

- Sara never contacts a customer. A "message draft" is text inside a task the merchant adds to their own list (`memory.assignments.save`); the merchant edits and sends it. No customer channel is used and none is approved yet.
- Sara decides nothing. Customer messages are prepared as editable helpdesk conversations, never sent on their own (see `workforce-finance-intelligence.md`, Prepared actions by recommendation). Marking delivered, accepting or declining a cancellation, marking an order ready and noting a customer are prepared actions the authorised person runs from the app. Approval and role rules are those of the underlying capability, enforced when the person runs it.
- Deterministic. No skill calls a model; `ai_assist` does not exist for Sara skills. No AI credit is spent.
- A delivery delay alone is never delivery. Delivery is marked only by a merchant's explicit action.
- Authoritative figures come from the business's accounting ledger and are labelled `source: "accounting"`; figures computed from orders are `source: "commerce_estimate"`. A business without an active ledger gets the commerce checks only; ledger skills stay silent. Unavailable data is never shown as zero.
- All skills are `safe`, default on (Beta label), notify managers and owners, resolve when the condition clears, and open one episode per subject.

`supporting[].source` (additive, optional): `"accounting"` or `"commerce_estimate"`. Absent means a plain fact (a count, a name, a date).

## Skills

| Skill key | Runs | Subject key (one episode each) | Notification | Prepared actions (approval) | Targets |
|---|---|---|---|---|---|
| `sales.new_order_check` | order.placed, order.canceled, every 30 min | `order_check:<order_id>` | warning: delivery order without city or phone, or items sold beyond stock | `resolve_order_issue`: task with draft (no) | `orders.detail` |
| `sales.delivery_confirmation` | every 180 min | `delivery_unconfirmed:<fulfillment_id>` | info: shipped N days ago (default 5), no confirmed delivery | `check_delivery` task (no); `confirm_delivered`: `orders.delivery.mark_delivered {order_id, fulfillment_id}` (no approval; operator; preview says to run it only if the goods reached the customer) | `orders.detail` |
| `sales.order_exception_watch` | order.canceled, order.fulfillment_created, foulad.customer.request, every 60 min | `order_exception:<order_id>`, `order_return:<request_id>` | warning: order needing action, or open customer return request (owners after 48 h) | `resolve_order_issue` task with draft and resolution steps (no) | `orders.detail` |
| `sales.cancellation_request` | foulad.customer.request, every 60 min | `cancel_request:<request_id>` | warning: open cancellation request (owners after `remind_after_hours`, default 24) | `accept_cancellation` and `decline_cancellation`: `orders.customer_requests.decide {order_id, request_id, decision, reason}`; manager-level; an assistant only creates an approval; accepting is refused while a captured payment is unrefunded. Preview states the consequences and the draft answer | `orders.detail` |
| `sales.pickup_ready` | foulad.order.preparation_changed, order.fulfillment_created, every 60 min | `pickup_prepare:<order_id>`, `pickup_collect:<order_id>` | info: pickup order preparing over `mark_ready_after_hours` (4), or ready and uncollected over `uncollected_after_days` (3) | `mark_ready`: `orders.ready {order_id}` (operator); collection follow-up task with draft (no). No customer message is sent | `orders.detail` |
| `sales.booking_no_show` | foulad.booking.status_changed, every 360 min | `no_show:<customer_id>` | info: repeat no-shows (default 2 in 90 days) | `note_no_shows`: `customers.notes.update` appending to the existing note (operator); recommendation `operations` | `customers.detail`, `bookings.detail` |
| `sales.booking_reminders` | foulad.booking.status_changed, every 120 min | `booking_attention:<booking_id>` | warning: appointment within `look_ahead_hours` (24) with no staff or still pending confirmation. Staff reminders stay with the existing `sedra-booking-reminders` job | `confirm_booking` or `assign_staff` task (no) | `bookings.detail` |
| `sales.vendor_fulfilment_sla` | every 120 min | `vendor_sla:<vendor_id>` | warning: vendor orders open over `vendor_sla_hours` (48); marketplaces only, silent otherwise | `contact_vendor` task (no); recommendation after 3 late orders | `marketplace.vendor_orders` |
| `sales.daily_demand_outlook` | daily at `time_of_day` (18:00) | none (scheduled notice) | info: tomorrow's expected orders and revenue (same weekday average of the last four weeks) and booked appointments; silent without 3 same-weekday days | `prepare_busy_day` task (no), only when expected orders exceed the typical day by `busy_above_pct` (30) | `orders.list` |
| `sales.quotation_followup` | every 360 min | `quotation:<quotation_id>` | warning or info: sent quotation expiring within `expiring_within_days` (3) or silent over `quiet_after_days` (5). Ledger only | `follow_up_quotation` task with draft (no) | `quotations.detail` |
| `sales.sales_trend` | every 720 min | `sales_trend:<up or down>:<ISO week>` | info or warning: last 7 days against the 7 before moved by `change_pct` (20) with at least `min_orders` (5) earlier | recommendation (down only) | `reports.sales` |
| `sales.customer_opportunities` | every 1440 min | `win_back:<month>`, `cross_sell:<month>` | info: good customers quiet over `inactive_days` (60), or the product pair bought together most often in 90 days | `win_back_customers` and `cross_sell` tasks with draft (no); cross-sell recommendation `marketing` | `customers.list`, `products.list` |
| `sales.receivables_followup` | every 360 min | `instalment_due:<invoice>:<date>`, `credit_exposure:<customer>` | info or warning: instalment due within `due_within_days` (3); customer with an open balance over `exposure_amount` (500) of which part is overdue. Ledger only; labelled `accounting` | `remind_instalment` and `collect_balance` tasks with draft (no) | `finance.invoices` |
| `sales.discount_impact` | every 1440 min | `discount_impact:<month>` | info: discounts over `discount_share_pct` (15) of sales in 30 days and the code carrying most; margin per product is stated as needing accounting cost data | recommendation `marketing` | `promotions.list` |

Existing `sales.preparation_watch` is unchanged. Sales objectives and targets are covered by Khalid's `manager.objective_pace_watch` (routes to Sara; no duplicate). Khalid's `manager.financial_health_watch` keeps the aggregate overdue-instalment risk; Sara handles the customer conversation per instalment, invoice and customer. Zain's `finance.unpaid_followup` keeps unpaid commerce orders; Sara does not duplicate it.

## Prepared action behaviour

All use the shared lifecycle (`workforce.actions.get` / `workforce.actions.run {action_id}`), states, errors, idempotency and approval rules of `workforce-prepared-actions.md` sections 2 to 4, with these per-action notes:

| Action id | Capability | Runs as | Notes |
|---|---|---|---|
| `confirm_delivered` | `orders.delivery.mark_delivered` | the person | Irreversible record of delivery. Only the merchant knows. Duplicate run returns `already_executed` |
| `accept_cancellation` / `decline_cancellation` | `orders.customer_requests.decide` | the person (manager) | An operator gets a refusal with `details.reason`; the action shows `failed` with retry. Accepting runs the cancel workflow and is refused while a captured payment is unrefunded (the preview warns) |
| `mark_ready` | `orders.ready` | the person | Allowed only from preparing; a stale action fails with the capability's reason |
| `note_no_shows` | `customers.notes.update` | the person | Replaces the note with the existing text plus one line; where that exceeds 2000 characters the action is a task instead |
| any `*_task` / follow-up | `memory.assignments.save` | the person | Creates a task; the draft text is inside `detail` in English and Arabic |

## Navigation targets added

`orders.detail` (order id), `bookings.detail` (booking id), `customers.list`, `customers.detail` (customer id), `quotations.detail` (quotation id; ledger only), `finance.invoices`, `marketplace.vendor_orders` (vendor id optional), `products.list`, `promotions.list`. Where the app has no direct screen, open the nearest existing one (Orders list, booking calendar, Customers list); the `note` column of the vocabulary in `workforce-prepared-actions.md` section 5 says which.

## Commerce and ERP assessment

| Skill | Commerce capabilities used | ERP capabilities used | Without a ledger | Blocked or deferred |
|---|---|---|---|---|
| new_order_check, order_exception_watch, cancellation_request, pickup_ready, delivery_confirmation | orders.list/get, customer requests, inventory levels | none | unchanged | Courier tracking (no courier integration). Customer messaging for pickup (no approved channel) |
| booking_no_show, booking_reminders | bookings.list, customers.get | none | unchanged | none |
| vendor_fulfilment_sla | marketplace.vendor_orders.list | none | marketplaces only | Vendor SLA per agreement (no per-vendor SLA setting exists; one platform parameter) |
| daily_demand_outlook, sales_trend, discount_impact | reports.sales_summary, bookings.calendar, promotions.performance | none | unchanged | Product margin impact of discounts: needs ERP product profitability (missing contract, requested) |
| customer_opportunities | customers.search, orders.list | none | unchanged | Customer payment behaviour for credit-aware offers: missing ERP contract (requested) |
| quotation_followup | none | finance.quotations.list (authoritative) | silent | none |
| receivables_followup | none | finance.installments.outstanding, finance.erp_report receivables | silent | Aging buckets and customer payment behaviour: missing ERP contracts (requested on issue 39) |

Receivables rows are read as `customer`, `outstanding`, `due_date` from ERP's receivables report. These field names are those of ERP's report code and are pending ERP's confirmation (issue 39); a missing field yields no finding, never a number.

## Errors and idempotency

Skill runs never surface errors to the merchant: a refused or unavailable read produces no finding and a `decision` of `available: false` in the run record. Episodes are keyed by subject so a repeated tick or event does not notify twice; a prepared action is bound to one server record per episode and subject, so running it twice executes once.

## Accounting figures from the ERP finance reports

`sales.receivables_followup`, `sales.discount_impact` and `sales.customer_opportunities` use receivables ageing, customer payment behaviour, product profitability and customer profitability where the business has a ledger. Details, facts and previews: `workforce-finance-intelligence.md`. The receivables report named earlier in this document is replaced by `receivables_ageing`.
