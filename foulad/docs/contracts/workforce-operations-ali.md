# Ali (Operations and inventory): proactive operations manager

Status: implemented in Core (branch `feat/ali-intelligence`), additive. Twelve new skills for specialist `inventory` (Ali), next to the existing `inventory.stock_watch`. They use the shared notification and prepared-action contract (`workforce-prepared-actions.md`), so Apple adds no new endpoints: only new skill keys, the structured payloads in section 3 and the labels in section 1.

Sources: `lib/foulad/workforce/skills/inventory-*.ts`, `ops-kit.ts`, `ops-engines.ts`. Examples (real output on synthetic data): `ali-notification-examples.json`. Tests: `ali-skills.unit.spec.ts`, `ali-engines.unit.spec.ts`, `ali-examples.unit.spec.ts`.

## 0. Principles

- Lifecycle of every skill: Detect (read stock, orders, the ledger) -> Analyse (deterministic rules, thresholds are skill parameters) -> Recommend (`advice.recommend`) -> Prepare (`advice.prepared[]`) -> Preview (`prepared[].preview`, plus the draft purchase list in section 3) -> Approve (the person, in the app) -> Execute (`workforce.actions.run`, as that person) -> Follow up (the episode resolves when the condition clears).
- Ali only reads and prepares. Skills declare reads only (plus `memory.assignments.save` for tasks); Ali never writes stock, orders, prices or finance. The one non-task prepared action is `hide_product` (`catalog.products.update`, status draft, no editable fields), which the person runs as themselves and which is reversible. Approval finding: the capability only asks for approval when an AI assistant or integration publishes a product (`apiClientApproval`); a person setting a product to draft through `workforce.actions.run` needs no second approval beyond running the action.
- Nothing is ordered, sent or moved. No message goes to a supplier or customer: drafts live inside tasks whose title and details the person edits (`memory.assignments.save` fields `title`, `detail`).
- No naming collision. Skill keys use the namespace the existing Ali skill already uses (`inventory.`); episode subject keys are prefixed `ops.` and cannot collide with `stock_watch` (`stock_out:`, `stock_low:`), Sara, Khalid or Zain (`finance.`).
- Silent without data. A report that cannot be read is skipped, never zero. Judgements that would be wrong on partial data (dead stock, stale reservations) are not made when the order or product-sales scan was truncated, or when the business is younger than the period.
- Division of work. Ali owns stock, replenishment, suppliers' deliveries and cost trends, and the backlog as a whole. Sara keeps per-order alerts (preparation deadline, delivery confirmation, order exceptions, oversold items at order placement) and every customer message; Zain keeps supplier bills to pay and expense anomalies (including the inventory purchases category); Khalid keeps management summaries and the sync watch; Noor keeps promotions (dead stock only names her).

## 1. Fact labels

`supporting[].source`: no label = a Core record (stock counts, reservations); `accounting` = a ledger figure (unit cost, open balance, value of stock); `commerce_estimate` = measured from orders (units sold per day, backlog counts); `projection` = computed forward from stated assumptions (days of cover, reorder level, suggested quantity). Show projections visibly different from actual figures and show the `assumptions` list with the draft purchase list. Money is a decimal string with the currency (three decimals for BHD).

Assumptions for every projection: recent average demand continues (no seasonality or promotion), cancelled orders are excluded, test businesses are measured on their sandbox orders, history shorter than 14 days is not judged, and stock already on order is not counted (open orders in the books carry no item quantities).

## 2. Purchase orders: what exists, what does not

Core has NO purchase order capability. The only purchasing writes are `finance.purchases.invoice` (record a supplier bill after goods arrive) and `finance.purchases.pay`; they are not purchase orders and Ali does not prepare them. Zoho Books tools seen in the platform are an assistant connector, not a Core capability. So Ali does not invent one: it prepares a task plus a draft purchase list preview (section 3), and records the missing capability as an ERP ask (section 5). Cost on a line is the ledger's unit cost per SKU (`accounting`), or absent.

## 3. Draft purchase list (`inventory.replenishment_plan`)

Episode `data.purchase_draft`: `{ kind: "draft_purchase_list", status: "draft", po_supported: false, not_a_purchase_order: true, supplier: null, currency, lines[<=25], totals { cost | null, cost_source "accounting" | null, costed_lines, uncosted_lines }, assumptions[{en,ar}], missing[{code,label}] }`.

