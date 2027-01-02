import crypto from "crypto"
import { OFFLINE_PROVIDER_ID } from "../offline-payments"
import { SYSTEM_PAYMENT_PROVIDER_ID, shopperPaymentData } from "../shopper-payment-data"
import { ContainerRegistrationKeys, MathBN, Modules, generateEntityId } from "@medusajs/framework/utils"
import { BOOKING_MODULE } from "../../../modules/booking"
import { FouladError } from "../errors"
import { currencyDecimals, refundFitsRemaining } from "../money-precision"
import { bookingRefundKeys, sumAmounts, withRefundLock } from "../refund-lock"
import { withOrderCreditLock } from "../order-credit-lock"
import { capturePaymentGuarded } from "../payment-capture-guard"
import { blockFor, computeSlots } from "./availability"
import { assertCanTransact } from "../onboarding/verification"
import { assertCustomerNotBlocked } from "../customer-block"
import { assertSandboxProviderAllowed } from "../sandbox-only"
import { customerAuthV2ForTenantId } from "../customer-auth-v2"
import { customerIdentificationRequired, isLinkedCustomer, isStaffRecorded, staffRecordedNoOnlinePayment } from "./staff-customer"
import { enforceReservationAllowance, reservationAllowance } from "../usage-limits"

/**
 * Booking engine. Invariants:
 *  - A booking occupies staff and resources through allocations written in ONE database transaction,
 *    after taking per-target transaction locks in a fixed order and re-checking overlaps. Concurrent
 *    attempts on the same slot serialize; only the permitted capacity succeeds.
 *  - Status changes follow TRANSITIONS; terminal cancellations free allocations in the same transaction.
 *  - Money is exact (MathBN). Payment success is only ever taken from the payment provider (server side).
 */
type Ctx = { container: any; tenantId: string }
const MIN = 60_000

export const STATUSES = ["hold", "pending_confirmation", "confirmed", "checked_in", "in_progress", "completed", "cancelled", "rescheduled", "no_show", "expired"] as const
export type BookingStatus = (typeof STATUSES)[number]
export const TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  hold: ["pending_confirmation", "confirmed", "expired", "cancelled"],
  pending_confirmation: ["confirmed", "cancelled", "expired"],
  confirmed: ["checked_in", "cancelled", "no_show", "rescheduled"],
  checked_in: ["in_progress", "completed", "no_show"],
  in_progress: ["completed"],
  completed: [], cancelled: [], rescheduled: [], no_show: [], expired: [],
}
const FREES_TIME: BookingStatus[] = ["cancelled", "expired", "rescheduled"]
export const ACTIVE: BookingStatus[] = ["hold", "pending_confirmation", "confirmed", "checked_in", "in_progress"]

export const round = (v: any, currency: string) => MathBN.convert(v).decimalPlaces(currencyDecimals(currency), 4)
/** Decimal string in the currency's minor-unit precision, e.g. "12.500" BHD, "20.00" USD. */
export const fmtMoney = (v: any, currency: string) => MathBN.convert(v ?? 0).toFixed(currencyDecimals(currency))
const raw = (v: any) => JSON.stringify({ value: MathBN.convert(v).toString(), precision: 20 })
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

export type Deposit = { type: "none" | "fixed" | "percent" | "full"; value?: number }
export type CancellationPolicy = { free_until_hours?: number; fee_type?: "none" | "fixed" | "percent" | "deposit"; fee_value?: number }
export type ReschedulePolicy = { allowed_until_hours?: number }

export function paymentPlan(service: any) {
  const price = MathBN.convert(service.price)
  const dep: Deposit = service.deposit ?? { type: "none" }
  const cur = service.currency_code
  if (price.isZero()) return { mode: "free" as const, deposit: MathBN.convert(0), status: "not_required" as const }
  if (dep.type === "full") return { mode: "full" as const, deposit: price, status: "awaiting_payment" as const }
  if (dep.type === "fixed" && Number(dep.value) > 0) return { mode: "deposit" as const, deposit: round(MathBN.min(price, dep.value!), cur), status: "awaiting_payment" as const }
  if (dep.type === "percent" && Number(dep.value) > 0) return { mode: "deposit" as const, deposit: round(MathBN.div(MathBN.mult(price, dep.value!), 100), cur), status: "awaiting_payment" as const }
  return { mode: "pay_at_location" as const, deposit: MathBN.convert(0), status: "unpaid" as const }
}

function reference() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  let r = "BK-"
  for (const b of crypto.randomBytes(7)) r += alphabet[b % alphabet.length]
  return r
}

