import crypto from "node:crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { getOrdersListWorkflow } from "@medusajs/medusa/core-flows"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { websiteUrl } from "./website-address"
import { listSignInMethods, methodPhoneVerified, identitiesOf } from "./customer-auth"
import { customerAuthV2 } from "./customer-auth-v2"
import { OFFLINE_METHODS, OFFLINE_PROVIDER_ID, checkoutOfflineMethods } from "./offline-payments"
import { audit, auditStrict } from "./admin-audit"
import { addressSignature, sedraAddressOf, validateAddress } from "./address/core"
import { customerPreparation } from "./order-preparation"
import { OPEN_STATUSES, customerView, storedRequests } from "./customer-requests"

/**
 * The customer's own account across every Sedra store ("My Account" on a store, and sedra.one/account).
 * Every function takes the customer id from the signed-in session; a store view additionally passes its business
 * so only that business's records are shown. Merchants never use these functions.
 */
type C = any
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const SC_LINK = "foulad_tenant_foulad_tenant_sales_channel_sales_channel"
const who = (customerId: string) => ({ type: "customer", id: customerId, platformAdmin: false, scopes: [], memberships: {} } as any)

/* ---------------------------------------------------------------- profile */

export async function getProfile(c: C, customerId: string) {
  const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
  if (!cu) throw new FouladError("not_found", "Account not found")
  return {
    id: cu.id, first_name: cu.first_name, last_name: cu.last_name, email: /@customers\.sedra\.invalid$/.test(cu.email ?? "") ? null : cu.email, phone: cu.phone,
    preferred_language: cu.metadata?.preferred_language ?? null, avatar_url: cu.metadata?.avatar_url ?? null, has_account: cu.has_account, created_at: cu.created_at,
    sign_in_methods: await listSignInMethods(c, customerId),
  }
}

export async function updateProfile(c: C, customerId: string, p: { first_name?: string | null; last_name?: string | null; phone?: string | null; preferred_language?: "en" | "ar" | null }) {
  const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
  await c.resolve(Modules.CUSTOMER).updateCustomers(customerId, {
    ...(p.first_name !== undefined ? { first_name: p.first_name } : {}), ...(p.last_name !== undefined ? { last_name: p.last_name } : {}), ...(p.phone !== undefined ? { phone: p.phone } : {}),
    ...(p.preferred_language !== undefined ? { metadata: { ...(cu?.metadata ?? {}), preferred_language: p.preferred_language } } : {}),
  })
  return getProfile(c, customerId)
}

/* ---------------------------------------------------------------- addresses (Bahrain-friendly, international) */

