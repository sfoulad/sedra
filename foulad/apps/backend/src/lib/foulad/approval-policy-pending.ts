import type { ApprovalClass } from "./registry"

/**
 * Capabilities the approval classification touches but whose class change or escalation waits for an owner decision
 * (foulad/docs consolidated decisions 2026-12-25, numbering of that document). Each is DECLARED at today's class in
 * approval-policy.ts; nothing here changes behaviour. approval-policy-floor.unit.spec.ts keeps this list honest (a ratchet): the
 * declared class must still equal today's behaviour, an entry whose decision is implemented must be removed, and a row cannot be
 * listed twice for the same decision.
 *
 *  withheld "class"       the proposed class differs from today's (stricter or class confirm) and is not implemented
 *  withheld "escalation"  the base class is implemented; an input-dependent escalation (confirm/approval/prohibited) is not
 *  withheld "none"        the class equals today's; the open decision is about something else (scope marking, notes
 *                         permissions, website rules, helpdesk access, ...), so the row only waits for its answer
 */
export type PendingRow = { decisions: readonly number[]; proposed: ApprovalClass | "confirm"; withheld: "class" | "escalation" | "none"; note: string }
export const PENDING_OWNER_DECISION: Readonly<Record<string, PendingRow>> = {
  "approvals.revise": { decisions: [9], proposed: "direct", withheld: "none", note: "" },
  "bookings.approve": { decisions: [2], proposed: "confirm", withheld: "class", note: "class confirm withheld" },
  "bookings.complete": { decisions: [15], proposed: "direct", withheld: "escalation", note: "escalation withheld: approval: ERP sync enabled for the tenant (booking financials enqueued by erp-booking-financials subscriber)" },
  "bookings.confirm": { decisions: [2, 7], proposed: "confirm", withheld: "class", note: "class confirm withheld | escalation withheld: prohibited_ai: accept_policy === true by a non-user actor (customer consent)" },
  "bookings.exceptions.add": { decisions: [5], proposed: "direct", withheld: "none", note: "" },
  "bookings.exceptions.remove": { decisions: [13], proposed: "direct", withheld: "none", note: "" },
  "bookings.no_show": { decisions: [2, 15], proposed: "confirm", withheld: "class", note: "class confirm withheld | escalation withheld: approval: booking has paid money that would be retained; approval: ERP sync enabled for the tenant (booking financials: fee/refund enqueued)" },
  "bookings.reschedule": { decisions: [2], proposed: "confirm", withheld: "class", note: "class confirm withheld" },
  "bookings.schedule.set": { decisions: [2], proposed: "confirm", withheld: "class", note: "class confirm withheld" },
  "calendar.events.delete": { decisions: [13], proposed: "direct", withheld: "none", note: "" },
  "campaigns.opportunities.dismiss": { decisions: [13], proposed: "human_only", withheld: "none", note: "" },
  "campaigns.preview_link": { decisions: [9], proposed: "direct", withheld: "none", note: "" },
  "catalog.categories.update": { decisions: [5], proposed: "direct", withheld: "escalation", note: "escalation withheld: confirm: visible=false and category holds > 10 published products" },
  "catalog.products.update": { decisions: [2], proposed: "direct", withheld: "escalation", note: "escalation withheld: confirm: published->draft (taking a product off the live store)" },
  "customers.business.create": { decisions: [9], proposed: "direct", withheld: "none", note: "" },
  "customers.contact.update": { decisions: [6, 9], proposed: "approval", withheld: "none", note: "" },
  "customers.kind.set": { decisions: [2, 9], proposed: "confirm", withheld: "class", note: "class confirm withheld | escalation withheld: approval: business{} object present" },
  "customers.notes.update": { decisions: [6, 9], proposed: "human_only", withheld: "none", note: "" },
  "customers.relationship.set": { decisions: [6, 7, 9], proposed: "approval", withheld: "escalation", note: "escalation withheld: prohibited_ai: marketing_consent or communication_preferences present for a non-user actor" },
  "delivery.options.delete": { decisions: [13], proposed: "direct", withheld: "none", note: "" },
  "devices.config.update": { decisions: [2], proposed: "direct", withheld: "escalation", note: "escalation withheld: confirm: maintenance mode toggled" },
  "domains.check": { decisions: [9], proposed: "direct", withheld: "none", note: "" },
  "finance.vat.close_period": { decisions: [3], proposed: "human_only", withheld: "class", note: "class human_only withheld" },
  "inventory.levels.bulk_set": { decisions: [5], proposed: "direct", withheld: "escalation", note: "escalation withheld: confirm: rows 26-100 or any single |delta| > 100; approval: rows > 100, or >10 variants set to 0, or total |delta| > 5000" },
  "inventory.levels.set": { decisions: [5], proposed: "direct", withheld: "escalation", note: "escalation withheld: confirm: |delta| > 1000, or zeroing a variant with on-hand > 50" },
  "locations.address.set": { decisions: [2], proposed: "confirm", withheld: "class", note: "class confirm withheld" },
  "marketplace.vendors.set_commission": { decisions: [12], proposed: "approval", withheld: "none", note: "" },
  "marketplace.vendors.set_status": { decisions: [4, 14], proposed: "direct", withheld: "escalation", note: "escalation withheld: approval: status === suspended" },
  "media.delete": { decisions: [5, 13], proposed: "direct", withheld: "escalation", note: "escalation withheld: confirm: more than 10 deletes in the last hour by this identity" },
  "media.replace_in_draft": { decisions: [20], proposed: "direct", withheld: "none", note: "" },
  "orders.create": { decisions: [2, 5, 15], proposed: "confirm", withheld: "class", note: "class confirm withheld | escalation withheld: approval: bill_to business, installments, or total above the tenant threshold (default BHD 500); approval: ERP sync enabled for the tenant (order.invoiced enqueued by erp-order-invoiced subscriber)" },
  "orders.fulfillment.create": { decisions: [8], proposed: "direct", withheld: "none", note: "" },
  "orders.refund": { decisions: [12], proposed: "approval", withheld: "none", note: "" },
  "participation.listings.submit": { decisions: [14], proposed: "direct", withheld: "none", note: "" },
  "participation.listings.unpublish": { decisions: [13, 14], proposed: "direct", withheld: "none", note: "" },
  "payments.offline_methods.set": { decisions: [16], proposed: "human_only", withheld: "class", note: "class human_only withheld" },
  "storefront.content.update": { decisions: [20], proposed: "direct", withheld: "none", note: "" },
  "subscription.cancel": { decisions: [12], proposed: "human_only", withheld: "class", note: "class human_only withheld" },
  "subscription.change": { decisions: [12], proposed: "human_only", withheld: "class", note: "class human_only withheld" },
  "support.ai.set": { decisions: [21], proposed: "human_only", withheld: "none", note: "" },
  "support.conversations.create": { decisions: [21], proposed: "human_only", withheld: "none", note: "" },
  "support.conversations.escalate": { decisions: [21], proposed: "human_only", withheld: "none", note: "" },
  "support.conversations.triage": { decisions: [21], proposed: "human_only", withheld: "none", note: "" },
  "support.conversations.update": { decisions: [21], proposed: "human_only", withheld: "none", note: "" },
  "support.drafts.discard": { decisions: [21], proposed: "human_only", withheld: "none", note: "" },
  "support.drafts.send": { decisions: [21], proposed: "human_only", withheld: "none", note: "" },
  "support.messages.send": { decisions: [21], proposed: "direct", withheld: "none", note: "" },
  "support.messages.update": { decisions: [21], proposed: "human_only", withheld: "none", note: "" },
  "support.settings.set": { decisions: [21], proposed: "human_only", withheld: "none", note: "" },
  "website.apply_template": { decisions: [18, 19, 20], proposed: "direct", withheld: "escalation", note: "escalation withheld: confirm: draft has unpublished edits" },
  "website.discard_draft": { decisions: [2, 13, 19], proposed: "confirm", withheld: "class", note: "class confirm withheld" },
  "website.preview_link": { decisions: [9], proposed: "direct", withheld: "none", note: "" },
  "website.publish": { decisions: [17, 18], proposed: "approval", withheld: "none", note: "" },
  "website.republish": { decisions: [17, 18], proposed: "approval", withheld: "none", note: "" },
  "website.rollback": { decisions: [17, 18], proposed: "approval", withheld: "none", note: "" },
  "website.schedule.cancel": { decisions: [13], proposed: "direct", withheld: "none", note: "" },
  "website.schedule_publish": { decisions: [17, 18], proposed: "approval", withheld: "none", note: "" },
  "website.themes.favourite": { decisions: [9], proposed: "human_only", withheld: "none", note: "" },
  "website.update_draft": { decisions: [18, 19, 20], proposed: "direct", withheld: "none", note: "" },
}