async function event(trx: any, row: { tenant_id: string; booking_id: string; type: string; from_status?: string | null; to_status?: string | null; actor?: string | null; data?: any }) {
  await trx("foulad_booking_event").insert({ id: generateEntityId(undefined, "bevt"), ...row, data: row.data ? JSON.stringify(row.data) : null })
}

const lock = (trx: any, ids: string[]) => Promise.all([...new Set(ids)].sort().map((id) => trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [id])))

export type HoldInput = {
  serviceId: string; locationId: string; staffId?: string; startsAt: Date
  customerId?: string | null; guest?: { name?: string | null; email?: string | null; phone?: string | null } | null
  /** Interim (owner 2026-12-04, option A): a booking recorded by signed-in staff with a typed contact that matched no customer of this business ("staff_recorded"). Needs guest with a phone or an email and a `user:` createdBy. */
  staffRecorded?: boolean
  channel: string; createdBy: string; idempotencyKey?: string; customerNote?: string
  holdMinutes?: number; now?: Date
  /** Rescheduling: the booking being moved does not block its own new time. */
  excludeBookingId?: string
}

/** Online booking channels (the shopper's own device): guest checkout is prohibited there (owner 2026-12-04). Staff channels (app, mcp, api) are the offline path. */
export const ONLINE_BOOKING_CHANNELS = ["website", "marketplace"]

/** v2 (flag on, for the booking's business): no online booking without a signed-in customer. The last stop for any caller; the store routes check first. */
async function assertOnlineCustomer(c: Ctx, tenantId: string | null | undefined, customerId: string | null | undefined) {
  if (!customerId && (await customerAuthV2ForTenantId(c.container, tenantId ?? c.tenantId))) throw new FouladError("unauthenticated", "Sign in to book", { reason: "sign_in_required" })
}