export type AddressIn = {
  label?: string | null; first_name?: string | null; last_name?: string | null; phone?: string | null; country_code: string; city?: string | null; area?: string | null
  block?: string | null; road?: string | null; building?: string | null; flat?: string | null; address_1?: string | null; address_2?: string | null; postal_code?: string | null
  province?: string | null; instructions?: string | null; lat?: number | null; lng?: number | null; is_default?: boolean
  /** Additive (2026-11-29): Sedra structured address fields. */
  recipient_name?: string | null; floor?: string | null; location?: { lat: number; lng: number; source?: "pin" | "device_gps"; confirmed?: boolean } | null
}
const toMedusa = (a: AddressIn) => {
  const line1 = a.address_1 || [a.building && `Building ${a.building}`, a.road && `Road ${a.road}`, a.block && `Block ${a.block}`].filter(Boolean).join(", ")
  return {
    address_name: a.label ?? null, first_name: a.first_name ?? null, last_name: a.last_name ?? null, phone: a.phone ?? null, country_code: a.country_code.toLowerCase(),
    city: a.city || a.area || null, province: a.province ?? null, postal_code: a.postal_code ?? null, address_1: line1 || null, address_2: a.address_2 || (a.flat ? `Flat ${a.flat}` : null),
    ...(a.is_default !== undefined ? { is_default_shipping: a.is_default } : {}),
    metadata: { area: a.area ?? null, block: a.block ?? null, road: a.road ?? null, building: a.building ?? null, flat: a.flat ?? null, instructions: a.instructions ?? null, lat: a.lat ?? null, lng: a.lng ?? null },
  }
}
/** Adds the standard SedraAddress (v1) to a saved address; every existing field is kept (additive). */
async function withSedraAddress(c: C, a: AddressIn, base: ReturnType<typeof toMedusa>) {
  const loc = a.location ?? (typeof a.lat === "number" && typeof a.lng === "number" ? { lat: a.lat, lng: a.lng, source: "pin" as const, confirmed: false } : null)
  const v = await validateAddress(c, {
    country_code: a.country_code, recipient_name: a.recipient_name ?? ([a.first_name, a.last_name].filter(Boolean).join(" ") || null), phone: a.phone ?? null, area: a.area ?? null, block: a.block ?? null,
    road: a.road ?? null, building: a.building ?? null, flat: a.flat ?? null, floor: a.floor ?? null, instructions: a.instructions ?? null, address_1: a.address_1 ?? null, address_2: a.address_2 ?? null,
    city: a.city ?? null, province: a.province ?? null, postal_code: a.postal_code ?? null, location: loc ? { lat: loc.lat, lng: loc.lng, source: loc.source ?? "pin", confirmed: !!loc.confirmed } : null,
  }, "profile").catch(() => null) // never feeds the building cache: only fulfilled orders do (contributeFromFulfilledOrder)
  if (!v) return base
  const x = v.address
  const delivery = await validateAddress(c, {
    country_code: x.country_code, recipient_name: x.recipient_name, phone: x.phone, area: x.area, block: x.block, road: x.road, building: x.building, flat: x.flat, floor: x.floor, instructions: x.instructions,
    address_1: x.address_1, address_2: x.address_2, city: x.city, province: x.province, postal_code: x.postal_code,
    location: x.location && x.location.confirmed ? { lat: x.location.lat, lng: x.location.lng, source: "pin", confirmed: true } : null,
  }, "delivery").catch(() => null)
  return { ...base, metadata: { ...base.metadata, ...(v.address.location ? { lat: v.address.location.lat, lng: v.address.location.lng } : {}), sedra_address: v.address, sedra_address_sig: addressSignature(v.address), sedra_address_complete: !!delivery?.ok, sedra_address_missing: delivery?.errors ?? [] } }
}

const fromMedusa = (a: any) => ({
  id: a.id, label: a.address_name, first_name: a.first_name, last_name: a.last_name, phone: a.phone, country_code: a.country_code, city: a.city, province: a.province, postal_code: a.postal_code,
  address_1: a.address_1, address_2: a.address_2, area: a.metadata?.area ?? null, block: a.metadata?.block ?? null, road: a.metadata?.road ?? null, building: a.metadata?.building ?? null,
  flat: a.metadata?.flat ?? null, instructions: a.metadata?.instructions ?? null, lat: a.metadata?.lat ?? null, lng: a.metadata?.lng ?? null, is_default: !!a.is_default_shipping,
  // Additive: the standard structured address, whether it is ready for delivery, and what is missing.
  // ready_for_delivery is the customer's own hint; checkout re-validates the address on the server.
  sedra_address: sedraAddressOf(a), ready_for_delivery: a.metadata?.sedra_address_complete === true, missing_for_delivery: a.metadata?.sedra_address_missing ?? null,
})

