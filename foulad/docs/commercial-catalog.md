# Sedra commercial feature and entitlement catalog

Generated from the code (`entitlement-catalog.ts`, `business-modules.ts`) on 2026-11-29. Every value is configurable per plan version
(`POST /sedra/app/admin/plans`) and per business (`/sedra/app/admin/tenants/{id}/entitlements`) by Platform Admin, without code changes.
**No prices, allowances or limits are proposed here.** Those are owner decisions.

Status: `available` = built and usable. `preview` = built, not production-proven. `planned` = not built, cannot be granted.
Enforcement: `enforced` = the platform refuses use beyond the plan. `recorded` = stored and shown, not yet enforced.

## Entitlement keys

| Key | Kind | Name | Availability | Enforcement | Notes |
| --- | --- | --- | --- | --- | --- |
| `modules.commerce.physical` | module | Physical products (منتجات مادية) | available | enforced | Catalog, variants, inventory, orders, fulfilment, promotions and customers. |
| `modules.marketplace` | module | Marketplace (السوق) | available | enforced | Operate a marketplace that hosts vendors (vendor applications, commission, vendor orders, payout reports). Requires: modules.commerce.physical. |
| `modules.devices.vending` | module | Vending machines (آلات البيع) | preview | enforced | Machines with their own stock and sales channel; vend, dispense confirmation, telemetry. Simulated only; not tested on hardware. Requires: modules.commerce.physical. |
| `modules.reservations` | module | Services and reservations (الخدمات والحجوزات) | available | enforced | Services, staff schedules, resources, availability engine, appointment booking with holds, deposits, cancellation and rescheduling policies. |
| `modules.commerce.digital` | module | Digital products (منتجات رقمية) | planned | planned | Downloadable products and licences. |
| `modules.memberships` | module | Memberships (العضويات) | planned | planned | Membership plans and member benefits. |
| `modules.subscriptions` | module | Customer subscriptions (اشتراكات العملاء) | planned | planned | Recurring customer orders and billing. |
| `modules.events` | module | Events and classes (الفعاليات والدورات) | planned | planned | Scheduled events, classes and group capacity. |
| `modules.food` | module | Food and beverages (الأطعمة والمشروبات) | planned | planned | Menus, modifiers, kitchen orders and table service. |
| `modules.retail.pos` | module | Physical retail and POS (البيع بالتجزئة ونقاط البيع) | planned | planned | In-store point of sale. Requires: modules.commerce.physical. |
| `features.website_publishing` | feature | Website publishing (نشر الموقع) | available | enforced | Publish the business website to customers. |
| `features.custom_domains` | feature | Custom website domains (نطاقات مخصصة للموقع) | available | enforced | Connect the business's own domain (for example shop.example.com) to its Sedra website. Requires: features.website_publishing. |
| `features.marketplace_participation` | feature | Sell on marketplaces (البيع في الأسواق) | available | enforced | Apply to Sedra Marketplace or another marketplace and list selected products and services. |
| `features.ai_integrations` | feature | External AI and MCP (الذكاء الاصطناعي الخارجي وMCP) | available | enforced | Every API-client call (MCP, Agent API) and every new AI connection or business credential needs it; refused with `not_in_plan`, nothing deleted. Unset in a plan = included. |
| `features.remove_branding` | feature | Remove Sedra branding (إزالة علامة سيدرا) | available | recorded | Hide the Sedra mark on the website and documents. Requires: features.website_publishing. |
| `features.erp_accounting` | feature | ERP accounting (المحاسبة) | available | enforced | Needed for a new accounting ledger; an existing ledger keeps receiving every financial record. Unset = included. |
| `features.expenses` | feature | Expenses (المصروفات) | available | enforced | Recording, correcting, deleting expenses; reads stay available. Unset = included. |
| `features.invoices_full`, `banking`, `quotations`, `purchasing` | feature | Full invoices, banking, quotations, purchasing | available (beta) | enforced | Built on the ERP ledger (finance.invoices.*, bank clearance and the bank_reconciliation report, finance.quotations.*, finance.purchases.*). Unset in a plan means included; a plan that sets the key to false refuses it with `not_in_plan`. Labelled Beta (`beta: true`) until proven in production. Require: features.erp_accounting. |
| `features.installments`, `fixed_assets`, `budgets`, `cost_centers`, `multi_currency_accounting` | feature | ERP capabilities | planned | planned | Configurable on plans now; enforced when each capability ships (no Core capability exists yet). Require: features.erp_accounting. |
| `features.vat_reports` | feature | VAT reports (تقارير ضريبة القيمة المضافة) | available (beta) | enforced | VAT position of a period shaped like the NBR return, from the accounting ledger (finance.erp_report `vat`). Unset in a plan means included; false refuses with `not_in_plan`. Labelled Beta. Requires: features.erp_accounting. |
| `features.advanced_reporting` | feature | Advanced reports (تقارير متقدمة) | available | recorded | Extended sales, channel and finance reports. |
| `limits.staff` | limit | Team members (أعضاء الفريق) | available | enforced | People who can sign in to manage the business (members plus pending invitations; marketplace vendor seats excluded). Unset means unlimited. |
| `limits.locations` | limit | Locations (المواقع) | available | enforced | Business and service locations (stock locations except vending machines, plus booking locations). Unset means unlimited. |
| `limits.products` | limit | Products (المنتجات) | available | enforced | Products in the catalogue (each product counts once, whatever its variants). Unset means unlimited. |
| `limits.monthly_orders` | limit | Orders per month (الطلبات شهرياً) | available | enforced | New orders per billing month. Unset means unlimited. |
| `limits.monthly_reservations` | limit | Reservations per month (الحجوزات شهرياً) | available | enforced | New reservations per billing month. Unset means unlimited. |
| `limits.stores` | limit | Storefronts (واجهات المتجر) | available | enforced | Storefronts per business (one website per business today; 0 = the plan includes no storefront and publishing is refused). Unset means unlimited. |