/** Creates a temporary hold (or replays an idempotent request). Returns the booking and, for a legacy online guest (flag off), a one-time access token. */
export async function createHold(c: Ctx, inp: HoldInput) {
  // D15 (flag on): a hold made on an online channel belongs to a signed-in customer.
  if (ONLINE_BOOKING_CHANNELS.includes(inp.channel)) {
    await assertOnlineCustomer(c, c.tenantId, inp.customerId)
  }
  // Owner decision 2026-12-04 (option A, interim): a hold made from the merchant side (app, API credential, AI connection, any other non-online channel)
  // names a customer already linked to this business, or is recorded by a signed-in staff member as "staff_recorded" with the typed contact (a phone or an
  // email). Nothing else: no guest for an API credential or AI connection. The last stop for any caller; the capability resolves the identity first.
  // Moving an existing booking (excludeBookingId) carries its identity over unchanged: it creates no new booking identity.
  else if (!inp.excludeBookingId) {
    const recorded = !inp.customerId && !!inp.staffRecorded && String(inp.createdBy).startsWith("user:") && !!(inp.guest?.phone || inp.guest?.email)
    const linked = !!inp.customerId && !inp.guest && !inp.staffRecorded && (await isLinkedCustomer(c.container, c.tenantId, inp.customerId))
    if (!recorded && !linked) throw customerIdentificationRequired()
  }
  const svc = c.container.resolve(BOOKING_MODULE)
  const knex = c.container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  if (inp.idempotencyKey) {
    const [prev] = await svc.listBookings({ tenant_id: c.tenantId, idempotency_key: inp.idempotencyKey }, { take: 1 })
    if (prev) {
      if (prev.service_id !== inp.serviceId || new Date(prev.starts_at).getTime() !== inp.startsAt.getTime()) throw new FouladError("idempotency_conflict", "idempotency_key was already used for a different booking")
      // A replay returns the booking only to the same customer (or to a guest request for a guest booking).
      if ((prev.customer_id ?? null) !== (inp.customerId ?? null)) throw new FouladError("idempotency_conflict", "idempotency_key was already used for a different booking")
      return { booking: prev, replayed: true, access_token: null as string | null }
    }
  }
  // Commercial lock: new reservations need a business that may transact (rescheduling an existing booking is kept).
  if (!inp.excludeBookingId) await assertCanTransact(c.container, c.tenantId, `booking:${inp.channel ?? "website"}`)
  // Customer block: no new reservation for a customer this business blocked (a reschedule of an existing booking is kept).
  if (!inp.excludeBookingId) await assertCustomerNotBlocked(c.container, c.tenantId, { customerId: inp.customerId, email: inp.guest?.email, phone: inp.guest?.phone })
  const avail = await computeSlots(c, { serviceId: inp.serviceId, locationId: inp.locationId, staffId: inp.staffId, onlyStart: inp.startsAt, now: inp.now, excludeBookingId: inp.excludeBookingId })
  const slot = avail.slots.find((s) => new Date(s.starts_at).getTime() === inp.startsAt.getTime())
  if (!slot) throw new FouladError("conflict", "That time is not available", { reason: "slot_unavailable" })
  const { service, location } = avail
  const b = blockFor(service, inp.startsAt)
  const plan = paymentPlan(service)
  const reqs: Array<{ type: string; quantity: number }> = service.resource_requirements ?? []
  const resources = reqs.length ? await svc.listBookingResources({ tenant_id: c.tenantId, location_id: location.id, type: reqs.map((r) => r.type), status: "active" }, { take: 500 }) : []
  const candidates = inp.staffId ? [inp.staffId] : slot.staff.map((s) => s.id)
  const accessToken = inp.guest && !inp.staffRecorded ? crypto.randomBytes(24).toString("base64url") : null
  const id = generateEntityId(undefined, "bkg")
  const holdMs = Math.min(Math.max(inp.holdMinutes ?? 10, 2), 30) * MIN
  // A staff_recorded booking never gets an online payment collection (no payment session can exist for it).
  const needsPayment = (plan.mode === "deposit" || plan.mode === "full") && !inp.staffRecorded

  // limits.monthly_reservations (a reschedule moves a booking and is never limited). Read before the transaction: inside
  // it, only the locked count runs, on the transaction's own connection.
  const allowance = inp.excludeBookingId ? null : await reservationAllowance(c.container, c.tenantId, ONLINE_BOOKING_CHANNELS.includes(inp.channel))
  await knex.transaction(async (trx: any) => {
    await enforceReservationAllowance(trx, allowance)
    await lock(trx, [...candidates, ...resources.map((r: any) => r.id)])
    const ex = inp.excludeBookingId ?? ""
    const overlaps = async (targetId: string) => Number((await trx.raw(
      `select count(*)::int as n from foulad_booking_allocation where target_id = ? and active = true and deleted_at is null and starts_at < ? and ends_at > ? and booking_id <> ?`,
      [targetId, b.block_ends_at, b.block_starts_at, ex])).rows[0].n)
    let staffId: string | null = null
    for (const s of candidates) if ((await overlaps(s)) === 0) { staffId = s; break }
    if (!staffId) throw new FouladError("conflict", "That time was just taken", { reason: "slot_taken" })
    const picks: Array<{ id: string; unit: number }> = []
    for (const req of reqs) {
      let need = Math.max(1, req.quantity)
      for (const r of resources.filter((x: any) => x.type === req.type)) {
        const used = (await trx.raw(
          `select unit from foulad_booking_allocation where target_id = ? and active = true and deleted_at is null and starts_at < ? and ends_at > ? and booking_id <> ?`,
          [r.id, b.block_ends_at, b.block_starts_at, ex])).rows.map((x: any) => x.unit)
        for (let u = 0; u < Number(r.capacity) && need > 0; u++) if (!used.includes(u)) { picks.push({ id: r.id, unit: u }); need-- }
        if (!need) break
      }
      if (need) throw new FouladError("conflict", `No ${req.type} is free at that time`, { reason: "resource_unavailable", type: req.type })
    }
    const status = "hold"
    await trx("foulad_booking").insert({
      id, tenant_id: c.tenantId, reference: reference(), location_id: location.id, service_id: service.id, staff_id: staffId,
      resource_ids: JSON.stringify(picks.map((p) => p.id)), customer_id: inp.customerId ?? null,
      guest: inp.guest ? JSON.stringify({ ...inp.guest, ...(inp.staffRecorded ? { identity: "staff_recorded" } : {}), token_hash: accessToken ? sha(accessToken) : null }) : null,
      starts_at: b.starts_at, ends_at: b.ends_at, block_starts_at: b.block_starts_at, block_ends_at: b.block_ends_at,
      status, hold_expires_at: new Date(Date.now() + holdMs),
      price: MathBN.convert(service.price).toString(), raw_price: raw(service.price), currency_code: service.currency_code,
      deposit_amount: plan.deposit.toString(), raw_deposit_amount: raw(plan.deposit), paid_amount: "0", raw_paid_amount: raw(0),
      payment_mode: plan.mode, payment_status: plan.status, channel: inp.channel, customer_note: inp.customerNote ?? null,
      policy_snapshot: JSON.stringify({ deposit: service.deposit ?? { type: "none" }, cancellation: service.cancellation_policy ?? null, reschedule: service.reschedule_policy ?? null, requires_confirmation: service.requires_confirmation }),
      idempotency_key: inp.idempotencyKey ?? null, created_by: inp.createdBy,
    })
    const rows = [
      { id: generateEntityId(undefined, "balc"), tenant_id: c.tenantId, booking_id: id, target_type: "staff", target_id: staffId, unit: 0, starts_at: b.block_starts_at, ends_at: b.block_ends_at, active: true },
      ...picks.map((p) => ({ id: generateEntityId(undefined, "balc"), tenant_id: c.tenantId, booking_id: id, target_type: "resource", target_id: p.id, unit: p.unit, starts_at: b.block_starts_at, ends_at: b.block_ends_at, active: true })),
    ]
    await trx("foulad_booking_allocation").insert(rows)
    await event(trx, { tenant_id: c.tenantId, booking_id: id, type: "created", to_status: status, actor: inp.createdBy, data: { channel: inp.channel, staff_id: staffId, resources: picks } })
  })

  if (needsPayment) {
    const pay = c.container.resolve(Modules.PAYMENT)
    const [pc] = await pay.createPaymentCollections([{ currency_code: service.currency_code, amount: plan.deposit.toNumber(), metadata: { booking_id: id, tenant_id: c.tenantId } }])
    await svc.updateBookings({ id, payment_collection_id: pc.id })
  }
  const [booking] = await svc.listBookings({ id }, { take: 1 })
  return { booking, replayed: false, access_token: accessToken }
}