export async function listAddresses(c: C, customerId: string) {
  const rows = await c.resolve(Modules.CUSTOMER).listCustomerAddresses({ customer_id: customerId }, { take: 50, order: { created_at: "ASC" } })
  return rows.map(fromMedusa)
}
async function ownAddress(c: C, customerId: string, id: string) {
  const [a] = await c.resolve(Modules.CUSTOMER).listCustomerAddresses({ id, customer_id: customerId }, { take: 1 })
  if (!a) throw new FouladError("not_found", "Address not found")
  return a
}
async function clearDefault(c: C, customerId: string, except?: string) {
  const rows = await c.resolve(Modules.CUSTOMER).listCustomerAddresses({ customer_id: customerId, is_default_shipping: true }, { take: 50 })
  for (const r of rows) if (r.id !== except) await c.resolve(Modules.CUSTOMER).updateCustomerAddresses(r.id, { is_default_shipping: false })
}
export async function addAddress(c: C, customerId: string, a: AddressIn) {
  const existing = await listAddresses(c, customerId)
  if (existing.length >= 20) throw new FouladError("invalid_input", "You can keep up to 20 addresses")
  if (a.is_default || !existing.length) await clearDefault(c, customerId)
  const full = { ...a, is_default: a.is_default || !existing.length }
  const [row] = await c.resolve(Modules.CUSTOMER).createCustomerAddresses([{ customer_id: customerId, ...(await withSedraAddress(c, full, toMedusa(full))) }])
  return fromMedusa(row)
}
export async function updateAddress(c: C, customerId: string, id: string, a: Partial<AddressIn>) {
  const cur = fromMedusa(await ownAddress(c, customerId, id))
  if (a.is_default) await clearDefault(c, customerId, id)
  const merged = { ...cur, ...a } as AddressIn
  const row = await c.resolve(Modules.CUSTOMER).updateCustomerAddresses(id, await withSedraAddress(c, merged, toMedusa(merged)))
  return fromMedusa(row)
}
export async function removeAddress(c: C, customerId: string, id: string) {
  await ownAddress(c, customerId, id)
  await c.resolve(Modules.CUSTOMER).deleteCustomerAddresses([id])
  return { removed: id }
}

/* ---------------------------------------------------------------- orders */

async function merchantOf(c: C, salesChannelIds: string[]) {
  if (!salesChannelIds.length) return new Map<string, any>()
  const { rows } = await pg(c).raw(`select l.sales_channel_id, t.id, t.handle, t.name, t.settings from ${SC_LINK} l join foulad_tenant t on t.id = l.foulad_tenant_id where l.deleted_at is null and l.sales_channel_id = any(?)`, [salesChannelIds])
  const out = new Map<string, any>()
  for (const r of rows) out.set(r.sales_channel_id, { tenant_id: r.id, handle: r.handle, name: r.name, name_ar: r.settings?.name_ar ?? null, website_url: await websiteUrl(c, r.id).catch(() => null) })
  return out
}
const money = (o: any) => {
  const s = o.summary ?? {}
  const v = (k: string) => Number(s[`raw_${k}`]?.value ?? s[k] ?? 0)
  const outstanding = Math.max(0, v("pending_difference"))
  const paid = v("paid_total"), refunded = v("refunded_total")
  return { total: Number(o.total ?? 0), paid, refunded, outstanding, payment_state: refunded > 0 ? "partially_refunded" : paid <= 0 ? "not_paid" : outstanding > 0.0005 ? "partially_paid" : "paid" }
}
const delivery = (o: any) => {
  const f = (o.fulfillments ?? []).filter((x: any) => !x.canceled_at)
  if (o.status === "canceled") return "canceled"
  if (f.some((x: any) => x.delivered_at)) return "delivered"
  if (f.some((x: any) => x.shipped_at)) return "shipped"
  if (f.length) return "preparing"
  return "received"
}
const prepView = (o: any) => {
  const { implied_by_fulfillment: _i, ...p } = customerPreparation(o)
  return { preparation_status: p.status, preparation: p }
}
const ORDER_FIELDS = ["id", "display_id", "status", "email", "currency_code", "created_at", "sales_channel_id", "customer_id", "total", "subtotal", "shipping_total", "tax_total", "discount_total", "summary.*", "metadata",
  "items.id", "items.title", "items.product_title", "items.variant_title", "items.thumbnail", "items.quantity", "items.unit_price", "items.total", "items.variant_id", "items.product_id",
  "fulfillments.id", "fulfillments.created_at", "fulfillments.shipped_at", "fulfillments.delivered_at", "fulfillments.canceled_at", "fulfillments.labels.tracking_number", "fulfillments.labels.tracking_url",
  "shipping_methods.name", "shipping_methods.amount", "shipping_address.*", "payment_collections.payments.provider_id", "payment_collections.payments.data"]

