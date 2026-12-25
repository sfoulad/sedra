/**
 * MCP coverage: every merchant operation of the Sedra app must be reachable by AI assistants through a governed
 * capability, or carry a documented exemption. Enforced by __tests__/mcp-coverage.unit.spec.ts: adding a merchant
 * route or a people-only capability without an entry here fails the build.
 *
 * Routes are written as "METHOD path" relative to /sedra/app/businesses/{tenant}.
 */
export type Coverage = { capability: string } | { exempt: string }

const EX = {
  credentials: "Issuing, connecting or revoking credentials and AI assistants is done by the owner in the Sedra app.",
  team: "Team membership and permissions are changed by people only (privilege escalation).",
  gatewayCreds: "Payment gateway credentials and activation are owner actions in the Sedra app; secrets never reach AI.",
  operator: "Marketplace operator decisions (admitting, suspending, moderating sellers) are made by people in the Sedra app.",
  domainOwner: "Changing the primary domain or removing a domain affects the live website address; owner action in the Sedra app.",
  address: "Changing the free sedra.one address changes the public URL; owner action in the Sedra app.",
  modules: "Switching business features on or off is an owner decision in the Sedra app.",
  receipt: "Payment receipts are private documents downloaded by authorized staff in the Sedra app.",
  qaClock: "QA time control for the subscription acceptance suite: QA test businesses in sandbox mode, owner in a QA session or platform admin only; never a business operation.",
  qaProbe: "QA check for the subscription acceptance suite (does Tap honour reference.idempotent): QA test businesses in sandbox mode, owner in a QA session or platform admin only; never a business operation.",
  uiOnly: "Sedra app screen configuration; not a business operation.",
  vat: "Recording a VAT registration is a tax declaration made by the business owner in the Sedra app; AI can read it with checkout.settings.get.",
  actAs: "Platform administration oversight: owners see who worked in their business as a platform administrator (Act as Business). Owner-only, a people-facing audit view, not an AI operation.",
  contactOtp: "Confirming a one-time code sent to the business phone or email proves the person controls it; done by an owner or manager in the Sedra app, never by AI (the code would reach the assistant). AI can read the verified state with business.profile.get.",
  verification: "Business verification (licence details, authority, legal declaration, private documents, submission) is completed by the business owner in the Sedra app; AI can read the status with business.verification.status.",
} as const