/** Applies a status transition atomically (and frees time for terminal cancellations). */
export async function transition(c: Ctx, bookingId: string, to: BookingStatus, actor: string, data?: Record<string, unknown>, patch?: Record<string, unknown>) {
  const knex = c.container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  let from: BookingStatus | null = null
  await knex.transaction(async (trx: any) => {
    const row = (await trx.raw(`select id, status from foulad_booking where id = ? and tenant_id = ? and deleted_at is null for update`, [bookingId, c.tenantId])).rows[0]
    if (!row) throw new FouladError("not_found", "Booking not found")
    from = row.status
    if (!TRANSITIONS[from!].includes(to)) throw new FouladError("conflict", `Cannot change a ${from} booking to ${to}`, { from, to, allowed: TRANSITIONS[from!] })
    const set: Record<string, any> = { status: to, updated_at: new Date() }
    for (const [k, v] of Object.entries(patch ?? {})) set[k] = v !== null && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v
    if (to !== "hold") set.hold_expires_at = null
    await trx("foulad_booking").where({ id: bookingId }).update(set)
    if (FREES_TIME.includes(to)) await trx("foulad_booking_allocation").where({ booking_id: bookingId, active: true }).update({ active: false, updated_at: new Date() })
    await event(trx, { tenant_id: c.tenantId, booking_id: bookingId, type: "status", from_status: from, to_status: to, actor, data })
  })
  const [b] = await c.container.resolve(BOOKING_MODULE).listBookings({ id: bookingId }, { take: 1 })
  await emitStatus(c, bookingId, from, to)
  return { booking: b, from }
}

async function emitStatus(c: Ctx, bookingId: string, from: string | null, to: string) {
  try {
    await c.container.resolve(Modules.EVENT_BUS).emit({ name: "foulad.booking.status_changed", data: { booking_id: bookingId, tenant_id: c.tenantId, from, to } })
  } catch (e: any) {
    c.container.resolve("logger")?.warn?.(`[sedra] booking event emit failed: ${e?.message ?? e}`)
  }
}

/* ----------------------------------------------------------------- payments (shared payment infrastructure) */

/** Creates a payment session on the booking's collection with a provider the business has enabled. */
export async function startPayment(c: Ctx, booking: any, providerId: string, tenantProviders: string[], data?: Record<string, unknown>) {
  // A staff_recorded booking (typed contact, unverified) never takes an online payment, whoever calls (owner 2026-12-04, Guardian condition).
  if (isStaffRecorded(booking)) throw staffRecordedNoOnlinePayment()
  if (!["deposit", "full"].includes(booking.payment_mode)) throw new FouladError("conflict", "This booking does not take online payment")
  if (booking.status !== "hold") throw new FouladError("conflict", "Payment can only be started while the booking is on hold")
  // D15 (flag on): no guest payment bypass, whoever calls (routes check the requester; this is the last stop for any caller).
  if (!booking.customer_id && (await customerAuthV2ForTenantId(c.container, booking.tenant_id ?? c.tenantId))) throw new FouladError("unauthenticated", "Sign in to pay for this booking", { reason: "sign_in_required" })
  if (!tenantProviders.includes(providerId)) throw new FouladError("invalid_input", "Payment provider is not enabled for this business")
  // Customer block: no new payment session for a customer this business blocked.
  await assertCustomerNotBlocked(c.container, booking.tenant_id ?? c.tenantId, { customerId: booking.customer_id, email: booking.guest?.email, phone: booking.guest?.phone })
  // A real business never takes a sandbox deposit (the booking would be confirmed without payment).
  await assertSandboxProviderAllowed(c.container, [booking.tenant_id ?? c.tenantId], providerId)
  const pay = c.container.resolve(Modules.PAYMENT)
  const session = await pay.createPaymentSession(booking.payment_collection_id, { provider_id: providerId, currency_code: booking.currency_code, amount: Number(booking.deposit_amount), data: { ...shopperPaymentData(data), booking_id: booking.id } })
  return { payment_collection_id: booking.payment_collection_id, payment_session: { id: session.id, provider_id: session.provider_id, status: session.status, amount: fmtMoney(booking.deposit_amount, booking.currency_code), data: session.data } }
}

