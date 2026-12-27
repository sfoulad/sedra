import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { discardTenant } from "./tenant-owner-lock"
import {
  createApiKeysWorkflow,
  createRegionsWorkflow,
  createSalesChannelsWorkflow,
  createShippingOptionsWorkflow,
  createShippingProfilesWorkflow,
  createStockLocationsWorkflow,
  createTaxRegionsWorkflow,
  linkSalesChannelsToApiKeyWorkflow,
  linkSalesChannelsToStockLocationWorkflow,
  updateStoresWorkflow,
  updateTaxRegionsWorkflow,
} from "@medusajs/medusa/core-flows"
import { TENANT_MODULE } from "../../modules/tenant"
import { BUSINESS_MODULE } from "../../modules/business"
import { ensureAddress } from "./website-address"
import { FouladError } from "./errors"
import { isReservedBusinessHandle } from "./reserved-handles"
import { applyDefaultsToNewBusiness } from "./workforce/defaults"

type Container = any

export const SANDBOX_PROVIDER_ID = "pp_sedra_sandbox"
/** Earlier id of the same sandbox provider; still registered for existing data. */
export const LEGACY_SANDBOX_PROVIDER_ID = "pp_foulad-sandbox_foulad-sandbox"
export const BAHRAIN_VAT_RATE = 10 // Bahrain standard VAT rate (%) since 1 Jan 2022.
/**
 * Sedra tax provider: applies the rate only to VAT-registered businesses (src/modules/tax-sedra, lib/foulad/vat.ts).
 * Registered one release before the Bahrain tax region was switched to it, so no serving build meets a region whose
 * provider it does not know. New regions are created on it; an existing region is only ever switched by the migration
 * script switch-bahrain-tax-region-to-sedra-vat, never here, so a manual revert to tp_system (rollback runbook) sticks.
 */
export const SEDRA_TAX_PROVIDER_ID = "tp_sedra_vat"

/** Switches the Bahrain tax region to the Sedra VAT provider (idempotent). Used only by the migration script. */
export async function switchBahrainToSedraVat(container: Container) {
  const taxSvc = container.resolve(Modules.TAX)
  const regions = await taxSvc.listTaxRegions({ country_code: "bh", parent_id: null } as any)
  const stale = (regions as any[]).filter((r) => r.provider_id !== SEDRA_TAX_PROVIDER_ID)
  if (stale.length) {
    await updateTaxRegionsWorkflow(container).run({ input: stale.map((r) => ({ id: r.id, provider_id: SEDRA_TAX_PROVIDER_ID })) as any })
  }
  return stale.map((r) => ({ id: r.id, from: r.provider_id ?? null }))
}

/** Idempotently prepares platform-wide defaults: BHD store currency, Bahrain region, VAT, shipping profile. */
export async function ensurePlatformBase(container: Container) {
  const storeSvc = container.resolve(Modules.STORE)
  const regionSvc = container.resolve(Modules.REGION)
  const taxSvc = container.resolve(Modules.TAX)
  const fulfillment = container.resolve(Modules.FULFILLMENT)
  const [store] = await storeSvc.listStores()
  await updateStoresWorkflow(container).run({
    input: {
      selector: { id: store.id },
      update: {
        name: "Sedra",
        supported_currencies: [{ currency_code: "bhd", is_default: true }, { currency_code: "usd" }],
      } as any,
    },
  })
  let [region] = await regionSvc.listRegions({ name: "Bahrain" })
  if (!region) {
    const { result } = await createRegionsWorkflow(container).run({
      input: { regions: [{ name: "Bahrain", currency_code: "bhd", countries: ["bh"], automatic_taxes: true, payment_providers: [SANDBOX_PROVIDER_ID, "pp_system_default", "pp_offline_sedra"] }] },
    })
    region = result[0]
  }
  const taxRegions = await taxSvc.listTaxRegions({ country_code: "bh" })
  if (!taxRegions.length) {
    await createTaxRegionsWorkflow(container).run({
      input: [{ country_code: "bh", provider_id: SEDRA_TAX_PROVIDER_ID, default_tax_rate: { name: "Bahrain VAT", rate: BAHRAIN_VAT_RATE, code: "VAT" } }] as any,
    })
  }
  let [profile] = await fulfillment.listShippingProfiles({ type: "default" })
  if (!profile) {
    const { result } = await createShippingProfilesWorkflow(container).run({ input: { data: [{ name: "Default Shipping Profile", type: "default" }] } })
    profile = result[0]
  }
  return { store, region, shippingProfile: profile }
}