export const ROUTE_COVERAGE: Record<string, Coverage> = {
  "GET ai/activity": { capability: "operations.audit_log" },
  // Helpdesk H1 (docs/contracts/helpdesk.md).
  "GET helpdesk/conversations": { capability: "support.conversations.list" }, "POST helpdesk/conversations": { capability: "support.conversations.create" },
  "GET helpdesk/conversations/[id]": { capability: "support.conversations.get" }, "POST helpdesk/conversations/[id]": { capability: "support.conversations.update" },
  "GET helpdesk/conversations/[id]/messages": { capability: "support.conversations.get" }, "POST helpdesk/conversations/[id]/messages": { capability: "support.messages.send" },
  "POST helpdesk/conversations/[id]/read": { exempt: "Marks a conversation read for the signed-in person (their own inbox state); not a business operation." },
  "POST helpdesk/messages/[id]": { capability: "support.messages.update" },
  // Helpdesk H2.
  "POST helpdesk/conversations/[id]/escalate": { capability: "support.conversations.escalate" }, "POST helpdesk/conversations/[id]/ai": { capability: "support.ai.set" },
  "POST helpdesk/conversations/[id]/triage": { capability: "support.conversations.triage" },
  "POST helpdesk/drafts/[id]/send": { capability: "support.drafts.send" }, "POST helpdesk/drafts/[id]/discard": { capability: "support.drafts.discard" },
  "GET helpdesk/settings": { capability: "support.settings.get" }, "POST helpdesk/settings": { capability: "support.settings.set" },
  "GET activity": { capability: "operations.activity" },
  "GET ai/connections": { exempt: EX.credentials }, "POST ai/connections": { exempt: EX.credentials }, "POST ai/connections/[id]/revoke": { exempt: EX.credentials }, "POST ai/connections/[id]": { exempt: EX.credentials },
  "GET api-clients": { exempt: EX.credentials }, "POST api-clients": { exempt: EX.credentials }, "POST api-clients/[id]/revoke": { exempt: EX.credentials },
  // ADR 0015: owner consent for console-issued credentials (people only, never MCP).
  "GET api-clients/requests": { exempt: EX.credentials }, "POST api-clients/[id]/approve": { exempt: EX.credentials }, "POST api-clients/[id]/reject": { exempt: EX.credentials },
  "GET storefront-key": { exempt: EX.credentials },
  "GET subscription": { capability: "subscription.get" }, "POST subscription/change": { capability: "subscription.change" }, "POST subscription/cancel": { capability: "subscription.cancel" },
  "POST subscription/qa/advance": { exempt: EX.qaClock },
  "POST subscription/qa/idempotency-probe": { exempt: EX.qaProbe },
  "GET billing": { capability: "billing.get" }, "GET billing/invoices/[id]": { capability: "billing.get" }, "GET billing/invoices": { capability: "billing.get" },
  "GET customers": { capability: "customers.search" }, "GET customers/[id]": { capability: "customers.get" },
  "PATCH customers/[id]": { capability: "customers.notes.update" }, "POST customers/[id]": { capability: "customers.notes.update" },
  "GET customers/[id]/history": { capability: "customers.history" }, "POST customers/[id]/relationship": { capability: "customers.relationship.set" },
  "POST customers": { capability: "customers.business.create" }, "PUT customers/[id]/kind": { capability: "customers.kind.set" }, "POST customers/[id]/kind": { capability: "customers.kind.set" },
  "GET dashboard": { capability: "reports.business_overview" },
  "GET domains": { capability: "domains.list" }, "POST domains": { capability: "domains.add" }, "POST domains/[id]/check": { capability: "domains.check" },
  "POST domains/[id]/primary": { exempt: EX.domainOwner }, "POST domains/[id]/remove": { exempt: EX.domainOwner },
  "GET entitlements": { capability: "business.usage" }, "GET experience": { exempt: EX.uiOnly },
  "GET marketplace/listings": { capability: "participation.listings.list" }, "POST marketplace/listings": { capability: "participation.listings.submit" },
  "POST marketplace/listings/[id]/unpublish": { capability: "participation.listings.unpublish" },
  "GET marketplace/operator/listings": { capability: "marketplace.vendors.list" }, "POST marketplace/operator/listings/[id]/moderate": { exempt: EX.operator },
  "GET marketplace/operator/participants": { capability: "marketplace.vendors.list" },
  "POST marketplace/operator/participants/[id]/decide": { exempt: EX.operator }, "POST marketplace/operator/participants/[id]/suspend": { exempt: EX.operator },
  "GET marketplace/participations": { capability: "participation.list" }, "POST marketplace/participations": { capability: "participation.apply" },
  "POST marketplace/participations/[id]/withdraw": { capability: "participation.leave" },
  "GET media": { capability: "media.search" }, "POST media": { capability: "media.upload_url.create" },
  "PATCH media/[id]": { capability: "media.update" }, "POST media/[id]": { capability: "media.update" }, "DELETE media/[id]": { capability: "media.delete" },
  "POST media/cleanup/preview": { capability: "media.unused" },
  "GET modules": { capability: "business.modules.list" }, "POST modules/[module]": { exempt: EX.modules },
  "GET payment-providers": { exempt: "Static gateway catalog and form metadata for the Sedra app connect form; no business data." }, "GET payments/accounts": { capability: "payments.accounts.list" }, "POST payments/accounts": { exempt: EX.gatewayCreds },
  "POST payments/accounts/[id]": { exempt: EX.gatewayCreds }, "POST payments/accounts/[id]/disable": { exempt: EX.gatewayCreds }, "POST payments/accounts/[id]/enable": { exempt: EX.gatewayCreds },
  "GET payments/accounts/[id]/events": { capability: "payments.accounts.list" }, "POST payments/accounts/[id]/remove": { exempt: EX.gatewayCreds }, "POST payments/accounts/[id]/verify": { exempt: EX.gatewayCreds },
  "GET payments/offline-methods": { capability: "payments.offline_methods.get" }, "POST payments/offline-methods": { capability: "payments.offline_methods.set" },
  "GET payments/reconciliation": { capability: "finance.reconciliation" }, "GET payments/records/[id]/attachment": { exempt: EX.receipt },
  "GET payments/summary": { capability: "payments.summary" }, "GET payments/transactions": { capability: "finance.transactions" },
  "GET profile": { capability: "business.profile.get" }, "POST profile": { capability: "business.profile.update" },
  "GET profile/contact-verification": { capability: "business.profile.get" }, "POST profile/contact-verification/[channel]/start": { exempt: EX.contactOtp }, "POST profile/contact-verification/[channel]/confirm": { exempt: EX.contactOtp },
  "GET checkout-settings": { capability: "checkout.settings.get" }, "POST checkout-settings": { capability: "checkout.settings.set" },
  "GET vat": { capability: "checkout.settings.get" }, "GET vat/history": { capability: "tax.registration.get" }, "POST vat": { exempt: EX.vat },
  "GET finance/expenses": { capability: "finance.expenses.list" }, "POST finance/expenses": { capability: "finance.expenses.create" },
  "GET finance/expenses/summary": { capability: "finance.expenses.summary" }, "GET finance/expenses/[id]": { capability: "finance.expenses.get" },
  "PATCH finance/expenses/[id]": { capability: "finance.expenses.update" }, "POST finance/expenses/[id]": { capability: "finance.expenses.update" },
  "DELETE finance/expenses/[id]": { capability: "finance.expenses.delete" }, "GET finance/expenses/[id]/attachment": { exempt: EX.receipt },
  "POST finance/purchases": { capability: "finance.purchases.invoice" }, "POST finance/purchases/payments": { capability: "finance.purchases.pay" },
  "POST finance/purchases/returns": { capability: "finance.purchases.return" }, "POST finance/purchases/refunds": { capability: "finance.purchases.refund" }, "POST finance/purchase-orders": { capability: "finance.purchase_orders.create" }, "PATCH finance/purchase-orders/[id]": { capability: "finance.purchase_orders.update" }, "POST finance/purchase-orders/[id]": { capability: "finance.purchase_orders.update" },
  "POST finance/purchase-orders/[id]/open": { capability: "finance.purchase_orders.open" }, "POST finance/purchase-orders/[id]/cancel": { capability: "finance.purchase_orders.cancel" }, "POST finance/purchase-orders/[id]/receive": { capability: "finance.purchase_orders.receive" },
  "POST finance/purchases/advances": { capability: "finance.purchases.advance" }, "POST finance/purchases/advance-allocations": { capability: "finance.purchases.advance_allocate" }, "POST finance/purchasing/suppliers": { capability: "finance.purchases.suppliers.upsert" },
  "GET finance/invoices": { capability: "finance.invoices.list" }, "GET finance/invoices/[id]": { capability: "finance.invoices.get" }, "GET finance/invoices/[id]/document": { capability: "finance.invoices.document_link" },
  "POST finance/departments": { capability: "finance.departments.upsert" }, "POST finance/cost-centers": { capability: "finance.cost_centers.upsert" }, "POST finance/assets": { capability: "finance.assets.acquire" }, "POST finance/budgets": { capability: "finance.budgets.set" }, "POST finance/bank-accounts": { capability: "finance.bank_accounts.upsert" },
  "POST finance/bank-statements": { capability: "finance.bank_statements.import" }, "POST finance/vat/periods": { capability: "finance.vat.close_period" }, "POST finance/vat/payments": { capability: "finance.vat.record_payment" }, "POST finance/opening-receivables": { capability: "finance.opening_receivables.import" },
  "POST finance/bank-allocations": { capability: "finance.bank.allocate" }, "POST finance/bank-allocations/[id]/correct": { capability: "finance.bank.allocation.correct" }, "POST finance/bank-allocations/[id]/reverse": { capability: "finance.bank.allocation.reverse" },
  "GET finance/bank-allocations": { capability: "finance.bank.allocations" }, "GET finance/bank-statement-lines": { capability: "finance.bank.statement_lines" },
  "POST finance/bank-clearances": { capability: "finance.bank.clear" }, "GET finance/purchasing/status": { capability: "finance.purchases.status" }, "GET finance/purchasing/suppliers": { capability: "finance.purchases.suppliers" }, "GET finance/bank-clearances/clearable": { capability: "finance.bank.clearable" }, "GET finance/bank-reconciliation/movements": { capability: "finance.bank.reconciliation_movements" },
  "GET finance/reports/[report]": { capability: "finance.erp_report" },
  "GET finance/installments/outstanding": { capability: "finance.installments.outstanding" },
  "GET finance/quotations": { capability: "finance.quotations.list" }, "POST finance/quotations": { capability: "finance.quotations.save" }, "GET finance/quotations/[id]": { capability: "finance.quotations.get" },
  "PATCH finance/quotations/[id]": { capability: "finance.quotations.save" }, "POST finance/quotations/[id]": { capability: "finance.quotations.save" }, "POST finance/quotations/[id]/send": { capability: "finance.quotations.send" },
  "POST finance/quotations/[id]/lost": { capability: "finance.quotations.lost" }, "POST finance/quotations/[id]/convert": { capability: "finance.quotations.convert" }, "GET finance/quotations/[id]/pdf": { capability: "finance.quotations.pdf" },
  "GET accounting/setup": { capability: "accounting.setup_status" },
  "POST accounting/setup/settings": { capability: "accounting.setup_configure" }, "GET accounting/setup/opening-balances": { capability: "accounting.opening_balances.list" }, "POST accounting/setup/opening-balances": { capability: "accounting.opening_balances.capture" },
  "GET reports/marketplace": { capability: "finance.marketplace" }, "GET reports/sales": { capability: "finance.sales_report" }, "GET reports/transactions": { capability: "finance.transactions" },
  "GET sales-channels": { capability: "business.sales_channels" },
  "GET website": { capability: "website.get" }, "GET website/address": { capability: "website.status" }, "POST website/address": { exempt: EX.address },
  "GET website/diff": { capability: "website.diff" }, "POST website/draft": { capability: "website.update_draft" }, "POST website/draft/discard": { capability: "website.discard_draft" },
  "POST website/preview-token": { capability: "website.preview_link" }, "POST website/publish": { capability: "website.publish" }, "POST website/rollback": { capability: "website.rollback" },
  "POST website/unpublish": { capability: "website.unpublish" }, "POST website/republish": { capability: "website.republish" },
  "GET website/versions": { capability: "website.versions.list" },
  // Website Studio editor and design (docs/contracts/website-editor.md, website-design.md).
  "POST website/edit": { capability: "website.edit" }, "POST website/design": { capability: "website.design.apply" }, "POST website/design/check": { capability: "website.contrast_check" },
  "GET website/draft/history": { capability: "website.draft.history" }, "POST website/draft/undo": { capability: "website.draft.undo" }, "POST website/draft/redo": { capability: "website.draft.redo" },
  "GET website/compare": { capability: "website.compare" }, "POST website/changes/accept": { capability: "website.changes.accept" }, "POST website/changes/discard": { capability: "website.changes.discard" },
  "GET website/themes": { capability: "website.themes.list" }, "GET website/themes/[id]": { capability: "website.themes.get" },
  "PUT website/themes/[id]/favourite": { capability: "website.themes.favourite" }, "DELETE website/themes/[id]/favourite": { capability: "website.themes.favourite" },
  "GET website/schedule": { capability: "website.schedule.get" }, "POST website/schedule": { capability: "website.schedule_publish" }, "POST website/schedule/cancel": { capability: "website.schedule.cancel" },
  // Apple Foundation Models contract (D7, docs/contracts/apple-fm.md). The ai.* device capabilities are people-only (mcpExempt).
  "POST website/validate": { capability: "website.validate_draft" },
  "GET ai/device-tools": { capability: "ai.device_tools.list" }, "GET ai/routing": { capability: "ai.routing_policy" },
  "GET ai/device-usage": { capability: "ai.device_usage.summary" }, "POST ai/device-usage": { capability: "ai.device_usage.record" },
  "GET setup": { capability: "business.setup.status" },
  "GET orders/[id]/delivery-location": { capability: "orders.delivery_location.get" },
  "GET orders/[id]/location-shares": { exempt: "Shared location links reveal a customer's address; they are created and managed by people in the Sedra app." },
  "POST orders/[id]/location-shares": { exempt: "Shared location links reveal a customer's address; they are created and managed by people in the Sedra app." },
  "POST orders/[id]/location-shares/[share]/revoke": { exempt: "Shared location links reveal a customer's address; they are created and managed by people in the Sedra app." },
  "GET workspace": { capability: "memory.context" },
  "GET office/feed": { capability: "office.feed" }, "POST office/assignments": { capability: "office.assignments.create" },
  "POST office/assignments/[id]/cancel": { capability: "office.assignments.cancel" }, "POST office/assignments/[id]/report": { capability: "office.assignment.report" },
  "POST office/assignments/[id]/retry": { capability: "office.assignments.retry" },
  "GET office/ai-usage": { capability: "office.ai_usage" }, "GET office/personalisation": { capability: "office.personalisation.get" }, "POST office/personalisation": { capability: "office.personalisation.set" },
  // Commerce Calendar and campaigns (D5, SEDRA_CAMPAIGNS). Scheduling is an approval for assistants; cancel and retry are proposals.
  "GET calendar/upcoming": { capability: "calendar.upcoming" }, "GET calendar/preferences": { capability: "calendar.preferences.get" }, "PUT calendar/preferences": { capability: "calendar.preferences.set" },
  "POST calendar/events": { capability: "calendar.events.create" }, "DELETE calendar/events/[id]": { capability: "calendar.events.delete" },
  "GET campaigns": { capability: "campaigns.list" }, "POST campaigns": { capability: "campaigns.create" }, "GET campaigns/packs": { capability: "campaigns.packs.list" },
  "GET campaigns/[id]": { capability: "campaigns.get" }, "PATCH campaigns/[id]": { capability: "campaigns.update" }, "GET campaigns/[id]/history": { capability: "campaigns.history" },
  "POST campaigns/[id]/preview-token": { capability: "campaigns.preview_link" }, "POST campaigns/[id]/schedule": { capability: "campaigns.schedule" },
  "POST campaigns/[id]/cancel": { capability: "campaigns.cancel" }, "POST campaigns/[id]/retry": { capability: "campaigns.retry" },
  // Campaign opportunities (D6): assistants read and convert to a draft; dismissing is the merchant's (mcpExempt).
  "GET campaigns/opportunities": { capability: "campaigns.opportunities.list" }, "GET campaigns/opportunities/[id]": { capability: "campaigns.opportunities.get" },
  "POST campaigns/opportunities/[id]/convert": { capability: "campaigns.opportunities.convert" }, "POST campaigns/opportunities/[id]/dismiss": { capability: "campaigns.opportunities.dismiss" },
  "POST inventory/import": { capability: "inventory.levels.bulk_set" }, "GET inventory/export": { capability: "inventory.levels.export" },
  "GET act-as-sessions": { exempt: EX.actAs },
  "GET verification": { capability: "business.verification.status" }, "POST verification": { exempt: EX.verification },
  "POST verification/documents": { exempt: EX.verification }, "POST verification/documents/[id]/link": { exempt: EX.verification }, "POST verification/submit": { exempt: EX.verification },
}

