import { BUSINESS_MODULE } from "../../../modules/business"
import { classOf } from "../entitlement-catalog"
import { parseOffer, publicPlans, type Offer, type ProviderPrice } from "../commercial-catalogue"
import type { Cycle, ProviderId } from "./types"

/**
 * Provider-specific pricing (owner decision 2026-12-05: Tap is the primary provider; Apple In-App Purchase is optional and may
 * need separate pricing). The default price of a package is the Tap/web price (`plan.prices`). A package offer may carry an
 * optional price per other provider (`offer.provider_prices.apple`: monthly, yearly, currency_code and the App Store
 * `product_ids`). Nothing is configured by default, and a provider's prices are published (public catalogue, the subscription's
 * `available_providers`) only while that provider is enabled. Apple is enabled only by the environment variable
 * `SEDRA_BILLING_APPLE_ENABLED=true` (a provisioning switch, not a charging switch: Apple production purchases stay refused by
 * the charging guard while charging is off).
 */
export type Env = Record<string, string | undefined>

/** Whether Apple In-App Purchase is switched on. Off unless the environment says `true`. */
export const appleEnabled = (env: Env = process.env): boolean => String(env.SEDRA_BILLING_APPLE_ENABLED ?? "").trim().toLowerCase() === "true"

/** The providers whose own prices may be published right now. */
export const enabledPricingProviders = (env: Env = process.env): Array<"apple"> => (appleEnabled(env) ? ["apple"] : [])

const offerOf = (plan: any): Offer | null => parseOffer(plan?.offer)

/** A provider's own price block for a plan, or null when none is configured. */
export function providerPriceBlock(plan: any, provider: string): ProviderPrice | null {
  const block = (offerOf(plan)?.provider_prices as Record<string, ProviderPrice | undefined> | undefined)?.[provider]
  return block ?? null
}

/** The price this provider charges for the plan, cycle and currency, or null when it has no price of its own (then the default applies). */
export function providerPriceOf(plan: any, provider: string, cycle: Cycle, currency: string): string | null {
  const b = providerPriceBlock(plan, provider)
  if (!b || b.currency_code.toLowerCase() !== currency.toLowerCase()) return null
  return b[cycle] ?? null
}

/** What the public catalogue publishes for one package: only enabled providers, only where configured. Null when nothing is published. */
export function publishedProviderPrices(offer: Offer, currency: string, env: Env = process.env) {
  const out: Record<string, { currency_code: string; monthly: string | null; yearly: string | null; product_ids: { monthly: string | null; yearly: string | null } }> = {}
  for (const id of enabledPricingProviders(env)) {
    const b = offer.provider_prices?.[id]
    if (!b || b.currency_code.toLowerCase() !== currency.toLowerCase()) continue
    out[id] = { currency_code: b.currency_code, monthly: b.monthly ?? null, yearly: b.yearly ?? null, product_ids: { monthly: b.product_ids.monthly ?? null, yearly: b.product_ids.yearly ?? null } }
  }
  return Object.keys(out).length ? out : null
}

export type AppleProductTable = Record<string, { plan_code: string; cycle: Cycle }>

/**
 * App Store product id -> plan and cycle, built from the newest active version of every commercial plan. A product id that
 * two plans or cycles claim is dropped for both (fail closed: an ambiguous product is applied to no plan).
 */
export function appleProductTableFromPlans(plans: any[]): AppleProductTable {
  const table: AppleProductTable = {}
  const clash = new Set<string>()
  const latest = new Map<string, any>()
  for (const p of [...plans].sort((a, b) => Number(b.version) - Number(a.version))) if (!latest.has(p.code)) latest.set(p.code, p)
  for (const p of latest.values()) {
    if (classOf(p) !== "commercial") continue
    const b = providerPriceBlock(p, "apple")
    if (!b) continue
    for (const cycle of ["monthly", "yearly"] as const) {
      const id = b.product_ids[cycle]
      if (!id || b[cycle] === undefined) continue
      if (table[id] || clash.has(id)) { clash.add(id); delete table[id]; continue }
      table[id] = { plan_code: p.code, cycle }
    }
  }
  return table
}

export async function appleProductTable(c: any): Promise<AppleProductTable> {
  return appleProductTableFromPlans(await c.resolve(BUSINESS_MODULE).listPlans({ status: "active" }, { take: 500 }))
}

export type ProviderPricing = Record<string, Record<string, { currency_code: string; monthly: string | null; yearly: string | null; product_ids?: { monthly: string | null; yearly: string | null } }>>

/**
 * Per provider and package code: the price that provider charges, for the subscription's `available_providers`. Tap (and the
 * internal providers) show the default price; Apple appears only while enabled and only for packages that carry an Apple price.
 */
export async function providerPricing(c: any, currency: string, env: Env = process.env): Promise<ProviderPricing> {
  const cur = currency.toLowerCase()
  const out: ProviderPricing = { tap: {} }
  for (const { plan, offer } of await publicPlans(c)) {
    if (!offer || offer.contact_sales) continue
    const p = plan.prices?.[cur]
    if (!p) continue
    out.tap[plan.code] = { currency_code: cur, monthly: p.monthly === undefined ? null : String(p.monthly), yearly: p.yearly === undefined ? null : String(p.yearly) }
    const own = publishedProviderPrices(offer, cur, env)
    for (const [id, v] of Object.entries(own ?? {})) (out[id] ??= {})[plan.code] = v
  }
  return out
}

export const PRICED_PROVIDERS: readonly ProviderId[] = ["tap", "apple"]
