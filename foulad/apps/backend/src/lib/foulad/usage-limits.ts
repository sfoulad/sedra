import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { BILLING_MODULE } from "../../modules/billing"
import { FouladError } from "./errors"
import { entitlementsOf } from "./business-modules"
import { resolvePlan } from "./plans"
import { parseOffer } from "./commercial-catalogue"

/**
 * Usage limits of the commercial packages (owner brief 2026-12-05 section 5): limits.products, limits.monthly_orders,
 * limits.monthly_reservations. Counting rules (docs/commercial-catalog.md "Usage limits"):
 *
 * - products: products of the business that are not deleted, in any status (draft, published, archived); variants do not
 *   count. Deleting a product frees its place.
 * - monthly_orders: orders in the business's own sales channels created in the billing period, cancelled orders included
 *   (so placing and cancelling cannot reset the allowance); draft orders and open carts do not count.
 * - monthly_reservations: bookings of the business created in the billing period, cancelled and no-show included;
 *   expired holds and the replacement booking of a reschedule do not count.
 * - billing period: the billing account's current period when it has one that contains now; otherwise the calendar
 *   month in Bahrain time (UTC+3). Counters are computed from records, so they reset with the period by themselves.
 *
 * A limit that is unset or null is unlimited. Nothing is ever deleted or hidden over a limit: only new products, orders and
 * reservations are refused, and existing ones stay fully usable (fulfilment, refunds, cancellations, reports).
 * Platform administrators are limited like everyone else; exceptions are custom allowances on the business.
 */

export type UsageKey = "products" | "monthly_orders" | "monthly_reservations"
type C = any

const BAHRAIN_OFFSET_MS = 3 * 60 * 60 * 1000

export function calendarMonthBahrain(now: Date) {
  const local = new Date(now.getTime() + BAHRAIN_OFFSET_MS)
  const start = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - BAHRAIN_OFFSET_MS)
  const end = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - BAHRAIN_OFFSET_MS)
  return { start, end }
}

export async function billingPeriod(c: C, tenantId: string, now = new Date()) {
  try {
    const [a] = await c.resolve(BILLING_MODULE).listBillingAccounts({ tenant_id: tenantId }, { take: 1 })
    const s = a?.current_period_start ? new Date(a.current_period_start) : null
    const e = a?.current_period_end ? new Date(a.current_period_end) : null
    if (s && e && s.getTime() <= now.getTime() && now.getTime() < e.getTime()) return { start: s, end: e, source: "billing_period" as const }
  } catch {}
  return { ...calendarMonthBahrain(now), source: "calendar_month" as const }
}

const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const n = (r: any) => Number(r?.rows?.[0]?.n ?? 0)

export async function countUsage(c: C, tenantId: string, key: UsageKey, period?: { start: Date; end: Date }) {
  const { TenantScope } = require("./scope")
  if (key === "products") {
    const ids: string[] = await TenantScope.productIds(c, tenantId)
    if (!ids.length) return 0
    return n(await pg(c).raw(`select count(*)::int as n from product where id = any(?) and deleted_at is null`, [ids]))
  }
  const p = period ?? (await billingPeriod(c, tenantId))
  if (key === "monthly_orders") {
    const sc: string[] = await TenantScope.salesChannelIds(c, tenantId)
    if (!sc.length) return 0
    return n(await pg(c).raw(
      `select count(*)::int as n from "order" where sales_channel_id = any(?) and deleted_at is null and coalesce(is_draft_order, false) = false and created_at >= ? and created_at < ?`,
      [sc, p.start, p.end]))
  }
  return n(await pg(c).raw(
    `select count(*)::int as n from foulad_booking where tenant_id = ? and deleted_at is null and status <> 'expired' and rescheduled_from_id is null and created_at >= ? and created_at < ?`,
    [tenantId, p.start, p.end]))
}

/** Extra orders or reservations a shopper may still complete past the limit, so a checkout in progress is not cut off. */
export async function overflowOf(c: C, tenantId: string) {
  const plan = await resolvePlan(c, tenantId).catch(() => null)
  return parseOffer(plan?.offer)?.internal.checkout_overflow ?? 3
}

const MESSAGES: Record<UsageKey, string> = {
  products: "Your plan's product limit is reached",
  monthly_orders: "Your plan's monthly order limit is reached",
  monthly_reservations: "Your plan's monthly reservation limit is reached",
}

/**
 * Refuses when adding one more would pass the limit (plus `overflow` for shopper checkouts). Returns the usage.
 * `plan_limit_reached` (403) carries limit_key, limit, used, plan and, for monthly keys, period_end.
 */
export async function assertUsage(c: C, tenantId: string, key: UsageKey, o: { overflow?: boolean; adding?: number } = {}) {
  const ent = await entitlementsOf(c, tenantId)
  const limit = ent.limits[key]
  if (limit === undefined || limit === null) return { limit: null as number | null, used: null as number | null }
  const period = key === "products" ? null : await billingPeriod(c, tenantId)
  const used = await countUsage(c, tenantId, key, period ?? undefined)
  const extra = o.overflow ? await overflowOf(c, tenantId) : 0
  if (used + (o.adding ?? 1) > limit + extra) {
    throw new FouladError("forbidden", MESSAGES[key], {
      reason: "plan_limit_reached", limit_key: `limits.${key}`, limit, used, plan: ent.plan?.code ?? null,
      ...(period ? { period_end: period.end.toISOString() } : {}),
    })
  }
  return { limit, used }
}

/**
 * Serialises check-and-create per business and key across replicas (Medusa locking module), so concurrent requests
 * cannot pass a limit together. Without a locking module (some tests) the check still runs, unserialised.
 */
