import { assertQaBookingAllowed, bookingRoute, customerView, ownBooking } from "../../../_shared"
import { assertBookingCustomer, attachGuestBookingForCustomer } from "../../../../../../../lib/foulad/booking/payment-sign-in"
import { confirmHold } from "../../../../../../../lib/foulad/booking/engine"

/** POST /store/sedra/booking/bookings/:id/confirm { accept_policy } — confirms the hold (payment verified server-side). */
export const POST = bookingRoute({ limit: 20, key: "confirm" }, async (req, t) => {
  const found = await ownBooking(req, t.id, req.params.id)
  // D15 (flag on, owner 2026-12-04): confirming a booking online needs the signed-in customer it belongs to, also when no money is due.
  // A hold a guest made before v2 follows the person who signs in with its token.
  const ctx = (req as any).auth_context
  const customerId = ctx?.actor_type === "customer" ? String(ctx.actor_id) : null
  await assertQaBookingAllowed(req, found.tenant_id, found)
  const b = await attachGuestBookingForCustomer(req.scope, found, customerId, String(req.headers["x-booking-token"] ?? ""))
  await assertBookingCustomer(req.scope, b, customerId)
  const r = await confirmHold({ container: req.scope, tenantId: b.tenant_id }, b.id, b.customer_id ? `customer:${b.customer_id}` : "guest", { acceptPolicy: (req.body as any)?.accept_policy === true, online: true })
  return { booking: customerView(r.booking) }
})
