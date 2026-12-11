/**
 * Authoritative navigation vocabulary for workforce notifications.
 *
 * Every `target.screen` string a skill puts in a notification or prepared action MUST be a key
 * here. Each entry names the EXISTING Sedra Apple destination and what `target.id` means there,
 * so no new screen is required for any specialist round. A new screen string needs an entry,
 * and a unit test fails otherwise.
 */
export type TargetEntry = {
  /** Existing app destination (screen name as the merchant sees it). */
  destination: string
  /** What `target.id` identifies, or null when the screen takes none. */
  id: string | null
  /** What the app does with the id when the destination has no dedicated detail screen. */
  note?: string
}

export const TARGET_SCREENS: Record<string, TargetEntry> = {
  "approvals.detail": { destination: "Approvals > request detail", id: "approval id" },
  "orders.list": { destination: "Orders list", id: null },
  "catalog.products": { destination: "Catalog > Products", id: "product id (optional)" },
  "reports.sales": { destination: "Reports > Sales", id: null },
  "reports.inventory": { destination: "Reports > Inventory", id: null },
  "finance.installments": { destination: "Finance > Instalments outstanding", id: null },
  "accounting.status": { destination: "Accounting > Sync status", id: null },
  subscription: { destination: "Settings > Subscription", id: null },
  "business.setup": { destination: "Business > Setup checklist", id: null },
  "business.profile": { destination: "Business > Profile", id: null },
  "business.verification": { destination: "Business > Verification", id: null },
  "campaigns.list": { destination: "Commerce Calendar", id: "campaign id (optional)" },
  "payments.settings": { destination: "Payment Methods", id: null },
  "orders.detail": { destination: "Orders > order detail", id: "order id", note: "If the app has no direct link, open the Orders list and search the order number." },
  "bookings.detail": { destination: "Bookings > booking detail", id: "booking id", note: "If the app has no direct link, open the booking calendar." },
  "customers.list": { destination: "Customers list", id: null },
  "customers.detail": { destination: "Customers > customer detail", id: "customer id", note: "If the app has no direct link, open the Customers list." },
  "quotations.detail": { destination: "Finance > Quotations > quotation detail", id: "quotation id", note: "Only with an active accounting ledger." },
  "finance.reports": { destination: "Finance > Reports", id: "report name (optional)", note: "If the app has no direct link to one report, open Finance > Reports." },
  "finance.invoices": { destination: "Finance > Invoices", id: null },
  "marketplace.vendor_orders": { destination: "Marketplace > Vendor orders", id: "vendor id (optional)" },
  "products.list": { destination: "Catalog > Products", id: null },
  "promotions.list": { destination: "Promotions", id: null },
  "support.conversations": { destination: "Customer Messages > conversations list", id: null, note: "The helpdesk inbox (support.conversations.list)." },
  "support.conversation": { destination: "Customer Messages > conversation", id: "conversation id", note: "If the app has no direct link, open the conversations list and search by recent activity." },
  "workforce.performance": {
    destination: "Team & Access > AI Team > Performance",
    id: "specialist key (optional)",
  },
  "assignments.detail": {
    destination: "AI Team > the specialist's Activity",
    id: "task id",
    note: "No assignment detail screen exists: open the specialist Activity and highlight the task.",
  },
  "objectives.detail": {
    destination: "Team & Access > AI Team > Performance",
    id: "objective id",
    note: "No objective detail screen exists: open Performance; the id is informational.",
  },
  "workforce.runs": {
    destination: "Team & Access > AI Team > Performance",
    id: "run id",
    note: "No run detail screen exists: open Performance; the id is informational.",
  },
}

export function isKnownTarget(screen: unknown): boolean {
  return typeof screen === "string" && screen in TARGET_SCREENS
}