`lines[]`: `{ variant_id, sku, name, available, sold_per_day, days_of_cover, reorder_point, suggested_qty, unit_cost | null, line_cost | null, cost_source "accounting" | null }`. `missing[].code`: `purchase_order_capability`, `supplier_per_item`, `unit_cost` (no ledger). The app must show a "Draft, not an order" badge, the assumptions, and "Not available" (never 0) for a missing cost.

Prepared action `prepare_purchase_order` (`memory.assignments.save`, no approval): editable `title` (1 to 160) and `detail` (up to 1500), where the detail carries the full list in English and Arabic. `preview` states it is not an order. Quantity, notes and supplier are edited as text in the task today; they become structured editable fields when a purchase order capability exists (section 5).

## 4. The twelve skills

All: specialist `inventory`, classification `safe`, default `on` (Beta), notify managers and owners, deterministic (no AI), targets only known screens (`reports.inventory`, `catalog.products`, `finance.reports`, `orders.list`). Task = prepared `memory.assignments.save`.

| Skill | Schedule | Episode subject | Severity | Prepared |
|---|---|---|---|---|
| `inventory.stockout_risk` | 6 h | `ops.cover:<variant>` | info / warning (cover <= supplier lead time) | reorder task with suggested quantity |
| `inventory.reorder_points` | daily, one per week | `ops.reorder_points:<week>` | info | review task |
| `inventory.replenishment_plan` | daily, one per week | `ops.replenishment:<week>` | warning | task with the draft purchase list |
| `inventory.oversell_guard` | 1 h and stock or order events | `ops.oversold:<variant>:<location>` | warning | resolve task (Sara named as helper) |
| `inventory.stale_reservations` | daily | `ops.stale_reservation:<variant>` | info | check task (no capability can release a reservation) |
| `inventory.dead_stock` | daily, one per month | `ops.dead_stock:<month>` | info | review task (Noor named for promotions) |
| `inventory.overstock_watch` | daily, one per month | `ops.overstock:<month>` | info | review task |
| `inventory.location_balancing` | 6 h | `ops.balance:<variant>` | info | transfer task with quantity |
| `inventory.hide_out_of_stock` | 3 h and stock events | `ops.hide_oos:<product>` | info | `catalog.products.update` {status draft} (person runs; reversible) + task to publish again |
| `inventory.supplier_lateness` | daily | `ops.po_late:<order>` | warning / critical (> 14 days) | task with an editable draft message to the supplier |
| `inventory.supplier_cost_trend` | daily, one per month | `ops.cost_trend:<month>` | warning | review task |
| `inventory.fulfilment_backlog` | daily, one per week | `ops.fulfilment_backlog:<week>` | info / warning | clear-backlog task |

Original catalogue coverage (`inventory.*@1`): `low_stock_watch` and `stockout_alert` (existing `inventory.stock_watch`, plus `stockout_risk` for days of cover), `reorder_points`, `replenishment_report` and `purchase_order_draft` (both in `replenishment_plan`), `oversell_guard`, `stale_reservations`, `dead_stock`, `location_balancing`, `hide_out_of_stock`. Not built: `back_in_stock_waitlist` (no waitlist data, no approved customer channel) and `count_discrepancy` (the audit log does not record which item an adjustment touched).

### Per-skill Apple requirements

Common: render `advice[]` (what, why, recommend, action, supporting) as the existing intelligence notice; render each `prepared[]` with its `label`, `preview`, state and `requires_approval` per `workforce-prepared-actions.md`; open `target` on tap; show `projection` facts distinctly. Parameters come from `workforce.skills.*` (Core renders labels and help).