/**
 * Confirms a hold. For deposit/full bookings the payment session is authorized and captured server-side;
 * a browser redirect is never taken as proof of payment.
 */
export async function confirmHold(c: Ctx, bookingId: string, actor: string, o: { acceptPolicy?: boolean; skipPayment?: boolean; online?: boolean; staff?: boolean } = {}) {
  const svc = c.container.resolve(BOOKING_MODULE)
  const [b] = await svc.listBookings({ id: bookingId, tenant_id: c.tenantId }, { take: 1 })
  if (!b) throw new FouladError("not_found", "Booking not found")
  // D15 (flag on): the shopper's own confirmation (online: true, set by the store route) needs a booking that belongs to a signed-in customer, also when no money is due.
  if (o.online) {
    await assertOnlineCustomer(c, b.tenant_id, b.customer_id)
  }
  // A staff_recorded booking is never reachable by the shopper's own (online) confirmation or payment.
  if (o.online && isStaffRecorded(b)) throw staffRecordedNoOnlinePayment()
  // Merchant-side confirmation (staff: true, set by bookings.confirm): a customer linked to this business, or a staff_recorded booking confirmed by a signed-in staff member.
  if (o.staff) {
    const ok = b.customer_id ? await isLinkedCustomer(c.container, c.tenantId, b.customer_id) : isStaffRecorded(b) && String(actor).startsWith("user:")
    if (!ok) throw customerIdentificationRequired()
  }
  if (b.status !== "hold") throw new FouladError("conflict", `Booking is ${b.status}`)
  // Customer block: a hold of a customer blocked since it was made is not confirmed (the hold expires; staff refund any deposit).
  await assertCustomerNotBlocked(c.container, b.tenant_id ?? c.tenantId, { customerId: b.customer_id, email: b.guest?.email, phone: b.guest?.phone })
  if (b.hold_expires_at && new Date(b.hold_expires_at) < new Date()) {
    await transition(c, b.id, "expired", "system:hold-expiry")
    throw new FouladError("conflict", "The hold has expired; choose a time again", { reason: "hold_expired" })
  }
  const fees = b.policy_snapshot?.cancellation && b.policy_snapshot.cancellation.fee_type && b.policy_snapshot.cancellation.fee_type !== "none"
  if (fees && !o.acceptPolicy) throw new FouladError("invalid_input", "The cancellation policy must be accepted", { reason: "policy_not_accepted", policy: b.policy_snapshot.cancellation })
  let paid = MathBN.convert(0)
  let paymentStatus = b.payment_status
  // A staff_recorded booking takes no online payment: it confirms without one, and staff record any payment offline (payments.record).
  if (["deposit", "full"].includes(b.payment_mode) && !o.skipPayment && !isStaffRecorded(b)) {
    if (!b.customer_id && (await customerAuthV2ForTenantId(c.container, b.tenant_id ?? c.tenantId))) throw new FouladError("unauthenticated", "Sign in to pay for this booking", { reason: "sign_in_required" })
    // Offline and manual sessions are a promise to pay: they never prove a deposit. Refused before the lock is taken (and again inside it, on the re-read).
    const depositSession = async () => {
      const [pc] = await c.container.resolve(Modules.PAYMENT).listPaymentCollections({ id: b.payment_collection_id }, { relations: ["payment_sessions"] })
      const session = pc?.payment_sessions?.[pc.payment_sessions.length - 1]
      if (!session || session.provider_id === OFFLINE_PROVIDER_ID || session.provider_id === SYSTEM_PAYMENT_PROVIDER_ID) throw new FouladError("conflict", "Start a payment first", { reason: "payment_required" })
      return session
    }
    await depositSession()
    // Two confirmations of one hold (a double click, a retried request) take the booking's lock (the same keys as every booking money path); the second
    // re-reads the booking inside it, finds it confirmed and is refused, and the deposit is captured once (payment-capture-guard.ts joins this hold).
    return withOrderCreditLock(c.container, c.tenantId, [], async () => {
      const [again] = await svc.listBookings({ id: bookingId, tenant_id: c.tenantId }, { take: 1 })
      if (!again || again.status !== "hold") throw new FouladError("conflict", `Booking is ${again?.status ?? "missing"}`)
      const pay = c.container.resolve(Modules.PAYMENT)
      const session = await depositSession()
      const payment = await pay.authorizePaymentSession(session.id, {})
      if (!payment) throw new FouladError("conflict", "Payment was not authorized", { reason: "payment_not_authorized" })
      await capturePaymentGuarded(c.container, { paymentId: payment.id, amount: String(b.deposit_amount), capturedBy: actor, entryPoint: "booking_deposit", idempotencyKey: `booking:${b.id}:deposit`, tenantId: b.tenant_id ?? c.tenantId },
        // A deposit has always been captured through the module (no order transaction, no bus event); the guard keeps that and adds the lock, the intent row and the key.
        (amount) => pay.capturePayment({ payment_id: payment.id, amount: Number(amount), captured_by: actor } as any))
      // The transition stays inside the lock: the second confirmation must see the booking as confirmed, not as a hold with a captured deposit.
      return transition(c, b.id, b.policy_snapshot?.requires_confirmation ? "pending_confirmation" : "confirmed", actor, { policy_accepted: !!o.acceptPolicy, paid: String(MathBN.convert(b.deposit_amount)) }, {
        paid_amount: String(MathBN.convert(b.deposit_amount)), raw_paid_amount: { value: String(MathBN.convert(b.deposit_amount)), precision: 20 }, payment_status: b.payment_mode === "full" ? "paid" : "deposit_paid",
      })
    }, { extraKeys: bookingRefundKeys(bookingId) })
  }
  const to: BookingStatus = b.policy_snapshot?.requires_confirmation ? "pending_confirmation" : "confirmed"
  return transition(c, b.id, to, actor, { policy_accepted: !!o.acceptPolicy, paid: paid.toString() }, {
    paid_amount: paid.toString(), raw_paid_amount: { value: paid.toString(), precision: 20 }, payment_status: paymentStatus,
  })
}