export async function listOrders(c: C, customerId: string, o: { tenantId?: string | null; limit?: number; offset?: number } = {}) {
  const filters: any = { customer_id: customerId, is_draft_order: false }
  if (o.tenantId) {
    const { rows } = await pg(c).raw(`select sales_channel_id from ${SC_LINK} where foulad_tenant_id = ? and deleted_at is null`, [o.tenantId])
    filters.sales_channel_id = rows.map((r: any) => r.sales_channel_id)
    if (!filters.sales_channel_id.length) return { orders: [], count: 0 }
  }
  const { result } = await getOrdersListWorkflow(c).run({ input: { fields: ORDER_FIELDS, variables: { filters, take: Math.min(o.limit ?? 20, 50), skip: o.offset ?? 0, order: { created_at: "DESC" } } } as any })
  const rows: any[] = (result as any).rows ?? result
  const merchants = await merchantOf(c, [...new Set(rows.map((r) => r.sales_channel_id).filter(Boolean))])
  return { orders: rows.map((r) => summary(r, merchants.get(r.sales_channel_id))), count: (result as any).metadata?.count ?? rows.length }
}
function summary(o: any, merchant: any) {
  return {
    id: o.id, display_id: o.display_id, created_at: o.created_at, currency_code: o.currency_code, status: o.status, merchant: merchant ?? null,
    items_count: (o.items ?? []).reduce((s: number, i: any) => s + Number(i.quantity), 0), first_item: o.items?.[0] ? { title: o.items[0].product_title ?? o.items[0].title, thumbnail: o.items[0].thumbnail } : null,
    ...money(o), delivery_status: delivery(o), payment_status: o.payment_status, fulfillment_status: o.fulfillment_status,
    // Additive (D8b): the business's preparation step (placed, accepted, preparing, ready, canceled) with its times.
    ...prepView(o),
  }
}

export async function getOrder(c: C, customerId: string, orderId: string, tenantId?: string | null) {
  const { result } = await getOrdersListWorkflow(c).run({ input: { fields: ORDER_FIELDS, variables: { filters: { id: orderId, customer_id: customerId }, take: 1 } } as any })
  const o: any = ((result as any).rows ?? result)[0]
  if (!o) throw new FouladError("not_found", "Order not found")
  const merchant = (await merchantOf(c, [o.sales_channel_id])).get(o.sales_channel_id)
  if (tenantId && merchant?.tenant_id !== tenantId) throw new FouladError("not_found", "Order not found")
  const offline = (o.payment_collections ?? []).flatMap((pc: any) => pc.payments ?? []).find((p: any) => p.provider_id === OFFLINE_PROVIDER_ID)
  const method = offline?.data?.method ?? null
  let instructions: any = null
  if (method && merchant) {
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(merchant.tenant_id)
    instructions = checkoutOfflineMethods(t).find((m) => m.method === method) ?? null
  }
  const m = money(o)
  // Shopper view of their requests: status and times only (no staff, assignment, history or internal notes).
  const requests = storedRequests(o.metadata).map(customerView)
  return {
    ...summary(o, merchant),
    items: (o.items ?? []).map((i: any) => ({ id: i.id, title: i.product_title ?? i.title, variant_title: i.variant_title, thumbnail: i.thumbnail, quantity: Number(i.quantity), unit_price: Number(i.unit_price), total: Number(i.total), variant_id: i.variant_id, product_id: i.product_id })),
    totals: { subtotal: Number(o.subtotal ?? 0), shipping: Number(o.shipping_total ?? 0), tax: Number(o.tax_total ?? 0), discount: Number(o.discount_total ?? 0), total: m.total },
    shipping_method: o.shipping_methods?.[0]?.name ?? null, shipping_address: o.shipping_address ? { city: o.shipping_address.city, address_1: o.shipping_address.address_1, address_2: o.shipping_address.address_2, country_code: o.shipping_address.country_code } : null,
    tracking: (o.fulfillments ?? []).flatMap((f: any) => (f.labels ?? []).map((l: any) => ({ number: l.tracking_number || null, url: l.tracking_url || null }))).filter((x: any) => x.number || x.url),
    payment_method: method ? { method, label: (OFFLINE_METHODS as any)[method]?.label ?? null, instructions } : null,
    // status: requested (open), in_review, accepted, declined or resolved; updated_at and open are additive.
    requests,
    can_request_cancel: o.status !== "canceled" && delivery(o) === "received" && !requests.some((r) => r.kind === "cancel" && r.open),
    can_request_return: delivery(o) === "delivered" && !requests.some((r) => r.kind === "return" && r.open),
  }
}

