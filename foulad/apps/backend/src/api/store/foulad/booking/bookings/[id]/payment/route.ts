import { assertQaBookingAllowed, bookingRoute, ownBooking } from "../../../_shared"
import { startPayment } from "../../../../../../../lib/foulad/booking/engine"
import { TENANT_MODULE } from "../../../../../../../modules/tenant"
import { assertBookingCustomer, attachGuestBookingForCustomer } from "../../../../../../../lib/foulad/booking/payment-sign-in"

/**
 * POST /store/sedra/booking/bookings/:id/payment { provider_id?, data? } — start paying the deposit/prepayment.
 * Uses the business's enabled providers (sandbox today). Then call /confirm; success is verified server-side.
 */
export const POST = bookingRoute({ limit: 20, key: "payment" }, async (req, t) => {
  const ctx = (req as any).auth_context
  const customerId = ctx?.actor_type === "customer" ? String(ctx.actor_id) : null
  // D15 (flag on): a deposit is paid only by a signed-in customer; a guest hold made before v2 follows the person who signs in with its token.
  const found = await ownBooking(req, t.id, req.params.id)
  // The QA check runs BEFORE the hold is attached to the customer (a refused request leaves the booking as it was).
  await assertQaBookingAllowed(req, found.tenant_id, found)
  const b = await attachGuestBookingForCustomer(req.scope, found, customerId, String(req.headers["x-booking-token"] ?? ""))
  await assertBookingCustomer(req.scope, b, customerId)
  // Payment goes to the business that delivers the service (its own providers), never to the marketplace.
  const owner = b.tenant_id === t.id ? t : await (req.scope as any).resolve(TENANT_MODULE).retrieveTenant(b.tenant_id)
  const providers: string[] = owner.settings?.payment_providers ?? []
  const body: any = req.body ?? {}
  return startPayment({ container: req.scope, tenantId: b.tenant_id }, b, String(body.provider_id ?? providers[0] ?? ""), providers, body.data)
})