/** People-only capabilities and why AI assistants do not get them (others use approvals instead of exemption). */
export const CAPABILITY_EXEMPT: Record<string, string> = {
  "team.invitations.create": EX.team, "team.invitations.list": EX.team, "team.invitations.revoke": EX.team,
  "team.members.list": "Team member contact details stay with people; AI sees the team only through activity history.",
  "team.members.remove": EX.team, "team.members.set_role": EX.team, "team.permissions.list": EX.team, "team.permissions.set": EX.team,
  "participation.apply": "Joining a marketplace is a commercial commitment made by the owner in the Sedra app.",
  "participation.leave": "Leaving a marketplace ends a commercial relationship; done by the owner in the Sedra app.",
  "payments.records.attach": EX.receipt,
  "bookings.cancel": "AI assistants use bookings.cancel_request, which needs a person's approval.",
  "bookings.payment.record": "AI assistants propose payments with payments.record, which a person approves.",
  "office.assignments.create": "Starting Sedra's own AI work spends the business's AI credits; a manager or owner starts it in the Sedra app. Assistants plan work with memory.assignments.save.",
  "office.assignments.cancel": "Cancelling Sedra AI work is a manager's or owner's decision in the Sedra app; assistants update their own tasks with memory.assignments.save.",
  "office.assignments.retry": "Sedra never retries expensive or non-idempotent work automatically; a manager or owner decides each retry in the Sedra app.",
  "office.personalisation.set": "Specialists' names and looks are the merchant's own choice, made in the Sedra app.",
  "website.themes.favourite": "Favourite themes are a person's own shortlist in the Sedra app; AI assistants browse themes with website.themes.list and website.themes.get.",
  "office.ai_run.start": "Starting a Sedra AI run spends the business's AI credits; a manager or owner starts it (or approves it) in the Sedra app.",
}