/** What a cancellation would cost right now under the snapshot policy. Never more than what was paid. */
export function cancellationTerms(b: any, now = new Date(), byMerchant = false) {
  const policy: CancellationPolicy = b.policy_snapshot?.cancellation ?? {}
  const paid = MathBN.convert(b.paid_amount ?? 0)
  const hoursBefore = (new Date(b.starts_at).getTime() - now.getTime()) / 3_600_000
  const inFreeWindow = byMerchant || policy.free_until_hours === undefined || hoursBefore >= Number(policy.free_until_hours)
  let fee = MathBN.convert(0)
  if (!inFreeWindow) {
    if (policy.fee_type === "fixed") fee = MathBN.convert(policy.fee_value ?? 0)
    if (policy.fee_type === "percent") fee = round(MathBN.div(MathBN.mult(b.price, policy.fee_value ?? 0), 100), b.currency_code)
    if (policy.fee_type === "deposit") fee = MathBN.convert(b.deposit_amount)
  }
  const retained = MathBN.min(fee, paid)
  return { in_free_window: inFreeWindow, fee: fmtMoney(fee, b.currency_code), retained: fmtMoney(retained, b.currency_code), refund: fmtMoney(MathBN.sub(paid, retained), b.currency_code), currency_code: b.currency_code, hours_before_start: Math.round(hoursBefore * 10) / 10, policy }
}

/**
 * Cancels and refunds per policy. Only previously paid money can be retained; nothing new is charged.
 *
 * Money moves only inside the refund locks (refund-lock.ts), and everything that decides it is read again under them: the
 * booking (status and paid amount, so two concurrent cancels cannot both refund: the second finds it cancelled and is refused
 * with `booking_not_cancellable` before any money moves), the refund terms (recomputed from the fresh booking) and the
 * payment totals (exact minor-unit check). The status transition runs inside the same locks. The refund carries the
 * server-side idempotency key `booking-cancel:<booking id>`: a booking is cancelled once, so there is one refund per key.
 * If a retry finds a refund already made under that key (the first attempt died after the provider call, before the
 * transition), it re-uses that refund's amount, and Medusa replays it: nothing is sent to the provider again.
 *
 * Mixed bookings (a gateway deposit plus offline records) are real: both write the booking's `paid_amount`. Locks are
 * taken in the fixed order booking key, then payment key (`bookingRefundKeys`), the same booking key `recordRefund` and
 * `reversePayment` take for a reservation, so a cancellation and an offline refund of one booking exclude each other.
 */