## Packages and the public catalogue

Commercial packages are plan versions with `classification: commercial` and an `offer`: presentation, trial, grace,
public terms (marketplace commission, support, AI tiers) and internal settings (cloud AI ceiling, never published). The
public catalogue is `GET /sedra/catalog/packages` ([contract](contracts/commercial-catalogue.md)). Launch packages: Start,
Pro, Growth, Enterprise (`seed-commercial-packages`, created once, then configured in Platform Admin).

## Subscriptions (how a business gets a package)

A business chooses a package through the subscription lifecycle ([contract](contracts/subscriptions.md)): a trial from the
offer (`trial_days`, once per business per plan code), then a paid period. The offer's `grace_days` is the grace after a
failed payment. A trial that ends, a cancellation at the period end, a downgrade and an unpaid grace period all change
the package only through `assignPlan`, so entitlements and limits follow one writer. They never delete or hide data:
over-limit records stay readable and only new creates are refused by the limits below. A business that falls back lands
on Start with status `complimentary`. Enterprise (`contact_sales`) cannot be self-selected. The catalogue keeps
`billing_live: false`: production charging is off by a code constant, and sandbox runs are labelled mode `sandbox`.

## Usage limits

`limits.products`, `limits.monthly_orders` and `limits.monthly_reservations` (`lib/foulad/usage-limits.ts`). Unset or null
means unlimited. Over a limit only new records are refused; nothing is deleted or hidden, and existing products, orders
and reservations stay fully usable (fulfilment, refunds, cancellations, reports). Platform administrators are limited like
everyone else; an exception is a custom allowance on the business.

| Key | Counts | Does not count | Enforced at |
| --- | --- | --- | --- |
| products | products of the business that are not deleted, any status (draft, published, archived) | variants, deleted products | `catalog.products.create` (every channel), under a per-business lock |
| monthly_orders | orders in the business's own sales channels created in the period, cancelled included | draft orders, open carts | `orders.create` (no overflow, locked); shopper checkout before a payment session is created and at completion for carts with no online payment session (checkout overflow) |
| monthly_reservations | bookings created in the period, cancelled and no-show included | expired holds, the replacement booking of a reschedule | every new booking (`createHold`): the limit is read before the booking transaction; inside it, a per-business advisory lock and one count on the transaction's own connection (no lock when the limit is unset); online channels get the overflow |