/**
 * Hand-written "Limitation / exemption" notes for capabilities that are offered to AI (people-only ones carry
 * `mcpExempt` on the capability or an entry above). The generated docs/mcp-coverage.md prints these; it is never edited
 * by hand (__tests__/mcp-coverage-doc.unit.spec.ts). Keys must be registered capabilities (checked by the same test).
 */
export const COVERAGE_NOTES: Record<string, string> = {
  "accounting.setup_configure": "Release flag erp_sync; refused with 409 accounting_setup_writes_disabled until the platform enables accounting setup writes (SEDRA_ACCOUNTING_SETUP_WRITES)",
  "accounting.opening_balances.capture": "Release flag erp_sync; refused with 409 accounting_setup_writes_disabled until the platform enables accounting setup writes (SEDRA_ACCOUNTING_SETUP_WRITES)",
  "accounting.opening_balances.list": "Release flag erp_sync; opening balances are business data (references are untrusted content)",
  "finance.bank.clear": "Beta; needs an active ERP binding",
  "finance.bank.allocate": "Beta; off until SEDRA_ERP_BANK_ALLOCATION is on; needs an active ERP binding; banking.reconcile (manager); an AI assistant's call only creates a proposal a person approves",
  "finance.bank.allocation.correct": "Beta; off until SEDRA_ERP_BANK_ALLOCATION is on; needs an active ERP binding; banking.reconcile (manager); an AI assistant's call only creates a proposal a person approves",
  "finance.bank.allocation.reverse": "Beta; off until SEDRA_ERP_BANK_ALLOCATION is on; needs an active ERP binding; banking.reconcile (owner by default); an AI assistant's call only creates a proposal a person approves",
  "finance.bank.statement_lines": "Beta; empty state while SEDRA_ERP_BANK_ALLOCATION is off or without an ERP binding; descriptions and references are untrusted content",
  "finance.bank.allocations": "Beta; empty state while SEDRA_ERP_BANK_ALLOCATION is off or without an ERP binding; notes and reasons are untrusted content",
  "finance.purchases.invoice": "Beta; needs an active ERP binding",
  "finance.purchases.pay": "Beta; needs an active ERP binding",
  "finance.purchases.status": "Beta; empty state without an ERP binding",
  "finance.purchases.suppliers": "Beta; supplier ids for the supplier statement; names are untrusted content",
  "finance.bank.reconciliation_movements": "Beta; Core records of unposted movements, no ERP call; empty without any",
  "finance.bank.clearable": "Beta; empty state without an ERP binding; party names are untrusted content",
  "support.conversations.list": "AI assistants read (machine access).",
  "support.messages.send": "An AI assistant's call only creates a draft a person sends.",
  "finance.quotations.pdf": "Assistants read the download link; the PDF download route itself needs manager or owner.",
  "tax.registration.get": "The registration number is a format check, not verified by the authority.",
}

