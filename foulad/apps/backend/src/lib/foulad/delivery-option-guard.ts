import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { TenantScope } from "./scope"
import { tenantsOfCart } from "./onboarding/commercial-gate"

/**
 * Core-side check that a cart's delivery option (a Sedra delivery option or pickup point, i.e. a Medusa shipping
 * option on a business's fulfillment set) may still be used. The storefront also checks, but the Store API can be
 * called directly and storefront caches can be stale, so Core decides: when a shipping method is added
 * (POST /store/carts/:id/shipping-methods), when a payment session is opened, and inside cart completion (the
 * completeCartWorkflow validate hook, so webhook-driven completion is covered too). Prices and totals are untouched.
 */
type C = any

export const DELIVERY_OPTION_UNAVAILABLE = "delivery_option_unavailable"
export const DELIVERY_OPTION_COPY = {
  message: "This delivery option is no longer available. Please choose another.",
  user_message: { en: "This delivery option is no longer available. Please choose another.", ar: "خيار التوصيل هذا لم يعد متاحًا. يرجى اختيار خيار آخر." },
}

export type DeliveryOptionCause = "not_found" | "disabled" | "return_option" | "device_only" | "kind_mismatch" | "address_mismatch"

/** What Core knows about one shipping option, relative to one cart. */
export type OptionFacts = {
  id: string
  /** False when the option was deleted or never existed. */
  exists: boolean
  enabled: boolean
  is_return: boolean
  kind: "pickup" | "delivery"
  /** The option sits on a stock location of one of the cart's businesses (the cart owner or a marketplace vendor). */
  owned: boolean
  /** The option sits on a vending machine's stock location (only that machine's own sales channel may use it). */
  device_only: boolean
  /** The cart's sales channel is linked to that machine's stock location (the machine's own cart). */
  device_channel: boolean
  /** Country codes of the option's service zone when every geo zone is a country zone; null = not checked. */
  countries: string[] | null
}

export type CartFacts = {
  /** The shopper's chosen mode on the Sedra storefront (cart.metadata.sedra_checkout.mode), if any. */
  mode: "pickup" | "delivery" | null
  /** The delivery address country (lower case), if any. */
  country_code: string | null
}

/**
 * Pure decision, unit-tested: the first reason the option cannot be used on this cart, or null when it can.
 * Ownership is decided first and an option of another business answers exactly like a missing one ("not_found"),
 * so a caller cannot probe other businesses' option ids or learn anything else about them (return option, enabled).
 */
export function judgeDeliveryOption(o: OptionFacts, cart: CartFacts): DeliveryOptionCause | null {
  if (!o.exists || !o.owned) return "not_found"
  if (o.is_return) return "return_option"
  if (o.device_only && !o.device_channel) return "device_only"
  if (!o.enabled) return "disabled"
  if (cart.mode && cart.mode !== o.kind) return "kind_mismatch"
  if (o.kind === "delivery" && o.countries && cart.country_code && !o.countries.includes(cart.country_code)) return "address_mismatch"
  return null
}

/** A refusal. `audit` (cart and businesses) is for logs and the audit trail only: it is never sent to the client. */
export type DeliveryOptionRefusal = FouladError & { audit?: { cart_id: string; tenant_ids: string[]; cause: DeliveryOptionCause; option_id: string | null } }

export function deliveryOptionError(cause: DeliveryOptionCause, optionId: string | null, audit?: { cart_id: string; tenant_ids: string[] }): DeliveryOptionRefusal {
  const e: DeliveryOptionRefusal = new FouladError("conflict", DELIVERY_OPTION_COPY.message, { reason: DELIVERY_OPTION_UNAVAILABLE, cause, option_id: optionId })
  if (audit) e.audit = { ...audit, cause, option_id: optionId }
  return e
}

const ruleTrue = (o: any, attribute: string) => (o.rules ?? []).some((r: any) => r.attribute === attribute && String(r.value) === "true")
const isPickup = (o: any) => !!o?.data?.pickup || /-pickup(-|$)/.test(o?.type?.code ?? "")

async function loadCart(c: C, cartId: string) {
  const { data: [cart] } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: "cart",
    fields: ["id", "sales_channel_id", "metadata", "shipping_address.country_code", "shipping_methods.id", "shipping_methods.shipping_option_id"],
    filters: { id: cartId },
  })
  return cart as any
}

async function hasOrder(c: C, cartId: string) {
  const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
  return !!(data as any[])[0]?.order_id
}

