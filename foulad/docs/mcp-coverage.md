# Merchant capability coverage (generated)

Generated from the capability registry by `npx medusa exec ./src/scripts/mcp-matrix.ts`. Do not edit by hand.
`src/lib/foulad/__tests__/mcp-coverage.unit.spec.ts` fails the build when a merchant route or people-only capability has no MCP coverage or documented exemption.

- **Sedra app**: every capability is reachable through `POST /sedra/app/invoke/{capability}`; dedicated routes are listed.
- **API**: Agent API `POST /sedra/agent/invoke/{capability}` (same pipeline).
- **MCP** (for a credential holding the capability's scope and role; an OAuth connection may hold less, see the classification below): `yes` = tool available to AI assistants; `approval` = the call creates an approval request; `proposal` = money action, approved and executed as the approving person; `no (exempt)` = people only (reason given); `no (people only)` = needs a people permission that assistants never hold, so it is not offered to them (a call is refused with 403 missing_permission).
- Platform administration capabilities are never offered to merchant AI and are not listed.

Totals (for any AI credential that holds the capability's scope and role, for example a custom credential; the reconciliation and classification below apply an OAuth Assistant or Read only connection, which never holds `payments:sensitive` and is capped at manager): 360 merchant capabilities; 313 available to AI (71 only as approvals or proposals); 47 people only.

## Reconciliation: what an AI connection can use

Computed from the same code the Core capability catalog and the MCP gateway use (`lib/foulad/mcp-reconcile.ts`; `__tests__/mcp-capability-reconciliation.unit.spec.ts` asserts the invariants). An OAuth connection is capped at manager role for Assistant access (`ai-connections.ts` ACCESS) and viewer for Read only; it never holds platform administration.

| Step | Assistant (manager) | Read only (viewer) | Rule |
| --- | --- | --- | --- |
| Registered capabilities | 363 | 363 | `defineCapability` |
| Release flag on | 363 | 363 | `registry.ts` isCapabilityEnabled |
| Offered (not platform-only) | 360 | 360 | `merchant-only.ts` offeredTo |
| Usable by the connection | 308 | 113 | `merchant-only.ts` usableBy |
| of which approval or proposal only | 64 | 0 | `registry.ts` requires_approval |
| Not usable | 52 | 247 | classified in the table below |
| Gateway session tools (not capabilities) | 2 | 2 | `mcp-gateway/src/index.ts` GATEWAY_TOOLS |
| Exposed MCP tools | 310 | 115 | usable capabilities + session tools |

Listed but always refused (kept only because they are in the published tool baseline, so hiding them is a breaking change and an owner decision): `customers.notes.update`. They are counted as usable and exposed above, and classified as intentionally prohibited below.

Not usable by an Assistant connection, by class: intentionally human-only 36; platform-only 0; missing permission (role or scope) 16; subscription restriction 0; feature disabled 0; genuine MCP implementation gap 0. Business module, plan and entitlement checks run per business at call time, so a listed tool can still be refused for a business that lacks the module or plan (`pipeline.ts`).

## Classification of every merchant capability (owner classes)

One class per capability and connection (`lib/foulad/mcp-reconcile.ts` classifyCapability; machine-readable copy: [mcp-capability-classes.json](mcp-capability-classes.json)). **Fully supported** is a domain property: a domain is fully supported when every capability in it is read-only, direct or approval (nothing prohibited, disabled or missing). Money actions stay proposal-only for AI: recording, confirming, refunding and reversing payments are in "Human approval required" or "Intentionally prohibited", never direct.

| Class | Assistant | Read only |
| --- | --- | --- |
| Read-only | 152 | 113 |
| Direct execution permitted | 91 | 0 |
| Human approval required | 59 | 0 |
| Available but currently disabled | 5 | 0 |
| Missing implementation | 0 | 0 |
| Intentionally prohibited | 53 | 247 |

| Domain | Fully supported | Read-only | Direct | Approval | Disabled | Missing | Prohibited |
| --- | --- | --- | --- | --- | --- | --- | --- |
| accounting | no | 5 | 0 | 2 | 2 | 0 | 4 |
| address | yes | 1 | 0 | 0 | 0 | 0 | 0 |
| ai | no | 0 | 0 | 0 | 0 | 0 | 4 |
| approvals | yes | 1 | 1 | 0 | 0 | 0 | 0 |
| billing | yes | 1 | 0 | 0 | 0 | 0 | 0 |
| bookings | no | 10 | 17 | 1 | 0 | 0 | 2 |
| business | yes | 6 | 1 | 0 | 0 | 0 | 0 |
| calendar | yes | 2 | 3 | 0 | 0 | 0 | 0 |
| campaigns | no | 6 | 6 | 1 | 0 | 0 | 1 |
| catalog | yes | 4 | 6 | 3 | 0 | 0 | 0 |
| checkout | yes | 1 | 0 | 1 | 0 | 0 | 0 |
| customers | no | 4 | 2 | 2 | 0 | 0 | 1 |
| delivery | yes | 1 | 3 | 0 | 0 | 0 | 0 |
| devices | yes | 2 | 1 | 0 | 0 | 0 | 0 |
| domains | no | 1 | 1 | 0 | 0 | 0 | 1 |
| finance | no | 22 | 4 | 24 | 3 | 0 | 1 |
| inventory | yes | 3 | 2 | 0 | 0 | 0 | 0 |
| knowledge | yes | 2 | 0 | 0 | 0 | 0 | 0 |
| locations | yes | 0 | 1 | 0 | 0 | 0 | 0 |
| marketplace | no | 3 | 1 | 0 | 0 | 0 | 2 |
| media | yes | 6 | 7 | 0 | 0 | 0 | 0 |
| memory | yes | 16 | 10 | 8 | 0 | 0 | 0 |
| office | no | 3 | 1 | 0 | 0 | 0 | 5 |
| operations | yes | 3 | 0 | 0 | 0 | 0 | 0 |
| orders | no | 5 | 9 | 2 | 0 | 0 | 2 |
| participation | no | 3 | 2 | 0 | 0 | 0 | 2 |
| payments | no | 5 | 0 | 9 | 0 | 0 | 3 |
| platform | yes | 2 | 0 | 0 | 0 | 0 | 0 |
| promotions | yes | 2 | 3 | 1 | 0 | 0 | 0 |
| reports | yes | 7 | 0 | 0 | 0 | 0 | 0 |
| storefront | yes | 1 | 1 | 0 | 0 | 0 | 0 |
| subscription | no | 1 | 0 | 0 | 0 | 0 | 2 |
| support | no | 2 | 1 | 0 | 0 | 0 | 10 |
| tax | yes | 1 | 0 | 0 | 0 | 0 | 0 |
| team | no | 0 | 0 | 0 | 0 | 0 | 8 |
| tenant | yes | 1 | 0 | 0 | 0 | 0 | 0 |
| tenants | yes | 1 | 0 | 0 | 0 | 0 | 0 |
| website | no | 13 | 8 | 5 | 0 | 0 | 1 |
| workforce | no | 5 | 0 | 0 | 0 | 0 | 4 |

| Capability | Assistant | Read only | Rule, flag or gate |
| --- | --- | --- | --- |
| `accounting.acknowledge_unrecoverable` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Giving up on a financial event is a person's decision; it is never offered to AI assistants or integrations. |
| `accounting.held_refunds` | Read-only | Intentionally prohibited | - |
| `accounting.opening_balances.capture` | Available but currently disabled | Intentionally prohibited | gate SEDRA_ACCOUNTING_SETUP_WRITES; 409 accounting_setup_writes_disabled |
| `accounting.opening_balances.list` | Read-only | Intentionally prohibited | - |
| `accounting.reconcile_held_refund` | Human approval required | Intentionally prohibited | - |
| `accounting.recovery_report` | Read-only | Intentionally prohibited | - |
| `accounting.requeue_event` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Recovery of a financial event is a person's decision after reading the dry run; it is never offered to AI assistants or integrations. |
| `accounting.resolve_rounding` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Closing an accounting discrepancy is decided and made by an authorised person in the Sedra app; AI assistants may read open and resolved items in accounting.sync_status but never resolve them. |
| `accounting.retry_failed` | Human approval required | Intentionally prohibited | - |
| `accounting.setup_configure` | Available but currently disabled | Intentionally prohibited | gate SEDRA_ACCOUNTING_SETUP_WRITES; 409 accounting_setup_writes_disabled |
| `accounting.setup_status` | Read-only | Intentionally prohibited | - |
| `accounting.supersede_blocked` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); An accounting correction in a closed period is decided and made by a person in the Sedra app; AI assistants may read the blocked items in the bank_reconciliation report but never correct them. |
| `accounting.sync_status` | Read-only | Intentionally prohibited | - |
| `address.resolve` | Read-only | Read-only | - |
| `ai.device_tools.list` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. |
| `ai.device_usage.record` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. |
| `ai.device_usage.summary` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. |
| `ai.routing_policy` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. |
| `approvals.list` | Read-only | Read-only | - |
| `approvals.revise` | Direct execution permitted | Intentionally prohibited | - |
| `billing.get` | Read-only | Intentionally prohibited | - |
| `bookings.approve` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.assign` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.availability.search` | Read-only | Read-only | - |
| `bookings.calendar` | Read-only | Read-only | - |
| `bookings.cancel` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); AI assistants use bookings.cancel_request, which needs a person's approval. |
| `bookings.cancel_request` | Human approval required | Intentionally prohibited | - |
| `bookings.check_in` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.complete` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.confirm` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.exceptions.add` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.exceptions.remove` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.get` | Read-only | Read-only | - |
| `bookings.hold` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.list` | Read-only | Read-only | - |
| `bookings.locations.list` | Read-only | Read-only | - |
| `bookings.locations.upsert` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.no_show` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.note` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.payment.record` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); AI assistants propose payments with payments.record, which a person approves. |
| `bookings.report` | Read-only | Read-only | - |
| `bookings.reschedule` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.resources.list` | Read-only | Read-only | - |
| `bookings.resources.upsert` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.schedule.get` | Read-only | Read-only | - |
| `bookings.schedule.set` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.services.list` | Read-only | Read-only | - |
| `bookings.services.upsert` | Direct execution permitted | Intentionally prohibited | part needs approval: money terms of an existing service, a visible new service, or changing a service's visibility |
| `bookings.staff.list` | Read-only | Read-only | - |
| `bookings.staff.upsert` | Direct execution permitted | Intentionally prohibited | - |
| `bookings.start` | Direct execution permitted | Intentionally prohibited | - |
| `business.modules.list` | Read-only | Read-only | - |
| `business.profile.get` | Read-only | Read-only | - |
| `business.profile.update` | Direct execution permitted | Intentionally prohibited | part needs approval: changing the business's public contact details, brand, name or legal identity |
| `business.sales_channels` | Read-only | Read-only | - |
| `business.setup.status` | Read-only | Read-only | - |
| `business.usage` | Read-only | Read-only | - |
| `business.verification.status` | Read-only | Read-only | - |
| `calendar.events.create` | Direct execution permitted | Intentionally prohibited | - |
| `calendar.events.delete` | Direct execution permitted | Intentionally prohibited | - |
| `calendar.preferences.get` | Read-only | Read-only | - |
| `calendar.preferences.set` | Direct execution permitted | Intentionally prohibited | part needs approval: The maximum discount limits every future offer proposal; a person sets it |
| `calendar.upcoming` | Read-only | Read-only | - |
| `campaigns.cancel` | Direct execution permitted | Intentionally prohibited | part needs approval: Cancelling or retrying a campaign is a person's decision |
| `campaigns.create` | Direct execution permitted | Intentionally prohibited | - |
| `campaigns.get` | Read-only | Read-only | - |
| `campaigns.history` | Read-only | Read-only | - |
| `campaigns.list` | Read-only | Read-only | - |
| `campaigns.opportunities.convert` | Direct execution permitted | Intentionally prohibited | - |
| `campaigns.opportunities.dismiss` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Declining the marketing specialist's proposal is the merchant's decision in the Sedra app; assistants may read opportunities and convert them to draft campaigns. |
| `campaigns.opportunities.get` | Read-only | Read-only | - |
| `campaigns.opportunities.list` | Read-only | Read-only | - |
| `campaigns.packs.list` | Read-only | Read-only | - |
| `campaigns.preview_link` | Direct execution permitted | Intentionally prohibited | - |
| `campaigns.retry` | Direct execution permitted | Intentionally prohibited | part needs approval: Cancelling or retrying a campaign is a person's decision |
| `campaigns.schedule` | Human approval required | Intentionally prohibited | - |
| `campaigns.update` | Direct execution permitted | Intentionally prohibited | - |
| `catalog.categories.create` | Direct execution permitted | Intentionally prohibited | - |
| `catalog.categories.list` | Read-only | Read-only | - |
| `catalog.categories.update` | Direct execution permitted | Intentionally prohibited | - |
| `catalog.prices.bulk_update` | Human approval required | Intentionally prohibited | - |
| `catalog.products.create` | Direct execution permitted | Intentionally prohibited | part needs approval: creating a product as published |
| `catalog.products.delete` | Human approval required | Intentionally prohibited | - |
| `catalog.products.get` | Read-only | Read-only | - |
| `catalog.products.search` | Read-only | Read-only | - |
| `catalog.products.update` | Direct execution permitted | Intentionally prohibited | part needs approval: publishing a product or changing the images of a published one |
| `catalog.products.validate_text` | Read-only | Intentionally prohibited | - |
| `catalog.variants.create` | Direct execution permitted | Intentionally prohibited | part needs approval: new variants of a published product |
| `catalog.variants.delete` | Human approval required | Intentionally prohibited | - |
| `catalog.variants.update` | Direct execution permitted | Intentionally prohibited | part needs approval: price changes |
| `checkout.settings.get` | Read-only | Read-only | - |
| `checkout.settings.set` | Human approval required | Intentionally prohibited | - |
| `customers.business.create` | Direct execution permitted | Intentionally prohibited | - |
| `customers.contact.update` | Human approval required | Intentionally prohibited | - |
| `customers.get` | Read-only | Read-only | - |
| `customers.history` | Read-only | Intentionally prohibited | - |
| `customers.kind.set` | Direct execution permitted | Intentionally prohibited | - |
| `customers.list` | Read-only | Read-only | - |
| `customers.notes.update` | Intentionally prohibited | Intentionally prohibited | people permission customers.notes (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Still listed as a tool because it is in the published MCP baseline (removal is a breaking change); every call is refused. Hiding it is an owner decision. |
| `customers.relationship.set` | Human approval required | Intentionally prohibited | - |
| `customers.search` | Read-only | Read-only | - |
| `delivery.options.create` | Direct execution permitted | Intentionally prohibited | part needs approval: adding an enabled delivery option |
| `delivery.options.delete` | Direct execution permitted | Intentionally prohibited | part needs approval: removing a paid option while a cheaper one stays |
| `delivery.options.list` | Read-only | Read-only | - |
| `delivery.options.update` | Direct execution permitted | Intentionally prohibited | part needs approval: fee changes, enabling an option, or hiding a paid option while a cheaper one stays |
| `devices.config.update` | Direct execution permitted | Intentionally prohibited | - |
| `devices.list` | Read-only | Read-only | - |
| `devices.vends.list` | Read-only | Read-only | - |
| `domains.add` | Intentionally prohibited | Intentionally prohibited | minimum role owner is above the role of this connection (ai-connections.ts ACCESS); Needs role owner |
| `domains.check` | Direct execution permitted | Intentionally prohibited | - |
| `domains.list` | Read-only | Read-only | - |
| `finance.assets.acquire` | Human approval required | Intentionally prohibited | - |
| `finance.bank_accounts.upsert` | Human approval required | Intentionally prohibited | - |
| `finance.bank_statements.import` | Human approval required | Intentionally prohibited | - |
| `finance.bank.allocate` | Available but currently disabled | Intentionally prohibited | gate SEDRA_ERP_BANK_ALLOCATION; bank allocation is beta and off until enabled |
| `finance.bank.allocation.correct` | Available but currently disabled | Intentionally prohibited | gate SEDRA_ERP_BANK_ALLOCATION; bank allocation is beta and off until enabled |
| `finance.bank.allocation.reverse` | Intentionally prohibited | Intentionally prohibited | minimum role owner is above the role of this connection (ai-connections.ts ACCESS); Needs role owner |
| `finance.bank.allocations` | Read-only | Intentionally prohibited | - |
| `finance.bank.clear` | Human approval required | Intentionally prohibited | - |
| `finance.bank.clearable` | Read-only | Intentionally prohibited | - |
| `finance.bank.reconciliation_movements` | Read-only | Intentionally prohibited | - |
| `finance.bank.statement_lines` | Read-only | Intentionally prohibited | - |
| `finance.budgets.set` | Human approval required | Intentionally prohibited | - |
| `finance.cost_centers.upsert` | Human approval required | Intentionally prohibited | - |
| `finance.departments.upsert` | Human approval required | Intentionally prohibited | - |
| `finance.erp_report` | Read-only | Intentionally prohibited | - |
| `finance.expenses.create` | Human approval required | Intentionally prohibited | - |
| `finance.expenses.delete` | Human approval required | Intentionally prohibited | - |
| `finance.expenses.get` | Read-only | Intentionally prohibited | - |
| `finance.expenses.list` | Read-only | Intentionally prohibited | - |
| `finance.expenses.summary` | Read-only | Intentionally prohibited | - |
| `finance.expenses.update` | Human approval required | Intentionally prohibited | - |
| `finance.installments.outstanding` | Read-only | Intentionally prohibited | - |
| `finance.invoices.document_link` | Read-only | Intentionally prohibited | - |
| `finance.invoices.get` | Read-only | Intentionally prohibited | - |
| `finance.invoices.list` | Read-only | Intentionally prohibited | - |
| `finance.marketplace` | Read-only | Intentionally prohibited | - |
| `finance.offline_summary` | Read-only | Read-only | - |
| `finance.opening_receivables.import` | Human approval required | Intentionally prohibited | - |
| `finance.purchase_orders.cancel` | Human approval required | Intentionally prohibited | - |
| `finance.purchase_orders.create` | Human approval required | Intentionally prohibited | - |
| `finance.purchase_orders.open` | Human approval required | Intentionally prohibited | - |
| `finance.purchase_orders.receive` | Human approval required | Intentionally prohibited | - |
| `finance.purchase_orders.update` | Human approval required | Intentionally prohibited | - |
| `finance.purchases.advance` | Human approval required | Intentionally prohibited | - |
| `finance.purchases.advance_allocate` | Human approval required | Intentionally prohibited | - |
| `finance.purchases.invoice` | Human approval required | Intentionally prohibited | - |
| `finance.purchases.pay` | Human approval required | Intentionally prohibited | - |
| `finance.purchases.refund` | Human approval required | Intentionally prohibited | - |
| `finance.purchases.return` | Human approval required | Intentionally prohibited | - |
| `finance.purchases.status` | Read-only | Intentionally prohibited | - |
| `finance.purchases.suppliers` | Read-only | Intentionally prohibited | - |
| `finance.purchases.suppliers.upsert` | Human approval required | Intentionally prohibited | - |
| `finance.quotations.convert` | Direct execution permitted | Intentionally prohibited | part needs approval: converting a quotation commits the business to the customer |
| `finance.quotations.get` | Read-only | Intentionally prohibited | - |
| `finance.quotations.list` | Read-only | Intentionally prohibited | - |
| `finance.quotations.lost` | Direct execution permitted | Intentionally prohibited | - |
| `finance.quotations.pdf` | Read-only | Intentionally prohibited | - |
| `finance.quotations.save` | Direct execution permitted | Intentionally prohibited | - |
| `finance.quotations.send` | Direct execution permitted | Intentionally prohibited | part needs approval: sending a quotation releases its prices to a customer |
| `finance.reconciliation` | Read-only | Intentionally prohibited | - |
| `finance.sales_report` | Read-only | Read-only | - |
| `finance.transactions` | Read-only | Read-only | - |
| `finance.vat.close_period` | Human approval required | Intentionally prohibited | - |
| `finance.vat.record_payment` | Available but currently disabled | Intentionally prohibited | gate SEDRA_ERP_VAT_PAYMENT_EMITTER; 409 vat_payment_disabled (fail closed, in preview too) |
| `inventory.levels.bulk_set` | Direct execution permitted | Intentionally prohibited | - |
| `inventory.levels.export` | Read-only | Read-only | - |
| `inventory.levels.list` | Read-only | Read-only | - |
| `inventory.levels.set` | Direct execution permitted | Intentionally prohibited | - |
| `inventory.stock_locations.list` | Read-only | Read-only | - |
| `knowledge.fetch` | Read-only | Read-only | - |
| `knowledge.search` | Read-only | Read-only | - |
| `locations.address.set` | Direct execution permitted | Intentionally prohibited | - |
| `marketplace.participants.approve` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Marketplace operator decisions (admitting, suspending, moderating sellers) are made by people in the Sedra app. |
| `marketplace.payouts.summary` | Read-only | Read-only | - |
| `marketplace.vendor_orders.list` | Read-only | Read-only | - |
| `marketplace.vendors.list` | Read-only | Intentionally prohibited | - |
| `marketplace.vendors.set_commission` | Intentionally prohibited | Intentionally prohibited | scope payments:sensitive is not part of this access level (ai-authorization.ts presetScopes; payments:sensitive is never granted to assistants); Needs scope payments:sensitive |
| `marketplace.vendors.set_status` | Direct execution permitted | Intentionally prohibited | part needs approval: suspending or reactivating a vendor |
| `media.crop` | Direct execution permitted | Intentionally prohibited | - |
| `media.delete` | Direct execution permitted | Intentionally prohibited | - |
| `media.get` | Read-only | Read-only | - |
| `media.import_attachment` | Direct execution permitted | Intentionally prohibited | - |
| `media.import_url` | Direct execution permitted | Intentionally prohibited | - |
| `media.library.get` | Read-only | Read-only | - |
| `media.library.search` | Read-only | Read-only | - |
| `media.replace_in_draft` | Direct execution permitted | Intentionally prohibited | - |
| `media.search` | Read-only | Read-only | - |
| `media.unused` | Read-only | Read-only | - |
| `media.update` | Direct execution permitted | Intentionally prohibited | - |
| `media.upload_url.create` | Direct execution permitted | Intentionally prohibited | - |
| `media.usage` | Read-only | Read-only | - |
| `memory.activity.list` | Read-only | Read-only | - |
| `memory.assignments.list` | Read-only | Read-only | - |
| `memory.assignments.save` | Direct execution permitted | Intentionally prohibited | - |
| `memory.context` | Read-only | Read-only | - |
| `memory.decisions.decide` | Human approval required | Intentionally prohibited | - |
| `memory.decisions.list` | Read-only | Read-only | - |
| `memory.decisions.propose` | Direct execution permitted | Intentionally prohibited | - |
| `memory.entries.archive` | Direct execution permitted | Intentionally prohibited | - |
| `memory.entries.confirm` | Human approval required | Intentionally prohibited | - |
| `memory.entries.get` | Read-only | Read-only | - |
| `memory.entries.search` | Read-only | Read-only | - |
| `memory.entries.write` | Direct execution permitted | Intentionally prohibited | - |
| `memory.handoff.write` | Direct execution permitted | Intentionally prohibited | - |
| `memory.objectives.list` | Read-only | Read-only | - |
| `memory.objectives.progress` | Read-only | Read-only | - |
| `memory.objectives.save` | Direct execution permitted | Intentionally prohibited | - |
| `memory.objectives.set_status` | Human approval required | Intentionally prohibited | - |
| `memory.plans.decide` | Human approval required | Intentionally prohibited | - |
| `memory.plans.get` | Read-only | Read-only | - |
| `memory.plans.list` | Read-only | Read-only | - |
| `memory.plans.save` | Direct execution permitted | Intentionally prohibited | - |
| `memory.policies.check` | Read-only | Read-only | - |
| `memory.policies.decide` | Human approval required | Intentionally prohibited | - |
| `memory.policies.list` | Read-only | Read-only | - |
| `memory.policies.save` | Direct execution permitted | Intentionally prohibited | - |
| `memory.recommendations.list` | Read-only | Read-only | - |
| `memory.recommendations.propose` | Direct execution permitted | Intentionally prohibited | - |
| `memory.recommendations.respond` | Human approval required | Intentionally prohibited | - |
| `memory.reviews.complete` | Human approval required | Intentionally prohibited | - |
| `memory.reviews.get` | Read-only | Read-only | - |
| `memory.reviews.list` | Read-only | Read-only | - |
| `memory.reviews.prepare` | Direct execution permitted | Intentionally prohibited | - |
| `memory.settings.get` | Read-only | Read-only | - |
| `memory.settings.set` | Human approval required | Intentionally prohibited | - |
| `office.ai_run.start` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Starting a Sedra AI run spends the business's AI credits; a manager or owner starts it (or approves it) in the Sedra app. |
| `office.ai_usage` | Read-only | Intentionally prohibited | - |
| `office.assignment.report` | Direct execution permitted | Intentionally prohibited | - |
| `office.assignments.cancel` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Cancelling Sedra AI work is a manager's or owner's decision in the Sedra app; assistants update their own tasks with memory.assignments.save. |
| `office.assignments.create` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Starting Sedra's own AI work spends the business's AI credits; a manager or owner starts it in the Sedra app. Assistants plan work with memory.assignments.save. |
| `office.assignments.retry` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Sedra never retries expensive or non-idempotent work automatically; a manager or owner decides each retry in the Sedra app. |
| `office.feed` | Read-only | Read-only | - |
| `office.personalisation.get` | Read-only | Read-only | - |
| `office.personalisation.set` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Specialists' names and looks are the merchant's own choice, made in the Sedra app. |
| `operations.activity` | Read-only | Intentionally prohibited | - |
| `operations.audit_log` | Read-only | Intentionally prohibited | - |
| `operations.failed` | Read-only | Read-only | - |
| `orders.accept` | Direct execution permitted | Intentionally prohibited | - |
| `orders.cancel` | Human approval required | Intentionally prohibited | - |
| `orders.create` | Direct execution permitted | Intentionally prohibited | - |
| `orders.customer_requests.decide` | Human approval required | Intentionally prohibited | - |
| `orders.customer_requests.get` | Read-only | Read-only | - |
| `orders.customer_requests.list` | Read-only | Read-only | - |
| `orders.customer_requests.update` | Direct execution permitted | Intentionally prohibited | - |
| `orders.delivery_location.get` | Read-only | Intentionally prohibited | - |
| `orders.delivery.mark_delivered` | Direct execution permitted | Intentionally prohibited | - |
| `orders.fulfillment.create` | Direct execution permitted | Intentionally prohibited | - |
| `orders.get` | Read-only | Read-only | - |
| `orders.list` | Read-only | Read-only | - |
| `orders.note.update` | Direct execution permitted | Intentionally prohibited | - |
| `orders.prepare` | Direct execution permitted | Intentionally prohibited | - |
| `orders.ready` | Direct execution permitted | Intentionally prohibited | - |
| `orders.refund` | Intentionally prohibited | Intentionally prohibited | scope payments:sensitive is not part of this access level (ai-authorization.ts presetScopes; payments:sensitive is never granted to assistants); Needs scope payments:sensitive |
| `orders.returns.confirm_receipt` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Physical receipt is confirmed by a person who holds the goods and the explicit permission orders.returns.receive; AI assistants cannot confirm it and there is no proposal path (owner decision 2026-12-23). |
| `orders.shipment.create` | Direct execution permitted | Intentionally prohibited | - |
| `participation.apply` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Joining a marketplace is a commercial commitment made by the owner in the Sedra app. |
| `participation.leave` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Leaving a marketplace ends a commercial relationship; done by the owner in the Sedra app. |
| `participation.list` | Read-only | Read-only | - |
| `participation.listings.list` | Read-only | Read-only | - |
| `participation.listings.submit` | Direct execution permitted | Intentionally prohibited | - |
| `participation.listings.unpublish` | Direct execution permitted | Intentionally prohibited | - |
| `participation.marketplaces.list` | Read-only | Read-only | - |
| `payments.accounts.list` | Read-only | Intentionally prohibited | - |
| `payments.capture_resolutions.approve` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Deciding an uncertain capture takes a second signed-in person; AI assistants can only propose (payments.capture_resolutions.propose). |
| `payments.capture_resolutions.list` | Read-only | Intentionally prohibited | - |
| `payments.capture_resolutions.propose` | Human approval required | Intentionally prohibited | - |
| `payments.capture_resolutions.reject` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Deciding an uncertain capture is a person's judgement; AI assistants can only propose (payments.capture_resolutions.propose). |
| `payments.confirm` | Human approval required | Intentionally prohibited | - |
| `payments.offline_methods.get` | Read-only | Read-only | - |
| `payments.offline_methods.set` | Human approval required | Intentionally prohibited | - |
| `payments.paid_session.complete` | Human approval required | Intentionally prohibited | - |
| `payments.record` | Human approval required | Intentionally prohibited | - |
| `payments.records.attach` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Payment receipts are private documents downloaded by authorized staff in the Sedra app. |
| `payments.records.list` | Read-only | Read-only | - |
| `payments.refund_external_confirm` | Human approval required | Intentionally prohibited | - |
| `payments.refund_record` | Human approval required | Intentionally prohibited | - |
| `payments.refund_record_external` | Human approval required | Intentionally prohibited | - |
| `payments.reverse` | Human approval required | Intentionally prohibited | - |
| `payments.summary` | Read-only | Intentionally prohibited | - |
| `platform.capabilities` | Read-only | Read-only | - |
| `platform.whoami` | Read-only | Read-only | - |
| `promotions.create` | Direct execution permitted | Intentionally prohibited | part needs approval: creating an active promotion |
| `promotions.delete` | Human approval required | Intentionally prohibited | - |
| `promotions.list` | Read-only | Read-only | - |
| `promotions.performance` | Read-only | Read-only | - |
| `promotions.set_status` | Direct execution permitted | Intentionally prohibited | part needs approval: activating a promotion |
| `promotions.update` | Direct execution permitted | Intentionally prohibited | part needs approval: making an active promotion larger or longer |
| `reports.business_overview` | Read-only | Read-only | - |
| `reports.compare_businesses` | Read-only | Read-only | - |
| `reports.daily_briefing` | Read-only | Read-only | - |
| `reports.inventory` | Read-only | Read-only | - |
| `reports.product_performance` | Read-only | Read-only | - |
| `reports.sales_by_channel` | Read-only | Read-only | - |
| `reports.sales_summary` | Read-only | Read-only | - |
| `storefront.content.get` | Read-only | Read-only | - |
| `storefront.content.update` | Direct execution permitted | Intentionally prohibited | - |
| `subscription.cancel` | Intentionally prohibited | Intentionally prohibited | scope payments:sensitive is not part of this access level (ai-authorization.ts presetScopes; payments:sensitive is never granted to assistants); Needs scope payments:sensitive |
| `subscription.change` | Intentionally prohibited | Intentionally prohibited | scope payments:sensitive is not part of this access level (ai-authorization.ts presetScopes; payments:sensitive is never granted to assistants); Needs scope payments:sensitive |
| `subscription.get` | Read-only | Intentionally prohibited | - |
| `support.ai.set` | Intentionally prohibited | Intentionally prohibited | people permission support.reply (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Needs the business permission support.reply |
| `support.conversations.create` | Intentionally prohibited | Intentionally prohibited | people permission support.reply (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Needs the business permission support.reply |
| `support.conversations.escalate` | Intentionally prohibited | Intentionally prohibited | people permission support.manage (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Needs the business permission support.manage |
| `support.conversations.get` | Read-only | Read-only | - |
| `support.conversations.list` | Read-only | Read-only | - |
| `support.conversations.triage` | Intentionally prohibited | Intentionally prohibited | people permission support.reply (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Needs the business permission support.reply |
| `support.conversations.update` | Intentionally prohibited | Intentionally prohibited | people permission support.reply (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Needs the business permission support.reply |
| `support.drafts.discard` | Intentionally prohibited | Intentionally prohibited | people permission support.reply (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Needs the business permission support.reply |
| `support.drafts.send` | Intentionally prohibited | Intentionally prohibited | people permission support.reply (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Needs the business permission support.reply |
| `support.messages.send` | Direct execution permitted | Intentionally prohibited | - |
| `support.messages.update` | Intentionally prohibited | Intentionally prohibited | people permission support.reply (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Needs the business permission support.reply |
| `support.settings.get` | Intentionally prohibited | Intentionally prohibited | people permission support.view (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Needs the business permission support.view |
| `support.settings.set` | Intentionally prohibited | Intentionally prohibited | people permission support.manage (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval); Needs the business permission support.manage |
| `tax.registration.get` | Read-only | Intentionally prohibited | - |
| `team.invitations.create` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Team membership and permissions are changed by people only (privilege escalation). |
| `team.invitations.list` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Team membership and permissions are changed by people only (privilege escalation). |
| `team.invitations.revoke` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Team membership and permissions are changed by people only (privilege escalation). |
| `team.members.list` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Team member contact details stay with people; AI sees the team only through activity history. |
| `team.members.remove` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Team membership and permissions are changed by people only (privilege escalation). |
| `team.members.set_role` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Team membership and permissions are changed by people only (privilege escalation). |
| `team.permissions.list` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Team membership and permissions are changed by people only (privilege escalation). |
| `team.permissions.set` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Team membership and permissions are changed by people only (privilege escalation). |
| `tenant.config.get` | Read-only | Read-only | - |
| `tenants.list` | Read-only | Read-only | - |
| `website.apply_template` | Direct execution permitted | Intentionally prohibited | - |
| `website.design.get` | Read-only | Read-only | - |
| `website.design.update` | Direct execution permitted | Intentionally prohibited | - |
| `website.diff` | Read-only | Read-only | - |
| `website.discard_draft` | Direct execution permitted | Intentionally prohibited | part needs approval: Discarding the draft throws away unpublished work and cannot be undone |
| `website.editor.apply` | Direct execution permitted | Intentionally prohibited | - |
| `website.generation_schema` | Read-only | Read-only | - |
| `website.get` | Read-only | Read-only | - |
| `website.media.assign` | Direct execution permitted | Intentionally prohibited | - |
| `website.media.slots` | Read-only | Read-only | - |
| `website.preview_link` | Direct execution permitted | Intentionally prohibited | - |
| `website.preview_render` | Read-only | Intentionally prohibited | - |
| `website.publish` | Human approval required | Intentionally prohibited | - |
| `website.republish` | Human approval required | Intentionally prohibited | - |
| `website.rollback` | Human approval required | Intentionally prohibited | - |
| `website.schedule_publish` | Human approval required | Intentionally prohibited | - |
| `website.schedule.cancel` | Direct execution permitted | Intentionally prohibited | part needs approval: Cancelling removes a scheduled publish a person approved |
| `website.schedule.get` | Read-only | Read-only | - |
| `website.schema` | Read-only | Read-only | - |
| `website.status` | Read-only | Read-only | - |
| `website.themes.favourite` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Favourite themes are a person's own shortlist in the Sedra app; AI assistants browse themes with website.themes.list and website.themes.get. |
| `website.themes.get` | Read-only | Read-only | - |
| `website.themes.list` | Read-only | Read-only | - |
| `website.unpublish` | Human approval required | Intentionally prohibited | - |
| `website.update_draft` | Direct execution permitted | Intentionally prohibited | - |
| `website.validate_draft` | Read-only | Intentionally prohibited | - |
| `website.versions.list` | Read-only | Read-only | - |
| `workforce.actions.get` | Read-only | Read-only | - |
| `workforce.actions.run` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Running a prepared action is a person's decision in the Sedra app; assistants read the state with workforce.actions.get and can only propose the same capability themselves. |
| `workforce.performance.get` | Read-only | Read-only | - |
| `workforce.performance.targets.set` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Targets are the merchant's own management decision in the Sedra app; assistants read them with workforce.performance.get. |
| `workforce.runs.list` | Read-only | Read-only | - |
| `workforce.skills.configure` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Which specialist skills run, and how, is the merchant's decision in the Sedra app; assistants read them with workforce.skills.list. |
| `workforce.skills.list` | Read-only | Read-only | - |
| `workforce.skills.run` | Intentionally prohibited | Intentionally prohibited | registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy); Starting a specialist's run is a manager's or owner's act in the Sedra app; assistants read the results with workforce.runs.list. |
| `workforce.specialists.status` | Read-only | Read-only | - |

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
| accounting | `accounting.setup_status` | yes (`GET accounting/setup`) | yes | yes | manager | - | - | http:accounting-overall-status, http:accounting-setup, http:commercial-entitlements |
| accounting | `accounting.supersede_blocked` | yes (invoke) | yes | no (exempt) | manager + vat.manage (default manager) | dry_run + idempotency | An accounting correction in a closed period is decided and made by a person in the Sedra app; AI assistants may read the blocked items in the bank_reconciliation report but never correct them. | http:erp-credit-note-period-closed, http:erp-supersede-atomic |
| accounting | `accounting.sync_status` | yes (invoke) | yes | yes | manager | - | - | http:accounting-overall-status |
| address | `address.resolve` | yes (invoke) | yes | yes | viewer | - | - | address |
| ai | `ai.device_tools.list` | yes (`GET ai/device-tools`) | yes | no (exempt) | viewer | - | Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. | - |
| ai | `ai.device_usage.record` | yes (`POST ai/device-usage`) | yes | no (exempt) | operator | dry_run + idempotency | Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. | - |
| ai | `ai.device_usage.summary` | yes (`GET ai/device-usage`) | yes | no (exempt) | viewer | - | Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. | - |
| ai | `ai.routing_policy` | yes (`GET ai/routing`) | yes | no (exempt) | viewer | - | Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools. | - |
| approvals | `approvals.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:approval-decision-audit, http:approval-uncertain-visibility, http:approvals-request-changes, http:customer-relationship-controls, http:mcp-chatgpt-agent-security, http:qa-approvals-isolation |
| approvals | `approvals.revise` | yes (invoke) | yes | yes | viewer | dry_run + idempotency | - | http:approval-binding, http:approvals-request-changes, http:mcp-read-only-connections |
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
| catalog | `catalog.prices.bulk_update` | yes (invoke) | yes | approval | manager | AI: approval | - | acceptance, http:approval-binding |
| catalog | `catalog.products.create` | yes (invoke) | yes | yes | operator | AI: approval for creating a product as published; dry_run + idempotency | - | acceptance, app, purchase-journey, qa-fixtures, http:approval-binding, http:business-activity, http:campaign-opportunities, http:checkout-payment-data, http:commercial-usage-limits, http:customer-block-enforcement, http:delivery-option-enforcement, http:erp-inventory-movement, http:inventory-bulk-update, http:knowledge-search, http:living-workforce, http:marketplace-auto-listing, http:mcp-chatgpt-agent-security, http:mcp-live-findings, http:merchant-return-receipt, http:payment-capture-concurrency, http:product-search, http:product-text-validate, http:production-metrics, http:public-registration, http:return-request-accept, http:returns-finance-analytics, http:sales-summary-returns, http:sandbox-payments-real-business, http:storefront-checkout-e2e, http:storefront-shopper-auth-e2e, http:subscription-lifecycle, http:tenant-isolation, http:variant-identifiers, http:vat-registration, http:website-content-safety |
| catalog | `catalog.products.delete` | yes (invoke) | yes | approval | manager | AI: approval | - | app, mcp, mcp-chatgpt, http:mcp-chatgpt-agent-security, http:production-metrics, http:tenant-isolation |
| catalog | `catalog.products.get` | yes (invoke) | yes | yes | viewer | - | - | acceptance, core, merchant-ai, qa-fixtures, http:approval-binding, http:knowledge-search, http:living-workforce, http:mcp-chatgpt-agent-security, http:variant-identifiers |
| catalog | `catalog.products.search` | yes (invoke) | yes | yes | viewer | - | - | acceptance, app, compat-check, core, merchant-ai, offline-payments, qa-fixtures, refund-proposals, storefront-render, http:apple-fm-contract, http:commercial-usage-limits, http:knowledge-search, http:mcp-chatgpt-agent-security, http:production-metrics, http:subscription-lifecycle, http:tenant-isolation, http:variant-identifiers |
| catalog | `catalog.products.update` | yes (invoke) | yes | yes | operator | AI: approval for publishing a product or changing the images of a published one; dry_run + idempotency | - | acceptance, app, http:approval-binding, http:knowledge-search, http:living-workforce, http:marketplace-auto-listing, http:mcp-chatgpt-agent-security, http:product-text-validate, http:tenant-isolation, http:variant-identifiers, http:website-content-safety |
| catalog | `catalog.products.validate_text` | yes (invoke) | yes | yes | operator | - | - | http:product-text-validate |
| catalog | `catalog.variants.create` | yes (invoke) | yes | yes | operator | AI: approval for new variants of a published product; dry_run + idempotency | - | core, merchant-ai, http:approval-binding, http:variant-identifiers |
| catalog | `catalog.variants.delete` | yes (invoke) | yes | approval | manager | AI: approval | - | core, merchant-ai |
| catalog | `catalog.variants.update` | yes (invoke) | yes | yes | operator | AI: approval for price changes; dry_run + idempotency | - | core, merchant-ai, http:variant-identifiers |
| checkout | `checkout.settings.get` | yes (`GET checkout-settings`, `GET vat`) | yes | yes | viewer | - | - | - |
| checkout | `checkout.settings.set` | yes (`POST checkout-settings`) | yes | proposal | manager | AI: approval, runs as the approving person | - | - |
| customers | `customers.business.create` | yes (`POST customers`) | yes | yes | manager | dry_run + idempotency | - | qa-fixtures, http:customer-classification, http:knowledge-search, http:mcp-read-only-connections |
| customers | `customers.contact.update` | yes (invoke) | yes | proposal | manager + customers.manage (default manager) | AI: approval, runs as the approving person | - | http:customer-contact-edit, http:customer-relationship-controls, http:mcp-read-only-connections |
| customers | `customers.get` | yes (`GET customers/[id]`) | yes | yes | viewer | - | - | merchant-ai, http:customer-block-enforcement, http:customer-classification, http:customer-relationship-controls, http:mcp-live-findings |
| customers | `customers.history` | yes (`GET customers/[id]/history`) | yes | yes | manager | - | - | http:customer-block-enforcement, http:customer-relationship-controls |
| customers | `customers.kind.set` | yes (`PUT customers/[id]/kind`, `POST customers/[id]/kind`) | yes | yes | manager | dry_run + idempotency | - | http:customer-classification, http:customer-relationship-controls, http:mcp-live-findings, http:mcp-read-only-connections |
| customers | `customers.list` | yes (invoke) | yes | yes | viewer | - | - | acceptance, app, compat-check, qa-fixtures, http:customer-classification, http:mcp-live-findings |
| customers | `customers.notes.update` | yes (`PATCH customers/[id]`, `POST customers/[id]`) | yes | no (people only) | operator + customers.notes (default manager) | dry_run + idempotency | Still listed as a tool for baseline compatibility (removing a published tool is a breaking change; hiding it is an owner decision), but every assistant call is refused with 403 missing_permission: they hold no people permissions | merchant-ai, http:customer-relationship-controls, http:mcp-read-only-connections |
| customers | `customers.relationship.set` | yes (`POST customers/[id]/relationship`) | yes | proposal | manager + customers.manage (default manager) | AI: approval, runs as the approving person | - | http:approval-binding, http:customer-block-enforcement, http:customer-relationship-controls, http:mcp-read-only-connections |
| customers | `customers.search` | yes (`GET customers`) | yes | yes | viewer | - | - | merchant-ai, http:mcp-live-findings |
| delivery | `delivery.options.create` | yes (invoke) | yes | yes | manager | AI: approval for adding an enabled delivery option; dry_run + idempotency | - | core, merchant-ai, http:approval-binding |
| delivery | `delivery.options.delete` | yes (invoke) | yes | yes | manager | AI: approval for removing a paid option while a cheaper one stays; dry_run + idempotency | - | core, merchant-ai |
| delivery | `delivery.options.list` | yes (invoke) | yes | yes | viewer | - | - | core, http:apple-fm-contract |
| delivery | `delivery.options.update` | yes (invoke) | yes | yes | manager | AI: approval for fee changes, enabling an option, or hiding a paid option while a cheaper one stays; dry_run + idempotency | - | core, merchant-ai, http:approval-binding, http:delivery-option-enforcement, http:return-request-accept |
| devices | `devices.config.update` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | - |
| devices | `devices.list` | yes (invoke) | yes | yes | viewer | - | - | acceptance, compat-check |
| devices | `devices.vends.list` | yes (invoke) | yes | yes | viewer | - | - | http:mcp-live-findings, http:vend-order-reference |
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
| finance | `finance.invoices.list` | yes (`GET finance/invoices`) | yes | yes | manager | - | - | http:knowledge-search |
| finance | `finance.marketplace` | yes (`GET reports/marketplace`) | yes | yes | manager | - | - | merchant-ai, http:vendor-seat-isolation |
| finance | `finance.offline_summary` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:report-complete-or-refused, http:vendor-seat-isolation |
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
| finance | `finance.sales_report` | yes (`GET reports/sales`) | yes | yes | viewer | - | - | merchant-ai, http:merchant-expenses, http:report-complete-or-refused, http:report-currency-grouping, http:vendor-seat-isolation |
| finance | `finance.transactions` | yes (`GET payments/transactions`, `GET reports/transactions`) | yes | yes | viewer | - | - | merchant-ai, http:vendor-seat-isolation |
| finance | `finance.vat.close_period` | yes (`POST finance/vat/periods`) | yes | proposal | viewer + vat.manage (default manager) | AI: approval, runs as the approving person | - | http:bank-allocation, http:commercial-entitlements, http:living-workforce |
| finance | `finance.vat.record_payment` | yes (`POST finance/vat/payments`) | yes | proposal | viewer + vat.manage (default manager) | AI: approval, runs as the approving person | - | - |
| inventory | `inventory.levels.bulk_set` | yes (`POST inventory/import`) | yes | yes | operator | dry_run + idempotency | - | http:erp-inventory-movement, http:inventory-bulk-update |
| inventory | `inventory.levels.export` | yes (`GET inventory/export`) | yes | yes | viewer | - | - | - |
| inventory | `inventory.levels.list` | yes (invoke) | yes | yes | viewer | - | - | acceptance, address, app, campaign-opportunities, customer-accounts, merchant-ai, offline-payments, purchase-journey, workforce-acceptance-production, http:apple-fm-contract, http:mcp-live-findings, http:public-registration |
| inventory | `inventory.levels.set` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | acceptance, address, app, customer-accounts, merchant-ai, offline-payments, purchase-journey, refund-proposals, workforce-acceptance-production, http:business-activity, http:erp-inventory-movement, http:living-workforce |
| inventory | `inventory.stock_locations.list` | yes (invoke) | yes | yes | viewer | - | - | acceptance, address, app, customer-accounts, merchant-ai, offline-payments, purchase-journey, refund-proposals |
| knowledge | `knowledge.fetch` | yes (invoke) | yes | yes | viewer | - | - | http:knowledge-search |
| knowledge | `knowledge.search` | yes (invoke) | yes | yes | viewer | - | - | http:knowledge-search, http:mcp-live-findings |
| locations | `locations.address.set` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | address |
| marketplace | `marketplace.participants.approve` | yes (invoke) | yes | no (exempt) | manager | AI: approval, runs as the approving person | Marketplace operator decisions (admitting, suspending, moderating sellers) are made by people in the Sedra app. | http:marketplace-application-approvals |
| marketplace | `marketplace.payouts.summary` | yes (invoke) | yes | yes | viewer | - | - | app, compat-check, http:report-complete-or-refused, http:report-currency-grouping, http:report-engine-vendor-incomplete, http:vendor-seat-isolation |
| marketplace | `marketplace.vendor_orders.list` | yes (invoke) | yes | yes | viewer | - | - | app, purchase-journey, http:vendor-seat-isolation |
| marketplace | `marketplace.vendors.list` | yes (`GET marketplace/operator/listings`, `GET marketplace/operator/participants`) | yes | yes | manager | - | - | app, compat-check, http:report-complete-or-refused, http:report-currency-grouping, http:report-engine-vendor-incomplete, http:vendor-seat-isolation |
| marketplace | `marketplace.vendors.set_commission` | yes (invoke) | yes | approval | manager | AI: approval | - | - |
| marketplace | `marketplace.vendors.set_status` | yes (invoke) | yes | yes | manager | AI: approval for suspending or reactivating a vendor; dry_run + idempotency | - | - |
| media | `media.crop` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:website-media |
| media | `media.delete` | yes (`DELETE media/[id]`) | yes | yes | manager | dry_run + idempotency | - | merchant-ai |
| media | `media.get` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| media | `media.import_attachment` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:website-media |
| media | `media.import_url` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | merchant-ai, http:media-hardening |
| media | `media.library.get` | yes (invoke) | yes | yes | viewer | - | - | - |
| media | `media.library.search` | yes (invoke) | yes | yes | viewer | - | - | - |
| media | `media.replace_in_draft` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | merchant-ai, http:website-content-safety, http:website-studio-security |
| media | `media.search` | yes (`GET media`) | yes | yes | viewer | - | - | merchant-ai |
| media | `media.unused` | yes (`POST media/cleanup/preview`) | yes | yes | viewer | - | - | merchant-ai |
| media | `media.update` | yes (`PATCH media/[id]`, `POST media/[id]`) | yes | yes | operator | dry_run + idempotency | - | merchant-ai |
| media | `media.upload_url.create` | yes (`POST media`) | yes | yes | operator | dry_run + idempotency | - | merchant-ai, http:media-hardening, http:website-media |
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
| memory | `memory.entries.search` | yes (invoke) | yes | yes | viewer | - | - | http:knowledge-search |
| memory | `memory.entries.write` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:knowledge-search, http:workspace-office-readiness |
| memory | `memory.handoff.write` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | - |
| memory | `memory.objectives.list` | yes (invoke) | yes | yes | viewer | - | - | http:knowledge-search, http:living-workforce |
| memory | `memory.objectives.progress` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.objectives.save` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:approval-binding, http:knowledge-search |
| memory | `memory.objectives.set_status` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | http:approval-binding |
| memory | `memory.plans.decide` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | http:approval-binding |
| memory | `memory.plans.get` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.plans.list` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.plans.save` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:approval-binding |
| memory | `memory.policies.check` | yes (invoke) | yes | yes | viewer | - | - | - |
| memory | `memory.policies.decide` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | - |
| memory | `memory.policies.list` | yes (invoke) | yes | yes | viewer | - | - | http:knowledge-search |
| memory | `memory.policies.save` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | http:knowledge-search |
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
| operations | `operations.activity` | yes (`GET activity`) | yes | yes | manager | - | - | http:approval-decision-audit |
| operations | `operations.audit_log` | yes (`GET ai/activity`) | yes | yes | manager | - | - | acceptance, core, http:approval-decision-audit, http:approval-uncertain-visibility |
| operations | `operations.failed` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:approval-uncertain-visibility |
| orders | `orders.accept` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | purchase-journey, workforce-acceptance-production, http:business-activity, http:living-workforce, http:order-preparation |
| orders | `orders.cancel` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | core, merchant-ai, purchase-journey, http:business-activity, http:credit-lock-cross-path, http:customer-requests, http:payment-capture-owner-rules, http:payment-webhook-lock, http:storefront-checkout-e2e |
| orders | `orders.create` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | core, merchant-ai, offline-payments, onboarding, onboarding-checklist-production, onboarding-qa-production, qa-fixtures, refund-proposals, http:account-deletion, http:customer-block-enforcement, http:erp-inventory-movement, http:return-request-accept, http:returns-finance-analytics, http:sales-summary-returns |
| orders | `orders.customer_requests.decide` | yes (invoke) | yes | proposal | manager | AI: approval, runs as the approving person | - | customer-accounts, http:customer-requests, http:return-request-accept |
| orders | `orders.customer_requests.get` | yes (invoke) | yes | yes | viewer | - | - | http:customer-requests |
| orders | `orders.customer_requests.list` | yes (invoke) | yes | yes | viewer | - | - | customer-accounts, http:customer-requests |
| orders | `orders.customer_requests.update` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | customer-accounts, http:customer-requests |
| orders | `orders.delivery_location.get` | yes (`GET orders/[id]/delivery-location`) | yes | yes | operator | - | - | address |
| orders | `orders.delivery.mark_delivered` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | purchase-journey, http:storefront-checkout-e2e |
| orders | `orders.fulfillment.create` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | acceptance, app, purchase-journey, http:erp-inventory-movement, http:order-amendment-credit-concurrency, http:return-request-accept, http:returns-finance-analytics, http:sales-summary-returns, http:storefront-checkout-e2e |
| orders | `orders.get` | yes (invoke) | yes | yes | viewer | - | - | acceptance, app, core, customer-accounts, gateways, merchant-ai, offline-payments, purchase-journey, qa-fixtures, refund-proposals, http:app-order-totals-paging, http:customer-block-enforcement, http:customer-requests, http:order-preparation, http:production-metrics, http:storefront-checkout-e2e, http:vendor-seat-isolation |
| orders | `orders.list` | yes (invoke) | yes | yes | viewer | - | - | compat-check, core, merchant-ai, onboarding, onboarding-checklist-production, onboarding-qa-production, purchase-journey, http:app-order-totals-paging, http:business-activity, http:customer-requests, http:living-workforce, http:mcp-live-findings, http:order-preparation, http:production-metrics, http:storefront-checkout-e2e |
| orders | `orders.note.update` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | merchant-ai, http:order-preparation |
| orders | `orders.prepare` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | purchase-journey, workforce-acceptance-production, http:living-workforce, http:order-preparation |
| orders | `orders.ready` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | purchase-journey, workforce-acceptance-production, http:living-workforce, http:order-preparation |
| orders | `orders.refund` | yes (invoke) | yes | approval | manager | AI: approval | - | acceptance, gateways, gateways-sandbox, purchase-journey, refund-proposals, http:act-as-business, http:credit-lock-cross-path, http:grouped-notifications, http:living-workforce, http:notification-archive, http:offline-refund-concurrency, http:refund-concurrency, http:tenant-isolation-p0 |
| orders | `orders.returns.confirm_receipt` | yes (invoke) | yes | no (exempt) | operator + orders.returns.receive (default owner) | dry_run + idempotency | Physical receipt is confirmed by a person who holds the goods and the explicit permission orders.returns.receive; AI assistants cannot confirm it and there is no proposal path (owner decision 2026-12-23). | http:merchant-return-receipt, http:return-request-accept, http:storefront-checkout-e2e |
| orders | `orders.shipment.create` | yes (invoke) | yes | yes | operator | dry_run + idempotency | - | merchant-ai, http:storefront-checkout-e2e |
| participation | `participation.apply` | yes (`POST marketplace/participations`) | yes | no (exempt) | owner | dry_run + idempotency | Joining a marketplace is a commercial commitment made by the owner in the Sedra app. | - |
| participation | `participation.leave` | yes (`POST marketplace/participations/[id]/withdraw`) | yes | no (exempt) | owner | dry_run + idempotency | Leaving a marketplace ends a commercial relationship; done by the owner in the Sedra app. | - |
| participation | `participation.list` | yes (`GET marketplace/participations`) | yes | yes | viewer | - | - | merchant-ai |
| participation | `participation.listings.list` | yes (`GET marketplace/listings`) | yes | yes | viewer | - | - | merchant-ai |
| participation | `participation.listings.submit` | yes (`POST marketplace/listings`) | yes | yes | manager | dry_run + idempotency | - | - |
| participation | `participation.listings.unpublish` | yes (`POST marketplace/listings/[id]/unpublish`) | yes | yes | manager | dry_run + idempotency | - | - |
| participation | `participation.marketplaces.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| payments | `payments.accounts.list` | yes (`GET payments/accounts`, `GET payments/accounts/[id]/events`) | yes | yes | manager | - | - | gateways-sandbox, payments |
| payments | `payments.capture_resolutions.approve` | yes (invoke) | yes | no (exempt) | viewer + payments.capture_resolve_approve (default owner) | dry_run + idempotency | Deciding an uncertain capture takes a second signed-in person; AI assistants can only propose (payments.capture_resolutions.propose). | http:payment-capture-owner-rules |
| payments | `payments.capture_resolutions.list` | yes (invoke) | yes | yes | manager | - | - | http:payment-capture-owner-rules |
| payments | `payments.capture_resolutions.propose` | yes (invoke) | yes | proposal | viewer + payments.capture_resolve_propose (default manager) | AI: approval, runs as the approving person | - | http:payment-capture-owner-rules |
| payments | `payments.capture_resolutions.reject` | yes (invoke) | yes | no (exempt) | viewer | dry_run + idempotency | Deciding an uncertain capture is a person's judgement; AI assistants can only propose (payments.capture_resolutions.propose). | http:payment-capture-owner-rules |
| payments | `payments.confirm` | yes (invoke) | yes | proposal | viewer + payments.confirm (default manager) | AI: approval, runs as the approving person | - | offline-payments, http:self-permissions |
| payments | `payments.offline_methods.get` | yes (`GET payments/offline-methods`) | yes | yes | viewer | - | - | merchant-ai |
| payments | `payments.offline_methods.set` | yes (`POST payments/offline-methods`) | yes | proposal | manager | AI: approval, runs as the approving person | - | merchant-ai, offline-payments, http:approval-decision-audit, http:qa-approvals-isolation, http:returns-finance-analytics, http:sales-summary-returns, http:storefront-checkout-e2e |
| payments | `payments.paid_session.complete` | yes (invoke) | yes | proposal | viewer + payments.complete_paid_session (default manager) | AI: approval, runs as the approving person | - | - |
| payments | `payments.record` | yes (invoke) | yes | proposal | viewer + payments.record (default manager) | AI: approval, runs as the approving person | - | merchant-ai, offline-payments, purchase-journey, qa-fixtures, refund-proposals, http:act-as-business, http:business-activity, http:customer-block-enforcement, http:offline-payments-reversal, http:returns-finance-analytics, http:sales-summary-returns, http:self-permissions |
| payments | `payments.records.attach` | yes (invoke) | yes | no (exempt) | viewer + payments.record (default manager) | dry_run + idempotency | Payment receipts are private documents downloaded by authorized staff in the Sedra app. | offline-payments |
| payments | `payments.records.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, offline-payments, refund-proposals, http:act-as-business, http:offline-payments-reversal |
| payments | `payments.refund_external_confirm` | yes (invoke) | yes | proposal | viewer + payments.refund_external_confirm (default owner) | AI: approval, runs as the approving person | - | http:external-refund-after-held-cancel, http:external-refund-independent-confirm, http:external-refund-record |
| payments | `payments.refund_record` | yes (invoke) | yes | proposal | viewer + payments.refund_record (default manager) | AI: approval, runs as the approving person | - | offline-payments, refund-proposals, http:approval-uncertain-visibility, http:customer-block-enforcement, http:offline-payments-reversal, http:returns-finance-analytics, http:sales-summary-returns, http:storefront-checkout-e2e |
| payments | `payments.refund_record_external` | yes (invoke) | yes | proposal | viewer + payments.refund_record_external (default manager) | AI: approval, runs as the approving person | - | http:external-refund-after-held-cancel, http:external-refund-independent-confirm, http:external-refund-record |
| payments | `payments.reverse` | yes (invoke) | yes | proposal | viewer + payments.reverse (default owner) | AI: approval, runs as the approving person | - | offline-payments, http:offline-payments-reversal, http:self-permissions |
| payments | `payments.summary` | yes (`GET payments/summary`) | yes | yes | manager | - | - | payments, http:report-currency-grouping |
| platform | `platform.capabilities` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai |
| platform | `platform.whoami` | yes (invoke) | yes | yes | viewer | - | - | app, qa-fixtures, http:commercial-entitlements |
| promotions | `promotions.create` | yes (invoke) | yes | yes | manager | AI: approval for creating an active promotion; dry_run + idempotency | - | app, merchant-ai, qa-fixtures, http:approval-binding, http:promotions-lifecycle |
| promotions | `promotions.delete` | yes (invoke) | yes | approval | manager | AI: approval | - | http:promotions-lifecycle |
| promotions | `promotions.list` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:promotions-lifecycle |
| promotions | `promotions.performance` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:report-complete-or-refused |
| promotions | `promotions.set_status` | yes (invoke) | yes | yes | manager | AI: approval for activating a promotion; dry_run + idempotency | - | merchant-ai, http:approval-binding, http:promotions-lifecycle |
| promotions | `promotions.update` | yes (invoke) | yes | yes | manager | AI: approval for making an active promotion larger or longer; dry_run + idempotency | - | http:approval-binding, http:promotions-lifecycle |
| reports | `reports.business_overview` | yes (`GET dashboard`) | yes | yes | viewer | - | - | merchant-ai, http:report-complete-or-refused, http:vendor-seat-isolation |
| reports | `reports.compare_businesses` | yes (invoke) | yes | yes | viewer | - | - | acceptance, compat-check, http:commercial-entitlements, http:mcp-chatgpt-agent-security, http:report-currency-grouping, http:report-exact-aggregation, http:vendor-seat-isolation |
| reports | `reports.daily_briefing` | yes (invoke) | yes | yes | viewer | - | - | app, http:mcp-live-findings, http:qa-approvals-isolation, http:report-currency-grouping, http:report-engine-vendor-incomplete, http:report-exact-aggregation, http:vendor-seat-isolation |
| reports | `reports.inventory` | yes (invoke) | yes | yes | viewer | - | - | compat-check, http:living-workforce, http:workforce-default-skills |
| reports | `reports.product_performance` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, http:report-complete-or-refused, http:report-currency-grouping, http:vendor-seat-isolation |
| reports | `reports.sales_by_channel` | yes (invoke) | yes | yes | viewer | - | - | app, compat-check, http:report-currency-grouping, http:vendor-seat-isolation |
| reports | `reports.sales_summary` | yes (invoke) | yes | yes | viewer | - | - | acceptance, app, compat-check, http:report-complete-or-refused, http:report-currency-grouping, http:report-currency-legacy-app, http:report-engine-vendor-incomplete, http:report-exact-aggregation, http:returns-finance-analytics, http:sales-summary-returns, http:vendor-seat-isolation |
| storefront | `storefront.content.get` | yes (invoke) | yes | yes | viewer | - | - | compat-check |
| storefront | `storefront.content.update` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | app, qa-fixtures, http:apple-fm-contract |
| subscription | `subscription.cancel` | yes (`POST subscription/cancel`) | yes | proposal | owner | AI: approval, runs as the approving person | - | http:subscription-lifecycle |
| subscription | `subscription.change` | yes (`POST subscription/change`) | yes | proposal | owner | AI: approval, runs as the approving person | - | http:subscription-lifecycle |
| subscription | `subscription.get` | yes (`GET subscription`) | yes | yes | manager | - | - | http:subscription-lifecycle, http:subscription-refunds-qa |
| support | `support.ai.set` | yes (`POST helpdesk/conversations/[id]/ai`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app. | - |
| support | `support.conversations.create` | yes (`POST helpdesk/conversations`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app. | qa-fixtures, http:knowledge-search |
| support | `support.conversations.escalate` | yes (`POST helpdesk/conversations/[id]/escalate`) | yes | no (people only) | viewer + support.manage (default manager) | dry_run + idempotency | Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app. | http:helpdesk-h2 |
| support | `support.conversations.get` | yes (`GET helpdesk/conversations/[id]`, `GET helpdesk/conversations/[id]/messages`) | yes | yes | viewer + support.view (default operator) | - | - | http:helpdesk-h2 |
| support | `support.conversations.list` | yes (`GET helpdesk/conversations`) | yes | yes | viewer + support.view (default operator) | - | AI assistants read (machine access). | http:knowledge-search |
| support | `support.conversations.triage` | yes (`POST helpdesk/conversations/[id]/triage`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app. | - |
| support | `support.conversations.update` | yes (`POST helpdesk/conversations/[id]`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app. | http:helpdesk-h2 |
| support | `support.drafts.discard` | yes (`POST helpdesk/drafts/[id]/discard`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app. | - |
| support | `support.drafts.send` | yes (`POST helpdesk/drafts/[id]/send`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app. | http:helpdesk-h2 |
| support | `support.messages.send` | yes (`POST helpdesk/conversations/[id]/messages`) | yes | yes | viewer + support.reply (default operator) | dry_run + idempotency | An AI assistant's call only creates a draft a person sends. | http:helpdesk-h1, http:helpdesk-h2 |
| support | `support.messages.update` | yes (`POST helpdesk/messages/[id]`) | yes | no (people only) | viewer + support.reply (default operator) | dry_run + idempotency | Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app. | - |
| support | `support.settings.get` | yes (`GET helpdesk/settings`) | yes | no (people only) | viewer + support.view (default operator) | - | Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app. | - |
| support | `support.settings.set` | yes (`POST helpdesk/settings`) | yes | no (people only) | viewer + support.manage (default manager) | dry_run + idempotency | Not offered to assistants (they hold no people permissions; a call is refused with 403 missing_permission). People use it in the Sedra app. | - |
| tax | `tax.registration.get` | yes (`GET vat/history`) | yes | yes | manager | - | The registration number is a format check, not verified by the authority. | - |
| team | `team.invitations.create` | yes (invoke) | yes | no (exempt) | owner | dry_run + idempotency | Team membership and permissions are changed by people only (privilege escalation). | account-deletion, app, booking, core, helpdesk, mcp, mcp-chatgpt, mcp-oauth, offline-payments, onboarding, onboarding-checklist-production, onboarding-qa-production, payments, qa-credentials-reissue, qa-fixtures, refund-proposals |
| team | `team.invitations.list` | yes (invoke) | yes | no (exempt) | owner | - | Team membership and permissions are changed by people only (privilege escalation). | - |
| team | `team.invitations.revoke` | yes (invoke) | yes | no (exempt) | owner | dry_run + idempotency | Team membership and permissions are changed by people only (privilege escalation). | - |
| team | `team.members.list` | yes (invoke) | yes | no (exempt) | owner | - | Team member contact details stay with people; AI sees the team only through activity history. | app, compat-check, core, mcp-oauth, offline-payments, payments |
| team | `team.members.remove` | yes (invoke) | yes | no (exempt) | owner | dry_run + idempotency | Team membership and permissions are changed by people only (privilege escalation). | app, mcp-oauth, payments, http:account-deletion-job, http:account-deletion-races |
| team | `team.members.set_role` | yes (invoke) | yes | no (exempt) | owner | dry_run + idempotency | Team membership and permissions are changed by people only (privilege escalation). | core, merchant-ai, http:account-deletion-job, http:account-deletion-races |
| team | `team.permissions.list` | yes (invoke) | yes | no (exempt) | manager | - | Team membership and permissions are changed by people only (privilege escalation). | offline-payments |
| team | `team.permissions.set` | yes (invoke) | yes | no (exempt) | owner | dry_run + idempotency | Team membership and permissions are changed by people only (privilege escalation). | merchant-ai, offline-payments |
| tenant | `tenant.config.get` | yes (invoke) | yes | yes | viewer | - | - | compat-check, mcp-merchant-only-checks, http:apple-fm-contract, http:qa-scope, http:vendor-seat-isolation |
| tenants | `tenants.list` | yes (invoke) | yes | yes | viewer | - | - | acceptance, compat-check, mcp-merchant-only-checks, http:commercial-entitlements, http:mcp-chatgpt-agent-security, http:qa-scope, http:tenant-isolation |
| website | `website.apply_template` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | app, merchant-ai, http:sedra-default-theme, http:website-content-safety, http:website-design, http:website-existing-content, http:website-studio-security |
| website | `website.design.get` | yes (invoke) | yes | yes | viewer | - | - | http:website-design |
| website | `website.design.update` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | http:website-design |
| website | `website.diff` | yes (`GET website/diff`) | yes | yes | viewer | - | - | merchant-ai, storefront-render, website-editing |
| website | `website.discard_draft` | yes (`POST website/draft/discard`) | yes | yes | manager | AI: approval for Discarding the draft throws away unpublished work and cannot be undone; dry_run + idempotency | - | http:website-existing-content, http:website-studio-security |
| website | `website.editor.apply` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | http:website-editor |
| website | `website.generation_schema` | yes (invoke) | yes | yes | viewer | - | - | http:sedra-default-theme |
| website | `website.get` | yes (`GET website`) | yes | yes | viewer | - | - | compat-check, merchant-ai, storefront-render, website-editing |
| website | `website.media.assign` | yes (invoke) | yes | yes | manager | dry_run + idempotency | - | http:website-media |
| website | `website.media.slots` | yes (invoke) | yes | yes | viewer | - | - | http:website-media |
| website | `website.preview_link` | yes (`POST website/preview-token`) | yes | yes | manager | dry_run + idempotency | - | merchant-ai, purchase-journey, storefront-render, website-editing, http:mcp-read-only-connections |
| website | `website.preview_render` | yes (invoke) | yes | yes | manager | - | - | - |
| website | `website.publish` | yes (`POST website/publish`) | yes | approval | manager | AI: approval | - | mcp-merchant-only-checks, merchant-ai, storefront-render, website-editing, http:apple-fm-contract, http:approval-binding, http:website-content-safety, http:website-editor, http:website-studio-security |
| website | `website.republish` | yes (`POST website/republish`) | yes | approval | manager | AI: approval | - | http:website-existing-content, http:website-studio-security, http:website-unpublish |
| website | `website.rollback` | yes (`POST website/rollback`) | yes | approval | manager | AI: approval | - | merchant-ai, storefront-render |
| website | `website.schedule_publish` | yes (`POST website/schedule`) | yes | approval | manager | AI: approval | - | - |
| website | `website.schedule.cancel` | yes (`POST website/schedule/cancel`) | yes | yes | manager | AI: approval for Cancelling removes a scheduled publish a person approved; dry_run + idempotency | - | http:website-existing-content, http:website-studio-security |
| website | `website.schedule.get` | yes (`GET website/schedule`) | yes | yes | viewer | - | - | http:website-studio-security |
| website | `website.schema` | yes (invoke) | yes | yes | viewer | - | - | merchant-ai, website-editing, http:apple-fm-contract, http:sedra-default-theme |
| website | `website.status` | yes (`GET website/address`) | yes | yes | viewer | - | - | merchant-ai, http:website-unpublish |
| website | `website.themes.favourite` | yes (`PUT website/themes/[id]/favourite`, `DELETE website/themes/[id]/favourite`) | yes | no (exempt) | viewer | dry_run + idempotency | Favourite themes are a person's own shortlist in the Sedra app; AI assistants browse themes with website.themes.list and website.themes.get. | - |
| website | `website.themes.get` | yes (`GET website/themes/[id]`) | yes | yes | viewer | - | - | - |
| website | `website.themes.list` | yes (`GET website/themes`) | yes | yes | viewer | - | - | - |
| website | `website.unpublish` | yes (`POST website/unpublish`) | yes | approval | manager | AI: approval | - | app, http:website-unpublish |
| website | `website.update_draft` | yes (`POST website/draft`) | yes | yes | manager | dry_run + idempotency | - | merchant-ai, storefront-render, website-editing, http:apple-fm-contract, http:sedra-default-theme, http:website-content-safety, http:website-design, http:website-editor, http:website-existing-content, http:website-media, http:website-studio-security |
| website | `website.validate_draft` | yes (`POST website/validate`) | yes | yes | manager | - | - | app, website-editing, http:apple-fm-contract, http:website-design |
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