/** Money and irreversible actions AI can only request (they become approvals that run as the approving person). */
export const APPROVAL_ONLY_NOTE = "Recording, confirming, refunding and reversing payments, cancelling orders, publishing the website and other sensitive changes are approvals for AI assistants."

/**
 * Onboarding and verification steps that stay human-controlled (outside /businesses/{tenant}, so listed here for
 * documentation): phone verification, identity and authority proof, sensitive documents, legal declarations,
 * verification decisions (Platform Admin) and platform registration policy (Platform Admin).
 */
export const HUMAN_ONLY_ONBOARDING: Record<string, string> = {
  "POST /sedra/app/auth/phone": "Phone verification is completed by the person (SMS code) in the Sedra app.",
  "POST /sedra/app/me/phone": "Phone verification is completed by the person (SMS code) in the Sedra app.",
  "GET /sedra/app/me/username": "A person's own platform username is managed by that person in the Sedra app; assistants have no personal identity.",
  "POST /sedra/app/me/username": "Claiming a username is a personal identity action done by the person in the Sedra app.",
  "PATCH /sedra/app/me/username": "Choosing whether to be found by username is a personal setting changed by the person in the Sedra app.",
  "GET /sedra/app/me/username/check": "Username availability is a personal identity check done by the person in the Sedra app.",
  "GET /sedra/app/helpdesk/people/{username}": "Exact username lookup reveals a person's display name only to signed-in support staff; assistants cannot look people up.",
  "POST /sedra/app/me/customer-account": "Linking identities needs proof from the person in both accounts.",
  "POST /sedra/app/onboarding/provision": "Creating a business includes accepting the merchant terms (legal declaration); done by the person.",
  "POST /sedra/app/onboarding/invitation": "Registration invitations are redeemed by the invited person.",
  "POST /sedra/app/admin/verifications/{tenant}/decide": "Verification decisions are made by Platform Admin reviewers.",
  "GET /sedra/app/admin/payments/queue": "The live payment approval queue is a Platform Admin view; credentials are never returned.",
  "GET /sedra/app/admin/accounting": "Accounting provisioning control is a Platform Admin operation; merchants only read their own setup status (accounting.setup_status).",
  "POST /sedra/app/admin/accounting/pause": "Accounting provisioning control is a Platform Admin operation; merchants only read their own setup status (accounting.setup_status).",
  "POST /sedra/app/admin/accounting/{tenant}/suspend": "Accounting provisioning control is a Platform Admin operation; merchants only read their own setup status (accounting.setup_status).",
  "POST /sedra/app/admin/accounting/{tenant}/resume": "Accounting provisioning control is a Platform Admin operation; merchants only read their own setup status (accounting.setup_status).",
  "POST /sedra/app/admin/onboarding/policy": "Platform registration policy is set by Platform Admin.",
  "POST /sedra/app/admin/media-library": "The platform licensed image library is curated by Platform Admin; merchants only search it (media.library.search).",
  "POST /sedra/app/admin/media-library/{id}/retire": "The platform licensed image library is curated by Platform Admin; merchants only search it (media.library.search).",
}
