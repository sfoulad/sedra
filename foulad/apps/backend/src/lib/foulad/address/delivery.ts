import crypto from "crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { updateCartWorkflow } from "@medusajs/medusa/core-flows"
import { ADDRESS_MODULE } from "../../../modules/address"
import { TENANT_MODULE } from "../../../modules/tenant"
import { FouladError } from "../errors"
import { getPolicy } from "../onboarding/policy"
import { TenantScope, assertScopedOrder } from "../scope"
import { PUBLIC_API } from "../gateway-runtime"
import { maskPhone } from "../redact"
import { isPerson } from "../ai-disclosure"
import { schemaFor } from "./schema"
import { setOrderMetadataKey } from "../order-metadata"
import { buildingKey, contributeBuildingFromOrder, deliveryReadiness, inputOfStored, sedraAddressOf, shareTokenHash, storedDeliveryStatus, toMedusaAddress, validateAddress, type AddressInputT, type SedraAddress } from "./core"

/**
 * Delivery addresses across sales channels: the cart's structured delivery address, checkout enforcement, the
 * immutable order snapshot, merchant access to the delivery location of THEIR orders, directions and secure
 * location sharing. Designed for future Sedra Driver (assignment, tracking, zones, distance pricing, proof of
 * delivery, cash on delivery): the order snapshot carries a "delivery" block those features will fill.
 */
type C = any
const query = (c: C) => c.resolve(ContainerRegistrationKeys.QUERY)

const isPickupMethod = (m: any) => !!m?.shipping_option?.data?.pickup || /-pickup(-|$)/.test(m?.shipping_option?.type?.code ?? "")

/** Sets the cart's delivery address from a structured address or a saved address of the signed-in customer. */
export async function setCartDeliveryAddress(c: C, cartId: string, b: { address?: AddressInputT; address_id?: string }, customerId: string | null) {
  const { data: [cart] } = await query(c).graph({ entity: "cart", fields: ["id", "customer_id", "completed_at", "sales_channel_id"], filters: { id: cartId } })
  if (!cart || cart.completed_at) throw new FouladError("not_found", "Cart not found")
  if (customerId && cart.customer_id && cart.customer_id !== customerId) throw new FouladError("forbidden", "This cart belongs to another account", { reason: "cart_not_yours" })
  let input = b.address
  if (b.address_id) {
    if (!customerId) throw new FouladError("unauthenticated", "Sign in to use a saved address", { reason: "sign_in_required" })
    const [row] = await c.resolve(Modules.CUSTOMER).listCustomerAddresses({ id: b.address_id, customer_id: customerId }, { take: 1 })
    if (!row) throw new FouladError("not_found", "Address not found")
    const sa = sedraAddressOf(row)!
    input = {
      country_code: sa.country_code, recipient_name: sa.recipient_name, phone: sa.phone, area: sa.area, block: sa.block, road: sa.road, building: sa.building, flat: sa.flat, floor: sa.floor,
      instructions: sa.instructions, address_1: sa.address_1, address_2: sa.address_2, city: sa.city, province: sa.province, postal_code: sa.postal_code,
      location: sa.location && sa.location.source !== "legacy" ? { lat: sa.location.lat, lng: sa.location.lng, source: (["pin", "device_gps"].includes(sa.location.source) ? sa.location.source : "pin") as any, confirmed: sa.location.confirmed } : null,
    }
  }
  if (!input) throw new FouladError("invalid_input", "Send an address or a saved address id", { reason: "address_required" })
  // No building-cache contribution here: carts are anonymous and cheap to repeat (see contributeBuildingFromOrder).
  const v = await validateAddress(c, input, "delivery")
  const policy = await getPolicy(c)
  if (!v.ok && policy.delivery_address_enforcement === "enforce") throw new FouladError("invalid_input", "Complete the delivery address", { reason: "delivery_address_incomplete", errors: v.errors, warnings: v.warnings, address: v.address })
  const addr = toMedusaAddress(v.address, { sedra_address_complete: v.ok })
  await updateCartWorkflow(c).run({ input: { id: cartId, shipping_address: addr as any } })
  return { ok: v.ok, errors: v.errors, warnings: v.warnings, address: v.address, resolution: v.resolution, enforcement: policy.delivery_address_enforcement }
}


