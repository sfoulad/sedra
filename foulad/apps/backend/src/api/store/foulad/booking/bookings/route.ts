import { z } from "zod"
import { assertQaBookingAllowed, bookingRoute, customerView, visitorKey } from "../_shared"
import { FouladError } from "../../../../../lib/foulad/errors"
import { createHold } from "../../../../../lib/foulad/booking/engine"
import { BOOKING_MODULE } from "../../../../../modules/booking"
import { ownerTenantOfService } from "../_shared"
import { assertCanTransact } from "../../../../../lib/foulad/onboarding/verification"
import { bookingSignInRefusal } from "../../../../../lib/foulad/booking/payment-sign-in"
import { customerAuthV2ForTenantId } from "../../../../../lib/foulad/customer-auth-v2"
import { assertWebsiteTakingOrders } from "../../../../../lib/foulad/website-availability"

const Body = z.object({
  service_id: z.string(), location_id: z.string(), staff_id: z.string().optional(), starts_at: z.iso.datetime({ offset: true }),
  guest: z.object({ name: z.string().min(1).max(120), email: z.string().email().optional(), phone: z.string().max(40).optional() }).strict().optional(),
  note: z.string().max(500).optional(), idempotency_key: z.string().min(8).max(128).optional(),
}).strict()
const MAX_ACTIVE_HOLDS = 3

/**
 * POST /store/sedra/booking/bookings — hold a real slot for 10 minutes. Signed-in customers book as themselves. With customer
 * authentication v2 on (guest checkout is prohibited, owner 2026-12-04) a request without a signed-in customer is refused 401
 * sign_in_required and guest details are never accepted. Flag off (rollback only): guests give a name and get a one-time access
 * token (send it as x-booking-token). Abuse limits: per-IP rate limit and at most 3 active holds per visitor.
 */
export const POST = bookingRoute({ limit: 10, key: "hold" }, async (req, t) => {
  const p = Body.safeParse(req.body ?? {})
  if (!p.success) throw new FouladError("invalid_input", "Invalid booking", z.treeifyError(p.error))
  const ctx = (req as any).auth_context
  const customerId = ctx?.actor_type === "customer" ? ctx.actor_id : null
  // D15 (flag on, owner 2026-12-04): no online booking without a signed-in customer; guest details are refused. Flag off (rollback): unchanged.
  if (!customerId && (await customerAuthV2ForTenantId(req.scope, t.id))) throw bookingSignInRefusal()
  if (!customerId && !p.data.guest) throw new FouladError("invalid_input", "Sign in or provide guest details")
  // Commercial lock (storefront business first; the service owner is checked again when the hold is created).
  await assertCanTransact(req.scope, t, "booking")
  // Website taken offline (website.unpublish): the online store takes no new bookings either.
  await assertWebsiteTakingOrders(req.scope, t.id, "booking")
  const who = visitorKey(req)
  const owner = await ownerTenantOfService(req, t.id, p.data.service_id)
  await assertQaBookingAllowed(req, owner, null, p.data.guest?.email ?? null)
  const [, active] = await (req.scope as any).resolve(BOOKING_MODULE).listAndCountBookings({ created_by: who, status: "hold" }, { take: 1 })
  if (active >= MAX_ACTIVE_HOLDS) throw new FouladError("rate_limited", "Too many unfinished bookings; complete or wait for them to expire")
  const r = await createHold({ container: req.scope, tenantId: owner }, {
    serviceId: p.data.service_id, locationId: p.data.location_id, staffId: p.data.staff_id, startsAt: new Date(p.data.starts_at),
    customerId, guest: customerId ? null : p.data.guest!, channel: owner === t.id ? "website" : "marketplace", createdBy: who, idempotencyKey: p.data.idempotency_key, customerNote: p.data.note,
  })
  return { booking: customerView(r.booking), access_token: r.access_token, replayed: r.replayed }
})

/** GET /store/sedra/booking/bookings — the signed-in customer's bookings at this business. */
export const GET = bookingRoute({}, async (req, t) => {
  const ctx = (req as any).auth_context
  if (ctx?.actor_type !== "customer") throw new FouladError("unauthenticated", "Sign in to see your bookings")
  const rows = await (req.scope as any).resolve(BOOKING_MODULE).listBookings({ tenant_id: t.id, customer_id: ctx.actor_id, status: { $ne: "expired" } }, { take: 100, order: { starts_at: "DESC" } })
  return { bookings: rows.map((b: any) => customerView(b)) }
})
