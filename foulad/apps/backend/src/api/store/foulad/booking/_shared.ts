import crypto from "crypto"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { storeTenant } from "../_tenant"
import { FouladError } from "../../../../lib/foulad/errors"
import { sendError } from "../../../../lib/foulad/http"
import { rateLimit } from "../../../../lib/foulad/rate-limit"
import { activeModules } from "../../../../lib/foulad/business-modules"
import { fmtMoney, isGuestTokenValid } from "../../../../lib/foulad/booking/engine"
import { BOOKING_MODULE } from "../../../../modules/booking"
import { publishedServices } from "../../../../lib/foulad/participation"
import { clientIp } from "../../../../lib/foulad/client-ip"
import { assertQaCustomerAllowed } from "../../../../lib/foulad/qa-customer"
import { isStaffRecorded } from "../../../../lib/foulad/booking/staff-customer"

export const ipOf = (req: MedusaRequest) => clientIp(req as any)
export const visitorKey = (req: MedusaRequest) => {
  const cust = (req as any).auth_context?.actor_type === "customer" ? (req as any).auth_context.actor_id : null
  return cust ? `customer:${cust}` : `guest:${crypto.createHash("sha256").update(ipOf(req)).digest("hex").slice(0, 16)}`
}

/** Public booking endpoints: resolves the business from the publishable key and requires the reservations module. */
export function bookingRoute(opts: { limit?: number; key?: string }, fn: (req: MedusaRequest, t: any) => Promise<any>) {
  return async (req: MedusaRequest, res: MedusaResponse) => {
    try {
      if (!rateLimit(`store-booking:${opts.key ?? req.path}:${ipOf(req)}`, opts.limit ?? 60).allowed) throw new FouladError("rate_limited", "Too many requests")
      const { tenant } = await storeTenant(req)
      const own = (await activeModules(req.scope, tenant.id)).has("reservations")
      const published = tenant.mode === "marketplace" ? await publishedServices(req.scope, tenant.id) : []
      if (!own && !published.length) throw new FouladError("not_found", "This store does not take bookings")
      ;(req as any).booking_scope = { own, published }
      res.setHeader("Cache-Control", "no-store")
      res.json(await fn(req, tenant))
    } catch (e) {
      sendError(res, e)
    }
  }
}

/**
 * QA shoppers book only at test businesses (qa-customer.ts): checked on hold, payment and confirm, for the signed-in
 * customer and for the booking's own customer or guest email.
 */
export async function assertQaBookingAllowed(req: MedusaRequest, tenantId: string, booking?: { customer_id?: string | null; guest?: any } | null, guestEmail?: string | null) {
  const ctx = (req as any).auth_context
  const caller = ctx?.actor_type === "customer" ? ctx.actor_id : null
  await assertQaCustomerAllowed(req.scope, caller, guestEmail ?? null, tenantId)
  if (booking && (booking.customer_id !== caller || booking.guest?.email)) await assertQaCustomerAllowed(req.scope, booking.customer_id ?? null, booking.guest?.email ?? null, tenantId)
}

/** The caller may access this booking: its customer, or a guest presenting the booking token. */
/**
 * Which business owns a service, as seen through this storefront's key: the key's own business, or (for a
 * marketplace key) a participating business that has published the service in this marketplace.
 */
export function serviceOwner(req: MedusaRequest, keyTenantId: string, serviceTenantId: string, serviceId: string) {
  const scope = (req as any).booking_scope ?? { own: true, published: [] }
  if (serviceTenantId === keyTenantId && scope.own) return keyTenantId
  if (scope.published.some((p: any) => p.service_id === serviceId && p.merchant_tenant_id === serviceTenantId)) return serviceTenantId
  return null
}

export async function ownerTenantOfService(req: MedusaRequest, keyTenantId: string, serviceId: string) {
  const [svc] = await (req.scope as any).resolve(BOOKING_MODULE).listBookingServices({ id: serviceId }, { take: 1 })
  const owner = svc ? serviceOwner(req, keyTenantId, svc.tenant_id, serviceId) : null
  if (!owner) throw new FouladError("not_found", "Service not found")
  return owner
}

export async function ownBooking(req: MedusaRequest, keyTenantId: string, id: string) {
  const [found] = await (req.scope as any).resolve(BOOKING_MODULE).listBookings({ id }, { take: 1 })
  // A booking recorded by staff (staff_recorded) is never readable, payable or completable from a shopper route.
  const b = found && !isStaffRecorded(found) && serviceOwner(req, keyTenantId, found.tenant_id, found.service_id) ? found : null
  const ctx = (req as any).auth_context
  const mine = b && ((b.customer_id && ctx?.actor_type === "customer" && ctx.actor_id === b.customer_id) || isGuestTokenValid(b, String(req.headers["x-booking-token"] ?? "")))
  if (!mine) throw new FouladError("not_found", "Booking not found")
  return b
}

/** Customer-safe booking view (no internal notes, staff schedules or other customers). */
export const customerView = (b: any, staffName?: string | null) => ({
  id: b.id, reference: b.reference, status: b.status, service_id: b.service_id, location_id: b.location_id,
  staff: b.staff_id ? { id: b.staff_id, name: staffName ?? null } : null,
  starts_at: b.starts_at, ends_at: b.ends_at, hold_expires_at: b.hold_expires_at,
  price: fmtMoney(b.price, b.currency_code), currency_code: b.currency_code, deposit_amount: fmtMoney(b.deposit_amount, b.currency_code), paid_amount: fmtMoney(b.paid_amount, b.currency_code),
  payment_mode: b.payment_mode, payment_status: b.payment_status, policy: b.policy_snapshot, cancellation: b.cancellation ? { at: b.cancellation.at, refunded: b.cancellation.refunded, retained: b.cancellation.retained } : null,
  rescheduled_to_id: b.rescheduled_to_id,
})
