import type { Actor } from "./authz"
import type { ApprovalClass, ApprovalPolicy, Capability, CapabilityContext } from "./registry"

/**
 * Declared approval classes (owner directive 2026-12-25: implement the undisputed permission classifications).
 *
 * One reviewed table, keyed by capability name, attached to each capability by defineCapability (registry.ts). Every capability
 * that is not a read has exactly one entry; reads have none (approval-policy-floor.unit.spec.ts pins both).
 *
 * What a row means, for a non-person identity (AI assistant, integration, device, workflow or native-AI actor):
 *  - direct         executes now; a part that needs approval stays expressed by the legacy `apiClientApproval`
 *  - approval       only creates an approval request (legacy `action: "sensitive"`, `humanApproval`, or an always-gated `apiClientApproval`)
 *  - human_only     refused to every machine (people do it in the app)
 *  - prohibited_ai  no AI identity may run or propose it (privilege, platform ledger release)
 * People are never narrowed by a class: they keep the legacy behaviour exactly.
 *
 * Rows whose proposed class differs from today's behaviour, or that wait for an owner decision, are declared at TODAY's class
 * and listed in approval-policy-pending.ts. A declared class can only become stricter without editing
 * __tests__/approval-policy-baseline.json (a loosening needs that edit and an owner decision reference).
 */
