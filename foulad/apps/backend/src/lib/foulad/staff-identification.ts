import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError, REASON_USER_MESSAGE } from "./errors"
import { asciiEmail } from "./identity-policy"
import { methodPhoneVerified, normEmail, provenHolderOf } from "./customer-auth"
import { parseShopperPhone } from "./shopper-phone/countries"
import { merchantCountryOf } from "./shopper-phone/merchant-country"
import { TenantScope } from "./scope"

/**
 * Offline and assisted sales (ADR 0019 point 6, owner decision 2026-12-04). Guest checkout is prohibited for ONLINE transactions;
 * a sale rung up by business staff (phone order, walk-in, WhatsApp, POS) is the OFFLINE path and does not make the customer sign in
 * with Google, Apple or a mobile code. Instead the staff member identifies the customer:
 * - the staff member enters a phone number and/or an email (the receipt contact), or picks an existing customer of the business;
 * - when that contact matches a VERIFIED contact (a proven email or a production-verified phone, the same proofs checkout uses) of a
 *   customer who is ALREADY a customer of THIS business (TenantScope.hasCustomer), the order is linked to that customer: identity "customer";
 * - in every other case, including a verified Sedra customer of another business, the order is recorded with the unverified contact,
 *   flagged identity "staff_recorded", and the result is IDENTICAL to the no-match case. This closes the enumeration oracle: one manual
 *   order can never turn a known number or address into a customer record, name or email, nor create a business-customer link
 *   (the order carries no customer_id, so order-placed-tenant and the relationship backfill have nothing to link). The customer joins this
 *   business later only through their own proof (the claim, or their own sign-in). It is never merged by an unproven contact.
 * Who may do this is decided by the caller (orders.create): authenticated business staff with the operator role or higher, never a
 * storefront, shopper session, API credential or device (requireStaffActor).
 */
export type StaffContactInput = { name?: string; email?: string; phone?: string }

export type StaffIdentification = {
  /** "customer": linked to a central customer by a verified contact. "staff_recorded": unverified contact entered by staff. */
  identity: "customer" | "staff_recorded"
  customer_id: string | null
  /** Which contact matched the verified customer (null when staff_recorded). */
  matched_by: "email" | "phone" | null
  /** The contact as recorded: lower-cased ASCII email, E.164 phone when it parsed (else the trimmed text). */
  email: string | null
  phone: string | null
  name: string | null
}

/** Only a signed-in person (an app session of a staff member) records offline orders: not an API credential, an AI connection token, a device or a system actor. */
export function requireStaffActor(actor: { type?: string } | null | undefined) {
  if (actor?.type !== "user") throw new FouladError("forbidden", REASON_USER_MESSAGE.staff_only.en, { reason: "staff_only" }, { ...REASON_USER_MESSAGE.staff_only })
}

const identificationRequired = () => new FouladError("invalid_input", REASON_USER_MESSAGE.staff_identification_required.en, { reason: "staff_identification_required" }, { ...REASON_USER_MESSAGE.staff_identification_required })

/** The central customer whose VERIFIED phone (production SMS verification of a real number) is `e164`, or null. */
async function verifiedPhoneHolder(c: any, e164: string): Promise<string | null> {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select pi.provider, pi.user_metadata, ai.app_metadata->>'customer_id' as customer_id from provider_identity pi
       join auth_identity ai on ai.id = pi.auth_identity_id and ai.deleted_at is null
       join customer cu on cu.id = ai.app_metadata->>'customer_id' and cu.deleted_at is null and cu.has_account = true
      where pi.deleted_at is null and pi.provider = 'sedra_phone' and pi.user_metadata->>'phone_e164' = ?
      order by pi.created_at asc limit 5`, [e164])
  const holders = new Set((rows as any[]).filter((r) => methodPhoneVerified(r)).map((r) => String(r.customer_id)))
  // Two accounts claiming one verified number is ambiguous: never guess.
  return holders.size === 1 ? [...holders][0] : null
}

/**
 * Identifies the customer of a staff-recorded order. Needs a phone or an email (the receipt contact); with neither it refuses
 * (staff_identification_required). Never throws for an unparsable phone: it is kept as typed and simply cannot match.
 */
export async function identifyStaffContact(c: any, tenantId: string, contact: StaffContactInput | null | undefined): Promise<StaffIdentification> {
  const emailRaw = String(contact?.email ?? "").trim()
  const phoneRaw = String(contact?.phone ?? "").trim()
  if (!emailRaw && !phoneRaw) throw identificationRequired()
  const email = emailRaw ? normEmail(emailRaw) : null
  let phone: string | null = phoneRaw || null
  let e164: string | null = null
  if (phoneRaw) {
    try { e164 = parseShopperPhone(phoneRaw, await merchantCountryOf(c, tenantId)).e164; phone = e164 } catch { /* kept as typed, cannot match a verified number */ }
  }
  const byEmail = email && asciiEmail(email) ? await provenHolderOf(c, email, "") : null
  const byPhone = e164 ? await verifiedPhoneHolder(c, e164) : null
  // Both contacts must agree when both match: two different customers is ambiguous, so nothing is linked.
  const matched = byEmail && byPhone ? (byEmail === byPhone ? byEmail : null) : byEmail ?? byPhone
  // Privacy (Guardian B1): only a customer this business already has may be linked; any other match is treated exactly as no match.
  const customerId = matched && (await TenantScope.hasCustomer(c, tenantId, matched)) ? matched : null
  const name = String(contact?.name ?? "").trim() || null
  if (!customerId) return { identity: "staff_recorded", customer_id: null, matched_by: null, email, phone, name }
  return { identity: "customer", customer_id: customerId, matched_by: byEmail ? "email" : "phone", email, phone, name }
}
