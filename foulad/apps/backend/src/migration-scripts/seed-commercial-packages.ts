import type { MedusaContainer } from "@medusajs/framework/types"
import { BUSINESS_MODULE } from "../modules/business"
import { OfferSchema } from "../lib/foulad/commercial-catalogue"

/**
 * Launch configuration of the commercial packages (owner brief 2026-12-05, sections 2, 7, 9): Start, Pro, Growth and
 * Enterprise as version 1 commercial plans with their public offer. Configuration, not code: Platform Admin changes any
 * value afterwards (a new version, or the offer's presentation in place).
 *
 * Creates a package only when no plan with its code exists, so it never changes a configured package and never touches
 * a business: nobody is assigned, the default plan and the registration Free plan (policy free_plan_code) are unchanged,
 * and live billing stays off. A failure is reported and fails this run, so the next deploy retries it.
 */
const yes = true, no = false
const ACC = (pro: boolean, growth: boolean) => ({
  erp_accounting: pro, expenses: pro, invoices_full: pro, banking: pro, quotations: pro, installments: pro, purchasing: pro, vat_reports: pro,
  fixed_assets: growth, budgets: growth, cost_centers: growth, multi_currency_accounting: growth, advanced_reporting: growth,
})
const feat = (pro: boolean, growth: boolean) => ({
  website_publishing: yes, custom_domains: pro, remove_branding: pro, marketplace_participation: yes, ai_integrations: pro, ...ACC(pro, growth),
})
const mods = (marketplace: boolean) => ({ "commerce.physical": yes, reservations: yes, marketplace })
const bi = (en: string, ar: string) => ({ en, ar })

export const LAUNCH_PACKAGES = [
  {
    code: "start", name: "Start", display_name: "Start",
    description: "Free package for new businesses: website, products, reservations and the six AI specialists.",
    entitlements: { modules: mods(no), features: feat(no, no), limits: { products: 25, monthly_orders: 50, monthly_reservations: 50, staff: 2, locations: 1, media_storage_mb: 500, stores: 1 } },
    prices: { bhd: { monthly: "0.000", yearly: "0.000" } },
    offer: { public: yes, sort: 10, display_name: bi("Start", "البداية"), tagline: bi("Start selling today, free.", "ابدأ البيع اليوم مجاناً."), trial_days: 0, grace_days: 7,
      terms: { marketplace_commission_percent: "5", support: "standard", cloud_intelligence: "essential", ai_automation: "limited", invoices: "basic", ai_specialists: 6 },
      internal: { ai_monthly_ceiling_usd: "0.25" } },
  },
  {
    code: "pro", name: "Pro", display_name: "Pro",
    description: "Professional package: own domain, no Sedra branding, external AI and MCP, and professional accounting.",
    entitlements: { modules: mods(no), features: feat(yes, no), limits: { products: 1000, monthly_orders: 1000, monthly_reservations: 1000, staff: 6, locations: 2, media_storage_mb: 2048, stores: 1 } },
    prices: { bhd: { monthly: "9.900", yearly: "99.000" } },
    offer: { public: yes, sort: 20, highlighted: yes, display_name: bi("Pro", "المحترف"), tagline: bi("For growing businesses.", "للأعمال النامية."), trial_days: 14, grace_days: 7,
      terms: { marketplace_commission_percent: "3", support: "priority", cloud_intelligence: "professional", ai_automation: "standard", invoices: "full", ai_specialists: 6 },
      internal: { ai_monthly_ceiling_usd: "3.00" } },
  },
  {
    code: "growth", name: "Growth", display_name: "Growth",
    description: "Advanced package: unlimited catalogue and orders, marketplace operation and advanced accounting.",
    entitlements: { modules: mods(yes), features: feat(yes, yes), limits: { products: null, monthly_orders: null, monthly_reservations: null, staff: 26, locations: 10, media_storage_mb: 10240, stores: 1 } },
    prices: { bhd: { monthly: "24.900", yearly: "249.000" } },
    offer: { public: yes, sort: 30, display_name: bi("Growth", "النمو"), tagline: bi("For established businesses and marketplaces.", "للأعمال الراسخة والأسواق."), trial_days: 14, grace_days: 7,
      terms: { marketplace_commission_percent: "1", support: "enhanced", cloud_intelligence: "advanced", ai_automation: "advanced", invoices: "full", ai_specialists: 6 },
      internal: { ai_monthly_ceiling_usd: "8.00" } },
  },
  {
    code: "enterprise", name: "Enterprise", display_name: "Enterprise",
    description: "Negotiated package: custom pricing, entitlements, usage limits, AI allowances and integrations.",
    entitlements: { modules: mods(yes), features: feat(yes, yes), limits: { products: null, monthly_orders: null, monthly_reservations: null, staff: null, locations: null, media_storage_mb: 10240, stores: 1 } },
    prices: null,
    offer: { public: yes, sort: 40, contact_sales: yes, display_name: bi("Enterprise", "المؤسسات"), tagline: bi("Tailored to your business.", "مصمم لأعمالك."), trial_days: 0, grace_days: 7,
      terms: { marketplace_commission_percent: null, support: "dedicated", cloud_intelligence: "custom", ai_automation: "custom", invoices: "full", ai_specialists: 6 },
      internal: { ai_monthly_ceiling_usd: null } },
  },
]

export async function seedCommercialPackages(c: any) {
  const svc = c.resolve(BUSINESS_MODULE)
  const created: string[] = [], kept: string[] = []
  for (const p of LAUNCH_PACKAGES) {
    const [existing] = await svc.listPlans({ code: p.code }, { take: 1 })
    if (existing) { kept.push(p.code); continue }
    await svc.createPlans({ ...p, version: 1, status: "active", classification: "commercial", is_default: false, offer: OfferSchema.parse(p.offer) })
    created.push(p.code)
  }
  return { created, kept }
}

export default async function seedCommercialPackagesScript({ container }: { container: MedusaContainer }) {
  const log: any = container.resolve("logger")
  try {
    log.info(`[sedra] commercial packages: ${JSON.stringify(await seedCommercialPackages(container))}`)
  } catch (e) {
    // Reported and rethrown: the script is then not recorded as run, so the next deploy retries it.
    log.error(`[sedra] commercial packages failed: ${(e as Error).message}`)
    throw e
  }
}
