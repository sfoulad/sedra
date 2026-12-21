import { MODULES, type Entitlements } from "./business-modules"

/**
 * Human-readable definitions of every entitlement key, so apps never ask administrators for raw keys.
 * enforcement: "enforced" (the platform checks it), "recorded" (stored and shown, not yet checked), "planned".
 */
export type EntitlementDef = {
  key: string; kind: "module" | "feature" | "limit"; name: { en: string; ar: string }; description: string; category: string
  value_type: "boolean" | "integer_or_unlimited"; minimum?: number; maximum?: number; unlimited_value?: null
  availability: "available" | "preview" | "planned"; enforcement: "enforced" | "recorded" | "planned"; depends_on: string[]
  /** Limits only: the value that applies when neither the plan nor a custom allowance sets it (absent means 0). */
  default_value?: number
  /** Limits only: unit of the value, for display. */
  unit?: string
  /**
   * Features only: the value when neither the plan nor a custom allowance sets the key. Keys whose enforcement began
   * after plans existed default to true, so a plan version written before the key was enforced keeps what it had;
   * new plan versions set them explicitly. Absent means false.
   */
  unset_value?: boolean
  /** Additive: built and enforced but not yet proven in production; apps label it "Beta" (public catalogue `beta`/`label`). */
  beta?: boolean
}

