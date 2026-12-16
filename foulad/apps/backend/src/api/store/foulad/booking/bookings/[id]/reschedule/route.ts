import { assertQaBookingAllowed, bookingRoute, customerView, ownBooking } from "../../../_shared"
import { assertBookingCustomer, attachGuestBookingForCustomer } from "../../../../../../../lib/foulad/booking/payment-sign-in"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { rescheduleBooking } from "../../../../../../../lib/foulad/booking/engine"

/** POST /store/sedra/booking/bookings/:id/reschedule { starts_at, staff_id? } — within the service's rescheduling window. */
export const POST = bookingRoute({ limit: 10, key: "reschedule" }, async (req, t) => {
  const found = await ownBooking(req, t.id, req.params.id)
  // D15 (flag on, owner 2026-12-04): moving a booking online books a new time, so it needs the signed-in customer the booking belongs to
  // (a hold a guest made before v2 follows the person who signs in with its token). Cancelling stays possible with the token.
  const ctx = (req as any).auth_context
  const customerId = ctx?.actor_type === "customer" ? String(ctx.actor_id) : null
  await assertQaBookingAllowed(req, found.tenant_id, found)
  const b = await attachGuestBookingForCustomer(req.scope, found, customerId, String(req.headers["x-booking-token"] ?? ""))
  await assertBookingCustomer(req.scope, b, customerId)
  const body: any = req.body ?? {}
  const startsAt = new Date(String(body.starts_at ?? ""))
  if (isNaN(startsAt.getTime())) throw new FouladError("invalid_input", "starts_at must be an ISO date-time")
  const r = await rescheduleBooking({ container: req.scope, tenantId: b.tenant_id }, b.id, b.customer_id ? `customer:${b.customer_id}` : "guest", { startsAt, staffId: body.staff_id, byMerchant: false, channel: "website" })
  return { booking: customerView(r.booking), previous_booking_id: r.previous_booking_id }
})