export const APPROVAL_POLICIES: Readonly<Record<string, ApprovalPolicy>> = {
  "accounting.acknowledge_unrecoverable": { class: "human_only", tags: ["ledger"], reason: "Gives up on a dead-lettered financial event; a person's accountability decision (already humanOnly, accounting.ts:142)." },
  "accounting.opening_balances.capture": { class: "approval", tags: ["ledger"], reason: "Opening balances set the ledger's starting position; proposal-only (humanApproval, flag erp_sync)." },
  "accounting.release_held": { class: "prohibited_ai", tags: ["ledger"], reason: "Platform administrators only, off unless allowlisted; not a merchant operation (accounting.ts:95)." },
  "accounting.requeue_event": { class: "human_only", tags: ["ledger"], reason: "People only (accounting.ts:132); touches the outbox to the ledger." },
  "accounting.resolve_rounding": { class: "human_only", tags: ["ledger"], reason: "Closing a ledger discrepancy is an accountant's decision (accounting.ts:241)." },
  "accounting.retry_failed": { class: "approval", tags: ["ledger"], reason: "Re-sends financial events to the ledger; existing sensitive approval (accounting.ts:61)." },
  "accounting.setup_configure": { class: "approval", tags: ["ledger"], reason: "Fiscal year start and books start date; hard to undo, proposal-only (accounting-setup.ts:12, flag off)." },
  "accounting.supersede_blocked": { class: "human_only", tags: ["ledger"], reason: "Correction inside a closed period is an accountant's decision (accounting.ts:152)." },
  "ai.device_usage.record": { class: "human_only", tags: [], reason: "Device telemetry written by the signed-in app (apple-fm.ts:94, rateBucket); not an assistant operation." },
  "approvals.revise": { class: "direct", tags: [], reason: "Only re-proposes (pipeline mustPropose, approval-revisions.ts:157-200); the revision always waits for a person. It is the propose scope in practice." },
  "bookings.approve": { class: "direct", tags: [], reason: "Commits the business to a customer's request; reversible only by a cancellation that refunds." },
  "bookings.assign": { class: "direct", tags: [], reason: "Moves a slot to another free staff member; routine, reversible." },
  "bookings.cancel": { class: "human_only", tags: ["destructive"], reason: "Cancels and refunds online payments: already humanOnly; assistants use bookings.cancel_request (bookings.ts:427)." },
  "bookings.cancel_request": { class: "approval", tags: ["destructive"], reason: "Existing sensitive proposal (bookings.ts:438)." },
  "bookings.check_in": { class: "direct", tags: [], reason: "Routine arrival marker." },
  "bookings.complete": { class: "direct", tags: [], reason: "Routine; terminal but no money moves." },
  "bookings.confirm": { class: "direct", tags: [], reason: "Confirms a hold. accept_policy=true records the customer's acceptance of fee terms (booking/engine.ts:270-288); an assistant must never supply it." },
  "bookings.exceptions.add": { class: "direct", tags: [], reason: "Time off or holiday: reversible; existing bookings are reported, not cancelled." },
  "bookings.exceptions.remove": { class: "direct", tags: ["destructive"], reason: "Restores availability." },
  "bookings.hold": { class: "direct", tags: [], reason: "Temporary reservation, auto-expires." },
  "bookings.locations.upsert": { class: "direct", tags: [], reason: "Business configuration, reversible." },
  "bookings.no_show": { class: "direct", tags: [], reason: "Terminal and adverse to the customer; paid deposits stay retained." },
  "bookings.note": { class: "direct", tags: [], reason: "Internal note." },
  "bookings.payment.record": { class: "human_only", tags: [], reason: "Already humanOnly; payments.record is the proposal route (bookings.ts:453)." },
  "bookings.reschedule": { class: "direct", tags: [], reason: "Changes a customer's appointment time; fee rules may apply." },
  "bookings.resources.upsert": { class: "direct", tags: [], reason: "Configuration." },
  "bookings.schedule.set": { class: "direct", tags: [], reason: "Replace semantics over availability that customers book against." },
  "bookings.services.upsert": { class: "direct", tags: [], reason: "Existing partial gate: money terms of an existing service, a visible new service or visibility need approval (bookings.ts:160-164)." },
  "bookings.staff.upsert": { class: "direct", tags: [], reason: "Configuration; user link must be an existing member (bookings.ts:213)." },
  "bookings.start": { class: "direct", tags: [], reason: "Routine." },
  "business.profile.update": { class: "direct", tags: [], reason: "Existing partial gate: public contact, brand, name or legal identity need approval (merchant-ops.ts:371-390); other fields stay direct." },
  "calendar.events.create": { class: "direct", tags: [], reason: "Private calendar entry." },
  "calendar.events.delete": { class: "direct", tags: ["destructive"], reason: "Own calendar only." },
  "calendar.preferences.set": { class: "direct", tags: [], reason: "Existing: max_discount_pct change needs a person (campaigns.ts:39)." },
  "campaigns.cancel": { class: "approval", tags: ["destructive"], reason: "Existing apiClientApproval always true (campaigns.ts:139)." },
  "campaigns.create": { class: "direct", tags: [], reason: "Draft only; scheduling is approval-gated." },
  "campaigns.opportunities.convert": { class: "direct", tags: [], reason: "Creates a DRAFT; nothing scheduled." },
  "campaigns.opportunities.dismiss": { class: "human_only", tags: [], reason: "humanOnly today (campaigns.ts:180); a merchant's own taste decision. Could relax to D (reversible) if the owner wants assistants to tidy opportunities." },
  "campaigns.preview_link": { class: "direct", tags: [], reason: "Private 24h preview." },
  "campaigns.retry": { class: "approval", tags: ["external_comm"], reason: "Existing apiClientApproval always true (campaigns.ts:147)." },
  "campaigns.schedule": { class: "approval", tags: ["external_comm", "publish"], reason: "Existing sensitive; approval bound to if_revision snapshot (campaigns.ts:330)." },
  "campaigns.update": { class: "direct", tags: [], reason: "Draft edit." },
  "catalog.categories.create": { class: "direct", tags: [], reason: "Additive." },
  "catalog.categories.update": { class: "direct", tags: [], reason: "Rename or hide; hiding a category removes it from the live storefront." },
  "catalog.prices.bulk_update": { class: "approval", tags: [], reason: "Existing sensitive with before/after preview and price_check re-validation (price-approval.ts)." },
  "catalog.products.create": { class: "direct", tags: [], reason: "Existing partial gate: creating as published needs approval (catalog.ts:194-200)." },
  "catalog.products.delete": { class: "approval", tags: ["destructive"], reason: "Existing sensitive (catalog.ts:337)." },
  "catalog.products.update": { class: "direct", tags: [], reason: "Existing gate: draft->published needs approval. Gap: unpublishing and editing a published product are direct and customer-visible." },
  "catalog.variants.create": { class: "direct", tags: [], reason: "Existing gate: new variants of a published product need approval (variants.ts:70)." },
  "catalog.variants.delete": { class: "approval", tags: ["destructive"], reason: "Existing sensitive (variants.ts:174)." },
  "catalog.variants.update": { class: "direct", tags: [], reason: "Existing gate: any price change needs approval (variants.ts:135), price_check re-validated at execution." },
  "checkout.settings.set": { class: "approval", tags: [], reason: "Existing humanApproval (merchant-ops.ts:454); guest checkout refused for everyone." },
  "customers.business.create": { class: "direct", tags: [], reason: "Creates a B2B customer; dedupes by CR/VAT. Routine for sales assistants." },
  "customers.contact.update": { class: "approval", tags: ["pii_change"], reason: "Existing humanApproval; customer-owned identities are refused (merchant-ops.ts:138)." },
  "customers.kind.set": { class: "direct", tags: ["pii_change"], reason: "Reclassification enables company invoicing; business details are financial identity." },
  "customers.notes.update": { class: "human_only", tags: [], reason: "Customer notes are free text about a person: withheld from assistants by default (permission customers.notes.read/write, new). Refused to machines today. If the owner enables it, an assistant may only propose an append (class A)." },
  "customers.relationship.set": { class: "approval", tags: ["pii_change"], reason: "Split: block/unblock stays a proposal. marketing_consent and communication_preferences (consent-affecting) are not an assistant's to change (coordinator item 3): field rule prohibits them for machines." },
  "delivery.options.create": { class: "direct", tags: [], reason: "Existing gate: enabled creation needs approval (delivery.ts:127)." },
  "delivery.options.delete": { class: "direct", tags: ["destructive"], reason: "Existing gate only when removing a paid option leaves a cheaper one (delivery.ts:239)." },
  "delivery.options.update": { class: "direct", tags: [], reason: "Existing gate: fee change, enabling, hiding a paid option while a cheaper one stays (delivery.ts:178)." },
  "devices.config.update": { class: "direct", tags: [], reason: "Display message is harmless; maintenance mode takes a physical device out of service. Hardware/dispense/safety are not reachable (commerce-ops.ts:429)." },
  "domains.add": { class: "human_only", tags: [], reason: "Binding a public hostname has cost and takeover risk; matches EX.domainOwner (mcp-coverage.ts). minRole owner already keeps OAuth assistants out." },
  "domains.check": { class: "direct", tags: [], reason: "Re-checks DNS/SSL status; no persistent change." },
  "finance.assets.acquire": { class: "approval", tags: ["ledger"], reason: "Fixed asset purchase recorded in the ledger; existing humanApproval (proposal-only; approver runs it under their own permission) (banking.ts:95)." },
  "finance.bank.allocate": { class: "approval", tags: ["ledger"], reason: "Bank matching changes reconciliation; proposal-only, flag off." },
  "finance.bank.allocation.correct": { class: "approval", tags: ["ledger"], reason: "Replaces allocation items; proposal-only, flag off." },
  "finance.bank.allocation.reverse": { class: "approval", tags: ["money"], reason: "Owner-level proposal (minRole owner keeps OAuth assistants out)." },
  "finance.bank.clear": { class: "approval", tags: ["ledger"], reason: "Marks payments cleared by the bank; existing humanApproval (proposal-only; approver runs it under their own permission) (purchasing.ts:172)." },
  "finance.bank_accounts.upsert": { class: "approval", tags: ["ledger"], reason: "Bank details are credentials-adjacent financial data." },
  "finance.bank_statements.import": { class: "approval", tags: ["ledger"], reason: "Bulk financial import." },
  "finance.budgets.set": { class: "approval", tags: [], reason: "Budget figure in the books." },
  "finance.cost_centers.upsert": { class: "approval", tags: [], reason: "Accounting master data; keeping A (never weaken a ledger write silently)." },
  "finance.departments.upsert": { class: "approval", tags: [], reason: "As cost centers." },
  "finance.expenses.create": { class: "approval", tags: ["ledger"], reason: "Records a business expense (expenses.ts:31)." },
  "finance.expenses.delete": { class: "approval", tags: ["destructive", "ledger"], reason: "Deletion in books; soft delete." },
  "finance.expenses.update": { class: "approval", tags: ["ledger"], reason: "Correction to booked expense." },
  "finance.opening_receivables.import": { class: "approval", tags: ["ledger"], reason: "Bulk ledger import." },
  "finance.purchase_orders.cancel": { class: "approval", tags: ["destructive", "ledger"], reason: "Cancels a purchase order; proposal-only (purchasing.ts)." },
  "finance.purchase_orders.create": { class: "approval", tags: ["ledger"], reason: "Creates a draft purchase order; proposal-only (purchasing.ts)." },
  "finance.purchase_orders.open": { class: "approval", tags: ["ledger"], reason: "Commits the business to a purchase order; proposal-only (purchasing.ts)." },
  "finance.purchase_orders.receive": { class: "approval", tags: ["ledger"], reason: "Records goods received; proposal-only (purchasing.ts)." },
  "finance.purchase_orders.update": { class: "approval", tags: ["ledger"], reason: "Changes a draft purchase order; proposal-only (purchasing.ts)." },
  "finance.purchases.advance": { class: "approval", tags: ["ledger"], reason: "Supplier money or document in the ledger; proposal-only (purchasing.ts)." },
  "finance.purchases.advance_allocate": { class: "approval", tags: ["ledger"], reason: "Supplier money or document in the ledger; proposal-only (purchasing.ts)." },
  "finance.purchases.invoice": { class: "approval", tags: ["ledger"], reason: "Supplier money or document in the ledger; proposal-only (purchasing.ts)." },
  "finance.purchases.pay": { class: "approval", tags: ["ledger"], reason: "Supplier money or document in the ledger; proposal-only (purchasing.ts)." },
  "finance.purchases.refund": { class: "approval", tags: ["money"], reason: "Supplier money or document in the ledger; proposal-only (purchasing.ts)." },
  "finance.purchases.return": { class: "approval", tags: ["ledger"], reason: "Supplier money or document in the ledger; proposal-only (purchasing.ts)." },
  "finance.purchases.suppliers.upsert": { class: "approval", tags: ["ledger"], reason: "Supplier details feed payments." },
  "finance.quotations.convert": { class: "approval", tags: ["ledger"], reason: "Existing apiClientApproval always true (finance-quotations.ts:79): converting commits the business." },
  "finance.quotations.lost": { class: "direct", tags: [], reason: "Status of an own prospect; machineAccess today." },
  "finance.quotations.save": { class: "direct", tags: [], reason: "Draft only; sending is gated." },
  "finance.quotations.send": { class: "approval", tags: ["external_comm", "ledger"], reason: "Existing apiClientApproval always true (finance-quotations.ts:53): releases prices to a customer." },
  "finance.vat.close_period": { class: "approval", tags: ["declaration", "ledger"], reason: "A VAT return filing and period lock is a declaration (owner's human-only list). Today a proposal (banking.ts:52) that a person approves; recommended to become human-only with the proposal route removed from assistants." },
  "finance.vat.record_payment": { class: "approval", tags: ["ledger"], reason: "Money paid to/received from tax authority; proposal-only, flag off." },
  "inventory.levels.bulk_set": { class: "direct", tags: [], reason: "Stock counts and receipts are routine, but 500 rows of absolute values can zero a catalogue. KIND table already labels it inventory_adjustment (approval-kinds.ts:16)." },
  "inventory.levels.set": { class: "direct", tags: [], reason: "Single stock count." },
  "locations.address.set": { class: "direct", tags: [], reason: "A wrong address misdirects customers; low volume." },
  "marketplace.participants.approve": { class: "human_only", tags: [], reason: "Operator decision; humanOnly and sensitive (marketplace.ts:73)." },
  "marketplace.vendors.set_commission": { class: "approval", tags: [], reason: "Money terms between operator and vendor (marketplace.ts:133)." },
  "marketplace.vendors.set_status": { class: "direct", tags: [], reason: "mcp-coverage.ts EX.operator states suspending sellers is a people decision, yet the capability is direct for assistants (marketplace.ts:116)." },
  "media.delete": { class: "direct", tags: ["destructive"], reason: "Refused while a website, version or product uses it; routine cleanup." },
  "media.import_url": { class: "direct", tags: [], reason: "Open-world fetch of a public https URL, deduplicated; additive." },
  "media.replace_in_draft": { class: "direct", tags: [], reason: "Draft-only." },
  "media.update": { class: "direct", tags: [], reason: "Metadata." },
  "media.upload_url.create": { class: "direct", tags: [], reason: "Single-use upload link." },
  "memory.assignments.save": { class: "direct", tags: [], reason: "Workspace write: provenance-tagged, unverified until a person confirms (task record)." },
  "memory.decisions.decide": { class: "approval", tags: [], reason: "A person's decision: assistant call becomes a proposal (humanApproval)." },
  "memory.decisions.propose": { class: "direct", tags: [], reason: "Workspace write: provenance-tagged, unverified until a person confirms (a proposed decision)." },
  "memory.entries.archive": { class: "direct", tags: [], reason: "Workspace write: provenance-tagged, unverified until a person confirms (archive a memory entry)." },
  "memory.entries.confirm": { class: "approval", tags: [], reason: "A person's decision: assistant call becomes a proposal (humanApproval)." },
  "memory.entries.write": { class: "direct", tags: [], reason: "Workspace write: provenance-tagged, unverified until a person confirms (unverified memory entry)." },
  "memory.handoff.write": { class: "direct", tags: [], reason: "Workspace write: provenance-tagged, unverified until a person confirms (handoff note)." },
  "memory.objectives.save": { class: "direct", tags: [], reason: "Workspace write: provenance-tagged, unverified until a person confirms (objective (proposed))." },
  "memory.objectives.set_status": { class: "approval", tags: [], reason: "A person's decision: assistant call becomes a proposal (humanApproval)." },
  "memory.plans.decide": { class: "approval", tags: [], reason: "A person's decision: assistant call becomes a proposal (humanApproval)." },
  "memory.plans.save": { class: "direct", tags: [], reason: "Workspace write: provenance-tagged, unverified until a person confirms (plan draft)." },
  "memory.policies.decide": { class: "approval", tags: [], reason: "A person's decision: assistant call becomes a proposal (humanApproval)." },
  "memory.policies.save": { class: "direct", tags: [], reason: "Workspace write: provenance-tagged, unverified until a person confirms (policy (proposed))." },
  "memory.recommendations.propose": { class: "direct", tags: [], reason: "Workspace write: provenance-tagged, unverified until a person confirms (recommendation)." },
  "memory.recommendations.respond": { class: "approval", tags: [], reason: "A person's decision: assistant call becomes a proposal (humanApproval)." },
  "memory.reviews.complete": { class: "approval", tags: [], reason: "A person's decision: assistant call becomes a proposal (humanApproval)." },
  "memory.reviews.prepare": { class: "direct", tags: [], reason: "Workspace write: provenance-tagged, unverified until a person confirms (review pack)." },
  "memory.settings.set": { class: "approval", tags: [], reason: "A person's decision: assistant call becomes a proposal (humanApproval)." },
  "office.ai_run.start": { class: "human_only", tags: [], reason: "Already humanOnly; spends reserved credits (office.ts:412)." },
  "office.assignment.report": { class: "direct", tags: [], reason: "Executor reports progress (office.ts:244)." },
  "office.assignments.cancel": { class: "human_only", tags: ["destructive"], reason: "Starts or schedules AI work that spends credits; humanOnly (office.ts)." },
  "office.assignments.create": { class: "human_only", tags: [], reason: "Starts or schedules AI work that spends credits; humanOnly (office.ts)." },
  "office.assignments.retry": { class: "human_only", tags: [], reason: "Starts or schedules AI work that spends credits; humanOnly (office.ts)." },
  "office.personalisation.set": { class: "human_only", tags: [], reason: "People-only UI personalisation (specialist-identity.ts:59)." },
  "orders.accept": { class: "direct", tags: [], reason: "Operator preparation step; no money, no stock (orders-preparation.ts)." },
  "orders.cancel": { class: "approval", tags: ["destructive"], reason: "Existing humanApproval (orders-manage.ts:144)." },
  "orders.create": { class: "direct", tags: [], reason: "Binding commercial commitment on a customer's behalf (items up to 50 x 999). An assistant must show the order to the user first." },
  "orders.customer_requests.decide": { class: "approval", tags: [], reason: "Existing humanApproval (customer-requests.ts:133)." },
  "orders.customer_requests.update": { class: "direct", tags: [], reason: "In-review marker and internal note only." },
  "orders.delivery.mark_delivered": { class: "direct", tags: [], reason: "Routine fulfilment step." },
  "orders.fulfillment.create": { class: "direct", tags: [], reason: "Routine fulfilment; ERP emitter default off." },
  "orders.note.update": { class: "direct", tags: [], reason: "Internal note." },
  "orders.prepare": { class: "direct", tags: [], reason: "Operator preparation step; no money, no stock (orders-preparation.ts)." },
  "orders.ready": { class: "direct", tags: [], reason: "Operator preparation step; no money, no stock (orders-preparation.ts)." },
  "orders.refund": { class: "approval", tags: ["money"], reason: "Existing sensitive, scope payments:sensitive not granted to OAuth assistants (orders.ts:239)." },
  "orders.returns.confirm_receipt": { class: "human_only", tags: [], reason: "Owner decision 2026-12-23 on who confirms physical receipt (humanOnly, permission orders.returns.receive, return-receipt.ts:14)." },
  "orders.shipment.create": { class: "direct", tags: [], reason: "Marks shipped with tracking." },
  "participation.apply": { class: "human_only", tags: [], reason: "Owner-only commercial commitment (merchant-ops.ts:253)." },
  "participation.leave": { class: "human_only", tags: [], reason: "Ends a commercial relationship (merchant-ops.ts:262)." },
  "participation.listings.submit": { class: "direct", tags: [], reason: "Shared product; operator moderates." },
  "participation.listings.unpublish": { class: "direct", tags: ["publish"], reason: "Reversible." },
  "payments.confirm": { class: "approval", tags: ["money"], reason: "Standing owner rule: payment recording/confirmation/refund/reversal is proposal-only for AI (Confirms a recorded payment as checked.)" },
  "payments.offline_methods.set": { class: "approval", tags: ["money"], reason: "Offline payment method settings are on the sedra-mcp skill human-only list (payment accounts and offline method settings); today they are an approval for assistants. Tool stays listed (additive baseline) and answers human_only." },
  "payments.paid_session.complete": { class: "approval", tags: ["money"], reason: "Standing owner rule: payment recording/confirmation/refund/reversal is proposal-only for AI (Completes the order for a captured payment (reads provider, checks stock).)" },
  "payments.record": { class: "approval", tags: ["money"], reason: "Standing owner rule: payment recording/confirmation/refund/reversal is proposal-only for AI (Records money received offline.)" },
  "payments.records.attach": { class: "human_only", tags: ["money"], reason: "Private receipt/proof upload; humanOnly." },
  "payments.refund_external_confirm": { class: "approval", tags: ["money"], reason: "Standing owner rule: payment recording/confirmation/refund/reversal is proposal-only for AI (Confirms an externally recorded provider refund.)" },
  "payments.refund_record": { class: "approval", tags: ["money"], reason: "Standing owner rule: payment recording/confirmation/refund/reversal is proposal-only for AI (Records money given back offline.)" },
  "payments.refund_record_external": { class: "approval", tags: ["money"], reason: "Standing owner rule: payment recording/confirmation/refund/reversal is proposal-only for AI (Records a refund done at the provider.)" },
  "payments.reverse": { class: "approval", tags: ["money"], reason: "Standing owner rule: payment recording/confirmation/refund/reversal is proposal-only for AI (Reverses a recorded payment.)" },
  "promotions.create": { class: "direct", tags: [], reason: "Existing gate: creating an active promotion needs approval; draft is direct (commerce-ops.ts:59). Business policy gate (max discount) already blocks assistants (business-policy-gate.ts)." },
  "promotions.delete": { class: "approval", tags: ["destructive"], reason: "Existing sensitive." },
  "promotions.set_status": { class: "direct", tags: [], reason: "Existing gate: activation needs approval (commerce-ops.ts:220); deactivating/draft is direct." },
  "promotions.update": { class: "direct", tags: [], reason: "Existing gate: widening an active promotion needs approval (commerce-ops.ts:160)." },
  "storefront.content.update": { class: "direct", tags: [], reason: "DEPRECATED alias of website.update_draft; no longer writes live (commerce-ops.ts:361)." },
  "subscription.cancel": { class: "approval", tags: ["billing", "destructive"], reason: "Commercial commitment with Sedra and billing (subscriptions.ts:37). Owner-only, payments:sensitive; never offered to OAuth assistants. Recommend human-only for AI." },
  "subscription.change": { class: "approval", tags: ["billing"], reason: "Immediate prorated charge is money movement (subscriptions.ts:28)." },
  "support.ai.set": { class: "human_only", tags: [], reason: "Helpdesk: pauses or resumes Sedra's helpdesk assistant on a conversation. Machines never hold support.* permissions (permissions.ts:54); refused with 403 missing_permission (mcp-reconcile classifies prohibited)." },
  "support.conversations.create": { class: "human_only", tags: [], reason: "Helpdesk: starts a conversation (customer or Sedra support). Machines never hold support.* permissions (permissions.ts:54); refused with 403 missing_permission (mcp-reconcile classifies prohibited)." },
  "support.conversations.escalate": { class: "human_only", tags: [], reason: "Helpdesk: brings Sedra support into a customer conversation. Machines never hold support.* permissions (permissions.ts:54); refused with 403 missing_permission (mcp-reconcile classifies prohibited)." },
  "support.conversations.triage": { class: "human_only", tags: [], reason: "Helpdesk: re-runs classification (spends AI credits). Machines never hold support.* permissions (permissions.ts:54); refused with 403 missing_permission (mcp-reconcile classifies prohibited)." },
  "support.conversations.update": { class: "human_only", tags: [], reason: "Helpdesk: status, priority, tags, assignee. Machines never hold support.* permissions (permissions.ts:54); refused with 403 missing_permission (mcp-reconcile classifies prohibited)." },
  "support.drafts.discard": { class: "human_only", tags: ["destructive"], reason: "Helpdesk: discards a draft. Machines never hold support.* permissions (permissions.ts:54); refused with 403 missing_permission (mcp-reconcile classifies prohibited)." },
  "support.drafts.send": { class: "human_only", tags: [], reason: "Helpdesk: sends a draft to a customer. Machines never hold support.* permissions (permissions.ts:54); refused with 403 missing_permission (mcp-reconcile classifies prohibited)." },
  "support.messages.send": { class: "direct", tags: [], reason: "An assistant's call always creates a draft (helpdesk.ts:615-618); nothing is sent." },
  "support.messages.update": { class: "human_only", tags: [], reason: "Helpdesk: edits or deletes own message. Machines never hold support.* permissions (permissions.ts:54); refused with 403 missing_permission (mcp-reconcile classifies prohibited)." },
  "support.settings.set": { class: "human_only", tags: [], reason: "Helpdesk: sets the helpdesk AI mode (off/draft/auto). Machines never hold support.* permissions (permissions.ts:54); refused with 403 missing_permission (mcp-reconcile classifies prohibited)." },
  "team.invitations.create": { class: "prohibited_ai", tags: ["privilege"], reason: "Privilege escalation: never an AI operation (mcp-coverage EX.team; humanOnly)." },
  "team.invitations.revoke": { class: "prohibited_ai", tags: ["privilege"], reason: "Privilege escalation: never an AI operation (mcp-coverage EX.team; humanOnly)." },
  "team.members.remove": { class: "prohibited_ai", tags: ["destructive", "privilege"], reason: "Privilege escalation: never an AI operation (mcp-coverage EX.team; humanOnly)." },
  "team.members.set_role": { class: "prohibited_ai", tags: ["privilege"], reason: "Privilege escalation: never an AI operation (mcp-coverage EX.team; humanOnly)." },
  "team.permissions.set": { class: "prohibited_ai", tags: ["privilege"], reason: "Privilege escalation: never an AI operation (mcp-coverage EX.team; humanOnly)." },
  "website.apply_template": { class: "direct", tags: [], reason: "Builds a draft from real data; destroys unpublished draft edits." },
  "website.discard_draft": { class: "direct", tags: ["destructive"], reason: "Discard throws away unpublished edits; the published site is untouched." },
  "website.preview_link": { class: "direct", tags: [], reason: "Private preview." },
  "website.publish": { class: "approval", tags: ["publish"], reason: "Existing sensitive: publication is the owner's decision (website.ts)." },
  "website.republish": { class: "approval", tags: ["publish"], reason: "Existing sensitive: publication is the owner's decision (website.ts)." },
  "website.rollback": { class: "approval", tags: ["destructive", "publish"], reason: "Existing sensitive: publication is the owner's decision (website.ts)." },
  "website.schedule.cancel": { class: "direct", tags: ["destructive"], reason: "Cancels a pending publish; the live site never changes." },
  "website.schedule_publish": { class: "approval", tags: ["publish"], reason: "Existing sensitive: publication is the owner's decision (website.ts)." },
  "website.themes.favourite": { class: "human_only", tags: [], reason: "Per-person UI preference (humanOnly)." },
  "website.unpublish": { class: "approval", tags: ["destructive", "publish"], reason: "Existing sensitive: publication is the owner's decision (website.ts)." },
  "website.update_draft": { class: "direct", tags: [], reason: "Draft edits are the core assistant task; publication stays gated." },
  "workforce.actions.run": { class: "human_only", tags: [], reason: "humanOnly (workforce.ts); a person confirms a specialist's prepared action." },
  "workforce.performance.targets.set": { class: "human_only", tags: [], reason: "humanOnly (workforce.ts); a person confirms a specialist's prepared action." },
  "workforce.skills.configure": { class: "human_only", tags: [], reason: "humanOnly (workforce.ts); a person confirms a specialist's prepared action." },
  "workforce.skills.run": { class: "human_only", tags: [], reason: "humanOnly (workforce.ts); a person confirms a specialist's prepared action." },
}

