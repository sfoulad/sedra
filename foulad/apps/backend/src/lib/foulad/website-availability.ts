import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { WEBSITE_MODULE } from "../../modules/website"
import { DEVICE_MODULE } from "../../modules/device"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { isTestBusiness } from "./test-business"

/**
 * Website availability (website.unpublish / website.republish). A business can take its published website offline
 * and bring it back. While it is offline:
 * - the storefront shows a short "temporarily closed" page (HTTP 503 with Retry-After; see GET /store/sedra/site);
 * - its online store takes no new orders or bookings: payment sessions and cart completion on the business's own
 *   carts are refused (reason website_unpublished). Vending machines, staff-made orders and marketplaces that list
 *   the business's products are other channels and are not affected.
 * Nothing else changes: the published configuration, its version, the draft and the version history stay as they
 * are. This file holds the read side and the checkout gate; the state changes are in website.ts.
 */
type C = any

/** live: customers see the published version. unpublished: taken offline. never_published: nothing published yet. */
export type PublishedState = "live" | "unpublished" | "never_published"

export const publishedStateOf = (site: any): PublishedState => (!site?.published ? "never_published" : site.unpublished_at ? "unpublished" : "live")

/** Additive fields for website reads (website.get, website.status, GET website). */
export const availabilityView = (site: any) => ({
  published_state: publishedStateOf(site),
  unpublished_at: site?.published && site?.unpublished_at ? new Date(site.unpublished_at).toISOString() : null,
  unpublished_by: site?.published && site?.unpublished_at ? site.unpublished_by ?? null : null,
})

/**
 * Publication state of a business's website, read live (one unique-key lookup). No website row, or no published version,
 * is never_published. A failed read throws: the callers refuse, so an unknown state never reads as "live".
 */
export async function websiteStateOf(c: C, tenantId: string): Promise<PublishedState> {
  const [site] = await c.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: tenantId }, { take: 1, select: ["id", "published_version", "unpublished_at"] })
  return !site || !(Number(site.published_version) > 0) ? "never_published" : site.unpublished_at ? "unpublished" : "live"
}

/** Whether the business's website is taken offline (a business without a website row is not). */
export async function websiteOffline(c: C, tenantId: string) {
  return (await websiteStateOf(c, tenantId)) === "unpublished"
}

export const STORE_OFFLINE_MESSAGE = "This store is temporarily closed and is not taking orders."
/** Same text as assertCanTransact: a never-published store answers like any other commercially locked business. */
export const NOT_ACCEPTING_MESSAGE = "This business is not accepting orders, payments or reservations yet."

/**
 * Owner decision N5 (PR 365): a storefront that was never published takes no PUBLIC storefront orders (cart completion,
 * payment sessions, bookings through the Store API and the storefront Worker). The refusal is the generic locked-business
 * error (same message and code as assertCanTransact; the reason is the code itself, so no publication, verification or
 * billing state is disclosed). Fails closed: any state but "live" is refused, and a failed tenant read throws.
 * Not applied here, by design: staff-recorded orders and bookings (orders.create, booking engine, app and MCP channels),
 * vending machine and device sales, and a marketplace cart (judged by the marketplace's own storefront). Test businesses
 * (handle qa- or settings.test_business: hidden from the public, QA and preview checkout) keep working unpublished.
 */
export async function assertStorePublished(c: C, tenantId: string, state: PublishedState, channel: string) {
  if (state === "live") return
  if (state === "unpublished") throw new FouladError("forbidden", STORE_OFFLINE_MESSAGE, { reason: "website_unpublished", code: "store_unavailable", channel })
  if (state === "never_published" && isTestBusiness(await c.resolve(TENANT_MODULE).retrieveTenant(tenantId))) return
  throw new FouladError("forbidden", NOT_ACCEPTING_MESSAGE, { reason: "business_not_commercially_active", code: "business_not_commercially_active", channel })
}

/** Throws the error every website channel returns while the business's website is offline or was never published. */
export async function assertWebsiteTakingOrders(c: C, tenantId: string, channel: string) {
  await assertStorePublished(c, tenantId, await websiteStateOf(c, tenantId), channel)
}

/** Providers whose `authorized` status is not money: the offline (cash) provider and Medusa's system default. */
const isNonMoneyProvider = (providerId: unknown) => {
  const id = String(providerId ?? "")
  return !id || id.startsWith("pp_offline_sedra") || id === "pp_system_default"
}

/**
 * A cart whose payment was already taken: one of its own payment sessions is captured, or authorized on an online
 * gateway. The single definition of "paid" shared by the offline-website exemption and the suspension / commercial-lock
 * exemption at completion (commercial-gate cartPaidBeforeLock), so a shopper who paid is never left without an order.
 * `authorized` on the offline provider (pp_offline_sedra) or pp_system_default is NOT money (nothing was charged), so it
 * never exempts a cart: otherwise a retry after suspension would place a new cash order. A session with no provider id
 * fails closed. Callers must select `payment_collection.payment_sessions.status` and `.provider_id`.
 */
export const hasPaidSession = (cart: any) =>
  (cart?.payment_collection?.payment_sessions ?? []).some((s: any) => s.status === "captured" || (s.status === "authorized" && !isNonMoneyProvider(s.provider_id)))

/**
 * Checkout gate for a cart: refused when the cart's own business (the sales channel owner: the store the shopper is
 * in) has taken its website offline. A marketplace cart is checked against the marketplace, not the sellers listed in
 * it. Vending machine carts are not website orders. A never-published store is refused too (assertStorePublished, N5). `allowPaid` (completion): a cart whose payment was already
 * authorized before the website went offline still becomes an order, so a shopper is never charged without one.
 */
export async function assertCartStoreOnline(c: C, cartId: string, opts: { allowPaid?: boolean } = {}) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({ entity: "cart", fields: ["id", "sales_channel_id", "completed_at", "payment_collection.payment_sessions.status", "payment_collection.payment_sessions.provider_id"], filters: { id: cartId } })
  if (!cart || cart.completed_at || !cart.sales_channel_id) return
  // Lazy: scope.ts loads the link definitions, which website.ts (and so this file) must not pull in at import time.
  const { TenantScope } = require("./scope")
  const owner = await TenantScope.tenantOfSalesChannel(c, cart.sales_channel_id)
  if (!owner) return
  const state = await websiteStateOf(c, owner)
  if (state === "live") return
  const vends = await c.resolve(DEVICE_MODULE).listVendTransactions({ cart_id: cartId }, { take: 1 })
  if (vends.length) return
  // Paid before the store went offline (or, for a never-published store, before N5 existed): completes, never a charge without an order.
  if (opts.allowPaid && hasPaidSession(cart)) return
  await assertStorePublished(c, owner, state, "checkout")
}