1. `stockout_risk`. Purpose: tell the team an item will run out within `cover_warn_days` (7) at its pace. Facts: available, sold per day (`commerce_estimate`), days of cover and suggested reorder (`projection`). Params `cover_warn_days`, `lead_time_days` (7), `history_days` (30), `order_cover_days` (30), `service_level_pct` (95). Items already at zero stay with `stock_watch`. Follow-up: resolves when stock is replenished.
2. `reorder_points`. Weekly list (up to 8) in `episode data.reorder_levels[]` `{ variant_id, name, rate, reorder_point, safety_stock, alert_threshold }` of items where the flat alert level (param `alert_threshold`, 5, mirrors the stock watch) would warn too late. Core stores one threshold per skill, so applying per-item levels is manual.
3. `replenishment_plan`. Section 3. Params `lead_time_days`, `order_cover_days`, `service_level_pct`, `order_multiple` (1), `history_days`. Lines are items at or below their reorder level, soonest to run out first. Facts include the number of open purchase orders in the books (`accounting`) when readable.
4. `oversell_guard`. Available below zero at a location (more reserved than stocked). Facts: shortfall, stocked, reserved, open orders holding the item (order numbers only, no customer data).
5. `stale_reservations`. Reserved units above what open orders need (partly fulfilled orders count in full, which can only hide a stale reservation). Param `min_units` (2). Silent when open orders cannot be read in full. The open-order read has no date window (an older order can still hold a reservation), so a reservation is only judged when the read provably covers every open order; reaching the page cap makes the skill silent.
6. `dead_stock`. Dead (no sale in `no_sale_days`, 90) and slow (stock lasts more than `slow_cover_days`, 180); `episode data.items[]` `{ product_id, name, state dead|slow, units, sold_in_period, days_to_sell, value | null, value_source }`. Value only where every SKU of the product has a ledger cost. Param `min_units` (3).
7. `overstock_watch`. Selling items whose stock lasts more than `max_cover_days` (120) at the recent pace; `episode data.items[]` `{ name, units, rate, cover }`. Params `min_units` (20), `history_days`.
8. `location_balancing`. Only items held in two or more locations. Params `short_units` (3), `surplus_units` (15), `min_transfer` (2). Suggested quantity is half the donor's spare stock.
9. `hide_out_of_stock`. Published product with zero available across every variant and location that sold within `sold_within_days` (30). The hide action's `preview` says it only sets the product to draft; the second action is a task to publish it again (no action restores it automatically).
10. `supplier_lateness`. Open purchase orders from the ledger's `commitments` report past `required_by` plus `grace_days` (3) with a balance open. Facts: open balance (`accounting`), required-by date, late orders of that supplier. The task detail holds an editable bilingual draft message; Core sends nothing.
11. `supplier_cost_trend`. Unit cost per SKU = cost of goods sold / units from `product_profitability`, last 30 days against the 90 days before; flags a rise of `increase_pct` (10) with at least `min_units` (5) sold in each period; shows margin now. Price changes are not prepared.
12. `fulfilment_backlog`. `episode data.buckets { over_3d, over_7d, over_14d, shipped_undelivered }`, from order dates. One digest per week when `min_old_orders` (3) open orders are older than 3 days or any shipped order is undelivered after `shipped_after_days` (7). Never per order.

## 5. ERP and Core asks (not invented; coordinator to raise)

1. Purchase order contract: create, read, update and receive a purchase order (supplier, lines of sku/qty/price/date required, notes, status), plus a Core capability on top of it (`finance.purchases.order` style) that is a human-approval write. With it `replenishment_plan` prepares an editable action with editable quantity, price, notes and supplier, a line-item preview with `cost_source`, and an approval; until then it is a task.
2. Item-to-supplier mapping and last purchase price per SKU (`item_cost` / last purchase rate) so a draft can group lines by supplier and show a purchase cost rather than the sold cost of goods.
3. Open purchase order lines (sku, ordered, received quantities) in `commitments.open_purchase_orders`, so stock already on order is counted and lateness is per item.
4. Goods receipt dates per purchase order, for real supplier lead times and on-time rate (today lateness is "open past the required date").
5. Core (not ERP): a structured stock-adjustment history (which variant, who, how much) for `count_discrepancy`, and a capability to release a reservation for `stale_reservations`.

## 6. ERP coordination and deviations

- Built only on reports ERP already serves: `product_profitability` (unit cost, margin) and `commitments` (open purchase orders). `inventory_valuation` is not used (Core supplies availability). Report fields (`sku`, `qty`, `cogs`, `revenue`; `order`, `supplier`, `required_by`, `open_balance`) are those Sara's and Zain's skills already read; a missing field produces no finding.
- Deviation from the brief: no editable purchase-order action exists because no purchase-order capability exists (section 2). Deviation from the catalogue: `back_in_stock_waitlist` and `count_discrepancy` are not built (section 4).
- Velocity is measured per variant from up to 800 recent orders (`orders.list`). When that cap is reached the window is the most recent days only and is stated in the data (`window_days`); under 14 days nothing is judged.
- Skill keys stay in the `inventory.` namespace of the existing Ali skill (the brief's `ops.` is used for subject keys).