const FEATURES: Array<Omit<EntitlementDef, "kind" | "value_type" | "key"> & { id: string }> = [
  { id: "website_publishing", name: { en: "Website publishing", ar: "نشر الموقع" }, description: "Publish the business website to customers.", category: "website", availability: "available", enforcement: "enforced", depends_on: [] },
  { id: "custom_domains", name: { en: "Custom website domains", ar: "نطاقات مخصصة للموقع" }, description: "Connect the business's own domain (for example shop.example.com) to its Sedra website.", category: "website", availability: "available", enforcement: "enforced", depends_on: ["features.website_publishing"] },
  { id: "marketplace_participation", name: { en: "Sell on marketplaces", ar: "البيع في الأسواق" }, description: "Apply to Sedra Marketplace or another marketplace and list selected products and services.", category: "sales_channels", availability: "available", enforcement: "enforced", depends_on: [] },
  { id: "ai_integrations", name: { en: "External AI and MCP", ar: "الذكاء الاصطناعي الخارجي وMCP" }, description: "Connect external AI assistants and API integrations (Agent API, MCP). Without it, new connections are refused and existing ones stop working until it is included again; nothing is deleted. Unset in a plan means included (plans written before enforcement).", category: "integrations", availability: "available", enforcement: "enforced", depends_on: [], unset_value: true },
  { id: "remove_branding", name: { en: "Remove Sedra branding", ar: "إزالة علامة سيدرا" }, description: "Hide the Sedra mark on the business's website and documents.", category: "website", availability: "available", enforcement: "recorded", depends_on: ["features.website_publishing"] },
  { id: "erp_accounting", name: { en: "ERP accounting", ar: "المحاسبة (ERP)" }, description: "A dedicated accounting ledger kept in step with sales, payments and refunds. Without it no new ledger is set up; an existing ledger keeps receiving the business's financial records, so its books stay complete. Unset in a plan means included (plans written before enforcement).", category: "accounting", availability: "available", enforcement: "enforced", depends_on: [], unset_value: true },
  { id: "expenses", name: { en: "Expenses", ar: "المصروفات" }, description: "Record business expenses and see profit before tax. Without it, recording new expenses is refused; recorded expenses stay readable and can still be corrected or deleted. Unset in a plan means included (plans written before enforcement).", category: "accounting", availability: "available", enforcement: "enforced", depends_on: [], unset_value: true },
  { id: "invoices_full", name: { en: "Full invoices", ar: "فواتير كاملة" }, description: "Branded tax invoices, credit notes and receipts from the accounting ledger (basic sales records are always kept).", category: "accounting", availability: "available", enforcement: "enforced", depends_on: ["features.erp_accounting"], unset_value: true, beta: true },
  { id: "banking", name: { en: "Banking", ar: "الخدمات المصرفية" }, description: "Bank reconciliation against statements.", category: "accounting", availability: "available", enforcement: "enforced", depends_on: ["features.erp_accounting"], unset_value: true, beta: true },
  { id: "vat_reports", name: { en: "VAT reports", ar: "تقارير ضريبة القيمة المضافة" }, description: "VAT position of a period shaped like the NBR return, from the accounting ledger, for VAT-registered businesses. Not a filed return and not tax advice.", category: "accounting", availability: "available", enforcement: "enforced", depends_on: ["features.erp_accounting"], unset_value: true, beta: true },
  { id: "quotations", name: { en: "Quotations", ar: "عروض الأسعار" }, description: "Quotations that convert to orders and invoices.", category: "accounting", availability: "available", enforcement: "enforced", depends_on: ["features.erp_accounting"], unset_value: true, beta: true },
  { id: "installments", name: { en: "Installments", ar: "الأقساط" }, description: "Invoices paid in scheduled installments.", category: "accounting", availability: "planned", enforcement: "planned", depends_on: ["features.erp_accounting"] },
  { id: "purchasing", name: { en: "Purchasing", ar: "المشتريات" }, description: "Suppliers, purchase invoices and supplier payments.", category: "accounting", availability: "available", enforcement: "enforced", depends_on: ["features.erp_accounting"], unset_value: true, beta: true },
  { id: "fixed_assets", name: { en: "Fixed assets", ar: "الأصول الثابتة" }, description: "Asset register and scheduled depreciation.", category: "accounting", availability: "planned", enforcement: "planned", depends_on: ["features.erp_accounting"] },
  { id: "budgets", name: { en: "Budgets", ar: "الميزانيات" }, description: "Yearly budgets by cost centre and expense category, with budget against actual.", category: "accounting", availability: "planned", enforcement: "planned", depends_on: ["features.erp_accounting"] },
  { id: "cost_centers", name: { en: "Cost centres", ar: "مراكز التكلفة" }, description: "Profit and loss by cost centre.", category: "accounting", availability: "planned", enforcement: "planned", depends_on: ["features.erp_accounting"] },
  { id: "multi_currency_accounting", name: { en: "Multi-currency accounting", ar: "المحاسبة متعددة العملات" }, description: "Ledger records in more than one currency.", category: "accounting", availability: "planned", enforcement: "planned", depends_on: ["features.erp_accounting"] },
  { id: "advanced_reporting", name: { en: "Advanced reports", ar: "تقارير متقدمة" }, description: "Extended sales, channel and finance reports.", category: "reports", availability: "available", enforcement: "recorded", depends_on: [] },
]
const LIMITS: Array<Omit<EntitlementDef, "kind" | "value_type" | "key"> & { id: string; maximum: number }> = [
  { id: "media_storage_mb", name: { en: "Media storage (MB)", ar: "مساحة الوسائط (ميغابايت)" }, description: "Optimised image storage for the website and products. Plans and custom allowances set it; 500 MB when neither does. Unset by a plan means the default, not unlimited.", category: "website", availability: "available", enforcement: "enforced", depends_on: [], maximum: 1000000, default_value: 500, unit: "MB" },
  { id: "staff", name: { en: "Team members", ar: "أعضاء الفريق" }, description: "People who can sign in to manage the business (members plus pending invitations; marketplace vendor seats excluded). Unset means unlimited.", category: "team", availability: "available", enforcement: "enforced", depends_on: [], maximum: 10000 },
  { id: "locations", name: { en: "Locations", ar: "المواقع" }, description: "Business and service locations (stock locations except vending machines, plus booking locations). Unset means unlimited.", category: "operations", availability: "available", enforcement: "enforced", depends_on: [], maximum: 1000 },
  { id: "products", name: { en: "Products", ar: "المنتجات" }, description: "Products of the business that are not deleted, in any status (draft, published, archived); variants do not count. Over the limit, new products are refused and existing ones stay. Unset means unlimited.", category: "catalog", availability: "available", enforcement: "enforced", depends_on: [], maximum: 10000000 },
  { id: "monthly_orders", name: { en: "Orders per month", ar: "الطلبات شهرياً" }, description: "Orders in the business's own sales channels per billing period, cancelled orders included; draft orders and open carts do not count. Shoppers get a small checkout overflow. Over the limit, existing orders stay fully usable. Unset means unlimited.", category: "sales", availability: "available", enforcement: "enforced", depends_on: [], maximum: 10000000 },
  { id: "monthly_reservations", name: { en: "Reservations per month", ar: "الحجوزات شهرياً" }, description: "Bookings created per billing period, cancelled and no-show included; expired holds and reschedules do not count. Shoppers get a small overflow. Unset means unlimited.", category: "reservations", availability: "available", enforcement: "enforced", depends_on: [], maximum: 10000000 },
  { id: "stores", name: { en: "Storefronts", ar: "واجهات المتجر" }, description: "Storefronts per business (one website per business today; 0 = the plan includes no storefront and publishing is refused). Unset means unlimited.", category: "website", availability: "available", enforcement: "enforced", depends_on: [], maximum: 100 },
]

/** features.<id> -> value when unset (only keys that declare one). */
export const FEATURE_UNSET_VALUES: Record<string, boolean> = Object.fromEntries(FEATURES.filter((f) => f.unset_value !== undefined).map((f) => [f.id, f.unset_value as boolean]))

