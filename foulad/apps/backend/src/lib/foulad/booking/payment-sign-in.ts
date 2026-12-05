import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "../errors"
import { customerAuthV2ForTenantId } from "../customer-auth-v2"
import { signInRefusal } from "../checkout-policy"
import { liveSignInMethods } from "../checkout-policy"
import { isGuestTokenValid } from "./engine"

/**
 * Online bookings need a signed-in customer (D15, owner decision 2026-12-04: guest checkout is prohibited, online bookings included).
 * Behind SEDRA_CUSTOMER_AUTH_V2 (with "qa": flagged test businesses only); flag off = unchanged (ADR 0016 rollback: guests hold and
 * pay with their booking token).
 * - A new online hold needs the customer (store route + createHold for the online channels). Holding without an account is over.
 * - A hold a guest made BEFORE v2 stays reachable by its token, but to confirm, pay, or reschedule it the person signs in; the hold then
 *   follows them (attachGuestBookingForCustomer: the booking's token plus a signed-in customer; explicit, never silent).
 * - Starting a payment, creating a payment session on the booking's collection, capturing the deposit and confirming (also a booking
 *   that takes no online payment, payment_mode none) all require the booking to belong to a registered customer, and the requester to
 *   be that customer.
 * - Cancelling a legacy guest booking with its token stays possible: it ends a commitment, it completes no transaction.
 * - Staff creating or confirming a booking for a customer who is on the phone or at the desk (capabilities/bookings.ts) is the offline
 *   path: authenticated staff only (ADR 0019 point 6), never these routes.
 */
export const needsPayment = (b: any) => ["deposit", "full"].includes(b?.payment_mode)

/** 401 sign_in_required in the checkout error shape (same envelope and wording as the cart checkout). */
export function bookingSignInRefusal() {
  const x = signInRefusal("sign_in_required", { ...liveSignInMethods(), email: false }, undefined, true)
  return new FouladError("unauthenticated", x.body.message, { reason: "sign_in_required", sign_in_methods: liveSignInMethods() }, x.body.error.user_message as any)
}

/**
 * Whether `customerId` may confirm or pay for `booking` online (flag on, for the booking's business: with the "qa" flag only a flagged test
 * business). Throws 401 for no customer, and not_found for another customer's booking (never confirms its existence). Flag off, or a real
 * business under "qa": nothing is required (the rollback path).
 */
export async function assertBookingCustomer(container: any, booking: any, customerId: string | null, env: Record<string, string | undefined> = process.env) {
  if (!(await customerAuthV2ForTenantId(container, booking?.tenant_id, env))) return
  if (!customerId) throw bookingSignInRefusal()
  if (booking.customer_id !== customerId) throw new FouladError("not_found", "Booking not found")
}

/**
 * A guest hold made before v2 becomes the signed-in customer's booking: needs the guest's access token (proof of the hold) AND a signed-in
 * customer. Returns the booking as it now stands. A booking that already belongs to the customer is returned unchanged.
 */
export async function attachGuestBookingForCustomer(container: any, booking: any, customerId: string | null, token: string | null) {
  if (!(await customerAuthV2ForTenantId(container, booking?.tenant_id))) return booking
  if (!customerId) throw bookingSignInRefusal()
  if (booking.customer_id === customerId) return booking
  if (booking.customer_id || !isGuestTokenValid(booking, token)) throw new FouladError("not_found", "Booking not found")
  // Compare-and-set: only a booking that still has no customer is taken, so two requests (or a guest and a customer) cannot race.
  const { rows } = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `update foulad_booking set customer_id = ?, created_by = ?, updated_at = now() where id = ? and customer_id is null and deleted_at is null returning id`,
    [customerId, `customer:${customerId}`, booking.id])
  if (!rows?.length) throw new FouladError("not_found", "Booking not found")
  return { ...booking, customer_id: customerId }
}
