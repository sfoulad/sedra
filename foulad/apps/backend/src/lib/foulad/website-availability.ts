import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { WEBSITE_MODULE } from "../../modules/website"
import { DEVICE_MODULE } from "../../modules/device"
import { FouladError } from "./errors"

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

/** Whether the business's website is taken offline (a business without a website row is not). */
export async function websiteOffline(c: C, tenantId: string) {
  const [site] = await c.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: tenantId }, { take: 1, select: ["id", "published_version", "unpublished_at"] })
  return !!(site && site.unpublished_at && Number(site.published_version) > 0)
}

export const STORE_OFFLINE_MESSAGE = "This store is temporarily closed and is not taking orders."

/** Throws the error every website channel returns while the business's website is offline. */
export async function assertWebsiteTakingOrders(c: C, tenantId: string, channel: string) {
  if (await websiteOffline(c, tenantId)) throw new FouladError("forbidden", STORE_OFFLINE_MESSAGE, { reason: "website_unpublished", code: "store_unavailable", channel })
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
 * it. Vending machine carts are not website orders. `allowPaid` (completion): a cart whose payment was already
 * authorized before the website went offline still becomes an order, so a shopper is never charged without one.
 */
export async function assertCartStoreOnline(c: C, cartId: string, opts: { allowPaid?: boolean } = {}) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({ entity: "cart", fields: ["id", "sales_channel_id", "completed_at", "payment_collection.payment_sessions.status", "payment_collection.payment_sessions.provider_id"], filters: { id: cartId } })
  if (!cart || cart.completed_at || !cart.sales_channel_id) return
  // Lazy: scope.ts loads the link definitions, which website.ts (and so this file) must not pull in at import time.
  const { TenantScope } = require("./scope")
  const owner = await TenantScope.tenantOfSalesChannel(c, cart.sales_channel_id)
  if (!owner || !(await websiteOffline(c, owner))) return
  const vends = await c.resolve(DEVICE_MODULE).listVendTransactions({ cart_id: cartId }, { take: 1 })
  if (vends.length) return
  if (opts.allowPaid && hasPaidSession(cart)) return
  throw new FouladError("forbidden", STORE_OFFLINE_MESSAGE, { reason: "website_unpublished", code: "store_unavailable", channel: "checkout" })
}