export type TenantSpec = {
  handle: string
  /** Created as "suspended" while no owner seat exists; the caller activates it after the seat (activateOwnedTenant). Default: active. */
  status?: "active" | "suspended"
  name: string
  default_locale?: "en" | "ar"
  /** Additive: business currency and timezone (defaults: BHD, Asia/Bahrain). */
  currency_code?: string
  timezone?: string
  industry?: string | null
  theme?: Record<string, any>
  content?: Record<string, any>
  settings?: Record<string, any>
  domains?: string[]
  location?: { name: string; city: string; address_1?: string }
  shipping?: { standard: number; express?: number; pickup?: boolean }
}

/**
 * Provisions one isolated business: tenant record + its own sales channel,
 * stock location, fulfillment set, shipping options and publishable API key,
 * all linked to the tenant. Re-running with an existing handle is a no-op.
 */
export async function provisionTenant(container: Container, spec: TenantSpec) {
  // Reserved handles (reserved-handles.ts) can never be created, whatever the path.
  if (isReservedBusinessHandle(spec.handle)) throw new FouladError("invalid_input", "This business handle is reserved", { reason: "handle_reserved" })
  const tenants = container.resolve(TENANT_MODULE)
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  const fulfillment = container.resolve(Modules.FULFILLMENT)
  const [existing] = await tenants.listTenants({ handle: spec.handle })
  if (existing) return { tenant: existing, created: false as const }

  const { region, shippingProfile } = await ensurePlatformBase(container)
  const tenant = await tenants.createTenants({
    handle: spec.handle,
    name: spec.name,
    ...(spec.status ? { status: spec.status } : {}),
    default_currency_code: spec.currency_code ?? "bhd",
    default_locale: spec.default_locale ?? "en",
    supported_locales: { locales: ["en", "ar"] },
    timezone: spec.timezone ?? "Asia/Bahrain",
    industry: spec.industry ?? null,
    domains: { hosts: spec.domains ?? [] },
    theme: spec.theme ?? null,
    content: spec.content ?? null,
    settings: { payment_providers: [SANDBOX_PROVIDER_ID], ...(spec.settings ?? {}) },
  })

  try {
  const { result: [sc] } = await createSalesChannelsWorkflow(container).run({
    input: { salesChannelsData: [{ name: `${spec.name} storefront`, description: `Sedra tenant ${spec.handle} (${tenant.id})` }] },
  })
  const loc = spec.location ?? { name: `${spec.name} warehouse`, city: "Manama" }
  const { result: [location] } = await createStockLocationsWorkflow(container).run({
    input: { locations: [{ name: loc.name, address: { city: loc.city, country_code: "BH", address_1: loc.address_1 ?? "" }, metadata: { foulad_tenant_id: tenant.id, kind: "warehouse" } }] },
  })
  await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" } })
  // A business pending an owner may be built again after a failed attempt (the failed one is discarded, its inert leftovers stay): its names carry the tenant id so they never collide.
  const uniq = spec.status === "suspended" ? ` ${tenant.id}` : ""
  const fset = await fulfillment.createFulfillmentSets({
    name: `${spec.handle}${uniq} delivery`,
    type: "shipping",
    service_zones: [{ name: `${spec.handle}${uniq} Bahrain`, geo_zones: [{ country_code: "bh", type: "country" }] }],
  })
  await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_set_id: fset.id } })
  const rules = [
    { attribute: "enabled_in_store", value: "true", operator: "eq" },
    { attribute: "is_return", value: "false", operator: "eq" },
  ]
  const ship = spec.shipping ?? { standard: 1.5, express: 3, pickup: true }
  const opts: any[] = [
    { name: "Standard delivery", code: "standard", description: "2-3 days within Bahrain", amount: ship.standard },
    ...(ship.express !== undefined ? [{ name: "Express delivery", code: "express", description: "Same or next day", amount: ship.express }] : []),
    ...(ship.pickup ? [{ name: "Pickup", code: "pickup", description: "Collect from our location", amount: 0 }] : []),
  ]
  await createShippingOptionsWorkflow(container).run({
    input: opts.map((o) => ({
      name: o.name,
      price_type: "flat",
      provider_id: "manual_manual",
      service_zone_id: fset.service_zones[0].id,
      shipping_profile_id: shippingProfile.id,
      type: { label: o.name, description: o.description, code: `${spec.handle}-${o.code}` },
      prices: [{ currency_code: "bhd", amount: o.amount }, { region_id: region.id, amount: o.amount }],
      rules,
    })) as any,
  })
  // Free return option: a signed-in shopper can request a return of their own order (store-return-guard.ts). Staff confirm the receipt.
  await createShippingOptionsWorkflow(container).run({
    input: [{
      name: "Return",
      price_type: "flat",
      provider_id: "manual_manual",
      service_zone_id: fset.service_zones[0].id,
      shipping_profile_id: shippingProfile.id,
      type: { label: "Return", description: "Return items to the business", code: `${spec.handle}-return` },
      prices: [{ currency_code: "bhd", amount: 0 }, { region_id: region.id, amount: 0 }],
      rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "true", operator: "eq" }],
    }] as any,
  })
  await linkSalesChannelsToStockLocationWorkflow(container).run({ input: { id: location.id, add: [sc.id] } })
  const { result: [pk] } = await createApiKeysWorkflow(container).run({
    input: { api_keys: [{ title: `${spec.name} storefront`, type: "publishable", created_by: "foulad-provisioning" }] },
  })
  await linkSalesChannelsToApiKeyWorkflow(container).run({ input: { id: pk.id, add: [sc.id] } })
  await link.create([
    { foulad_tenant: { foulad_tenant_id: tenant.id }, [Modules.SALES_CHANNEL]: { sales_channel_id: sc.id } },
    { foulad_tenant: { foulad_tenant_id: tenant.id }, [Modules.STOCK_LOCATION]: { stock_location_id: location.id } },
    { foulad_tenant: { foulad_tenant_id: tenant.id }, [Modules.API_KEY]: { api_key_id: pk.id } },
  ])
  // Every new business starts with physical commerce enabled (more modules are opt-in).
  await container.resolve(BUSINESS_MODULE).createBusinessModules({ tenant_id: tenant.id, module_id: "commerce.physical", status: "enabled", enabled_at: new Date(), changed_by: "system:provision" })
  // Free default website address (sedra.one/<address>); never blocks provisioning.
  try {
    await ensureAddress(container, tenant.id)
  } catch (e: any) {
    container.resolve(ContainerRegistrationKeys.LOGGER)?.warn?.(`[sedra] default website address for ${tenant.handle}: ${String(e?.name ?? "Error")}`)
  }
  // Default Living Workforce skills (owner decision 2026-12-03): the safe ones start on, no per-business setup. Never blocks provisioning.
  try {
    await applyDefaultsToNewBusiness(container, tenant.id)
  } catch (e: any) {
    container.resolve(ContainerRegistrationKeys.LOGGER)?.warn?.(`[sedra] workforce default skills for ${tenant.handle}: ${String(e?.name ?? "Error")}`)
  }
  // A business born pending an owner records that its infrastructure is COMPLETE; activation requires it (activateOwnedTenant), so a retry
  // after a failure inside this function can never activate a half-built business.
  let done = tenant
  if (spec.status === "suspended") done = await tenants.updateTenants({ id: tenant.id, settings: { ...((tenant.settings as any) ?? {}), ...(spec.settings ?? {}), infra_complete: true } })
  return { tenant: done, created: true as const, sales_channel_id: sc.id, stock_location_id: location.id, publishable_key: pk.token, region_id: region.id }
  } catch (e) {
    // A business born pending an owner that fails half-way is discarded (its handle becomes free), so the retry starts clean; if even that
    // fails it stays suspended and incomplete, logged and audited by discardTenant, and the retry discards it.
    if (spec.status === "suspended") await discardTenant(container, tenant.id)
    throw e
  }
}