/** Why a call is refused before any handler runs. */
export type ApprovalDenial = { reason: "human_only" | "ai_prohibited"; message: string }

/**
 * Class floor for non-person identities (and only for them): human_only and prohibited_ai capabilities are refused. People and
 * approved executions are never denied here. Runs after every pre-existing check (flags, scope, permission, role, plan, input),
 * so an existing refusal keeps its own reason; this is the backstop that no scope, flag or role can lift.
 */
export function approvalClassDenial(cap: Pick<Capability<any>, "approvalPolicy">, actor: Pick<Actor, "type">, approved: boolean): ApprovalDenial | null {
  if (approved || actor.type === "user") return null
  const cls = cap.approvalPolicy?.class
  if (cls === "human_only") return { reason: "human_only", message: "This operation is reserved for signed-in humans" }
  if (cls === "prohibited_ai") return { reason: "ai_prohibited", message: "This operation is never available to AI identities" }
  return null
}

/** A machine's call to a humanApproval capability: it only proposes, so it does not need the people permission (a person approves). */
export const isMachineProposal = (cap: Pick<Capability<any>, "humanApproval">, actor: Pick<Actor, "type">, approved: boolean) => !!cap.humanApproval && actor.type !== "user" && !approved

export type ApprovalDecision =
  | { mode: "execute" }
  /** `machineProposal`: a humanApproval capability proposed by a machine (the approver then runs it); selects the message text. */
  | { mode: "propose"; machineProposal: boolean }
  | ({ mode: "deny" } & ApprovalDenial)

