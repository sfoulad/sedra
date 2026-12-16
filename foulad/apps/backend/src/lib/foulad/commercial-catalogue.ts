import { z } from "zod"
import { BUSINESS_MODULE } from "../../modules/business"
import { classOf, entitlementCatalog, FEATURE_UNSET_VALUES } from "./entitlement-catalog"
import { MODULES } from "./business-modules"

/**
 * The public commercial catalogue (owner brief 2026-12-05 section 11): the one source of packages, prices, included
 * capabilities and public limits for sedra.one, Sedra Marketing and the Sedra app. Nothing here is hardcoded: every value
 * comes from the plan versions and their `offer` (Platform Admin configuration).
 *
 * Published: active commercial plans whose offer is `public`, newest active version per code. Never published:
 * the `internal` part of an offer (cost ceilings), entitlement overrides, businesses, internal, sandbox and development
 * plans, retired versions.
 */

const Bilingual = z.object({ en: z.string().min(1).max(500), ar: z.string().min(1).max(500) }).strict()

/** Public contact for negotiated packages. Rendered as a link by sedra.one and the app: https only. */
const Contact = z.object({ url: z.string().url().max(300).regex(/^https:\/\//, "https only").optional(), email: z.string().email().max(200).optional() }).strict()

/** Presentation keys can be changed on the current version in place; everything else is part of the version. */
export const PRESENTATION_KEYS = ["public", "available_for_new", "sort", "display_name", "description", "tagline", "highlighted", "contact"] as const

const Decimal = z.string().regex(/^\d{1,9}(\.\d{1,3})?$/)
const ProductId = z.string().regex(/^[A-Za-z0-9._-]{3,120}$/)
/**
 * A price for one billing provider that differs from the default (Tap and web) price, for example Apple In-App Purchase
 * where Apple's commission is priced in. `product_ids` are that provider's own product identifiers, mapped back to the
 * plan and cycle by the adapter (no table lives in code). Optional, absent by default; nothing is published for a provider
 * until the owner enables it (subscriptions/provider-pricing.ts).
 */
export const ProviderPriceSchema = z.object({
  currency_code: z.string().regex(/^[a-z]{3}$/).default("bhd"),
  monthly: Decimal.optional(),
  yearly: Decimal.optional(),
  product_ids: z.object({ monthly: ProductId.optional(), yearly: ProductId.optional() }).strict().default({}),
}).strict().superRefine((v, ctx) => {
  if (v.monthly === undefined && v.yearly === undefined) ctx.addIssue({ code: "custom", message: "A provider price needs a monthly or a yearly price" })
  for (const k of ["monthly", "yearly"] as const) if (v[k] !== undefined && !v.product_ids[k]) ctx.addIssue({ code: "custom", message: `A ${k} price needs product_ids.${k}`, path: ["product_ids", k] })
})
export type ProviderPrice = z.infer<typeof ProviderPriceSchema>

export const OfferSchema = z.object({
  public: z.boolean().default(false),
  available_for_new: z.boolean().default(true),
  sort: z.number().int().min(0).max(1000).default(100),
  display_name: Bilingual.optional(),
  description: Bilingual.optional(),
  tagline: Bilingual.optional(),
  highlighted: z.boolean().default(false),
  /** Negotiated packages (Enterprise): no self-service price; the catalogue shows how to get in touch. */
  contact_sales: z.boolean().default(false),
  contact: Contact.optional(),
  trial_days: z.number().int().min(0).max(90).default(0),
  grace_days: z.number().int().min(0).max(60).default(7),
  /** Optional prices per billing provider other than Tap (the default price). Part of the plan version, not a presentation key. */
  provider_prices: z.object({ apple: ProviderPriceSchema.optional() }).strict().optional(),
  /** Public commercial terms. Tiers are labels shown to customers, not enforced keys. */
  terms: z.object({
    marketplace_commission_percent: z.string().regex(/^\d{1,2}(\.\d{1,2})?$/).nullable().optional(),
    support: z.enum(["standard", "priority", "enhanced", "dedicated"]).optional(),
    cloud_intelligence: z.enum(["essential", "professional", "advanced", "custom"]).optional(),
    ai_automation: z.enum(["limited", "standard", "advanced", "custom"]).optional(),
    invoices: z.enum(["basic", "full"]).optional(),
    ai_specialists: z.number().int().min(0).max(20).optional(),
  }).strict().default({}),
  /** Never published. Read by the AI execution control and billing only. */
  internal: z.object({
    ai_monthly_ceiling_usd: z.string().regex(/^\d{1,4}(\.\d{1,2})?$/).nullable().optional(),
    /** Orders or reservations a shopper may still complete past a monthly limit (checkout in progress). */
    checkout_overflow: z.number().int().min(0).max(100).default(3),
  }).strict().default({ checkout_overflow: 3 }),
}).strict()
export type Offer = z.infer<typeof OfferSchema>

/**
 * In-place presentation change: only the keys sent are validated and changed (no defaults, so a key that is not sent
 * keeps its value). Any other key needs a new plan version.
 */
const PresentationPatch = z.object({
  public: z.boolean(), available_for_new: z.boolean(), sort: z.number().int().min(0).max(1000),
  display_name: Bilingual, description: Bilingual, tagline: Bilingual, highlighted: z.boolean(), contact: Contact,
}).partial().strict()

export function patchOffer(current: Offer | null, changes: Record<string, unknown>) {
  const bad = Object.keys(changes).filter((k) => !(PRESENTATION_KEYS as readonly string[]).includes(k))
  if (bad.length) return { ok: false as const, reason: "new_version_required" as const, keys: bad }
  const p = PresentationPatch.safeParse(changes)
  if (!p.success) return { ok: false as const, reason: "invalid" as const, error: p.error }
  return { ok: true as const, applied: p.data, offer: OfferSchema.parse({ ...(current ?? OfferSchema.parse({})), ...p.data }) }
}

export const parseOffer = (o: unknown): Offer | null => {
  if (o === null || o === undefined) return null
  const p = OfferSchema.safeParse(typeof o === "string" ? JSON.parse(o) : o)
  return p.success ? p.data : null
}

/** Newest active version of every code whose offer is public and that is commercial. */
export async function publicPlans(c: any) {
  const rows: any[] = await c.resolve(BUSINESS_MODULE).listPlans({ status: "active" }, { take: 500, order: { code: "ASC", version: "DESC" } })
  const latest = new Map<string, any>()
  for (const p of rows) if (!latest.has(p.code)) latest.set(p.code, p)
  return [...latest.values()]
    .map((p) => ({ plan: p, offer: parseOffer(p.offer) }))
    .filter(({ plan, offer }) => classOf(plan) === "commercial" && offer?.public === true)
    .sort((a, b) => a.offer!.sort - b.offer!.sort || String(a.plan.code).localeCompare(String(b.plan.code)))
}

const money = (v: unknown): string | null => (typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null)

/**
 * How a page labels a catalogue key (enable by default, owner directive 2026-12-05): "coming" for keys not built yet
 * (availability planned: shown, never promised as available), "beta" for built keys still being proven (availability
 * preview, an explicit `beta: true` on the definition, or a limit or feature Sedra records but does not enforce yet), otherwise "available". `beta` is the boolean
 * form of the same answer.
 */
export function releaseLabel(d: { availability: string; enforcement?: string; beta?: boolean }) {
  const label = d.availability === "planned" ? "coming" : d.beta === true || d.availability === "preview" || d.enforcement === "recorded" || d.enforcement === "planned" ? "beta" : "available"
  return { label, beta: label === "beta" } as { label: "available" | "beta" | "coming"; beta: boolean }
}

/**
 * One package as published. `limits`: null = unlimited. `capabilities`: every public catalogue key (modules, features)
 * with `included`; planned keys are listed with `availability: planned` so a page can show "coming soon".
 */
export function packageView(plan: any, offer: Offer, currency: string) {
  // Only providers that are enabled right now publish their prices; Apple is off until the owner enables it.
  const providerPrices = require("./subscriptions/provider-pricing").publishedProviderPrices(offer, currency)
  const ent = plan.entitlements ?? {}
  const cur = currency.toLowerCase()
  const p = plan.prices?.[cur]
  const self = !offer.contact_sales
  const defs = entitlementCatalog()
  const included = (key: string) => {
    const [g, ...r] = key.split("."); const id = r.join(".")
    const v = ent?.[g]?.[id]
    return v === true || (v === undefined && g === "features" && FEATURE_UNSET_VALUES[id] === true)
  }
  const capabilities = defs.filter((d) => d.kind !== "limit").map((d) => ({ key: d.key, kind: d.kind, name: d.name, category: d.category, availability: d.availability, ...releaseLabel(d), included: included(d.key) }))
  const limits: Record<string, number | null> = {}
  for (const d of defs.filter((x) => x.kind === "limit")) {
    const id = d.key.slice("limits.".length)
    const v = ent?.limits?.[id]
    // Unset: the documented default (media storage) or unlimited.
    limits[id] = v === undefined ? (d.default_value ?? null) : v
  }
  return {
    code: plan.code,
    plan_version: plan.version,
    name: offer.display_name ?? { en: plan.display_name ?? plan.name, ar: plan.display_name ?? plan.name },
    description: offer.description ?? null,
    tagline: offer.tagline ?? null,
    sort: offer.sort,
    highlighted: offer.highlighted,
    self_service: self,
    available_for_new: offer.available_for_new,
    contact_sales: offer.contact_sales,
    contact: offer.contact_sales ? offer.contact ?? null : null,
    currency_code: cur,
    prices: self && p ? { monthly: money(p.monthly), yearly: money(p.yearly) } : null,
    ...(self && providerPrices ? { provider_prices: providerPrices } : {}),
    free: self && p ? money(p.monthly) !== null && Number(p.monthly) === 0 && (p.yearly === undefined || Number(p.yearly) === 0) : false,
    trial: { available: self && offer.trial_days > 0, days: self ? offer.trial_days : 0 },
    grace_days: offer.grace_days,
    limits,
    capabilities,
    modules: MODULES.filter((m) => m.status !== "planned").map((m) => m.id).filter((id) => ent?.modules?.[id] === true),
    terms: {
      marketplace_commission_percent: offer.terms.marketplace_commission_percent ?? null,
      marketplace_commission_applies_to: "sedra_marketplace_sales_only",
      support: offer.terms.support ?? null,
      cloud_intelligence: offer.terms.cloud_intelligence ?? null,
      ai_automation: offer.terms.ai_automation ?? null,
      invoices: offer.terms.invoices ?? null,
      ai_specialists: offer.terms.ai_specialists ?? null,
    },
  }
}

export async function publicCatalogue(c: any, currency = "bhd") {
  const plans = await publicPlans(c)
  return {
    catalogue_version: 1,
    currency_code: currency.toLowerCase(),
    // Subscriptions are not charged until the owner activates live billing; prices are the published offer.
    billing_live: false,
    billing_cycles: ["monthly", "yearly"],
    packages: plans.map(({ plan, offer }) => packageView(plan, offer!, currency)),
    capability_definitions: entitlementCatalog().map((d) => ({ key: d.key, kind: d.kind, name: d.name, description: d.description, category: d.category, availability: d.availability, ...releaseLabel(d), ...(d.unit ? { unit: d.unit } : {}) })),
  }
}