- **Period:** the billing account's current period when it has one that contains now; otherwise the calendar month in
  Bahrain time (UTC+3). Counters are computed from records, so they reset with the period.
- **Checkout overflow:** `offer.internal.checkout_overflow` (default 3) is how many orders or reservations shoppers may
  still complete past a monthly limit, so a checkout in progress is not cut off at the boundary.
- **No money for a refused order:** a gateway session is never started for a cart that is over the allowance. A cart
  that already has an online payment session is never refused at completion. Sedra Marketplace orders count for the
  business that owns the marketplace's sales channel.
- **Refusals:**
  - Merchants, staff, API and AI get `403 forbidden` with `details.reason: plan_limit_reached`, `limit_key`, `limit`,
    `used`, `plan` and, for monthly keys, `period_end`.
  - Shoppers get `403` with `details.reason: capacity_reached`, `code: store_unavailable`, `channel: checkout | booking`
    and an en/ar message, without plan details.
- **Usage:** `business.usage` returns `allowances` (`used`, `limit`, `percent` for each key, and the period).

## Plan versions (pinned)

A business is pinned to the plan version it was assigned (`settings.plan_code`, `settings.plan_version`). A new plan
version, or retiring the pinned one, never changes an existing business. Moving businesses to another version is the
audited `POST /sedra/app/admin/plans/{code}/migrate { to_version?, from_version?, tenant_ids?, reason }`.
`POST /sedra/app/admin/tenants/{id}/entitlements` takes an optional `plan_version`. The billing account's `plan_code` is
a copy that the same writer keeps in step. Plan refusals use `403 forbidden` with `details.reason: not_in_plan`,
`details.feature` and `details.plan`.

## Business modules (what a module unlocks)

| Module | Status | Requires | Capabilities | App screens | Sales channels |
| --- | --- | --- | --- | --- | --- |
| `commerce.physical` Physical products | available | – | 6 | products, inventory, orders, customers, promotions | website, marketplace, external |
| `marketplace` Marketplace | available | commerce.physical | 1 | vendors, vendor_orders, payouts | marketplace |
| `devices.vending` Vending machines | preview | commerce.physical | 1 | devices | vending |
| `reservations` Services and reservations | available | – | 1 | services, calendar, staff, resources, bookings | website, marketplace |
| `commerce.digital` Digital products | planned | – | 0 | – | website |
| `memberships` Memberships | planned | – | 0 | – | website |
| `subscriptions` Customer subscriptions | planned | – | 0 | – | website |
| `events` Events and classes | planned | – | 0 | – | website, marketplace |
| `food` Food and beverages | planned | – | 0 | – | website, pos |
| `retail.pos` Physical retail and POS | planned | commerce.physical | 0 | – | pos |

## Platform-level allowances (onboarding policy, Platform Admin)

| Setting | Meaning |
| --- | --- |
| `free_business_limit` | Free businesses per verified account (real identities) |
| `free_plan_code` | The commercial Free plan offered at registration (must be active, `commercial`, unpriced) |
| `qa_plan_code`, `qa_business_limit` | Internal QA plan and limit for reserved test identities (never offered) |
| `registry_providers`, `registry_live_lookups` | Registry provider order, daily and monthly provider budgets, who may trigger paid live lookups |

## Always included (not plan-gated today)

- Account, sign-in, merchant phone verification, onboarding, business verification (free), setup checklist.
- Sedra website address (sedra.one/<address>), basic checkout and the commercial lock rules.
- Offline payment methods (cash on delivery, bank transfer). Online gateways need gateway credentials and live-payment approval.
- Customer accounts, saved addresses, address intelligence, the notification inbox and the audit log.

## Decisions needed for the Free plan

For each `available` key above: include or not, and for each limit, a number or unlimited. `planned` keys cannot be granted.
Owner decisions are also needed on the plan's name and description, and on whether `preview` modules (vending) may be granted.
