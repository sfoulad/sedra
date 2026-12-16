import { FouladError, REASON_USER_MESSAGE } from "../errors"

/**
 * Staff-assisted bookings (owner decision 2026-12-04, option A: interim restrictions now, the centralised customer picker and the controlled
 * walk-in process in the next Apple build; ADR 0019 offline amendment point 6). Staff-assisted transactions are never a way round the
 * permanent prohibition of ONLINE guest checkout.
 *
 * - API credentials, AI connections and devices: `customer_id` only, and that customer must already be linked to this business
 *   (TenantScope.hasCustomer). `contact` and `guest` are refused with 403 `staff_only`. There is no contact fallback.
 * - Signed-in human staff (actor.type "user", operator role or higher: the same check as orders.create, requireStaffActor): `contact`
 *   (and `guest`, its deprecated alias: the shipped app sends it) resolves with identifyStaffContact, exactly as orders.create does. A
 *   verified contact of a customer this business already has links the booking to that customer. Every other case records the booking as
 *   identity "staff_recorded" with the typed contact, and the response is IDENTICAL (no match, an unverified or ambiguous match, a
 *   customer of another business). No customer and no business-customer link is ever created. A phone or an email is required
 *   (staff_identification_required).
 * - A staff_recorded booking can never take an online payment, is invisible to every shopper route, and is never attached to a customer
 *   account (see isStaffRecorded and the guards in the engine, the store routes and the payment-session guard).
 */
export type StaffBookingIdentity = {
  customer_id?: string | null
  contact?: { name?: string; email?: string; phone?: string } | null
  /** Deprecated alias of `contact` (the shipped app sends it). */
  guest?: { name?: string; email?: string; phone?: string } | null
}

export type StaffBookingResolution = {
  customer_id: string | null
  identity: "customer" | "staff_recorded"
  /** The typed contact, kept on the booking when identity is "staff_recorded" (null otherwise). */
  contact: { name: string | null; email: string | null; phone: string | null } | null
}

/** A booking recorded by staff for a customer who is not (verifiably) a customer of this business: no customer, the typed contact, never paid online. */
export const isStaffRecorded = (b: { customer_id?: string | null; guest?: any } | null | undefined) => !!b && !b.customer_id && b.guest?.identity === "staff_recorded"

/** Whether `customerId` is already a customer of this business. Loaded lazily: the link definitions need the module runtime, and the engine imports this file. */
export async function isLinkedCustomer(c: any, tenantId: string, customerId: string | null | undefined): Promise<boolean> {
  if (!customerId) return false
  const { TenantScope } = require("../scope") as typeof import("../scope")
  return TenantScope.hasCustomer(c, tenantId, customerId)
}

/** 409 conflict, details.reason "customer_identification_required", en/ar message. Always identical. */
export const customerIdentificationRequired = () =>
  new FouladError("conflict", REASON_USER_MESSAGE.customer_identification_required.en, { reason: "customer_identification_required" }, { ...REASON_USER_MESSAGE.customer_identification_required })

/** 409 conflict, details.reason "staff_recorded_no_online_payment": a staff_recorded booking never takes an online payment. */
export const staffRecordedNoOnlinePayment = () =>
  new FouladError("conflict", REASON_USER_MESSAGE.staff_recorded_no_online_payment.en, { reason: "staff_recorded_no_online_payment" }, { ...REASON_USER_MESSAGE.staff_recorded_no_online_payment })

/** Only a signed-in person (an app session of a staff member) may identify a customer by a typed contact: not an API credential, an AI connection or a device. */
function requireStaffForContact(actor: { type?: string } | null | undefined) {
  if (actor?.type !== "user") {
    throw new FouladError("forbidden", "Only signed-in business staff can identify a customer by phone or email. Use customer_id for a customer already linked to the business.", { reason: "staff_only" }, {
      en: "Only signed-in business staff can identify a customer by phone or email. Use a customer of this business instead.",
      ar: "يمكن لموظفي النشاط التجاري المسجّلين فقط تحديد العميل برقم الهاتف أو البريد الإلكتروني. استخدم عميلًا من عملاء هذا النشاط التجاري بدلًا من ذلك.",
    })
  }
}

/** Who the booking is for, or throws. See the module comment for the rules per actor. */
export async function resolveStaffBookingIdentity(
  c: any, tenantId: string, actor: { type?: string } | null | undefined, input: StaffBookingIdentity,
): Promise<StaffBookingResolution> {
  const typed = input.contact ?? input.guest ?? null
  // A typed contact (contact or guest) is for signed-in staff only; checked before anything else, so no other actor learns anything from it.
  if (typed) requireStaffForContact(actor)
  if (input.customer_id) {
    if (!(await isLinkedCustomer(c, tenantId, input.customer_id))) throw customerIdentificationRequired()
    return { customer_id: input.customer_id, identity: "customer", contact: null }
  }
  // No customer_id: only signed-in staff have a contact path (as in orders.create). Everyone else must name a linked customer.
  if (actor?.type !== "user") throw customerIdentificationRequired()
  const { identifyStaffContact } = require("../staff-identification") as typeof import("../staff-identification")
  const id = await identifyStaffContact(c, tenantId, typed) // staff_identification_required without a phone or an email
  if (id.identity === "customer" && id.customer_id) return { customer_id: id.customer_id, identity: "customer", contact: null }
  return { customer_id: null, identity: "staff_recorded", contact: { name: id.name, email: id.email, phone: id.phone } }
}

/**
 * Confirmation from the merchant side: the booking belongs to a customer who is (still) linked to this business, or it is a staff_recorded
 * booking and a signed-in staff member confirms it. Anything else (a hold with no identity made before this rule, an unlinked customer, an
 * API credential or AI connection confirming a staff_recorded booking) is refused. Nothing is ever attached to a customer here.
 */
export async function assertStaffConfirmable(c: any, tenantId: string, actor: { type?: string } | null | undefined, booking: any) {
  if (booking.customer_id) {
    if (!(await isLinkedCustomer(c, tenantId, booking.customer_id))) throw customerIdentificationRequired()
    return
  }
  if (isStaffRecorded(booking) && actor?.type === "user") return
  throw customerIdentificationRequired()
}
