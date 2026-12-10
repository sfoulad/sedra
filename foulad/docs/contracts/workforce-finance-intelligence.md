# Finance intelligence in Khalid and Sara (accounting figures in recommendations)

Authoritative contract for how the ERP finance reports (sedra-erp#58) reach the owner through the existing workforce notifications. Read with `workforce-prepared-actions.md` (payload, lifecycle, targets), `workforce-sales-intelligence.md` and `workforce-notification-examples.json`. Nothing is added to the app's navigation: all of this arrives as the same notification with `advice[]`, `supporting[]` facts and `prepared[]` actions the app already renders.

## What the app shows

- No new screen, list or chart. Financial complexity stays in Core; the owner sees one sentence (`what`), the reason, the recommendation and a short list of facts.
- Fact `source` tells the app how to present a figure: `"accounting"` is an authoritative figure from the business's accounting books (show it as "from your books"); `"commerce_estimate"` is computed from orders (show it as an estimate); absent means a plain fact. A recommendation can mix both; they are never merged into one number.
- Money in facts is a string with the currency code ("300.000 BHD"). Never parse it; show it as given. Text in `what`, `why` and `recommend` is already rendered in English and Arabic.
- A business without an accounting ledger gets none of the accounting findings and no placeholder. "Not recorded" is shown literally where ERP has no list price for a discount; it is never zero.
- Prepared actions in this document are all tasks (`memory.assignments.save`, no approval, runs as the person through `workforce.actions.run {action_id}`); previews say what the task contains. No financial write, no money movement and no customer message is prepared.

New navigation target: `finance.reports` (id optional, a report name such as `profit_and_loss`, `cash_flow`, `budget_vs_actual`, `product_profitability`). If the app has no direct link to one report it opens Finance > Reports.

## Khalid: `manager.ledger_financial_insights` (new, default on, Beta, owners)

Every 6 hours, deterministic, silent without a ledger. Subjects (one episode each, resolved when the condition clears):

| Subject key | Report | Condition (parameter) | Facts (all `accounting`) | Prepared action |
|---|---|---|---|---|
| `ledger:loss:<YYYY-MM>` | profit_and_loss this month | net result below zero, income at least `min_income` (100), from day 5 | income, expenses, net result | `review_expenses` task |
| `ledger:commitments_exceed_cash:<YYYY-MM>` | commitments (today) and cash_flow (this month) | total commitments above closing cash | unpaid bills, open purchase orders, total commitments, cash and bank | `plan_cash` task |
| `ledger:overdue_receivables:<YYYY-MM>` | receivables_ageing (today) | 61 days and older at least `overdue_share` (30%) of customer balances | owed by customers, 61 to 90 days, over 90 days | `chase_old_balances` task (target `finance.invoices`) |
| `ledger:budget:<budget>:<YYYY>` | budget_vs_actual (this year) | used at least `budget_used` (90%) of the yearly budget | yearly budget, spent, remaining | `review_budget` task |

Severity warning (info for a budget between the threshold and 100%). Each finding also records a recommendation of category `operations` for the owner to accept or decline. Cash flow alone, balance sheet and trial balance are not shown to the owner by this skill.

`manager.financial_health_watch` is unchanged (overdue instalments, sync status, refunds).

## Sara: accounting figures added to existing skills

| Skill | Added | Behaviour |
|---|---|---|
| `sales.receivables_followup` | `receivables_ageing` and `customer_payment_behaviour` | Per customer: open invoices, overdue, owed after payments and credit (the credit exposure), over 90 days, average days to pay. When the customer usually pays late the reason says so ("usually pays about N days late"). Prepared `collect_balance` task with an English and Arabic draft; urgent when anything is over 90 days. Subject `credit_exposure:<customer_id>` |
| `sales.discount_impact` | `product_profitability` (last 30 days) | New subject `low_margin:<YYYY-MM>`: up to three products with a gross margin below `low_margin_pct` (20%), with prepared `review_low_margin` task. The existing discount finding adds a fact "Discount recorded in your books": the amount ERP recorded, or "Not recorded" when no list price was sent. Zero is never shown |
| `sales.customer_opportunities` | `customer_profitability` (this year) | Quiet customers are ranked by gross profit from the books, and the notification adds a fact for the profit from the top ones. Without a ledger the ranking is by spend (commerce) as before |

## Discount accuracy

Core sends the net list price on an invoice line only where a promotion or discount applied. A line without it carries no discount information; ERP then reports 0 discount for that line, which Core never reads as "no discount applied".

## Errors and states

Reports that cannot be read (no ledger, not eligible, ERP unavailable) produce no finding and a run `decision` of `available: false` per report; nothing is shown to the owner. All prepared actions follow the shared lifecycle states and errors.
