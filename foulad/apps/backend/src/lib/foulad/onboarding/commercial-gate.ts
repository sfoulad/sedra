import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { MARKETPLACE_MODULE } from "../../../modules/marketplace"
import { DEVICE_MODULE } from "../../../modules/device"
import { TenantScope } from "../scope"
import { TENANT_MODULE } from "../../../modules/tenant"
import { assertCanTransact } from "./verification"
import { FouladError } from "../errors"
import { assertSandboxProviderAllowed, isSandboxProvider } from "../sandbox-only"
import { hasPaidSession } from "../website-availability"

/**
 * Server-side commercial lock for every sales channel (own website, marketplace, API, MCP, POS, devices): a
 * business that may not take new transactions cannot complete checkout, start payments or create orders. For a
 * marketplace cart, the marketplace AND every merchant whose listed products are in the cart must be allowed.
 */
type C = any

/**
 * The cart's owner and every merchant whose listed products are in it. By default a failed listings lookup counts
 * only the owner (commercial-lock behaviour); `strict` (S4, sandbox-only checks) fails closed instead, so a test
 * merchant cannot drop out of the check.
 */
export async function tenantsOfCart(c: C, cartId: string, opts: { strict?: boolean } = {}) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({ entity: "cart", fields: ["id", "sales_channel_id", "items.product_id"], filters: { id: cartId } })
  if (!cart) return []
  const owner = await TenantScope.tenantOfSalesChannel(c, cart.sales_channel_id)
  if (!owner) return []
  const ids = new Set<string>([owner])
  const productIds = [...new Set((cart.items ?? []).map((i: any) => i.product_id).filter(Boolean))]
  if (productIds.length) {
    const listings = await c.resolve(MARKETPLACE_MODULE).listMarketplaceListings({ marketplace_tenant_id: owner, kind: "product", item_id: productIds }, { take: 500 }).catch((e: any) => {
      if (opts.strict) throw new FouladError("unavailable", "The businesses in this cart could not be checked right now. Try again shortly.", { reason: "tenant_unavailable", retryable: true, cause: String(e?.message ?? e).slice(0, 120) })
      return []
    })
    for (const l of listings) ids.add(l.merchant_tenant_id)
  }
  return [...ids]
}

/**
 * Suspension alone (tenant.status), for the checkout paths that deliberately skip the verification lock (sandbox payment
 * sessions and the test-checkout completion of test businesses): a suspended business takes no payment session and no
 * order there either. Same refusal as assertCanTransact (reason business_suspended). Fails closed on any status but "active".
 */
export async function assertTenantsActive(c: C, tenantIds: string[], channel: string) {
  for (const id of tenantIds) {
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(id)
    if (t.status !== "active") throw new FouladError("forbidden", "This business is not accepting orders, payments or reservations yet.", { reason: "business_suspended", code: "business_not_commercially_active", channel })
  }
}

/** `tenants` reuses an already computed tenantsOfCart result. */
export async function assertCartCommercial(c: C, cartId: string, channel: string, tenants?: string[]) {
  for (const t of tenants ?? (await tenantsOfCart(c, cartId))) await assertCanTransact(c, t, channel)
}

/**
 * Paid-cart exemption for the completion step ONLY (owner decision, PR 365): a cart whose own payment collection already
 * holds a captured session, or one authorized on an online gateway (not the offline or system-default provider), may complete into an order even though its business was suspended or became
 * commercially locked after the shopper paid (a redirect gateway returns the shopper some time after the charge). Without
 * it the shopper would be charged with no order and no automatic void or refund. Same "paid" definition as the offline
 * website exemption (hasPaidSession). Never used for cart creation, line items, payment-session initiation or any new
 * payment, and the caller still runs live price, stock and eligibility validation. Tenant-scoped: the collection read is
 * the cart's own (cart.payment_collection), and the cart must belong to a business through its sales channel; an open
 * (not yet completed) cart only.
 */
export async function cartPaidBeforeLock(c: C, cartId: string) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({ entity: "cart", fields: ["id", "sales_channel_id", "completed_at", "payment_collection.payment_sessions.status", "payment_collection.payment_sessions.provider_id"], filters: { id: cartId } })
  if (!cart || cart.completed_at || !cart.sales_channel_id || !hasPaidSession(cart)) return false
  return !!(await TenantScope.tenantOfSalesChannel(c, cart.sales_channel_id))
}

/**
 * True when an already completed cart has its order. Completion of such a cart only returns the existing order (Medusa's
 * completed-cart response) and never creates one, so a retry or redirect replay during suspension or lock must reach it
 * instead of a 403. A completed cart without an order link is not exempt.
 */
export async function completedCartHasOrder(c: C, cartId: string) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({ entity: "cart", fields: ["id", "completed_at"], filters: { id: cartId } })
  if (!cart?.completed_at) return false
  const { data } = await query.graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } }).catch(() => ({ data: [] }))
  return (data as any[]).some((r) => !!r?.order_id)
}

export async function cartOfPaymentCollection(c: C, paymentCollectionId: string) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({ entity: "cart_payment_collection", fields: ["cart_id"], filters: { payment_collection_id: paymentCollectionId } }).catch(() => ({ data: [] }))
  return (data as any[])[0]?.cart_id ?? null
}

/**
 * Authorized QA: a preview "test checkout" on an unverified business may complete only when every payment session
 * uses a sandbox provider (no real money). The client-set marker alone never unlocks anything.
 */
export async function isSandboxTestCart(c: C, cartId: string) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({ entity: "cart", fields: ["metadata", "payment_collection.payment_sessions.provider_id"], filters: { id: cartId } })
  if (cart?.metadata?.sedra_test_checkout !== true) return false
  const sessions = cart.payment_collection?.payment_sessions ?? []
  return sessions.length > 0 && sessions.every((s: any) => /sandbox/.test(String(s.provider_id)))
}

/**
 * Completion-time backstop for the payment-session refusal (assertSandboxProviderAllowed): a cart with a sandbox
 * payment session completes only when every business in it is a test business. Catches sessions created before the
 * rule existed or by any path that skipped the store middleware (payment webhooks, server-side completion).
 */
export async function assertCartSandboxAllowed(c: C, cartId: string) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({ entity: "cart", fields: ["payment_collection.payment_sessions.provider_id"], filters: { id: cartId } })
  const sandbox = (cart?.payment_collection?.payment_sessions ?? []).map((s: any) => String(s.provider_id)).find(isSandboxProvider)
  if (!sandbox) return
  // A vending machine's cart: the session is created server-side for the authenticated device (lib/foulad/devices.ts),
  // standing in for the machine's own payment terminal. Not a shopper's choice, and out of this rule's scope.
  const vends = await c.resolve(DEVICE_MODULE).listVendTransactions({ cart_id: cartId }, { take: 1 })
  if (vends.length) return
  await assertSandboxProviderAllowed(c, await tenantsOfCart(c, cartId, { strict: true }), sandbox)
}