// The stored request list, treating a missing or malformed (non-array) value as empty so the update never errors.
const REQS = `(case when jsonb_typeof(metadata->'customer_requests') = 'array' then metadata->'customer_requests' else '[]'::jsonb end)`

/**
 * A cancellation or return request goes to the business (it decides under its own policy); nothing changes
 * automatically. The business is notified once (subscribers/customer-requests.ts) and tracks it with the
 * orders.customer_requests.* capabilities (customer-requests.ts). A new request of a kind is refused while one of
 * that kind is still open (requested, in review or accepted).
 */
export async function requestOnOrder(c: C, customerId: string, orderId: string, kind: "cancel" | "return", reason: string, tenantId?: string | null) {
  const o = await getOrder(c, customerId, orderId, tenantId)
  if (kind === "cancel" && !o.can_request_cancel) throw new FouladError("conflict", "This order can no longer be cancelled online. Contact the store.", { reason: "not_cancellable" })
  if (kind === "return" && !o.can_request_return) throw new FouladError("conflict", "A return can be requested after delivery.", { reason: "not_returnable" })
  const req = { id: `creq_${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`, kind, reason: reason.slice(0, 500), status: "requested", at: new Date().toISOString() }
  // Atomic "once only": one conditional UPDATE appends the request only while no open request of this kind exists.
  // Concurrent attempts serialize on the row lock and re-check the condition, so exactly one succeeds; the read
  // above (which may be cached) is only a fast path for a friendly message.
  const { rows } = await pg(c).raw(
    `update "order" set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{customer_requests}', ${REQS} || ?::jsonb)
      where id = ? and deleted_at is null
        and not exists (select 1 from jsonb_array_elements(${REQS}) e where e->>'kind' = ? and coalesce(e->>'status', 'requested') = any(?))
      returning id`, [JSON.stringify([req]), orderId, kind, [...OPEN_STATUSES]])
  if (!rows.length) throw new FouladError("conflict", kind === "cancel" ? "A cancellation request is already open for this order." : "A return request is already open for this order.", { reason: "request_already_open" })
  if (o.merchant?.tenant_id) await audit(c, who(customerId), o.merchant.tenant_id, `orders.customer_request.${kind}`, "write", { order_id: orderId }, { request_id: req.id })
  try { await c.resolve(Modules.EVENT_BUS).emit({ name: "foulad.customer.request", data: { order_id: orderId, tenant_id: o.merchant?.tenant_id, kind, request_id: req.id } }) } catch {}
  return req
}

