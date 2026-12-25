import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { normalizePhoneLoose } from "./address/core"
import { FouladError, REASON_USER_MESSAGE } from "./errors"
import { DEFAULT_PHONE_COUNTRY } from "./shopper-phone/countries"
import { merchantCountryOf } from "./shopper-phone/merchant-country"

/**
 * Customer block, enforced server-side (docs/contracts/customer-relationship-controls.md). A block is a relationship row of ONE business
 * with status "blocked". It refuses NEW commercial transactions between that customer and that business only: new orders, cart and checkout
 * completion, payment session initiation, new bookings and booking confirmation or deposit payment. Everything else is untouched
 * (history, existing orders and payments, refunds, reversals, disputes, support, other businesses). Unblocking restores everything at once.
 *
 * Matching: the customer id when known, else the contact typed or entered at checkout (email, case-insensitive, or phone) against the
 * contact held on the blocked customer's record. Phone numbers are compared as E.164, both sides read with the business's country, so a
 * local, "+" or "00" spelling of the same number matches and the same local digits in another country do not. A guest who uses a contact the business does not hold is not matched: the block is only
 * as strong as the identity the business has for the customer.
 */
type C = any
export type BlockWho = { customerId?: string | null; email?: string | null; phone?: string | null }

const digits = (p?: string | null) => (p ? String(p).replace(/[^0-9]/g, "") : "")
const latinDigits = (p: string) => p.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) & 0xf))

/**
 * The form a phone number is compared in: E.164 ("+...") when it is a valid number for `country` or carries its own country code
 * ("+", "00", or the bare code); otherwise its digits, which can only equal another unreadable number with the same digits.
 */
export function phoneMatchKey(raw: string | null | undefined, country: string): string {
  const s = latinDigits(String(raw ?? "")).trim()
  const n = digits(s)
  if (n.length < 6) return ""
  const international = s.startsWith("+") ? s : n.startsWith("00") ? `+${n.slice(2)}` : null
  for (const candidate of international ? [international] : [s, `+${n}`]) {
    try { const e164 = normalizePhoneLoose(candidate, country); if (e164) return e164 } catch { /* not a valid number in this reading */ }
  }
  return n
}

/** Stable refusal: 403, details.reason "customer_blocked", neutral en/ar message (never says why, never names another business). */
export const customerBlockedError = () => new FouladError("forbidden", REASON_USER_MESSAGE.customer_blocked.en, { reason: "customer_blocked" }, { ...REASON_USER_MESSAGE.customer_blocked })

export async function isCustomerBlocked(c: C, tenantId: string | null | undefined, who: BlockWho): Promise<boolean> {
  if (!tenantId) return false
  const email = who.email ? String(who.email).trim().toLowerCase() : ""
  const hasPhone = digits(latinDigits(String(who.phone ?? ""))).length >= 6
  if (!who.customerId && !email && !hasPhone) return false
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const blocked = `from foulad_customer_relationship r join customer cu on cu.id = r.customer_id
      where r.tenant_id = ? and r.status = 'blocked' and r.deleted_at is null and cu.deleted_at is null`
  const { rows } = await pg.raw(`select 1 ${blocked} and (r.customer_id = ? or (? <> '' and lower(cu.email) = ?)) limit 1`, [tenantId, who.customerId ?? "", email, email])
  if (rows.length) return true
  if (!hasPhone) return false
  // Numbers are compared in canonical form, which SQL cannot compute: read this business's blocked numbers (a short list).
  const { rows: held } = await pg.raw(`select cu.phone ${blocked} and cu.phone is not null`, [tenantId])
  if (!held.length) return false
  const country = (await merchantCountryOf(c, tenantId)) ?? DEFAULT_PHONE_COUNTRY
  const key = phoneMatchKey(who.phone, country)
  return !!key && (held as Array<{ phone: string }>).some((r) => phoneMatchKey(r.phone, country) === key)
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