/** Shipping option id -> { location kind, linked sales channels } for every stock location of the cart's businesses. */
export async function ownedOptions(c: C, tenants: string[]) {
  const out = new Map<string, { vending: boolean; channels: string[] }>()
  const locIds = [...new Set((await Promise.all(tenants.map((t) => TenantScope.stockLocationIds(c, t)))).flat())]
  if (!locIds.length) return out
  const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: "stock_location",
    fields: ["id", "metadata", "sales_channels.id", "fulfillment_sets.service_zones.shipping_options.id"],
    filters: { id: locIds },
  })
  for (const l of data as any[]) {
    const vending = l.metadata?.kind === "vending_machine"
    const channels = (l.sales_channels ?? []).map((s: any) => s.id)
    for (const fs of l.fulfillment_sets ?? []) for (const z of fs.service_zones ?? []) for (const so of z.shipping_options ?? []) {
      const prev = out.get(so.id)
      out.set(so.id, prev ? { vending: prev.vending || vending, channels: [...prev.channels, ...channels] } : { vending, channels })
    }
  }
  return out
}

async function optionFacts(c: C, cart: any, optionIds: string[], tenants: string[]): Promise<OptionFacts[]> {
  const ids = [...new Set(optionIds.filter(Boolean))]
  const owned = await ownedOptions(c, tenants)
  const { data } = ids.length
    ? await c.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: "shipping_option",
        fields: ["id", "data", "type.code", "rules.attribute", "rules.value", "service_zone.geo_zones.type", "service_zone.geo_zones.country_code"],
        filters: { id: ids },
      })
    : { data: [] }
  return ids.map((id) => {
    const o = (data as any[]).find((x) => x.id === id)
    const own = owned.get(id)
    const zones = o?.service_zone?.geo_zones ?? []
    return {
      id,
      exists: !!o,
      enabled: !!o && ruleTrue(o, "enabled_in_store"),
      is_return: !!o && ruleTrue(o, "is_return"),
      kind: isPickup(o) ? "pickup" : "delivery",
      owned: !!own,
      device_only: !!own?.vending,
      device_channel: !!own && own.channels.includes(cart.sales_channel_id),
      countries: zones.length && zones.every((z: any) => z.type === "country") ? zones.map((z: any) => String(z.country_code).toLowerCase()) : null,
    }
  })
}

function cartFacts(cart: any): CartFacts {
  const mode = cart?.metadata?.sedra_checkout?.mode
  const cc = cart?.shipping_address?.country_code
  return { mode: mode === "pickup" || mode === "delivery" ? mode : null, country_code: cc ? String(cc).toLowerCase() : null }
}

/**
 * Throws FouladError conflict (reason delivery_option_unavailable) when an option cannot be used on the cart.
 * `optionIds` = the options being added; omitted = the cart's current shipping methods (completion, payment).
 * A cart that does not exist is left to the route (it answers 404 itself).
 */
export async function assertDeliveryOptionsUsable(c: C, cartId: string, optionIds?: string[]) {
  const cart = await loadCart(c, cartId)
  if (!cart) return
  // Completion retry or webhook redelivery for a cart that already became an order: nothing to re-check.
  if (!optionIds && (await hasOrder(c, cartId))) return
  // A shipping method without an option id (a custom or manual method, not a Sedra delivery option) is not judged
  // here: upstream Medusa's own completion checks apply to it. A deleted option keeps its id and is refused below.
  const ids = optionIds ?? (cart.shipping_methods ?? []).map((m: any) => m.shipping_option_id).filter(Boolean)
  if (!ids.length) return
  const tenants = await tenantsOfCart(c, cartId, { strict: true })
  const facts = await optionFacts(c, cart, ids, tenants)
  const cf = cartFacts(cart)
  for (const f of facts) {
    const cause = judgeDeliveryOption(f, cf)
    if (cause) throw deliveryOptionError(cause, f.id, { cart_id: cartId, tenant_ids: tenants })
  }
}

/** HTTP body for a refusal: the usual Sedra error envelope plus a top-level stable code, like the address guard. */
export function deliveryOptionRefusalBody(e: FouladError) {
  return { ok: false, status: "error", type: "not_allowed", code: DELIVERY_OPTION_UNAVAILABLE, message: DELIVERY_OPTION_COPY.message, error: { ...e.toJSON(), user_message: { ...DELIVERY_OPTION_COPY.user_message } } }
}

export function isDeliveryOptionRefusal(e: unknown): e is DeliveryOptionRefusal {
  return e instanceof FouladError && (e.details as any)?.reason === DELIVERY_OPTION_UNAVAILABLE
}