/**
 * Checkout rule: a delivery (not pickup) to a structured-address country needs a complete structured address.
 * Nothing stored on the cart address is trusted: storedDeliveryStatus checks the server signature, every column,
 * the fields, the contact number and the location source; then validateAddress runs again on the server.
 */
export async function deliveryAddressCheck(c: C, cartId: string) {
  const policy = await getPolicy(c)
  const enforcement = policy.delivery_address_enforcement
  if (enforcement === "off") return { ok: true, enforcement: "off" }
  const { data: [cart] } = await query(c).graph({ entity: "cart", fields: ["id", "shipping_address.*", "shipping_methods.shipping_option.data", "shipping_methods.shipping_option.type.code", "shipping_methods.shipping_option_id"], filters: { id: cartId } })
  if (!cart) return { ok: true, enforcement }
  const methods = cart.shipping_methods ?? []
  if (!methods.length || methods.every(isPickupMethod)) return { ok: true, enforcement, pickup: true }
  if (!cart.shipping_address) return { ok: false, reason: "delivery_address_missing", enforcement }
  const schema = await schemaFor(c, String(cart.shipping_address.country_code ?? "zz"))
  const st = storedDeliveryStatus(schema, cart.shipping_address)
  if (!st.complete) return { ok: false, reason: st.reason, enforcement, verification: st.address?.verification ?? null }
  if (cart.shipping_address.metadata?.sedra_address) {
    const v = await validateAddress(c, inputOfStored(st.address!), "delivery").catch(() => null)
    if (!v?.ok) return { ok: false, reason: "delivery_address_incomplete", enforcement, errors: v?.errors ?? [], verification: st.address?.verification ?? null }
  }
  return { ok: true, reason: null, enforcement, verification: st.address?.verification ?? null }
}

/* ---------------------------------------------------------------- immutable order snapshot */

/** Called once when an order is placed. Never overwritten: later address edits do not change what was ordered. */
export async function snapshotOrderDelivery(c: C, orderId: string) {
  const { data: [o] } = await query(c).graph({ entity: "order", fields: ["id", "metadata", "shipping_address.*", "shipping_methods.name", "shipping_methods.shipping_option_id", "shipping_methods.data"], filters: { id: orderId } })
  if (!o || o.metadata?.sedra_delivery) return null
  const sa = sedraAddressOf(o.shipping_address)
  const snapshot = {
    v: 1, captured_at: new Date().toISOString(), address: sa,
    hash: sa ? crypto.createHash("sha256").update(JSON.stringify(sa)).digest("hex").slice(0, 16) : null,
    method: o.shipping_methods?.[0]?.name ?? null,
    quality: !sa ? "none" : sa.verification,
    // Future Sedra Driver fields (filled by delivery operations, never by the customer).
    delivery: { status: "pending", zone_id: null, driver_id: null, assigned_at: null, distance_m: null, proof: null, cod: null },
  }
  // Only metadata.sedra_delivery, and only while it is absent (once-only, also under concurrency).
  return (await setOrderMetadataKey(c, o.id, "sedra_delivery", snapshot, { onlyIfAbsent: true })) ? snapshot : null
}

/* ---------------------------------------------------------------- building cache (after fulfilment / delivery) */

/**
 * Feeds the anonymous building cache from a fulfilled or delivered order: delivery (not pickup), a signed and
 * complete structured address, at most once per order and once per customer and building. Stores no person or
 * order reference in the cache; the per-customer marker lives on the customer's own order (sedra_building_contribution).
 */