export async function cancelBooking(c: Ctx, bookingId: string, actor: string, o: { reason?: string; byMerchant: boolean }) {
  const svc = c.container.resolve(BOOKING_MODULE)
  const load = async () => {
    const [b] = await svc.listBookings({ id: bookingId, tenant_id: c.tenantId }, { take: 1 })
    if (!b) throw new FouladError("not_found", "Booking not found")
    if (!TRANSITIONS[b.status as BookingStatus].includes("cancelled")) throw new FouladError("conflict", `Cannot cancel a ${b.status} booking`, { reason: "booking_not_cancellable", status: b.status })
    return b
  }
  const finish = (b: any, terms: ReturnType<typeof cancellationTerms>, refunded: any) => {
    const remaining = MathBN.sub(b.paid_amount ?? 0, refunded)
    const paymentStatus = MathBN.gt(refunded, 0) ? (MathBN.eq(remaining, 0) ? "refunded" : "partially_refunded") : b.payment_status
    return transition(c, b.id, "cancelled", actor, { reason: o.reason ?? null, terms }, {
      cancellation: { by: actor, by_merchant: o.byMerchant, reason: o.reason ?? null, at: new Date().toISOString(), ...terms, refunded: fmtMoney(refunded, b.currency_code) },
      payment_status: paymentStatus,
    })
  }
  const b0 = await load()
  const pay = c.container.resolve(Modules.PAYMENT)
  // The gateway payment is found from the booking's collection whatever the paid amount read now says (the paid amount is
  // only trustworthy under the lock), so the lock keys never depend on a stale read.
  let payment: any
  if (b0.payment_collection_id) {
    const [pc] = await pay.listPaymentCollections({ id: b0.payment_collection_id }, { relations: ["payments"] })
    payment = pc?.payments?.[0]
  }
  // Always the booking key (recordPayment, recordRefund and reversePayment write the paid amount under it), then the payment key.
  return withRefundLock(c.container, bookingRefundKeys(b0.id, payment?.id), async () => {
    const b = await load()
    const terms = cancellationTerms(b, new Date(), o.byMerchant)
    // No gateway money: nothing is refunded through Medusa (offline money is given back with a refund record).
    if (!payment || !MathBN.gt(b.paid_amount ?? 0, 0)) return finish(b, terms, MathBN.convert(0))
    const key = `booking-cancel:${b.id}`
    const fresh = await pay.retrievePayment(payment.id, { relations: ["captures", "refunds"] })
    const prior = (fresh.refunds ?? []).find((r: any) => r?.idempotency_key === key)
    const amount = prior ? Number(prior.amount) : Number(terms.refund)
    let refunded = MathBN.convert(0)
    if (amount > 0) {
      // Exact minor-unit check (same as orders.refund); a refund already made under this key is not counted twice.
      if (!refundFitsRemaining(amount, sumAmounts(fresh.captures), sumAmounts(fresh.refunds, key), b.currency_code)) {
        throw new FouladError("conflict", "The refund is more than what is left of the captured payment", { reason: "refund_exceeds_remaining" })
      }
      await pay.refundPayment({ payment_id: payment.id, amount, note: `Booking ${b.reference} cancelled`, idempotency_key: key } as any)
      refunded = MathBN.convert(amount)
    }
    return finish(b, terms, refunded)
  })
}

/**
 * The second half of a reschedule: the new (held) booking takes the old one's status, payment and policy, and the old one
 * becomes "rescheduled". The paid amount and payment status are copied, so they are read under the booking's advisory key (the
 * one every writer of a reservation's paid amount takes: recordPayment, recordRefund, reversePayment, cancelBooking) and not
 * from the caller's earlier read, which a payment or refund on another instance may have changed meanwhile.
 */