/**
 * THE decision point for "does this call execute, or only create an approval request, or is it refused" (pipeline.invoke calls
 * it and nothing else decides). Strictest wins, never weaker than the legacy flags:
 *  1. an approved execution (decideApproval) runs;
 *  2. a non-person against human_only / prohibited_ai is denied;
 *  3. `action: "sensitive"` is an approval request for everyone (people keep that, owner decision 1 is open);
 *  4. `humanApproval` is an approval request for non-persons;
 *  5. for non-persons, class approval is an approval request, and otherwise the legacy part gate (`apiClientApproval.when`,
 *     evaluated lazily and only here) decides.
 * The input-dependent `when` runs only when nothing stricter already decided, exactly where the pipeline needed it before.
 */
export async function resolveApprovalDecision(a: { cap: Capability<any>; actor: Pick<Actor, "type">; ctx: CapabilityContext; input: unknown; approved: boolean }): Promise<ApprovalDecision> {
  const { cap, actor, ctx, input, approved } = a
  if (approved) return { mode: "execute" }
  const denial = approvalClassDenial(cap, actor, approved)
  if (denial) return { mode: "deny", ...denial }
  const nonPerson = actor.type !== "user"
  const machineProposal = isMachineProposal(cap, actor, approved)
  if (cap.action === "sensitive" || machineProposal) return { mode: "propose", machineProposal }
  if (nonPerson) {
    if (cap.approvalPolicy?.class === "approval") return { mode: "propose", machineProposal: false }
    if (cap.apiClientApproval && (await cap.apiClientApproval.when(ctx, input))) return { mode: "propose", machineProposal: false }
  }
  return { mode: "execute" }
}

/** Class a machine meets, for the generated coverage documents: "approval" also for always-gated part gates (finding F11). */
export const machineApprovalClass = (cap: Pick<Capability<any>, "approvalPolicy">): ApprovalClass | null => cap.approvalPolicy?.class ?? null