export async function withUsageLock<T>(c: C, tenantId: string, key: UsageKey, fn: () => Promise<T>): Promise<T> {
  let locking: any = null
  try { locking = c.resolve(Modules.LOCKING) } catch {}
  if (!locking || typeof locking.execute !== "function") return fn()
  return locking.execute(`sedra:usage:${key}:${tenantId}`, fn, { timeout: 15 })
}

/** Usage against every numeric allowance for the usage API and business.usage. percent is of the limit (null = unlimited). */
export async function usageSnapshot(c: C, tenantId: string) {
  const ent = await entitlementsOf(c, tenantId)
  const period = await billingPeriod(c, tenantId)
  const out: Record<string, { used: number; limit: number | null; percent: number | null }> = {}
  for (const key of ["products", "monthly_orders", "monthly_reservations"] as UsageKey[]) {
    const used = await countUsage(c, tenantId, key, period)
    const limit = ent.limits[key] ?? null
    out[key] = { used, limit, percent: limit === null ? null : limit === 0 ? 100 : Math.floor((used * 100) / limit) }
  }
  return { period: { start: period.start.toISOString(), end: period.end.toISOString(), source: period.source }, limits: out }
}

const SHOPPER_LIMIT_MESSAGE = "This store cannot take new orders right now. Please try again later."
const SHOPPER_LIMIT_MESSAGE_AR = "لا يستطيع هذا المتجر استقبال طلبات جديدة حالياً. يرجى المحاولة لاحقاً."
const SHOPPER_BOOKING_MESSAGE = "This business cannot take new bookings right now. Please try again later."
const SHOPPER_BOOKING_MESSAGE_AR = "لا يستطيع هذا النشاط استقبال حجوزات جديدة حالياً. يرجى المحاولة لاحقاً."

/**
 * limits.monthly_orders for a shopper checkout (website, marketplace). Called before a payment session is created, so a
 * gateway never takes money for an order Core would refuse, and at completion only for carts without an online payment
 * session (offline methods, free carts). Shoppers get the plan's checkout overflow. Device vending completes after the
 * goods are dispensed and is never refused here. The shopper sees no plan details.
 */
export async function assertCartOrderAllowance(c: C, cartId: string, o: { atCompletion: boolean }) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({ entity: "cart", fields: ["id", "sales_channel_id", "completed_at", "payment_collection.payment_sessions.provider_id"], filters: { id: cartId } })
  if (!cart || cart.completed_at || !cart.sales_channel_id) return
  const { OFFLINE_PROVIDER_ID } = require("./offline-payments")
  const online = (cart.payment_collection?.payment_sessions ?? []).some((s: any) => !String(s.provider_id).startsWith(OFFLINE_PROVIDER_ID) && s.provider_id !== "pp_system_default")
  if (o.atCompletion && online) return
  const { isDeviceVendCart } = require("./checkout-policy")
  if (await isDeviceVendCart(c, cartId)) return
  const { TenantScope } = require("./scope")
  const owner = await TenantScope.tenantOfSalesChannel(c, cart.sales_channel_id)
  if (!owner) return
  try {
    await assertUsage(c, owner, "monthly_orders", { overflow: true })
  } catch (e: any) {
    if (e?.details?.reason !== "plan_limit_reached") throw e
    throw new FouladError("forbidden", SHOPPER_LIMIT_MESSAGE, { reason: "capacity_reached", code: "store_unavailable", channel: "checkout" }, { en: SHOPPER_LIMIT_MESSAGE, ar: SHOPPER_LIMIT_MESSAGE_AR })
  }
}

/**
 * limits.monthly_reservations for a new booking (every channel), in two parts so the booking transaction never needs a
 * second database connection while it holds a lock:
 * 1. `reservationAllowance` (before the transaction): plan limit, period and overflow. `null` when the limit is unset,
 *    and then no lock is taken at all.
 * 2. `enforceReservationAllowance` (inside the transaction): a per-business advisory lock, then one count on the
 *    transaction's own connection. Concurrent holds cannot pass the limit.
 * Online channels (the shopper's own device) get the checkout overflow and a message without plan details; staff
 * channels get the plan message.
 */
export type ReservationAllowance = { tenantId: string; online: boolean; limit: number; extra: number; period: { start: Date; end: Date }; plan: string | null }

export async function reservationAllowance(c: C, tenantId: string, online: boolean): Promise<ReservationAllowance | null> {
  const ent = await entitlementsOf(c, tenantId)
  const limit = ent.limits.monthly_reservations
  if (limit === undefined || limit === null) return null
  const period = await billingPeriod(c, tenantId)
  const extra = online ? await overflowOf(c, tenantId) : 0
  return { tenantId, online, limit, extra, period: { start: period.start, end: period.end }, plan: ent.plan?.code ?? null }
}

export async function enforceReservationAllowance(trx: any, a: ReservationAllowance | null) {
  if (!a) return
  await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:usage:monthly_reservations:${a.tenantId}`])
  const used = n(await trx.raw(
    `select count(*)::int as n from foulad_booking where tenant_id = ? and deleted_at is null and status <> 'expired' and rescheduled_from_id is null and created_at >= ? and created_at < ?`,
    [a.tenantId, a.period.start, a.period.end]))
  if (used + 1 <= a.limit + a.extra) return
  if (a.online) {
    throw new FouladError("forbidden", SHOPPER_BOOKING_MESSAGE, { reason: "capacity_reached", code: "store_unavailable", channel: "booking" }, { en: SHOPPER_BOOKING_MESSAGE, ar: SHOPPER_BOOKING_MESSAGE_AR })
  }
  throw new FouladError("forbidden", MESSAGES.monthly_reservations, {
    reason: "plan_limit_reached", limit_key: "limits.monthly_reservations", limit: a.limit, used, plan: a.plan, period_end: a.period.end.toISOString(),
  })
}