export async function moveBookingUnderLock(c: Ctx, b: any, newBookingId: string, actor: string, startsAt: Date) {
  const knex = c.container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  await withRefundLock(c.container, bookingRefundKeys(b.id), () => knex.transaction(async (trx: any) => {
    const old = (await trx.raw(`select status, paid_amount::text as paid_amount, payment_status, payment_mode, payment_collection_id from foulad_booking where id = ? for update`, [b.id])).rows[0]
    if (!["confirmed", "pending_confirmation"].includes(old.status)) throw new FouladError("conflict", "Booking changed while rescheduling")
    // Carry over payment and policy; the new booking takes the old one's status.
    await trx("foulad_booking").where({ id: newBookingId }).update({
      status: old.status, hold_expires_at: null, rescheduled_from_id: b.id,
      paid_amount: String(old.paid_amount), raw_paid_amount: raw(old.paid_amount), payment_status: old.payment_status, payment_mode: old.payment_mode,
      payment_collection_id: old.payment_collection_id, policy_snapshot: JSON.stringify(b.policy_snapshot), guest: b.guest ? JSON.stringify(b.guest) : null,
    })
    await trx("foulad_booking").where({ id: b.id }).update({ status: "rescheduled", rescheduled_to_id: newBookingId, updated_at: new Date() })
    await trx("foulad_booking_allocation").where({ booking_id: b.id, active: true }).update({ active: false, updated_at: new Date() })
    await event(trx, { tenant_id: c.tenantId, booking_id: b.id, type: "status", from_status: old.status, to_status: "rescheduled", actor, data: { to_booking_id: newBookingId, starts_at: startsAt.toISOString() } })
    await event(trx, { tenant_id: c.tenantId, booking_id: newBookingId, type: "rescheduled_from", to_status: old.status, actor, data: { from_booking_id: b.id } })
  }))
}

/** Reschedules atomically: the new time is held first; the old booking becomes "rescheduled" only if that succeeds. */
export async function rescheduleBooking(c: Ctx, bookingId: string, actor: string, o: { startsAt: Date; staffId?: string; byMerchant: boolean; channel: string }) {
  const svc = c.container.resolve(BOOKING_MODULE)
  const [b] = await svc.listBookings({ id: bookingId, tenant_id: c.tenantId }, { take: 1 })
  if (!b) throw new FouladError("not_found", "Booking not found")
  if (!["confirmed", "pending_confirmation"].includes(b.status)) throw new FouladError("conflict", `Cannot reschedule a ${b.status} booking`)
  const policy: ReschedulePolicy = b.policy_snapshot?.reschedule ?? {}
  const hoursBefore = (new Date(b.starts_at).getTime() - Date.now()) / 3_600_000
  if (!o.byMerchant && policy.allowed_until_hours !== undefined && hoursBefore < Number(policy.allowed_until_hours)) {
    throw new FouladError("conflict", `Rescheduling is allowed until ${policy.allowed_until_hours} hours before the appointment`, { reason: "reschedule_window_closed" })
  }
  if (new Date(b.starts_at).getTime() === o.startsAt.getTime() && (!o.staffId || o.staffId === b.staff_id)) throw new FouladError("conflict", "The booking is already at that time")
  // Hold the new time; the booking being moved does not block it (its time is released below).
  const held = await createHold(c, { serviceId: b.service_id, locationId: b.location_id, staffId: o.staffId, startsAt: o.startsAt, customerId: b.customer_id, guest: b.guest ? { name: b.guest.name, email: b.guest.email, phone: b.guest.phone } : null, staffRecorded: isStaffRecorded(b), channel: o.channel, createdBy: actor, excludeBookingId: b.id })
  try {
    await moveBookingUnderLock(c, b, held.booking.id, actor, o.startsAt)
  } catch (e) {
    // The new hold was made before the lock: a failure here (lock not obtained, booking changed) must not leave the slot held
    // for its 10-minute expiry, or the retry for the same slot would hit slot_unavailable.
    // Only while it is still a hold: a move whose commit acknowledgement was lost may have succeeded, and its booking must never be expired.
    const [still] = await svc.listBookings({ id: held.booking.id }, { take: 1 }).catch(() => [undefined])
    if (still?.status === "hold") await transition(c, held.booking.id, "expired", `${actor}:reschedule-failed`).catch(() => undefined)
    throw e
  }
  const [nb] = await svc.listBookings({ id: held.booking.id }, { take: 1 })
  await emitStatus(c, b.id, b.status, "rescheduled")
  return { booking: nb, previous_booking_id: b.id }
}

/** Expires holds past their deadline (scheduled job). */
export async function expireHolds(container: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const rows = (await knex.raw(`select id, tenant_id from foulad_booking where status = 'hold' and hold_expires_at < now() and deleted_at is null limit 500`)).rows
  let n = 0
  for (const r of rows) {
    try {
      await transition({ container, tenantId: r.tenant_id }, r.id, "expired", "system:hold-expiry")
      n++
    } catch {
      /* changed concurrently (e.g. confirmed): fine */
    }
  }
  return { expired: n }
}

export const isGuestTokenValid = (b: any, token?: string | null) => !!token && !!b.guest?.token_hash && crypto.timingSafeEqual(Buffer.from(sha(token)), Buffer.from(b.guest.token_hash))
