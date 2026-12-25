# Merchant capability coverage (generated)

Generated from the capability registry by `npx medusa exec ./src/scripts/mcp-matrix.ts`. Do not edit by hand.
`src/lib/foulad/__tests__/mcp-coverage.unit.spec.ts` fails the build when a merchant route or people-only capability has no MCP coverage or documented exemption.

- **Sedra app**: every capability is reachable through `POST /sedra/app/invoke/{capability}`; dedicated routes are listed.
- **API**: Agent API `POST /sedra/agent/invoke/{capability}` (same pipeline).
- **MCP**: `yes` = tool available to AI assistants; `approval` = the call creates an approval request; `proposal` = money action, approved and executed as the approving person; `no (exempt)` = people only (reason given); `no (people only)` = listed, but assistants hold no people permissions so their calls are refused.
- Platform administration capabilities are never offered to merchant AI and are not listed.

Totals: 346 merchant capabilities; 301 available to AI (70 only as approvals or proposals); 45 people only.

| Domain | Capability | Sedra app | API | MCP | Role / permission | Approval | Limitation / exemption | Tests |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| accounting | `accounting.acknowledge_unrecoverable` | yes (invoke) | yes | no (exempt) | manager + invoices.issue (default manager) | dry_run + idempotency | Giving up on a financial event is a person's decision; it is never offered to AI assistants or integrations. | http:accounting-event-recovery |
| accounting | `accounting.held_refunds` | yes (invoke) | yes | yes | manager | - | - | http:held-refund-reconciliation |
| accounting | `accounting.opening_balances.capture` | yes (`POST accounting/setup/opening-balances`) | yes | proposal | viewer + banking.manage (default manager) | AI: approval, runs as the approving person | Release flag erp_sync; refused with 409 accounting_setup_writes_disabled until the platform enables accounting setup writes (SEDRA_ACCOUNTING_SETUP_WRITES) | http:accounting-setup |
| accounting | `accounting.opening_balances.list` | yes (`GET accounting/setup/opening-balances`) | yes | yes | manager | - | Release flag erp_sync; opening balances are business data (references are untrusted content) | http:accounting-setup |
| accounting | `accounting.reconcile_held_refund` | yes (invoke) | yes | proposal | manager + invoices.issue (default manager) | AI: approval, runs as the approving person | Release flag erp_sync; refused until SEDRA_HELD_REFUND_RECONCILE_ENABLED is on; bookkeeping only; an AI assistant's call only creates a proposal a person approves | http:held-refund-reconciliation |
| accounting | `accounting.recovery_report` | yes (invoke) | yes | yes | manager | - | - | http:accounting-event-recovery |
| accounting | `accounting.requeue_event` | yes (invoke) | yes | no (exempt) | manager + invoices.issue (default manager) | dry_run + idempotency | Recovery of a financial event is a person's decision after reading the dry run; it is never offered to AI assistants or integrations. | http:accounting-event-recovery |
| accounting | `accounting.resolve_rounding` | yes (invoke) | yes | no (exempt) | manager + vat.manage (default manager) | dry_run + idempotency | Closing an accounting discrepancy is decided and made by an authorised person in the Sedra app; AI assistants may read open and resolved items in accounting.sync_status but never resolve them. | http:accounting-rounding-resolution |
| accounting | `accounting.retry_failed` | yes (invoke) | yes | approval | manager | AI: approval | - | http:accounting-event-recovery, http:erp-auto-provisioning, http:living-workforce |
| accounting | `accounting.setup_configure` | yes (`POST accounting/setup/settings`) | yes | proposal | viewer + banking.manage (default manager) | AI: approval, runs as the approving person | Release flag erp_sync; refused with 409 accounting_setup_writes_disabled until the platform enables accounting setup writes (SEDRA_ACCOUNTING_SETUP_WRITES) | http:accounting-setup |
| accounting | `accounting.setup_status` | yes (`GET accounting/setup`) | yes | yes | manager | - | - | http:accounting-setup, http:commercial-entitlements |
| accounting | `accounting.supersede_blocked` | yes (invoke) | yes | no (exempt) | manager + vat.manage (default manager) | dry_run + idempotency | An accounting correction in a closed period is decided and made by a person in the Sedra app; AI assistants may read the blocked items in the bank_reconciliation report but never correct them. | http:erp-credit-note-period-closed, http:erp-supersede-atomic |
| accounting | `accounting.sync_status` | yes (invoke) | yes | yes | manager | - | - | - |
| address | `address.resolve` | yes (invoke) | yes | yes | viewer | - | - | address |
| ai | `ai.device_tools.list` | yes (`GET ai/device-tools`) | yes | no (exempt) | viewer | - | Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. | - |
| ai | `ai.device_usage.record` | yes (`POST ai/device-usage`) | yes | no (exempt) | operator | dry_run + idempotency | Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. | - |
| ai | `ai.device_usage.summary` | yes (`GET ai/device-usage`) | yes | no (exempt) | viewer | - | Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. | - |
| ai | `ai.routing_policy` | yes (`GET ai/routing`) | yes | no (exempt) | viewer | - | Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. | - |
| approvals | `approvals.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:approval-uncertain-visibility, http:approvals-request-changes, http:customer-relationship-controls, http:qa-approvals-isolation |
| approvals | `approvals.revise` | yes (invoke) | yes | yes | viewer | dry_run + idempotency | - | http:approvals-request-changes |
| billing | `billing.get` | yes (`GET billing`, `GET billing/invoices/[id]`, `GET billing/invoices`) | yes | yes | manager | - | - | payments |
| bookings | `bookings.approve` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | - |
| bookings | `bookings.assign` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | - |
| bookings | `bookings.availability.search` | yes (invoke) | yes | yes | viewer | - | - | booking, qa-fixtures, http:booking-lifecycle, http:customer-block-enforcement |
| bookings | `bookings.calendar` | yes (invoke) | yes | yes | viewer | - | - | booking |
| bookings | `bookings.cancel` | yes (invoke) | yes | no (exempt) | operator | dry_run + idempotency | AI assistants use bookings.cancel_request, which needs a person's approval. | booking, http:booking-lifecycle |
| bookings | `bookings.cancel_request` | yes (invoke) | yes | approval | manager | AI: approval | - | booking |
| bookings | `bookings.check_in` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | booking |
| bookings | `bookings.complete` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | booking |
| bookings | `bookings.confirm` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | booking, qa-fixtures, http:booking-lifecycle, http:customer-block-enforcement |
| bookings | `bookings.exceptions.add` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | - |
| bookings | `bookings.exceptions.remove` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | - |
| bookings | `bookings.get` | yes (invoke) | yes | yes | viewer | - | - | booking, http:booking-lifecycle, http:customer-block-enforcement |
| bookings | `bookings.hold` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | booking, qa-fixtures, http:booking-lifecycle, http:customer-block-enforcement |
| bookings | `bookings.list` | yes (invoke) | yes | yes | viewer | - | - | booking, compat-check, qa-fixtures, http:booking-lifecycle |
| bookings | `bookings.locations.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| bookings | `bookings.locations.upsert` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | booking, onboarding, qa-fixtures, http:booking-lifecycle, http:customer-block-enforcement |
| bookings | `bookings.no_show` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | booking |
| bookings | `bookings.note` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:booking-lifecycle |
| bookings | `bookings.payment.record` | yes (invoke) | yes | no (exempt) | operator | dry_run + idempotency | AI assistants propose payments with payments.record, which a person approves. | - |
| bookings | `bookings.report` | yes (invoke) | yes | yes | viewer | - | - | booking, compat-check |
| bookings | `bookings.reschedule` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:booking-lifecycle, http:customer-block-enforcement |
| bookings | `bookings.resources.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| bookings | `bookings.resources.upsert` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | booking, qa-fixtures |
| bookings | `bookings.schedule.get` | yes (invoke) | yes | yes | viewer | - | - | - |
| bookings | `bookings.schedule.set` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | booking, qa-fixtures, http:booking-lifecycle, http:customer-block-enforcement |
| bookings | `bookings.services.list` | yes (invoke) | yes | yes | viewer | - | - | compat-check |
| bookings | `bookings.services.upsert` | yes (invoke) | yes | yes | manager | AI: approval for money terms of an existing service, a visible new service, or changing a service's visibility; dry_run + idempotency | - | booking, qa-fixtures, http:booking-lifecycle, http:customer-block-enforcement |
| bookings | `bookings.staff.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| bookings | `bookings.staff.upsert` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | booking, qa-fixtures, http:booking-lifecycle, http:customer-block-enforcement |
| bookings | `bookings.start` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | booking |
| business | `business.modules.list` | yes (`GET modules`) | yes | yes | viewer | - | - | app |
| business | `business.profile.get` | yes (`GET profile`, `GET profile/contact-verification`) | yes | yes | viewer | - | - | http:business-profile, http:sedra-default-theme |
| business | `business.profile.update` | yes (`POST profile`) | yes | yes | manager | AI: approval for changing the business's public contact details, brand, name or legal identity; dry_run + idempotency | - | http:business-profile, http:sedra-default-theme |
| business | `business.sales_channels` | yes (`GET sales-channels`) | yes | yes | viewer | - | - | merchant-ai |
| business | `business.setup.status` | yes (`GET setup`) | yes | yes | viewer | - | - | - |
| business | `business.usage` | yes (`GET entitlements`) | yes | yes | viewer | - | - | merchant-ai, subscription-tap-sandbox |
| business | `business.verification.status` | yes (`GET verification`) | yes | yes | viewer | - | - | onboarding, onboarding-prod |
| calendar | `calendar.events.create` | yes (`POST calendar/events`) | yes | yes | manager | dry_run + idempotency | - | campaign-opportunities |
| calendar | `calendar.events.delete` | yes (`DELETE calendar/events/[id]`) | yes | yes | manager | dry_run + idempotency | - | campaign-opportunities |
| calendar | `calendar.preferences.get` | yes (`GET calendar/preferences`) | yes | yes | viewer | - | - | campaign-opportunities |
| calendar | `calendar.preferences.set` | yes (`PUT calendar/preferences`) | yes | yes | manager | AI: approval for The maximum discount limits every future offer proposal; a person sets it; dry_run + idempotency | - | - |
| calendar | `calendar.upcoming` | yes (`GET calendar/upcoming`) | yes | yes | viewer | - | - | - |
| campaigns | `campaigns.cancel` | yes (`POST campaigns/[id]/cancel`) | yes | yes | manager | AI: approval for Cancelling or retrying a campaign is a person's decision; dry_run + idempotency | - | http:campaigns |
| campaigns | `campaigns.create` | yes (`POST campaigns`) | yes | yes | manager | dry_run + idempotency | - | http:campaigns |
| campaigns | `campaigns.get` | yes (`GET campaigns/[id]`) | yes | yes | viewer | - | - | - |
| campaigns | `campaigns.history` | yes (`GET campaigns/[id]/history`) | yes | yes | viewer | - | - | - |
| campaigns | `campaigns.list` | yes (`GET campaigns`) | yes | yes | viewer | - | - | - |
| campaigns | `campaigns.opportunities.convert` | yes (`POST campaigns/opportunities/[id]/convert`) | yes | yes | manager | dry_run + idempotency | - | http:campaign-opportunities |
| campaigns | `campaigns.opportunities.dismiss` | yes (`POST campaigns/opportunities/[id]/dismiss`) | yes | no (exempt) | manager | dry_run + idempotency | Declining the marketing specialist's proposal is the merchant's decision in the Sedra app; assistants may read opportunities and convert them to draft campaigns. | campaign-opportunities, http:campaign-opportunities |
| campaigns | `campaigns.opportunities.get` | yes (`GET campaigns/opportunities/[id]`) | yes | yes | viewer | - | - | - |
| campaigns | `campaigns.opportunities.list` | yes (`GET campaigns/opportunities`) | yes | yes | viewer | - | - | campaign-opportunities, http:campaign-opportunities |
| campaigns | `campaigns.packs.list` | yes (`GET campaigns/packs`) | yes | yes | viewer | - | - | - |
| campaigns | `campaigns.preview_link` | yes (`POST campaigns/[id]/preview-token`) | yes | yes | manager | dry_run + idempotency | - | - |
| campaigns | `campaigns.retry` | yes (`POST campaigns/[id]/retry`) | yes | yes | manager | AI: approval for Cancelling or retrying a campaign is a person's decision; dry_run + idempotency | - | - |
| campaigns | `campaigns.schedule` | yes (`POST campaigns/[id]/schedule`) | yes | approval | manager | AI: approval | - | http:campaigns |
| campaigns | `campaigns.update` | yes (`PATCH campaigns/[id]`) | yes | yes | manager | dry_run + idempotency | - | http:campaigns |
| catalog | `catalog.categories.create` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | qa-fixtures, http:act-as-business |
| catalog | `catalog.categories.list` | yes (invoke) | yes | yes | viewer | - | - | qa-fixtures, http:act-as-business |
| catalog | `catalog.categories.update` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | - |
| catalog | `catalog.prices.bulk_update` | yes (invoke) | yes | approval | manager | AI: approval | - | acceptance |
| catalog | `catalog.products.create` | yes (invoke) | yes | yes | operator | AI: approval for creating a product as published; dry_run + idempotency | - | acceptance, app, purchase-journey, qa-fixtures, http:business-activity, http:campaign-opportunities, http:commercial-usage-limits, http:customer-block-enforcement, http:delivery-option-enforcement, http:erp-inventory-movement, http:inventory-bulk-update, http:living-workforce, http:marketplace-auto-listing, http:merchant-return-receipt, http:product-search, http:product-text-validate, http:production-metrics, http:sandbox-payments-real-business, http:storefront-checkout-e2e, http:subscription-lifecycle, http:tenant-isolation, http:variant-identifiers, http:vat-registration |
| catalog | `catalog.products.delete` | yes (invoke) | yes | approval | manager | AI: approval | - | app, mcp, http:production-metrics, http:tenant-isolation |
| catalog | `catalog.products.get` | yes (invoke) | yes | yes | viewer | - | - | acceptance, core, merchant-ai, qa-fixtures, http:living-workforce, http:variant-identifiers |
| catalog | `catalog.products.search` | yes (invoke) | yes | yes | viewer | - | - | acceptance, app, compat-check, core, merchant-ai, offline-payments, qa-fixtures, refund-proposals, storefront-render, http:apple-fm-contract, http:commercial-usage-limits, http:production-metrics, http:subscription-lifecycle, http:tenant-isolation, http:variant-identifiers |
| catalog | `catalog.products.update` | yes (invoke) | yes | yes | operator | AI: approval for publishing a product; dry_run + idempotency | - | acceptance, app, http:living-workforce, http:marketplace-auto-listing, http:product-text-validate, http:tenant-isolation, http:variant-identifiers |
| catalog | `catalog.products.validate_text` | yes (invoke) | yes | yes | operator | - | - | http:product-text-validate |
| catalog | `catalog.variants.create` | yes (invoke) | yes | yes | operator | AI: approval for new variants of a published product; dry_run + idempotency | - | core, merchant-ai, http:variant-identifiers |
| catalog | `catalog.variants.delete` | yes (invoke) | yes | approval | manager | AI: approval | - | core, merchant-ai |
| catalog | `catalog.variants.update` | yes (invoke) | yes | yes | operator | AI: approval for price changes; dry_run + idempotency | - | core, merchant-ai, http:variant-identifiers |
| checkout | `checkout.settings.get` | yes (`GET checkout-settings`, `GET vat`) | yes | yes | viewer | - | - | - |
| checkout | `checkout.settings.set` | yes (`POST checkout-settings`) | yes | proposal | manager | AI: approval, runs as the approving person | - | - |
| customers | `customers.business.create` | yes (`POST customers`) | yes | yes | manager | dry_run + idempotency | - | qa-fixtures, http:customer-classification |
| customers | `customers.contact.update` | yes (invoke) | yes | proposal | manager + customers.manage (default manager) | AI: approval, runs as the approving person | - | http:customer-contact-edit, http:customer-relationship-controls |
| customers | `customers.get` | yes (`GET customers/[id]`) | yes | yes | viewer | - | - | merchant-ai, http:customer-block-enforcement, http:customer-classification, http:customer-relationship-controls |
| customers | `customers.history` | yes (`GET customers/[id]/history`) | yes | yes | manager | - | - | http:customer-block-enforcement, http:customer-relationship-controls |
| customers | `customers.kind.set` | yes (`PUT customers/[id]/kind`, `POST customers/[id]/kind`) | yes | yes | manager | dry_run + idempotency | - | http:customer-classification, http:customer-relationship-controls |
| customers | `customers.list` | yes (invoke) | yes | yes | viewer | - | - | acceptance, app, compat-check, qa-fixtures, http:customer-classification |
| customers | `customers.notes.update` | yes (`PATCH customers/[id]`, `POST customers/[id]`) | yes | no (people only) | operator + customers.manage (default manager) | dry_run + idempotency | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | merchant-ai, http:customer-relationship-controls |
| customers | `customers.relationship.set` | yes (`POST customers/[id]/relationship`) | yes | proposal | manager + customers.manage (default manager) | AI: approval, runs as the approving person | - | http:customer-block-enforcement, http:customer-relationship-controls |
| customers | `customers.search` | yes (`GET customers`) | yes | yes | viewer | - | - | merchant-ai |
| delivery | `delivery.options.create` | yes (invoke) | yes | yes | manager | AI: approval for adding an enabled delivery option; dry_run + idempotency | - | core, merchant-ai |
| delivery | `delivery.options.delete` | yes (invoke) | yes | yes | manager | AI: approval for removing a paid option while a cheaper one stays; dry_run + idempotency | - | core, merchant-ai |
| delivery | `delivery.options.list` | yes (invoke) | yes | yes | viewer | - | - | core, http:apple-fm-contract |
| delivery | `delivery.options.update` | yes (invoke) | yes | yes | manager | AI: approval for fee changes, enabling an option, or hiding a paid option while a cheaper one stays; dry_run + idempotency | - | core, merchant-ai, http:delivery-option-enforcement |
| devices | `devices.config.update` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | - |
| devices | `devices.list` | yes (invoke) | yes | yes | viewer | - | - | acceptance, compat-check |
| devices | `devices.vends.list` | yes (invoke) | yes | yes | viewer | - | - | - |
| domains | `domains.add` | yes (`POST domains`) | yes | yes | owner | dry_run + idempotency | - | - |
| domains | `domains.check` | yes (`POST domains/[id]/check`) | yes | yes | manager | dry_run + idempotency | - | - |
| domains | `domains.list` | yes (`GET domains`) | yes | yes | viewer | - | - | merchant-ai |
| finance | `finance.assets.acquire` | yes (`POST finance/assets`) | yes | proposal | viewer + assets.manage (default manager) | AI: approval, runs as the approving person | - | - |
| finance | `finance.bank_accounts.upsert` | yes (`POST finance/bank-accounts`) | yes | proposal | viewer + banking.manage (default manager) | AI: approval, runs as the approving person | - | http:bank-allocation, http:commercial-entitlements, http:erp-exchange-producer |
| finance | `finance.bank_statements.import` | yes (`POST finance/bank-statements`) | yes | proposal | viewer + banking.manage (default manager) | AI: approval, runs as the approving person | - | http:bank-allocation, http:erp-exchange-producer |
| finance | `finance.bank.allocate` | yes (`POST finance/bank-allocations`) | yes | proposal | viewer + banking.reconcile (default manager) | AI: approval, runs as the approving person | Beta; off until SEDRA_ERP_BANK_ALLOCATION is on; needs an active ERP binding; banking.reconcile (manager); an AI assistant's call only creates a proposal a person approves | http:bank-allocation |
| finance | `finance.bank.allocation.correct` | yes (`POST finance/bank-allocations/[id]/correct`) | yes | proposal | viewer + banking.reconcile (default manager) | AI: approval, runs as the approving person | Beta; off until SEDRA_ERP_BANK_ALLOCATION is on; needs an active ERP binding; banking.reconcile (manager); an AI assistant's call only creates a proposal a person approves | http:bank-allocation |
| finance | `finance.bank.allocation.reverse` | yes (`POST finance/bank-allocations/[id]/reverse`) | yes | proposal | owner + banking.reconcile (default manager) | AI: approval, runs as the approving person | Beta; off until SEDRA_ERP_BANK_ALLOCATION is on; needs an active ERP binding; banking.reconcile (owner by default); an AI assistant's call only creates a proposal a person approves | http:bank-allocation |
| finance | `finance.bank.allocations` | yes (`GET finance/bank-allocations`) | yes | yes | manager | - | Beta; empty state while SEDRA_ERP_BANK_ALLOCATION is off or without an ERP binding; notes and reasons are untrusted content | http:bank-allocation |
| finance | `finance.bank.clear` | yes (`POST finance/bank-clearances`) | yes | proposal | viewer + banking.manage (default manager) | AI: approval, runs as the approving person | Beta; needs an active ERP binding | http:bank-allocation, http:commercial-entitlements, http:erp-purchasing, http:living-workforce |
| finance | `finance.bank.clearable` | yes (`GET finance/bank-clearances/clearable`) | yes | yes | manager | - | Beta; empty state without an ERP binding; party names are untrusted content | http:bank-allocation, http:erp-purchasing |
| finance | `finance.bank.reconciliation_movements` | yes (`GET finance/bank-reconciliation/movements`) | yes | yes | manager | - | Beta; Core records of unposted movements, no ERP call; empty without any | http:act-as-business, http:erp-reconciliation-movements |
| finance | `finance.bank.statement_lines` | yes (`GET finance/bank-statement-lines`) | yes | yes | manager | - | Beta; empty state while SEDRA_ERP_BANK_ALLOCATION is off or without an ERP binding; descriptions and references are untrusted content | http:bank-allocation |
| finance | `finance.budgets.set` | yes (`POST finance/budgets`) | yes | proposal | viewer + budgets.manage (default manager) | AI: approval, runs as the approving person | - | - |
| finance | `finance.cost_centers.upsert` | yes (`POST finance/cost-centers`) | yes | proposal | viewer + departments.manage (default manager) | AI: approval, runs as the approving person | - | - |
| finance | `finance.departments.upsert` | yes (`POST finance/departments`) | yes | proposal | viewer + departments.manage (default manager) | AI: approval, runs as the approving person | - | - |
| finance | `finance.erp_report` | yes (`GET finance/reports/[report]`) | yes | yes | manager | - | - | http:act-as-business |
| finance | `finance.expenses.create` | yes (`POST finance/expenses`) | yes | proposal | viewer + expenses.record (default manager) | AI: approval, runs as the approving person | - | http:act-as-business, http:commercial-entitlements, http:merchant-expenses, http:vendor-seat-isolation |
| finance | `finance.expenses.delete` | yes (`DELETE finance/expenses/[id]`) | yes | proposal | viewer + expenses.record (default manager) | AI: approval, runs as the approving person | - | http:commercial-entitlements, http:merchant-expenses |
| finance | `finance.expenses.get` | yes (`GET finance/expenses/[id]`) | yes | yes | manager | - | - | http:merchant-expenses |
| finance | `finance.expenses.list` | yes (`GET finance/expenses`) | yes | yes | manager | - | - | http:commercial-entitlements, http:merchant-expenses, http:vendor-seat-isolation |
| finance | `finance.expenses.summary` | yes (`GET finance/expenses/summary`) | yes | yes | manager | - | - | http:merchant-expenses, http:vendor-seat-isolation |
| finance | `finance.expenses.update` | yes (`PATCH finance/expenses/[id]`, `POST finance/expenses/[id]`) | yes | proposal | viewer + expenses.record (default manager) | AI: approval, runs as the approving person | - | http:merchant-expenses |
| finance | `finance.installments.outstanding` | yes (`GET finance/installments/outstanding`) | yes | yes | manager | - | - | http:act-as-business |
| finance | `finance.invoices.document_link` | yes (`GET finance/invoices/[id]/document`) | yes | yes | manager | - | - | http:act-as-business |
| finance | `finance.invoices.get` | yes (`GET finance/invoices/[id]`) | yes | yes | manager | - | - | - |
| finance | `finance.invoices.list` | yes (`GET finance/invoices`) | yes | yes | manager | - | - | - |
| finance | `finance.marketplace` | yes (`GET reports/marketplace`) | yes | yes | manager | - | - | merchant-ai, http:vendor-seat-isolation |
| finance | `finance.offline_summary` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:vendor-seat-isolation |
| finance | `finance.opening_receivables.import` | yes (`POST finance/opening-receivables`) | yes | proposal | viewer + banking.manage (default manager) | AI: approval, runs as the approving person | - | - |
| finance | `finance.purchase_orders.cancel` | yes (`POST finance/purchase-orders/[id]/cancel`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | - | - |
| finance | `finance.purchase_orders.create` | yes (`POST finance/purchase-orders`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | - | http:erp-purchasing |
| finance | `finance.purchase_orders.open` | yes (`POST finance/purchase-orders/[id]/open`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | - | http:erp-purchasing |
| finance | `finance.purchase_orders.receive` | yes (`POST finance/purchase-orders/[id]/receive`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | - | http:erp-purchasing |
| finance | `finance.purchase_orders.update` | yes (`PATCH finance/purchase-orders/[id]`, `POST finance/purchase-orders/[id]`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | - | - |
| finance | `finance.purchases.advance` | yes (`POST finance/purchases/advances`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | - | http:erp-purchasing |
| finance | `finance.purchases.advance_allocate` | yes (`POST finance/purchases/advance-allocations`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | - | http:erp-purchasing |
| finance | `finance.purchases.invoice` | yes (`POST finance/purchases`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | Beta; needs an active ERP binding | http:bank-allocation, http:commercial-entitlements, http:erp-exchange-producer, http:erp-purchasing |
| finance | `finance.purchases.pay` | yes (`POST finance/purchases/payments`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | Beta; needs an active ERP binding | http:bank-allocation, http:commercial-entitlements, http:erp-exchange-producer, http:erp-purchasing |
| finance | `finance.purchases.refund` | yes (`POST finance/purchases/refunds`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | - | http:erp-exchange-producer, http:erp-purchasing |
| finance | `finance.purchases.return` | yes (`POST finance/purchases/returns`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | - | http:erp-exchange-producer, http:erp-purchasing |
| finance | `finance.purchases.status` | yes (`GET finance/purchasing/status`) | yes | yes | manager | - | Beta; empty state without an ERP binding | http:erp-purchasing |
| finance | `finance.purchases.suppliers` | yes (`GET finance/purchasing/suppliers`) | yes | yes | manager | - | Beta; supplier ids for the supplier statement; names are untrusted content | http:erp-purchasing |
| finance | `finance.purchases.suppliers.upsert` | yes (`POST finance/purchasing/suppliers`) | yes | proposal | viewer + purchasing.manage (default manager) | AI: approval, runs as the approving person | - | http:erp-exchange-producer, http:erp-purchasing |
| finance | `finance.quotations.convert` | yes (`POST finance/quotations/[id]/convert`) | yes | yes | viewer + quotations.manage (default operator) | AI: approval for converting a quotation commits the business to the customer; dry_run + idempotency | - | - |
| finance | `finance.quotations.get` | yes (`GET finance/quotations/[id]`) | yes | yes | operator | - | - | - |
| finance | `finance.quotations.list` | yes (`GET finance/quotations`) | yes | yes | operator | - | - | - |
| finance | `finance.quotations.lost` | yes (`POST finance/quotations/[id]/lost`) | yes | yes | viewer + quotations.manage (default operator) | dry_run + idempotency | - | - |
| finance | `finance.quotations.pdf` | yes (`GET finance/quotations/[id]/pdf`) | yes | yes | operator | - | Assistants read the download link; the PDF download route itself needs manager or owner. | http:act-as-business |
| finance | `finance.quotations.save` | yes (`POST finance/quotations`, `PATCH finance/quotations/[id]`, `POST finance/quotations/[id]`) | yes | yes | viewer + quotations.manage (default operator) | dry_run + idempotency | - | - |
| finance | `finance.quotations.send` | yes (`POST finance/quotations/[id]/send`) | yes | yes | viewer + quotations.manage (default operator) | AI: approval for sending a quotation releases its prices to a customer; dry_run + idempotency | - | - |
| finance | `finance.reconciliation` | yes (`GET payments/reconciliation`) | yes | yes | manager | - | - | merchant-ai, http:app-order-totals-paging, http:external-refund-independent-confirm, http:external-refund-record, http:vendor-seat-isolation |
| finance | `finance.sales_report` | yes (`GET reports/sales`) | yes | yes | viewer | - | - | merchant-ai, http:merchant-expenses, http:vendor-seat-isolation |
| finance | `finance.transactions` | yes (`GET payments/transactions`, `GET reports/transactions`) | yes | yes | viewer | - | - | merchant-ai, http:vendor-seat-isolation |
| finance | `finance.vat.close_period` | yes (`POST finance/vat/periods`) | yes | proposal | viewer + vat.manage (default manager) | AI: approval, runs as the approving person | - | http:bank-allocation, http:commercial-entitlements, http:living-workforce |
| finance | `finance.vat.record_payment` | yes (`POST finance/vat/payments`) | yes | proposal | viewer + vat.manage (default manager) | AI: approval, runs as the approving person | - | - |
| inventory | `inventory.levels.bulk_set` | yes (`POST inventory/import`) | yes | yes | operator | dry_run + idempotency | - | http:erp-inventory-movement, http:inventory-bulk-update |
| inventory | `inventory.levels.export` | yes (`GET inventory/export`) | yes | yes | viewer | - | - | - |
| inventory | `inventory.levels.list` | yes (invoke) | yes | yes | viewer | - | - | acceptance, address, app, campaign-opportunities, customer-accounts, merchant-ai, offline-payments, purchase-journey, workforce-acceptance-production, http:apple-fm-contract |
| inventory | `inventory.levels.set` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | acceptance, address, app, customer-accounts, merchant-ai, offline-payments, purchase-journey, refund-proposals, workforce-acceptance-production, http:business-activity, http:erp-inventory-movement, http:living-workforce |
| inventory | `inventory.stock_locations.list` | yes (invoke) | yes | yes | viewer | - | - | acceptance, address, app, customer-accounts, merchant-ai, offline-payments, purchase-journey, refund-proposals |
| locations | `locations.address.set` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | address |
| marketplace | `marketplace.participants.approve` | yes (invoke) | yes | no (exempt) | manager | AI: approval, runs as the approving person | Marketplace operator decisions (admitting, suspending, moderating sellers) are made by people in the Sedra app. | http:marketplace-application-approvals |
| marketplace | `marketplace.payouts.summary` | yes (invoke) | yes | yes | viewer | - | - | app, compat-check, http:vendor-seat-isolation |
| marketplace | `marketplace.vendor_orders.list` | yes (invoke) | yes | yes | viewer | - | - | app, purchase-journey, http:vendor-seat-isolation |
| marketplace | `marketplace.vendors.list` | yes (`GET marketplace/operator/listings`, `GET marketplace/operator/participants`) | yes | yes | manager | - | - | app, compat-check, http:vendor-seat-isolation |
| marketplace | `marketplace.vendors.set_commission` | yes (invoke) | yes | approval | manager | AI: approval | - | - |
| marketplace | `marketplace.vendors.set_status` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | - |
| media | `media.delete` | yes (`DELETE media/[id]`) | yes | yes | manager | dry_run + idempotency | - | merchant-ai |
| media | `media.get` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| media | `media.import_url` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | merchant-ai |
| media | `media.library.get` | yes (invoke) | yes | yes | viewer | - | - | - |
| media | `media.library.search` | yes (invoke) | yes | yes | viewer | - | - | - |
| media | `media.replace_in_draft` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | merchant-ai |
| media | `media.search` | yes (`GET media`) | yes | yes | viewer | - | - | merchant-ai |
| media | `media.unused` | yes (`POST media/cleanup/preview`) | yes | yes | viewer | - | - | merchant-ai |
| media | `media.update` | yes (`PATCH media/[id]`, `POST media/[id]`) | yes | yes | operator | dry_run + idempotency | - | merchant-ai |
| media | `media.upload_url.create` | yes (`POST media`) | yes | yes | operator | dry_run + idempotency | - | merchant-ai |
| media | `media.usage` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| memory | `memory.activity.list` | yes (invoke) | yes | yes | viewer | - | - | http:workspace-office-readiness |
| memory | `memory.assignments.list` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.assignments.save` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:living-workforce, http:workspace-office-readiness |
| memory | `memory.context` | yes (`GET workspace`) | yes | yes | viewer | - | - | http:workspace-office-readiness |
| memory | `memory.decisions.decide` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | - |
| memory | `memory.decisions.list` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.decisions.propose` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | - |
| memory | `memory.entries.archive` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | - |
| memory | `memory.entries.confirm` | yes (invoke) | yes | proposal | operator | AI: approval, runs as the approving person | - | - |
| memory | `memory.entries.get` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.entries.search` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.entries.write` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:workspace-office-readiness |
| memory | `memory.handoff.write` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | - |
| memory | `memory.objectives.list` | yes (invoke) | yes | yes | viewer | - | - | http:living-workforce |
| memory | `memory.objectives.progress` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.objectives.save` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | - |
| memory | `memory.objectives.set_status` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | - |
| memory | `memory.plans.decide` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | - |
| memory | `memory.plans.get` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.plans.list` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.plans.save` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | - |
| memory | `memory.policies.check` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.policies.decide` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | - |
| memory | `memory.policies.list` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.policies.save` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | - |
| memory | `memory.recommendations.list` | yes (invoke) | yes | yes | viewer | - | - | http:living-workforce |
| memory | `memory.recommendations.propose` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:living-workforce, http:workspace-office-readiness |
| memory | `memory.recommendations.respond` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | http:workspace-office-readiness |
| memory | `memory.reviews.complete` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | - |
| memory | `memory.reviews.get` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.reviews.list` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.reviews.prepare` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:workspace-office-readiness |
| memory | `memory.settings.get` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.settings.set` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | - |
| office | `office.ai_run.start` | yes (invoke) | yes | no (exempt) | manager | AI: approval, runs as the approving person | Starting a Sedra AI run spends the business's AI credits; a manager or owner starts it (or approves it) in the Sedra app. | - |
| office | `office.ai_usage` | yes (`GET office/ai-usage`) | yes | yes | manager | - | - | - |
| office | `office.assignment.report` | yes (`POST office/assignments/[id]/report`) | yes | yes | operator | dry_run + idempotency | - | - |
| office | `office.assignments.cancel` | yes (`POST office/assignments/[id]/cancel`) | yes | no (exempt) | manager | dry_run + idempotency | Cancelling Sedra AI work is a manager's or owner's decision in the Sedra app; assistants update their own tasks with memory.assignments.save. | - |
| office | `office.assignments.create` | yes (`POST office/assignments`) | yes | no (exempt) | manager | dry_run + idempotency | Starting Sedra's own AI work spends the business's AI credits; a manager or owner starts it in the Sedra app. Assistants plan work with memory.assignments.save. | http:workspace-office-readiness |
| office | `office.assignments.retry` | yes (`POST office/assignments/[id]/retry`) | yes | no (exempt) | manager | dry_run + idempotency | Sedra never retries expensive or non-idempotent work automatically; a manager or owner decides each retry in the Sedra app. | - |
| office | `office.feed` | yes (`GET office/feed`) | yes | yes | viewer | - | - | campaign-opportunities, http:workspace-office-readiness |
| office | `office.personalisation.get` | yes (`GET office/personalisation`) | yes | yes | viewer | - | - | http:workspace-office-readiness |
| office | `office.personalisation.set` | yes (`POST office/personalisation`) | yes | no (exempt) | manager | dry_run + idempotency | Specialists' names and looks are the merchant's own choice, made in the Sedra app. | - |
| operations | `operations.activity` | yes (`GET activity`) | yes | yes | manager | - | - | - |
| operations | `operations.audit_log` | yes (`GET ai/activity`) | yes | yes | manager | - | - | acceptance, core, http:approval-uncertain-visibility |
| operations | `operations.failed` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:approval-uncertain-visibility |
| orders | `orders.accept` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | purchase-journey, workforce-acceptance-production, http:business-activity, http:living-workforce, http:order-preparation |
| orders | `orders.cancel` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | core, merchant-ai, purchase-journey, http:business-activity, http:credit-lock-cross-path, http:customer-requests, http:payment-webhook-lock |
| orders | `orders.create` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | core, merchant-ai, offline-payments, onboarding, onboarding-checklist-production, onboarding-qa-production, qa-fixtures, refund-proposals, http:account-deletion, http:customer-block-enforcement, http:erp-inventory-movement |
| orders | `orders.customer_requests.decide` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | customer-accounts, http:customer-requests |
| orders | `orders.customer_requests.get` | yes (invoke) | yes | yes | viewer | - | - | http:customer-requests |
| orders | `orders.customer_requests.list` | yes (invoke) | yes | yes | viewer | - | - | customer-accounts, http:customer-requests |
| orders | `orders.customer_requests.update` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | customer-accounts, http:customer-requests |
| orders | `orders.delivery_location.get` | yes (`GET orders/[id]/delivery-location`) | yes | yes | operator | - | - | address |
| orders | `orders.delivery.mark_delivered` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | purchase-journey, http:storefront-checkout-e2e |
| orders | `orders.fulfillment.create` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | acceptance, app, purchase-journey, http:erp-inventory-movement, http:storefront-checkout-e2e |
| orders | `orders.get` | yes (invoke) | yes | yes | viewer | - | - | acceptance, app, core, customer-accounts, gateways, merchant-ai, offline-payments, purchase-journey, qa-fixtures, refund-proposals, http:app-order-totals-paging, http:customer-block-enforcement, http:customer-requests, http:order-preparation, http:production-metrics, http:storefront-checkout-e2e, http:vendor-seat-isolation |
| orders | `orders.list` | yes (invoke) | yes | yes | viewer | - | - | compat-check, core, merchant-ai, onboarding, onboarding-checklist-production, onboarding-qa-production, purchase-journey, http:app-order-totals-paging, http:business-activity, http:customer-requests, http:living-workforce, http:order-preparation, http:production-metrics |
| orders | `orders.note.update` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | merchant-ai, http:order-preparation |
| orders | `orders.prepare` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | purchase-journey, workforce-acceptance-production, http:living-workforce, http:order-preparation |
| orders | `orders.ready` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | purchase-journey, workforce-acceptance-production, http:living-workforce, http:order-preparation |
| orders | `orders.refund` | yes (invoke) | yes | approval | manager | AI: approval | - | acceptance, gateways, gateways-sandbox, purchase-journey, refund-proposals, http:act-as-business, http:credit-lock-cross-path, http:grouped-notifications, http:living-workforce, http:notification-archive, http:offline-refund-concurrency, http:refund-concurrency, http:tenant-isolation-p0 |
| orders | `orders.returns.confirm_receipt` | yes (invoke) | yes | no (exempt) | operator + orders.returns.receive (default owner) | dry_run + idempotency | Physical receipt is confirmed by a person who holds the goods and the explicit permission orders.returns.receive; AI assistants cannot confirm it and there is no proposal path (owner decision 2026-12-23). | http:merchant-return-receipt |
| orders | `orders.shipment.create` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | merchant-ai, http:storefront-checkout-e2e |
| participation | `participation.apply` | yes (`POST marketplace/participations`) | yes | no (exempt) | owner | dry_run + idempotency | Joining a marketplace is a commercial commitment made by the owner in the Sedra app. | - |
| participation | `participation.leave` | yes (`POST marketplace/participations/[id]/withdraw`) | yes | no (exempt) | owner | dry_run + idempotency | Leaving a marketplace ends a commercial relationship; done by the owner in the Sedra app. | - |
| participation | `participation.list` | yes (`GET marketplace/participations`) | yes | yes | viewer | - | - | merchant-ai |
| participation | `participation.listings.list` | yes (`GET marketplace/listings`) | yes | yes | viewer | - | - | merchant-ai |
| participation | `participation.listings.submit` | yes (`POST marketplace/listings`) | yes | yes | manager | dry_run + idempotency | - | - |
| participation | `participation.listings.unpublish` | yes (`POST marketplace/listings/[id]/unpublish`) | yes | yes | manager | dry_run + idempotency | - | - |
| participation | `participation.marketplaces.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| payments | `payments.accounts.list` | yes (`GET payments/accounts`, `GET payments/accounts/[id]/events`) | yes | yes | manager | - | - | gateways-sandbox, payments |
| payments | `payments.confirm` | yes (invoke) | yes | proposal | viewer + payments.confirm (default manager) | AI: approval, runs as the approving person | - | offline-payments, http:self-permissions |
| payments | `payments.offline_methods.get` | yes (`GET payments/offline-methods`) | yes | yes | viewer | - | - | merchant-ai |
| payments | `payments.offline_methods.set` | yes (`POST payments/offline-methods`) | yes | proposal | manager | AI: approval, runs as the approving person | - | merchant-ai, offline-payments, http:qa-approvals-isolation |
| payments | `payments.paid_session.complete` | yes (invoke) | yes | proposal | viewer + payments.complete_paid_session (default manager) | AI: approval, runs as the approving person | - | - |
| payments | `payments.record` | yes (invoke) | yes | proposal | viewer + payments.record (default manager) | AI: approval, runs as the approving person | - | merchant-ai, offline-payments, purchase-journey, qa-fixtures, refund-proposals, http:act-as-business, http:business-activity, http:customer-block-enforcement, http:offline-payments-reversal, http:self-permissions |
| payments | `payments.records.attach` | yes (invoke) | yes | no (exempt) | viewer + payments.record (default manager) | dry_run + idempotency | Payment receipts are private documents downloaded by authorized staff in the Sedra app. | offline-payments |
| payments | `payments.records.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, offline-payments, refund-proposals, http:act-as-business, http:offline-payments-reversal |
| payments | `payments.refund_external_confirm` | yes (invoke) | yes | proposal | viewer + payments.refund_external_confirm (default owner) | AI: approval, runs as the approving person | - | http:external-refund-after-held-cancel, http:external-refund-independent-confirm, http:external-refund-record |
| payments | `payments.refund_record` | yes (invoke) | yes | proposal | viewer + payments.refund_record (default manager) | AI: approval, runs as the approving person | - | offline-payments, refund-proposals, http:approval-uncertain-visibility, http:customer-block-enforcement, http:offline-payments-reversal |
| payments | `payments.refund_record_external` | yes (invoke) | yes | proposal | viewer + payments.refund_record_external (default manager) | AI: approval, runs as the approving person | - | http:external-refund-after-held-cancel, http:external-refund-independent-confirm, http:external-refund-record |
| payments | `payments.reverse` | yes (invoke) | yes | proposal | viewer + payments.reverse (default owner) | AI: approval, runs as the approving person | - | offline-payments, http:offline-payments-reversal, http:self-permissions |
| payments | `payments.summary` | yes (`GET payments/summary`) | yes | yes | manager | - | - | payments |
| platform | `platform.capabilities` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| platform | `platform.whoami` | yes (invoke) | yes | yes | viewer | - | - | app, qa-fixtures, http:commercial-entitlements |
| promotions | `promotions.create` | yes (invoke) | yes | yes | manager | AI: approval for creating an active promotion; dry_run + idempotency | - | app, merchant-ai, qa-fixtures, http:promotions-lifecycle |
| promotions | `promotions.delete` | yes (invoke) | yes | approval | manager | AI: approval | - | http:promotions-lifecycle |
| promotions | `promotions.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:promotions-lifecycle |
| promotions | `promotions.performance` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| promotions | `promotions.set_status` | yes (invoke) | yes | yes | manager | AI: approval for activating a promotion; dry_run + idempotency | - | merchant-ai, http:promotions-lifecycle |
| promotions | `promotions.update` | yes (invoke) | yes | yes | manager | AI: approval for making an active promotion larger or longer; dry_run + idempotency | - | http:promotions-lifecycle |
| reports | `reports.business_overview` | yes (`GET dashboard`) | yes | yes | viewer | - | - | merchant-ai, http:vendor-seat-isolation |
| reports | `reports.compare_businesses` | yes (invoke) | yes | yes | viewer | - | - | acceptance, compat-check, http:commercial-entitlements, http:vendor-seat-isolation |
| reports | `reports.daily_briefing` | yes (invoke) | yes | yes | viewer | - | - | app, http:qa-approvals-isolation, http:vendor-seat-isolation |
| reports | `reports.inventory` | yes (invoke) | yes | yes | viewer | - | - | compat-check, http:living-workforce, http:workforce-default-skills |
| reports | `reports.product_performance` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:vendor-seat-isolation |
| reports | `reports.sales_by_channel` | yes (invoke) | yes | yes | viewer | - | - | app, compat-check, http:vendor-seat-isolation |
| reports | `reports.sales_summary` | yes (invoke) | yes | yes | viewer | - | - | acceptance, app, compat-check, http:vendor-seat-isolation |
| storefront | `storefront.content.get` | yes (invoke) | yes | yes | viewer | - | - | compat-check |
| storefront | `storefront.content.update` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | app, qa-fixtures, http:apple-fm-contract |
| subscription | `subscription.cancel` | yes (`POST subscription/cancel`) | yes | proposal | owner | AI: approval, runs as the approving person | - | http:subscription-lifecycle |
| subscription | `subscription.change` | yes (`POST subscription/change`) | yes | proposal | owner | AI: approval, runs as the approving person | - | http:subscription-lifecycle |
| subscription | `subscription.get` | yes (`GET subscription`) | yes | yes | manager | - | - | http:subscription-lifecycle, http:subscription-refunds-qa |
| support | `support.ai.set` | yes (`POST helpdesk/conversations/[id]/ai`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | - |
| support | `support.conversations.create` | yes (`POST helpdesk/conversations`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | qa-fixtures |
| support | `support.conversations.escalate` | yes (`POST helpdesk/conversations/[id]/escalate`) | yes | no (people only) | viewer + support.manage (default manager) | dry_run + idempotency | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | http:helpdesk-h2 |
| support | `support.conversations.get` | yes (`GET helpdesk/conversations/[id]`, `GET helpdesk/conversations/[id]/messages`) | yes | yes | viewer + support.view (default operator) | - | - | http:helpdesk-h2 |
| support | `support.conversations.list` | yes (`GET helpdesk/conversations`) | yes | yes | viewer + support.view (default operator) | - | AI assistants read (machine access). | - |
| support | `support.conversations.triage` | yes (`POST helpdesk/conversations/[id]/triage`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | - |
| support | `support.conversations.update` | yes (`POST helpdesk/conversations/[id]`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | http:helpdesk-h2 |
| support | `support.drafts.discard` | yes (`POST helpdesk/drafts/[id]/discard`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | - |
| support | `support.drafts.send` | yes (`POST helpdesk/drafts/[id]/send`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | http:helpdesk-h2 |
| support | `support.messages.send` | yes (`POST helpdesk/conversations/[id]/messages`) | yes | yes | viewer + support.reply (default operator) | dry_run + idempotency | An AI assistant's call only creates a draft a person sends. | http:helpdesk-h1, http:helpdesk-h2 |
| support | `support.messages.update` | yes (`POST helpdesk/messages/[id]`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | - |
| support | `support.settings.get` | yes (`GET helpdesk/settings`) | yes | no (people only) | viewer + support.view (default operator) | - | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | - |
| support | `support.settings.set` | yes (`POST helpdesk/settings`) | yes | no (people only) | viewer + support.manage (default manager) | dry_run + idempotency | Listed to assistants but refused to them (403 missing_permission): they hold no people permissions. People use it in the Sedra app. | - |
| tax | `tax.registration.get` | yes (`GET vat/history`) | yes | yes | manager | - | The registration number is a format check, not verified by the authority. | - |
| team | `team.invitations.create` | yes (invoke) | yes | no (exempt) | owner | dry_run + idempotency | Team membership and permissions are changed by people only (privilege escalation). | account-deletion, app, booking, core, helpdesk, mcp, mcp-oauth, offline-payments, onboarding, onboarding-checklist-production, onboarding-qa-production, payments, qa-credentials-reissue, qa-fixtures, refund-proposals |
| team | `team.invitations.list` | yes (invoke) | yes | no (exempt) | owner | - | Team membership and permissions are changed by people only (privilege escalation). | - |
| team | `team.invitations.revoke` | yes (invoke) | yes | no (exempt) | owner | dry_run + idempotency | Team membership and permissions are changed by people only (privilege escalation). | - |
| team | `team.members.list` | yes (invoke) | yes | no (exempt) | owner | - | Team member contact details stay with people; AI sees the team only through activity history. | app, compat-check, core, mcp-oauth, offline-payments, payments |
| team | `team.members.remove` | yes (invoke) | yes | no (exempt) | owner | dry_run + idempotency | Team membership and permissions are changed by people only (privilege escalation). | app, mcp-oauth, payments, http:account-deletion-job, http:account-deletion-races |
| team | `team.members.set_role` | yes (invoke) | yes | no (exempt) | owner | dry_run + idempotency | Team membership and permissions are changed by people only (privilege escalation). | core, merchant-ai, http:account-deletion-job, http:account-deletion-races |
| team | `team.permissions.list` | yes (invoke) | yes | no (exempt) | manager | - | Team membership and permissions are changed by people only (privilege escalation). | offline-payments |
| team | `team.permissions.set` | yes (invoke) | yes | no (exempt) | owner | dry_run + idempotency | Team membership and permissions are changed by people only (privilege escalation). | merchant-ai, offline-payments |
| tenant | `tenant.config.get` | yes (invoke) | yes | yes | viewer | - | - | compat-check, mcp-merchant-only-checks, http:apple-fm-contract, http:qa-scope, http:vendor-seat-isolation |
| tenants | `tenants.list` | yes (invoke) | yes | yes | viewer | - | - | acceptance, compat-check, mcp-merchant-only-checks, http:commercial-entitlements, http:qa-scope, http:tenant-isolation |
| website | `website.apply_template` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | app, merchant-ai, http:sedra-default-theme |
| website | `website.diff` | yes (`GET website/diff`) | yes | yes | viewer | - | - | merchant-ai, storefront-render, website-editing |
| website | `website.discard_draft` | yes (`POST website/draft/discard`) | yes | yes | manager | dry_run + idempotency | - | - |
| website | `website.generation_schema` | yes (invoke) | yes | yes | viewer | - | - | http:sedra-default-theme |
| website | `website.get` | yes (`GET website`) | yes | yes | viewer | - | - | compat-check, merchant-ai, storefront-render, website-editing |
| website | `website.preview_link` | yes (`POST website/preview-token`) | yes | yes | manager | dry_run + idempotency | - | merchant-ai, purchase-journey, storefront-render, website-editing |
| website | `website.publish` | yes (`POST website/publish`) | yes | approval | manager | AI: approval | - | mcp-merchant-only-checks, merchant-ai, storefront-render, website-editing, http:apple-fm-contract |
| website | `website.republish` | yes (`POST website/republish`) | yes | approval | manager | AI: approval | - | http:website-unpublish |
| website | `website.rollback` | yes (`POST website/rollback`) | yes | approval | manager | AI: approval | - | merchant-ai, storefront-render |
| website | `website.schedule_publish` | yes (`POST website/schedule`) | yes | approval | manager | AI: approval | - | - |
| website | `website.schedule.cancel` | yes (`POST website/schedule/cancel`) | yes | yes | manager | dry_run + idempotency | - | - |
| website | `website.schedule.get` | yes (`GET website/schedule`) | yes | yes | viewer | - | - | - |
| website | `website.schema` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, website-editing, http:apple-fm-contract, http:sedra-default-theme |
| website | `website.status` | yes (`GET website/address`) | yes | yes | viewer | - | - | merchant-ai, http:website-unpublish |
| website | `website.themes.favourite` | yes (`PUT website/themes/[id]/favourite`, `DELETE website/themes/[id]/favourite`) | yes | no (exempt) | viewer | dry_run + idempotency | Favourite themes are a person's own shortlist in the Sedra app; AI assistants browse themes with website.themes.list and website.themes.get. | - |
| website | `website.themes.get` | yes (`GET website/themes/[id]`) | yes | yes | viewer | - | - | - |
| website | `website.themes.list` | yes (`GET website/themes`) | yes | yes | viewer | - | - | - |
| website | `website.unpublish` | yes (`POST website/unpublish`) | yes | approval | manager | AI: approval | - | app, http:website-unpublish |
| website | `website.update_draft` | yes (`POST website/draft`) | yes | yes | manager | dry_run + idempotency | - | merchant-ai, storefront-render, website-editing, http:apple-fm-contract, http:sedra-default-theme |
| website | `website.validate_draft` | yes (`POST website/validate`) | yes | yes | manager | - | - | app, website-editing, http:apple-fm-contract |
| website | `website.versions.list` | yes (`GET website/versions`) | yes | yes | viewer | - | - | merchant-ai |
| workforce | `workforce.actions.get` | yes (invoke) | yes | yes | viewer | - | - | http:living-workforce |
| workforce | `workforce.actions.run` | yes (invoke) | yes | no (exempt) | manager | dry_run + idempotency | Running a prepared action is a person's decision in the Sedra app; assistants read the state with workforce.actions.get and can only propose the same capability themselves. | http:living-workforce |
| workforce | `workforce.performance.get` | yes (invoke) | yes | yes | viewer | - | - | - |
| workforce | `workforce.performance.targets.set` | yes (invoke) | yes | no (exempt) | manager | dry_run + idempotency | Targets are the merchant's own management decision in the Sedra app; assistants read them with workforce.performance.get. | - |
| workforce | `workforce.runs.list` | yes (invoke) | yes | yes | viewer | - | - | workforce-acceptance-production, http:living-workforce |
| workforce | `workforce.skills.configure` | yes (invoke) | yes | no (exempt) | manager | dry_run + idempotency | Which specialist skills run, and how, is the merchant's decision in the Sedra app; assistants read them with workforce.skills.list. | workforce-acceptance-production, http:living-workforce, http:workforce-default-skills |
| workforce | `workforce.skills.list` | yes (invoke) | yes | yes | viewer | - | - | workforce-acceptance-production, http:living-workforce, http:workforce-default-skills |
| workforce | `workforce.skills.run` | yes (invoke) | yes | no (exempt) | manager | dry_run + idempotency | Starting a specialist's run is a manager's or owner's act in the Sedra app; assistants read the results with workforce.runs.list. | workforce-acceptance-production, http:living-workforce |
| workforce | `workforce.specialists.status` | yes (invoke) | yes | yes | viewer | - | - | workforce-acceptance-production, http:living-workforce |

## App routes without MCP equivalent (documented exemptions)

| Route | Reason |
| --- | --- |
| `POST helpdesk/conversations/[id]/read` | Marks a conversation read for the signed-in person (their own inbox state); not a business operation. |
| `GET ai/connections` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `POST ai/connections` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `POST ai/connections/[id]/revoke` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `POST ai/connections/[id]` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `GET api-clients` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `POST api-clients` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `POST api-clients/[id]/revoke` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `GET api-clients/requests` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `POST api-clients/[id]/approve` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `POST api-clients/[id]/reject` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `GET storefront-key` | Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app. |
| `POST subscription/qa/advance` | QA time control for the subscription acceptance suite: QA test businesses in sandbox mode, owner in a QA session or platform admin only; never a business operation. |
| `POST subscription/qa/idempotency-probe` | QA check for the subscription acceptance suite (does Tap honour reference.idempotent): QA test businesses in sandbox mode, owner in a QA session or platform admin only; never a business operation. |
| `POST domains/[id]/primary` | Changing the primary domain or removing a domain affects the live website address; owner action in the Sedra app. |
| `POST domains/[id]/remove` | Changing the primary domain or removing a domain affects the live website address; owner action in the Sedra app. |
| `GET experience` | Sedra app screen configuration; not a business operation. |
| `POST marketplace/operator/listings/[id]/moderate` | Marketplace operator decisions (admitting, suspending, moderating sellers) are made by people in the Sedra app. |
| `POST marketplace/operator/participants/[id]/decide` | Marketplace operator decisions (admitting, suspending, moderating sellers) are made by people in the Sedra app. |
| `POST marketplace/operator/participants/[id]/suspend` | Marketplace operator decisions (admitting, suspending, moderating sellers) are made by people in the Sedra app. |
| `POST modules/[module]` | Switching business features on or off is an owner decision in the Sedra app. |
| `GET payment-providers` | Static gateway catalog and form metadata for the Sedra app connect form; no business data. |
| `POST payments/accounts` | Payment gateway credentials and activation are owner actions in the Sedra app; secrets never reach AI. |
| `POST payments/accounts/[id]` | Payment gateway credentials and activation are owner actions in the Sedra app; secrets never reach AI. |
| `POST payments/accounts/[id]/disable` | Payment gateway credentials and activation are owner actions in the Sedra app; secrets never reach AI. |
| `POST payments/accounts/[id]/enable` | Payment gateway credentials and activation are owner actions in the Sedra app; secrets never reach AI. |
| `POST payments/accounts/[id]/remove` | Payment gateway credentials and activation are owner actions in the Sedra app; secrets never reach AI. |
| `POST payments/accounts/[id]/verify` | Payment gateway credentials and activation are owner actions in the Sedra app; secrets never reach AI. |
| `GET payments/records/[id]/attachment` | Payment receipts are private documents downloaded by authorized staff in the Sedra app. |
| `POST profile/contact-verification/[channel]/start` | Confirming a one-time code sent to the business phone or email proves the person controls it; done by an owner or manager in the Sedra app, never by AI (the code would reach the assistant). AI can read the verified state with business.profile.get. |
| `POST profile/contact-verification/[channel]/confirm` | Confirming a one-time code sent to the business phone or email proves the person controls it; done by an owner or manager in the Sedra app, never by AI (the code would reach the assistant). AI can read the verified state with business.profile.get. |
| `POST vat` | Recording a VAT registration is a tax declaration made by the business owner in the Sedra app; AI can read it with checkout.settings.get. |
| `GET finance/expenses/[id]/attachment` | Payment receipts are private documents downloaded by authorized staff in the Sedra app. |
| `POST website/address` | Changing the free sedra.one address changes the public URL; owner action in the Sedra app. |
| `GET orders/[id]/location-shares` | Shared location links reveal a customer's address; they are created and managed by people in the Sedra app. |
| `POST orders/[id]/location-shares` | Shared location links reveal a customer's address; they are created and managed by people in the Sedra app. |
| `POST orders/[id]/location-shares/[share]/revoke` | Shared location links reveal a customer's address; they are created and managed by people in the Sedra app. |
| `GET act-as-sessions` | Platform administration oversight: owners see who worked in their business as a platform administrator (Act as Business). Owner-only, a people-facing audit view, not an AI operation. |
| `POST verification` | Business verification (licence details, authority, legal declaration, private documents, submission) is completed by the business owner in the Sedra app; AI can read the status with business.verification.status. |
| `POST verification/documents` | Business verification (licence details, authority, legal declaration, private documents, submission) is completed by the business owner in the Sedra app; AI can read the status with business.verification.status. |
| `POST verification/documents/[id]/link` | Business verification (licence details, authority, legal declaration, private documents, submission) is completed by the business owner in the Sedra app; AI can read the status with business.verification.status. |
| `POST verification/submit` | Business verification (licence details, authority, legal declaration, private documents, submission) is completed by the business owner in the Sedra app; AI can read the status with business.verification.status. |