export async function contributeFromFulfilledOrder(c: C, orderId: string) {
  const { data: [o] } = await query(c).graph({ entity: "order", fields: ["id", "customer_id", "metadata", "shipping_address.*", "shipping_methods.shipping_option_id"], filters: { id: orderId } })
  if (!o || o.metadata?.sedra_building_contribution) return { contributed: false, reason: o ? "already_done" : "not_found" }
  const mark = async (m: Record<string, any>) => setOrderMetadataKey(c, o.id, "sedra_building_contribution", { ...m, at: new Date().toISOString() })
  const optionIds = (o.shipping_methods ?? []).map((m: any) => m.shipping_option_id).filter(Boolean)
  if (!optionIds.length) return { contributed: false, reason: "no_delivery_method" }
  const { data: options } = await query(c).graph({ entity: "shipping_option", fields: ["id", "data", "type.code"], filters: { id: optionIds } })
  if (!options.length || options.some((op: any) => isPickupMethod({ shipping_option: op }))) return { contributed: false, reason: "pickup" }
  const sa = o.shipping_address
  const schema = await schemaFor(c, String(sa?.country_code ?? "zz"))
  const st = storedDeliveryStatus(schema, sa)
  if (!st.complete || !sa?.metadata?.sedra_address) return { contributed: false, reason: st.reason ?? "unstructured" }
  const key = buildingKey(st.address!)
  if (!o.customer_id) return { contributed: false, reason: "no_customer" }
  const { data: mine } = await query(c).graph({ entity: "order", fields: ["id", "metadata"], filters: { customer_id: o.customer_id }, pagination: { take: 500 } })
  if (mine.some((x: any) => x.id !== o.id && x.metadata?.sedra_building_contribution?.key === key && x.metadata?.sedra_building_contribution?.applied)) {
    await mark({ key, applied: false, reason: "customer_already_contributed" })
    return { contributed: false, reason: "customer_already_contributed" }
  }
  const res = await contributeBuildingFromOrder(c, st.address)
  await mark({ key, applied: !!res })
  return { contributed: !!res, reason: res ? null : "rejected" }
}

/* ---------------------------------------------------------------- merchant views */

const round = (v: number, d = 3) => Math.round(v * 10 ** d) / 10 ** d

const directions = (lat: number, lng: number) => ({
  google_maps: `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`,
  apple_maps: `https://maps.apple.com/?daddr=${lat},${lng}`,
  waze: `https://waze.com/ul?ll=${lat},${lng}&navigate=yes`,
  geo_uri: `geo:${lat},${lng}`,
})

/**
 * person: a team member in the Sedra app (everything; unchanged from v1). courier: a share link (exact point; contact
 * only when chosen). assistant: AI assistants and API clients, minimum-necessary disclosure: country, region, area,
 * city and block, an area-level point (2 decimals, about 1 km; no directions), readiness for delivery and has_*
 * booleans. No name, phone (not even masked), road, building, flat, floor, instructions or postal code.
 */
export type DeliveryViewMode = "person" | "courier" | "assistant"

export function deliveryView(sa: SedraAddress | null, mode: DeliveryViewMode, opts: { contact?: boolean; readiness?: { ready_for_delivery: boolean; missing_for_delivery: string[] } } = {}) {
  if (!sa) return null
  if (mode === "assistant") {
    const l = sa.location
    const point = l && typeof l.lat === "number" && typeof l.lng === "number" ? { lat: round(l.lat, 2), lng: round(l.lng, 2) } : null
    return {
      redacted: true, recipient_name: null, has_recipient_name: !!sa.recipient_name, phone: null, has_phone: !!sa.phone,
      country_code: sa.country_code, area: sa.area, region: sa.region, block: sa.block, road: null, building: null, flat: null, floor: null, instructions: null, has_instructions: !!sa.instructions,
      address_1: null, address_2: null, city: sa.city, postal_code: null,
      address_text: [sa.block && `Block ${sa.block}`, sa.area, sa.region ?? sa.city].filter(Boolean).join(", ") || null,
      location: point ? { ...point, precision: "area", accuracy_m: 1000, confirmed: !!l!.confirmed, rounded: true } : null,
      verification: sa.verification, ready_for_delivery: opts.readiness?.ready_for_delivery ?? null, missing_for_delivery: opts.readiness?.missing_for_delivery ?? null,
      directions: null,
    }
  }
  const contact = mode === "person" || !!opts.contact
  return {
    recipient_name: sa.recipient_name, phone: contact ? sa.phone : maskPhone(sa.phone),
    country_code: sa.country_code, area: sa.area, region: sa.region, block: sa.block, road: sa.road, building: sa.building, flat: sa.flat, floor: sa.floor, instructions: sa.instructions,
    address_1: sa.address_1, address_2: sa.address_2, city: sa.city, postal_code: sa.postal_code, address_text: sa.address_text,
    location: sa.location ? { lat: sa.location.lat, lng: sa.location.lng, accuracy_m: sa.location.accuracy_m, source: sa.location.source, confirmed: sa.location.confirmed } : null,
    verification: sa.verification, directions: sa.location ? directions(sa.location.lat, sa.location.lng) : null,
  }
}