export function entitlementCatalog(): EntitlementDef[] {
  return [
    ...MODULES.map((m): EntitlementDef => ({
      key: `modules.${m.id}`, kind: "module", name: m.name, description: m.description, category: "business_features",
      value_type: "boolean", availability: m.status, enforcement: m.status === "planned" ? "planned" : "enforced", depends_on: (m.requires ?? []).map((r) => `modules.${r}`),
    })),
    ...FEATURES.map(({ id, ...f }): EntitlementDef => ({ key: `features.${id}`, kind: "feature", value_type: "boolean", ...f })),
    ...LIMITS.map(({ id, ...l }): EntitlementDef => ({ key: `limits.${id}`, kind: "limit", value_type: "integer_or_unlimited", minimum: 0, unlimited_value: null, ...l })),
  ]
}

/** The default media allowance in MB (limits.media_storage_mb) when no plan or custom allowance sets it. */
export const defaultMediaAllowanceMb = () => entitlementCatalog().find((d) => d.key === "limits.media_storage_mb")?.default_value ?? 500

/**
 * Custom admin allowances are explicit and bounded: a past expiry is refused, and a grant (anything but `false`, a
 * restriction) on an accounting feature must expire. Returns the reason code, or null when the override is acceptable.
 */
export function overrideProblem(o: { key: string; value: unknown; expires_at?: string }, now: Date = new Date()): "override_expired" | "override_needs_expiry" | null {
  if (o.expires_at && new Date(o.expires_at) <= now) return "override_expired"
  const def = entitlementCatalog().find((d) => d.key === o.key)
  if (def?.category === "accounting" && o.value !== false && !o.expires_at) return "override_needs_expiry"
  return null
}
export const catalogKeys = () => new Set(entitlementCatalog().map((d) => d.key))

/** Plan classification: only "commercial" plans may be offered to customers. Unclassified plans are never commercial. */
export type PlanClass = "commercial" | "sandbox" | "internal_test" | "development"
export const classOf = (p: any): PlanClass =>
  (p.classification as PlanClass) ?? (/^qa-|test/.test(p.code) ? "internal_test" : p.code === "sandbox" ? "sandbox" : "development")
export const PLAN_CLASS_LABEL: Record<PlanClass, { en: string; ar: string; description: string }> = {
  commercial: { en: "Commercial", ar: "تجاري", description: "Offered to customers. Prices need owner approval before billing is live." },
  sandbox: { en: "Sandbox", ar: "تجريبي", description: "Used with sandbox billing; never charged." },
  internal_test: { en: "Internal test", ar: "اختبار داخلي", description: "Automated and QA testing only; hide from plan pickers." },
  development: { en: "Development", ar: "تطوير", description: "Development default; not a commercial offer." },
}
export function planView(p: any) {
  const classification = classOf(p)
  return {
    ...p, classification, classification_label: PLAN_CLASS_LABEL[classification],
    display_name: p.display_name ?? p.name, offerable: classification === "commercial" && p.status === "active",
    billing_live: false,
    // Additive: every version is kept; businesses stay on the version they were assigned until migrated.
    pinned_businesses_keep_version: true,
  }
}

/** Explains a business's effective entitlements: what the plan includes, what was granted, what is not included. */
export function explainEntitlements(ent: Entitlements, plan: any | null) {
  const base = plan?.entitlements ?? { modules: {}, features: {}, limits: {} }
  const override = new Map(ent.overrides.map((o) => [o.key, o]))
  const get = (o: any, key: string) => { const [g, ...r] = key.split("."); return o?.[g]?.[r.join(".")] }
  return entitlementCatalog().map((d) => {
    const value = get(ent, d.key)
    const planValue = get(base, d.key)
    const o = override.get(d.key)
    const included = d.kind === "limit" ? planValue !== undefined : planValue === true || (planValue === undefined && d.unset_value === true)
    const granted = d.kind === "limit" ? value !== undefined : value === true
    return {
      key: d.key, kind: d.kind, name: d.name, category: d.category, availability: d.availability, enforcement: d.enforcement,
      value: value === undefined ? (d.kind === "limit" ? d.default_value ?? 0 : d.unset_value ?? false) : value, plan_value: planValue === undefined ? null : planValue,
      unlimited: d.kind === "limit" && value === null,
      source: o ? "custom_allowance" : included ? "plan" : "not_included",
      state: d.availability === "planned" ? "not_implemented" : granted ? (o ? "custom_allowance" : "included") : "available_not_included",
      custom_allowance: o ? { value: o.value, reason: o.reason, expires_at: o.expires_at } : null,
    }
  })
}