export async function reorderItems(c: C, customerId: string, orderId: string, tenantId?: string | null) {
  const o = await getOrder(c, customerId, orderId, tenantId)
  const ids = o.items.map((i: any) => i.variant_id).filter(Boolean)
  const live = ids.length ? await c.resolve(Modules.PRODUCT).listProductVariants({ id: ids }, { take: ids.length, relations: ["product"] }) : []
  const ok = new Set(live.filter((v: any) => v.product?.status === "published").map((v: any) => v.id))
  return { items: o.items.filter((i: any) => ok.has(i.variant_id)).map((i: any) => ({ variant_id: i.variant_id, quantity: i.quantity })), unavailable: o.items.filter((i: any) => !ok.has(i.variant_id)).map((i: any) => i.title) }
}

/* ---------------------------------------------------------------- reservations */

export async function listBookings(c: C, customerId: string, tenantId?: string | null) {
  const { rows } = await pg(c).raw(
    `select b.id, b.reference, b.status, b.starts_at, b.ends_at, b.currency_code, b.price::text as price, b.paid_amount::text as paid, b.payment_status, b.tenant_id, t.handle, t.name,
            s.name as service_name from foulad_booking b join foulad_tenant t on t.id = b.tenant_id left join foulad_booking_service s on s.id = b.service_id
      where b.customer_id = ? and b.deleted_at is null ${tenantId ? "and b.tenant_id = ?" : ""} and b.status not in ('hold','expired') order by b.starts_at desc limit 100`, tenantId ? [customerId, tenantId] : [customerId])
  const now = Date.now()
  return rows.map((b: any) => ({ id: b.id, reference: b.reference, status: b.status, starts_at: b.starts_at, ends_at: b.ends_at, service: b.service_name ?? null, merchant: { tenant_id: b.tenant_id, handle: b.handle, name: b.name }, price: Number(b.price), paid: Number(b.paid), outstanding: Math.max(0, Number(b.price) - Number(b.paid)), currency_code: b.currency_code, payment_status: b.payment_status, upcoming: new Date(b.starts_at).getTime() > now && ["confirmed", "pending_confirmation"].includes(b.status) }))
}

/* ---------------------------------------------------------------- wishlist */

export async function listWishlist(c: C, customerId: string, tenantId?: string | null) {
  const rows = await c.resolve(TENANT_MODULE).listWishlistItems({ customer_id: customerId, ...(tenantId ? { tenant_id: tenantId } : {}) }, { take: 200, order: { created_at: "DESC" } })
  if (!rows.length) return []
  const prods = await c.resolve(Modules.PRODUCT).listProducts({ id: [...new Set(rows.map((r: any) => r.product_id))] as string[] }, { take: 200 })
  const tenants = await c.resolve(TENANT_MODULE).listTenants({ id: [...new Set(rows.map((r: any) => r.tenant_id))] as string[] }, { take: 50 })
  return rows.map((r: any) => {
    const p = prods.find((x: any) => x.id === r.product_id), t = tenants.find((x: any) => x.id === r.tenant_id)
    return { id: r.id, product_id: r.product_id, variant_id: r.variant_id, added_at: r.created_at, available: !!p && p.status === "published", product: p ? { title: p.title, handle: p.handle, thumbnail: p.thumbnail } : null, merchant: t ? { tenant_id: t.id, handle: t.handle, name: t.name } : null }
  })
}
export async function addToWishlist(c: C, customerId: string, tenantId: string, productId: string, variantId?: string | null) {
  const { rows } = await pg(c).raw(`select 1 from foulad_tenant_foulad_tenant_product_product where foulad_tenant_id = ? and product_id = ? and deleted_at is null limit 1`, [tenantId, productId])
  if (!rows.length) throw new FouladError("not_found", "Product not found in this store")
  const svc = c.resolve(TENANT_MODULE)
  const [ex] = await svc.listWishlistItems({ customer_id: customerId, tenant_id: tenantId, product_id: productId }, { take: 1 })
  if (ex) return { id: ex.id, already: true }
  const r = await svc.createWishlistItems({ customer_id: customerId, tenant_id: tenantId, product_id: productId, variant_id: variantId ?? null })
  return { id: r.id }
}
export async function removeFromWishlist(c: C, customerId: string, idOrProduct: string) {
  const svc = c.resolve(TENANT_MODULE)
  const rows = await svc.listWishlistItems({ customer_id: customerId }, { take: 500 })
  const r = rows.find((x: any) => x.id === idOrProduct || x.product_id === idOrProduct)
  if (!r) throw new FouladError("not_found", "Not in your wishlist")
  await svc.softDeleteWishlistItems([r.id])
  return { removed: r.id }
}