async function orderStatus(c: C, orderId: string) {
  const { data: [o] } = await query(c).graph({ entity: "order", fields: ["id", "status"], filters: { id: orderId } })
  return o?.status ?? null
}

/** Delivery location of one of the business's own orders (tenant-isolated; snapshot when present, else live). */
export async function orderDeliveryLocation(c: C, ctx: { tenantId: string; vendorId?: string | null; actor: any; courier?: { contact: boolean } }, orderId: string) {
  await assertScopedOrder({ container: c, tenantId: ctx.tenantId, vendorId: ctx.vendorId ?? null }, orderId)
  const { data: [o] } = await query(c).graph({ entity: "order", fields: ["id", "display_id", "metadata", "shipping_address.*", "shipping_methods.name"], filters: { id: orderId } })
  if (!o) throw new FouladError("not_found", "Order not found")
  const snap = o.metadata?.sedra_delivery
  const sa: SedraAddress | null = snap?.address ?? sedraAddressOf(o.shipping_address)
  const mode: DeliveryViewMode = ctx.courier ? "courier" : isPerson(ctx.actor) ? "person" : "assistant"
  const readiness = mode === "assistant" && sa ? deliveryReadiness(await schemaFor(c, sa.country_code), sa) : undefined
  return {
    order_id: o.id, display_id: o.display_id, method: snap?.method ?? o.shipping_methods?.[0]?.name ?? null,
    snapshot: snap ? { captured_at: snap.captured_at, hash: snap.hash, immutable: true } : { captured_at: null, hash: null, immutable: false, note: "Order placed before delivery snapshots; showing the stored order address." },
    delivery_address: deliveryView(sa, mode, { contact: ctx.courier?.contact, readiness }),
    delivery: snap?.delivery ?? null,
  }
}

/* ---------------------------------------------------------------- secure location sharing */

/*
 * Share links are managed with tenantFor(..., "manager"), which refuses marketplace vendor seats (vendor seats hold
 * no business-level role above viewer), so share functions take the business only; there is no vendor branch.
 */

export async function createLocationShare(c: C, actor: any, tenantId: string, orderId: string, b: { hours?: number; include_contact?: boolean }) {
  if (actor.type !== "user") throw new FouladError("forbidden", "Location links are created by a person in the Sedra app", { reason: "human_only" })
  await assertScopedOrder({ container: c, tenantId, vendorId: null }, orderId)
  const loc = await orderDeliveryLocation(c, { tenantId, actor }, orderId)
  if ((await orderStatus(c, orderId)) === "canceled") throw new FouladError("conflict", "This order is canceled", { reason: "order_canceled" })
  if (!loc.delivery_address?.location) throw new FouladError("conflict", "This order has no map location to share", { reason: "no_location" })
  const token = `sdr_loc_${crypto.randomBytes(24).toString("base64url")}`
  const hours = Math.min(Math.max(b.hours ?? 24, 1), 72)
  const row = await c.resolve(ADDRESS_MODULE).createLocationShares({ token_hash: shareTokenHash(token), tenant_id: tenantId, order_id: orderId, include_contact: !!b.include_contact, created_by: actor.id, expires_at: new Date(Date.now() + hours * 3600e3) })
  return { id: row.id, url: `${PUBLIC_API()}/sedra/sites/location/${token}`, expires_at: row.expires_at, include_contact: row.include_contact }
}

