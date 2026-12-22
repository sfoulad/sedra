import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError, REASON_USER_MESSAGE } from "./errors"

/**
 * Customer block, enforced server-side (docs/contracts/customer-relationship-controls.md). A block is a relationship row of ONE business
 * with status "blocked". It refuses NEW commercial transactions between that customer and that business only: new orders, cart and checkout
 * completion, payment session initiation, new bookings and booking confirmation or deposit payment. Everything else is untouched
 * (history, existing orders and payments, refunds, reversals, disputes, support, other businesses). Unblocking restores everything at once.
 *
 * Matching: the customer id when known, else the contact typed or entered at checkout (email, case-insensitive, or phone) against the
 * contact held on the blocked customer's record. A guest who uses a contact the business does not hold is not matched: the block is only
 * as strong as the identity the business has for the customer.
 */
type C = any
export type BlockWho = { customerId?: string | null; email?: string | null; phone?: string | null }

const digits = (p?: string | null) => (p ? String(p).replace(/[^0-9]/g, "") : "")

/** Stable refusal: 403, details.reason "customer_blocked", neutral en/ar message (never says why, never names another business). */
export const customerBlockedError = () => new FouladError("forbidden", REASON_USER_MESSAGE.customer_blocked.en, { reason: "customer_blocked" }, { ...REASON_USER_MESSAGE.customer_blocked })

export async function isCustomerBlocked(c: C, tenantId: string | null | undefined, who: BlockWho): Promise<boolean> {
  if (!tenantId) return false
  const email = who.email ? String(who.email).trim().toLowerCase() : ""
  const phone = digits(who.phone)
  if (!who.customerId && !email && phone.length < 6) return false
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(
    `select 1 from foulad_customer_relationship r join customer cu on cu.id = r.customer_id
      where r.tenant_id = ? and r.status = 'blocked' and r.deleted_at is null and cu.deleted_at is null
        and (r.customer_id = ? or (? <> '' and lower(cu.email) = ?) or (? <> '' and regexp_replace(coalesce(cu.phone, ''), '[^0-9]', '', 'g') = ?))
      limit 1`,
    [tenantId, who.customerId ?? "", email, email, phone.length >= 6 ? phone : "", phone.length >= 6 ? phone : ""])
  return rows.length > 0
}

/** Throws customer_blocked when the customer is blocked at this business. */
export async function assertCustomerNotBlocked(c: C, tenantId: string | null | undefined, who: BlockWho) {
  if (await isCustomerBlocked(c, tenantId, who)) throw customerBlockedError()
}

/** Who a cart belongs to: the signed-in customer, the checkout email and the shipping phone. */
export async function cartIdentity(c: C, cartId: string): Promise<BlockWho & { paid: boolean }> {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({ entity: "cart", fields: ["id", "customer_id", "email", "shipping_address.phone", "payment_collection.payment_sessions.status"], filters: { id: cartId } })
  const sessions = cart?.payment_collection?.payment_sessions ?? []
  return { customerId: cart?.customer_id ?? null, email: cart?.email ?? null, phone: cart?.shipping_address?.phone ?? null, paid: sessions.some((s: any) => ["authorized", "captured"].includes(String(s.status))) }
}

/**
 * Every business in the cart (own store, and the merchants of a marketplace cart) must not have blocked this customer. A cart whose payment
 * is already authorized or captured completes (`allowPaid`): the customer paid before the block and a refused completion would refund
 * them without an order; session initiation is refused after a block, so such a cart predates it.
 */
export async function assertCartCustomerNotBlocked(c: C, cartId: string, tenants: string[], opts: { allowPaid?: boolean } = {}) {
  if (!tenants.length) return
  const who = await cartIdentity(c, cartId)
  if (opts.allowPaid && who.paid) return
  for (const t of tenants) await assertCustomerNotBlocked(c, t, who)
}