/* ---------------------------------------------------------------- preferences and consent (per business) */

/** Businesses the customer has a relationship with: linked accounts, orders and reservations. */
async function myBusinessIds(c: C, customerId: string) {
  const { rows } = await pg(c).raw(
    `select foulad_tenant_id as id from foulad_tenant_foulad_tenant_customer_customer where customer_id = ? and deleted_at is null
     union select l.foulad_tenant_id from "order" o join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null where o.customer_id = ? and o.deleted_at is null
     union select tenant_id from foulad_booking where customer_id = ? and deleted_at is null`, [customerId, customerId, customerId])
  return rows.map((r: any) => r.id as string)
}

export async function getPreferences(c: C, customerId: string) {
  const ids = await myBusinessIds(c, customerId)
  if (!ids.length) return { transactional: "Order, payment, delivery and booking messages are always sent; they are not marketing.", businesses: [] }
  const { rows } = await pg(c).raw(`select t.id as tenant_id, t.handle, t.name, r.marketing_consent, r.consent_updated_at, r.communication_preferences from foulad_tenant t left join foulad_customer_relationship r on r.tenant_id = t.id and r.customer_id = ? and r.deleted_at is null where t.id = any(?)`, [customerId, ids])
  return { transactional: "Order, payment, delivery and booking messages are always sent; they are not marketing.", businesses: rows.map((r: any) => ({ tenant_id: r.tenant_id, handle: r.handle, name: r.name, marketing_consent: !!r.marketing_consent, consent_updated_at: r.consent_updated_at, channels: r.communication_preferences ?? {} })) }
}
/** Marketing consent is given or withdrawn by the customer only (source recorded as "customer"). */
export async function setMarketingConsent(c: C, customerId: string, tenantId: string, consent: boolean, channels?: Record<string, boolean>) {
  const svc = c.resolve(TENANT_MODULE)
  if (!(await myBusinessIds(c, customerId)).includes(tenantId)) throw new FouladError("not_found", "You have no account with this business yet")
  let [rel] = await svc.listCustomerRelationships({ tenant_id: tenantId, customer_id: customerId }, { take: 1 })
  if (!rel) rel = await svc.createCustomerRelationships({ tenant_id: tenantId, customer_id: customerId })
  // The shopper's own grant or withdrawal is audited too, and strictly: no consent change without its record (history shows it as the customer's own).
  await auditStrict(c, { type: "customer", id: customerId, scopes: "*", platformAdmin: false, memberships: {} } as any, tenantId, "customers.consent.update", "write",
    { customer_id: customerId, fields: ["marketing_consent", ...(channels ? ["communication_preferences"] : [])], ...(consent ? { consent_granted: true } : { consent_withdrawn: true }) }, { relationship_id: rel.id })
  await svc.updateCustomerRelationships({ id: rel.id, marketing_consent: consent, consent_updated_at: new Date(), consent_source: "customer", ...(channels ? { communication_preferences: { ...(rel.communication_preferences ?? {}), ...channels } } : {}), updated_by: `customer:${customerId}` })
  return getPreferences(c, customerId)
}

/* ---------------------------------------------------------------- carts and guest orders */