export async function revokeLocationShare(c: C, tenantId: string, orderId: string, shareId: string) {
  await assertScopedOrder({ container: c, tenantId, vendorId: null }, orderId)
  const s = c.resolve(ADDRESS_MODULE)
  const [row] = await s.listLocationShares({ id: shareId, tenant_id: tenantId, order_id: orderId }, { take: 1 })
  if (!row) throw new FouladError("not_found", "Link not found")
  await s.updateLocationShares({ id: row.id, revoked_at: new Date() })
  return { id: row.id, revoked: true }
}

/** Revokes every live link of an order (order canceled or delivered). */
export async function revokeOrderShares(c: C, orderId: string) {
  const s = c.resolve(ADDRESS_MODULE)
  const rows = await s.listLocationShares({ order_id: orderId, revoked_at: null }, { take: 200 })
  if (rows.length) await s.updateLocationShares(rows.map((r: any) => ({ id: r.id, revoked_at: new Date() })))
  return rows.length
}

export async function listLocationShares(c: C, tenantId: string, orderId: string) {
  await assertScopedOrder({ container: c, tenantId, vendorId: null }, orderId)
  const rows = await c.resolve(ADDRESS_MODULE).listLocationShares({ tenant_id: tenantId, order_id: orderId }, { take: 50, order: { created_at: "DESC" } })
  return rows.map((r: any) => ({ id: r.id, expires_at: r.expires_at, revoked_at: r.revoked_at, include_contact: r.include_contact, views: r.views, last_viewed_at: r.last_viewed_at, created_at: r.created_at }))
}

/** The person who created a link must still be a manager or owner of the business (or a platform admin). */
async function creatorStillAuthorized(c: C, tenantId: string, userId: string) {
  const tenants = c.resolve(TENANT_MODULE)
  const [m] = await tenants.listTenantMembers({ tenant_id: tenantId, actor_type: "user", actor_id: userId }, { take: 1 })
  if (m && !m.vendor_id && ["manager", "owner"].includes(m.role)) return true
  const [admin] = await tenants.listPlatformAdmins({ user_id: userId }, { take: 1 }).catch(() => [])
  return !!admin
}

const expired = () => new FouladError("not_found", "This location link has expired")

/**
 * Public view behind a share link: only what a courier needs; contact only when the business chose to share it.
 * The link stops working when it expires or is revoked, when the order is canceled or delivered (revokeOrderShares),
 * and when its creator is no longer a manager or owner of the business (checked on every view, so member removal
 * through any path revokes it). The view counter is incremented atomically in the same statement that checks
 * revocation and expiry.
 */
export async function sharedLocation(c: C, token: string) {
  const s = c.resolve(ADDRESS_MODULE)
  const [row] = await s.listLocationShares({ token_hash: shareTokenHash(String(token ?? "")) }, { take: 1 })
  if (!row || row.revoked_at || new Date(row.expires_at).getTime() < Date.now()) throw expired()
  if (!(await creatorStillAuthorized(c, row.tenant_id, row.created_by))) {
    await s.updateLocationShares({ id: row.id, revoked_at: new Date() })
    throw expired()
  }
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await pg.raw(
    `update "foulad_location_share" set "views" = "views" + 1, "last_viewed_at" = now(), "updated_at" = now()
     where "id" = ? and "deleted_at" is null and "revoked_at" is null and "expires_at" > now() returning "views"`,
    [row.id]
  )
  if (!(r?.rows ?? []).length) throw expired()
  const loc = await orderDeliveryLocation(c, { tenantId: row.tenant_id, actor: { type: "share" }, courier: { contact: !!row.include_contact } }, row.order_id)
  if ((await orderStatus(c, row.order_id)) === "canceled") throw expired()
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(row.tenant_id).catch(() => null)
  const d = loc.delivery_address!
  return {
    business: t?.name ?? null, order: loc.display_id, expires_at: row.expires_at,
    destination: { recipient_name: row.include_contact ? d.recipient_name : (d.recipient_name ?? "").split(" ")[0] || null, phone: row.include_contact ? d.phone : null, address_text: d.address_text, block: d.block, road: d.road, building: d.building, flat: d.flat, floor: d.floor, area: d.area, instructions: d.instructions, location: d.location, directions: d.directions },
  }
}

export { TenantScope }
