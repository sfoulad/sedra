# Finance intelligence in Khalid and Sara (accounting figures in recommendations)

Authoritative contract for how the ERP finance reports (sedra-erp#58) reach the owner through the existing workforce notifications. Read with `workforce-prepared-actions.md` (payload, lifecycle, targets), `workforce-sales-intelligence.md` and `workforce-notification-examples.json`. Nothing is added to the app's navigation: all of this arrives as the same notification with `advice[]`, `supporting[]` facts and `prepared[]` actions the app already renders.

## What the app shows

- No new screen, list or chart. Financial complexity stays in Core; the owner sees one sentence (`what`), the reason, the recommendation and a short list of facts.
- Fact `source` tells the app how to present a figure: `"accounting"` is an authoritative figure from the business's accounting books (show it as "from your books"); `"commerce_estimate"` is computed from orders (show it as an estimate); absent means a plain fact. A recommendation can mix both; they are never merged into one number.
- Money in facts is a string with the currency code ("300.000 BHD"). Never parse it; show it as given. Text in `what`, `why` and `recommend` is already rendered in English and Arabic.
- A business without an accounting ledger gets none of the accounting findings and no placeholder. "Not recorded" is shown literally where ERP has no list price for a discount; it is never zero.
- Prepared actions use the most useful existing capability instead of defaulting to a task, and every one is run by the person through `workforce.actions.run {action_id}` (see "Prepared actions by recommendation" below). Text meant for a customer is editable before it is sent (`editable` / `edits`, `workforce-prepared-actions.md`). Price and budget changes always go through the normal approval request. Nothing is sent, charged or changed until the person runs the action, and no customer is ever contacted automatically.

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

## Prepared actions by recommendation

At most two per recommendation. The first is the useful one; a task is added only where it helps (the call to make, the rest of the list).

| Recommendation | Prepared action 1 | Prepared action 2 |
|---|---|---|
| Overdue receivables (`credit_exposure:<customer_id>`) | `collect_balance`: `support.conversations.create` (`kind customer_business`, category `payment`) with an editable payment reminder attached to the customer's oldest overdue invoice order (from the `receivables` report), in English and Arabic. No approval step: it is the person's own message, sent when they run it. `editable`: `subject`, `text` | `collect_balance` task for the call (urgent when over 90 days). When the invoice has no order to attach to, only the task is prepared |
| Instalment due soon (`instalment_due:...`) | `remind_instalment`: same customer message on the instalment's order, editable | task with draft when the instalment has no order |
| Inactive profitable customer (`win_back:<YYYY-MM>`) | `win_back_message`: `support.conversations.create` on the customer's most recent order (subject "We would love to see you again"), editable, naming up to three products they have not bought, picked from what other customers bought with theirs in the last 90 days, then best sellers. The most profitable quiet customer (from the books, else by spend) who has an order is chosen | `win_back_customers` task for the others |
| Low-margin product (`low_margin:<YYYY-MM>`) | `propose_price_correction`: `catalog.prices.bulk_update` (sensitive, `requires_approval: true`): for each low-margin SKU found in the catalog, the catalog price that reaches the target margin from the real unit cost and what the product nets per unit in the books (capped at +40% per review, rounded up to 2 decimals). The preview lists each SKU with its current price, proposed price and expected margin. Nothing changes until the approval is approved | `review_low_margin` task. A SKU that cannot be matched to a catalog variant is left out; with none matched only the task is prepared. A price is never guessed |
| Budget approaching exhaustion (`ledger:budget:<budget>:<YYYY>`) | `raise_budget`: `finance.budgets.set` (human approval) proposing a yearly amount that covers the spending expected by year end, only when the budget name plainly says its category (rent, utilities, salaries, marketing, supplies, bank fees) and the projection exceeds the budget | `review_budget` task. The facts show the real variance: yearly budget, spent so far, remaining, expected by year end at this pace, expected overspend and the monthly allowance left; the recommendation says how much to hold spending to per month |
| Loss, commitments above cash, old balances | task (`review_expenses`, `plan_cash`, `chase_old_balances`) | none |

Not prepared, deliberately: sending a message on its own, payment recording, credit holds, any discount or promotion change, and any change in a business without a matching order, catalog variant or expense category.

## Discount accuracy

Core sends the net list price on an invoice line only where a promotion or discount applied. A line without it carries no discount information; ERP then reports 0 discount for that line, which Core never reads as "no discount applied".

## Errors and states

Reports that cannot be read (no ledger, not eligible, ERP unavailable) produce no finding and a run `decision` of `available: false` per report; nothing is shown to the owner. All prepared actions follow the shared lifecycle states and errors.