/** Remembers the customer's open cart per business so it can be recovered on any device. */
export async function rememberCart(c: C, customerId: string, tenantId: string, cartId: string | null) {
  const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
  const carts = { ...(cu?.metadata?.sedra_carts ?? {}) }
  if (cartId) carts[tenantId] = cartId; else delete carts[tenantId]
  await c.resolve(Modules.CUSTOMER).updateCustomers(customerId, { metadata: { ...(cu?.metadata ?? {}), sedra_carts: carts } })
  return { cart_id: cartId }
}
export async function savedCart(c: C, customerId: string, tenantId: string) {
  const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
  const id = cu?.metadata?.sedra_carts?.[tenantId]
  if (!id) return { cart_id: null }
  const [cart] = await c.resolve(Modules.CART).listCarts({ id }, { take: 1 })
  return { cart_id: cart && !cart.completed_at && cart.customer_id === customerId ? id : null }
}

/**
 * Attaches past guest orders the customer can PROVE are theirs. Never silent: this runs only when the customer asks
 * (POST claim-orders, behind a strong recent sign-in). Proofs:
 * - an email PROVEN to Sedra (email code, or a provider authoritative for it): orders placed with that email;
 * - D15 (flag on): a phone number VERIFIED by SMS in this account's phone method, matched only to orders that carry the same VERIFIED number
 *   (`metadata.verified_phone_e164`); never a delivery or recipient phone.
 */
export async function claimGuestOrders(c: C, customerId: string) {
  const methods = await listSignInMethods(c, customerId)
  // Only an email PROVEN to Sedra (email code, or a provider authoritative for it) claims orders; see identity-policy.ts.
  const verified = [...new Set(methods.filter((m) => m.email && m.email_authoritative && !/^qa_/.test(m.method)).map((m) => String(m.email).toLowerCase()))]
  const ids = new Set<string>()
  if (verified.length) {
    const { rows } = await pg(c).raw(
      `select o.id from "order" o left join customer cu on cu.id = o.customer_id
        where o.deleted_at is null and lower(o.email) = any(?) and (o.customer_id is null or (cu.has_account = false and o.customer_id <> ?)) limit 200`, [verified, customerId])
    for (const r of rows) ids.add(r.id)
  }
  let phones: string[] = []
  if (customerAuthV2()) {
    // D15: a phone claims guest orders only when it is a number Core VERIFIED by SMS for this account AND the order carries that same number as
    // a verified one (`order.metadata.verified_phone_e164`, written by Core, never by the shopper). A delivery or recipient phone typed at
    // checkout is not a proof (anyone can type any number), so it never matches. Until Core stamps the verified number on orders at checkout,
    // this path matches nothing: that is the safe default.
    phones = [...new Set((await identitiesOf(c, customerId)).filter((r) => (methodPhoneVerified(r) || (r.provider === "sedra_phone" && r.user_metadata?.phone_test_number === true)) && r.user_metadata?.phone_e164).map((r) => String(r.user_metadata.phone_e164)))]
    if (phones.length) {
      const { rows } = await pg(c).raw(
        `select o.id from "order" o left join customer cu on cu.id = o.customer_id
          where o.deleted_at is null and o.metadata->>'verified_phone_e164' = any(?) and (o.customer_id is null or (cu.has_account = false and o.customer_id <> ?)) limit 200`, [phones, customerId])
      for (const r of rows) ids.add(r.id)
    }
  }
  if (!verified.length && !phones.length) return { claimed: 0, note: customerAuthV2() ? "Sign in with your mobile number, Apple or Google to claim past guest orders." : "Sign in with an email code (or a provider with a verified email) to claim past guest orders." }
  for (const id of ids) await c.resolve(Modules.ORDER).updateOrders(id, { customer_id: customerId })
  return { claimed: ids.size, ...(verified.length ? { emails: verified } : {}), ...(phones.length ? { phones: phones.map((p) => p.replace(/\d(?=\d{3})/g, "*")) } : {}) }
}
