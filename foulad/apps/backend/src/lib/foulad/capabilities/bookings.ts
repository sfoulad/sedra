import { z } from "zod"
import { recordPayment } from "../offline-payments"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { maskEmail, maskPhone } from "../redact"
import { isPerson, withholdContact, withholdText } from "../ai-disclosure"
import { BOOKING_MODULE } from "../../../modules/booking"
import { TENANT_MODULE } from "../../../modules/tenant"
import { computeSlots } from "../booking/availability"
import { assertStaffConfirmable, isStaffRecorded, resolveStaffBookingIdentity } from "../booking/staff-customer"
import { ACTIVE, STATUSES, fmtMoney, cancelBooking, cancellationTerms, confirmHold, createHold, paymentPlan, rescheduleBooking, transition } from "../booking/engine"
import { bookingReport, windowFor } from "../booking/reports"
import { HHMM, isValidTimeZone, zonedToUtc } from "../booking/time"
import { AddressInput, validateAddress } from "../address/core"
import { assertWithinLimit } from "../business-modules"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TenantScope } from "../scope"
import { stableHash } from "../keys"
import { assertPriceUnchangedSinceRequest } from "../price-approval"
import { assertChangedCurrencyPrecision } from "../money-precision"

/**
 * Sedra Bookings capabilities (module "reservations"). One implementation serves the Sedra app (invoke),
 * the Agent API and MCP, with the same scopes, roles, module gate, idempotency, approvals and audit.
 */
const svcOf = (ctx: any) => ctx.container.resolve(BOOKING_MODULE)
const money = z.union([z.number().min(0).max(1_000_000), z.string().regex(/^\d{1,7}(\.\d{1,3})?$/)])
const localized = { name: z.string().min(1).max(120), name_ar: z.string().max(120).optional() }
const iso = z.iso.datetime({ offset: true })
const id = (p: string) => z.string().regex(new RegExp(`^${p}_[0-9A-Z]{26}$`))

async function owned(ctx: any, kind: "BookingLocation" | "BookingService" | "BookingStaff" | "BookingResource" | "Booking", ids: string[]) {
  if (!ids.length) return []
  const rows = await svcOf(ctx)[`list${kind}s`]({ id: ids, tenant_id: ctx.tenantId }, { take: ids.length })
  if (rows.length !== new Set(ids).size) throw new FouladError("not_found", `${kind.replace("Booking", "") || "Booking"} not found`)
  return rows
}

export function publicBooking(b: any, opts: { includeContact?: boolean } = {}) {
  return {
    id: b.id, reference: b.reference, status: b.status, service_id: b.service_id, location_id: b.location_id, staff_id: b.staff_id, resource_ids: b.resource_ids ?? [],
    starts_at: b.starts_at, ends_at: b.ends_at, hold_expires_at: b.hold_expires_at,
    price: fmtMoney(b.price, b.currency_code), currency_code: b.currency_code, deposit_amount: fmtMoney(b.deposit_amount, b.currency_code), paid_amount: fmtMoney(b.paid_amount, b.currency_code),
    payment_mode: b.payment_mode, payment_status: b.payment_status, payment_collection_id: b.payment_collection_id, channel: b.channel,
    customer: b.customer_id ? { customer_id: b.customer_id } : b.guest ? {
      name: b.guest.name, email: opts.includeContact ? b.guest.email ?? null : maskEmail(b.guest.email), phone: opts.includeContact ? b.guest.phone ?? null : maskPhone(b.guest.phone),
    } : null,
    identity: b.customer_id ? "customer" : isStaffRecorded(b) ? "staff_recorded" : b.guest ? "legacy_guest" : null,
    customer_note: b.customer_note, policy: b.policy_snapshot, cancellation: b.cancellation, rescheduled_from_id: b.rescheduled_from_id, rescheduled_to_id: b.rescheduled_to_id,
    created_at: b.created_at,
  }
}
/**
 * What a booking caller sees. People in the Sedra app: publicBooking unchanged. AI assistants and API clients:
 * minimum-necessary disclosure (lib/foulad/ai-disclosure.ts): guest name, email and phone are null with has_* flags,
 * customer_note, internal_notes and cancellation reasons are withheld (has_* flags); the business reads them in the app.
 */
export function bookingFor(actor: any, b: any, extra: Record<string, any> = {}) {
  const v: any = { ...publicBooking(b), ...extra }
  if (isPerson(actor)) return v
  if (v.customer && !v.customer.customer_id) {
    const g = b.guest ?? {}
    v.customer = { name: null, email: null, phone: null, has_name: !!g.name, has_email: !!g.email, has_phone: !!g.phone }
  }
  const out: any = withholdText(v, ["customer_note", "internal_notes"])
  if (out.cancellation && typeof out.cancellation === "object") out.cancellation = withholdText(out.cancellation, ["reason", "note"])
  return withholdContact(out)
}

/** Booking history for assistants: event notes, reasons and messages withheld (has_* flags). */
export function historyFor(actor: any, events: any[]) {
  if (isPerson(actor)) return events
  return withholdContact(events.map((e: any) => ({ ...e, data: e.data && typeof e.data === "object" ? withholdText(e.data, ["note", "reason", "message"]) : e.data })))
}

const serviceOut = (s: any) => ({ ...s, price: fmtMoney(s.price, s.currency_code), raw_price: undefined })

/* ------------------------------------------------------------------ setup: locations, services, staff, resources, schedules */

defineCapability({
  name: "bookings.locations.list", returnsUntrustedContent: true, title: "List booking locations", description: "Locations (branches) where services are delivered, with time zones.",
  action: "read", scope: "bookings:read", minRole: "viewer", tenantScoped: true, input: z.object({}).strict(),
  handler: async (ctx) => svcOf(ctx).listBookingLocations({ tenant_id: ctx.tenantId }, { take: 200, order: { name: "ASC" } }),
})

defineCapability({
  name: "bookings.locations.upsert", title: "Create or update a booking location", description: "Creates or updates a location (name, address, IANA time zone, default Asia/Bahrain). Opening hours are set with bookings.schedule.set.",
  action: "write", scope: "bookings:write", minRole: "manager", tenantScoped: true,
  input: z.object({ id: id("bloc").optional(), ...localized, timezone: z.string().default("Asia/Bahrain"), phone: z.string().max(40).optional(), address: z.record(z.string(), z.string().max(200)).optional(), structured_address: AddressInput.optional().describe("Sedra structured address (validated like every Sedra address; Bahrain: building, road, block and a map point)"), status: z.enum(["active", "inactive"]).optional() }).strict(),
  handler: async (ctx, i) => {
    if (!isValidTimeZone(i.timezone)) throw new FouladError("invalid_input", "Unknown time zone")
    if (i.structured_address) {
      const v = await validateAddress(ctx.container, i.structured_address, "location")
      if (!v.ok) throw new FouladError("invalid_input", "Complete the location address", { reason: "location_address_incomplete", errors: v.errors })
      const { structured_address, ...rest } = i
      i = { ...rest, address: { ...(i.address ?? {}), address_text: v.address.address_text, block: v.address.block ?? "", road: v.address.road ?? "", building: v.address.building ?? "", area: v.address.area ?? "", sedra_address: v.address as any } } as any
    }
    if (i.id) { await owned(ctx, "BookingLocation", [i.id]); return svcOf(ctx).updateBookingLocations(i) }
    // Plan limit (limits.locations): business locations (stock locations except vending machines) plus booking locations.
    const stock = await TenantScope.stockLocationIds(ctx.container, ctx.tenantId!)
    const { data: locs } = stock.length ? await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "stock_location", fields: ["id", "metadata"], filters: { id: stock } }) : { data: [] }
    const [, bookingLocs] = await svcOf(ctx).listAndCountBookingLocations({ tenant_id: ctx.tenantId }, { take: 1 })
    await assertWithinLimit(ctx.container, ctx.tenantId!, "locations", (locs as any[]).filter((l) => l.metadata?.kind !== "vending_machine").length + bookingLocs)
    return svcOf(ctx).createBookingLocations({ ...i, tenant_id: ctx.tenantId })
  },
})

const Deposit = z.object({ type: z.enum(["none", "fixed", "percent", "full"]), value: z.number().min(0).max(100000).optional() }).strict()
  .refine((d) => d.type !== "percent" || ((d.value ?? 0) > 0 && (d.value ?? 0) <= 100), "percent deposit must be 1-100")
const Cancellation = z.object({ free_until_hours: z.number().int().min(0).max(720).optional(), fee_type: z.enum(["none", "fixed", "percent", "deposit"]).default("none"), fee_value: z.number().min(0).max(100000).optional() }).strict()

defineCapability({
  name: "bookings.services.list", title: "List services", description: "Bookable services with price, duration, buffers, policies and where they are offered.",
  action: "read", scope: "bookings:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ status: z.enum(["active", "inactive"]).optional(), location_id: id("bloc").optional() }).strict(),
  handler: async (ctx, i) => {
    const rows = await svcOf(ctx).listBookingServices({ tenant_id: ctx.tenantId, ...(i.status ? { status: i.status } : {}) }, { take: 500, order: { name: "ASC" } })
    return rows.filter((s: any) => !i.location_id || (s.location_ids ?? []).includes(i.location_id)).map(serviceOut)
  },
})

/** The money terms customers pay for a service (compared for approval and re-checked when it runs). */
/**
 * Price, fixed deposit and fixed cancellation fee of a service being written, against the service currency
 * (`i.currency_code`, else the stored one on update, else bhd on create). Percent values are not money. On update a
 * value equal to the stored one is not being changed, so a legacy over-precise value never blocks an unrelated edit;
 * when the currency itself changes, every amount is re-validated.
 */
export function assertServiceMoney(i: any, stored?: any) {
  const currency = i.currency_code ?? stored?.currency_code ?? "bhd"
  const same = stored && currency === (stored.currency_code ?? "bhd")
    assertChangedCurrencyPrecision(Number(i.price), same ? Number(stored.price) : null, currency, "price")
  if (i.deposit?.type === "fixed") assertChangedCurrencyPrecision(i.deposit.value, same && stored.deposit?.type === "fixed" ? stored.deposit.value : null, currency, "deposit.value")
  if (i.cancellation_policy?.fee_type === "fixed") assertChangedCurrencyPrecision(i.cancellation_policy.fee_value, same && stored.cancellation_policy?.fee_type === "fixed" ? stored.cancellation_policy.fee_value : null, currency, "cancellation_policy.fee_value")
}
const moneyTerms = (x: any) => ({ price: Number(x.price), currency_code: x.currency_code ?? "bhd", tax_inclusive: x.tax_inclusive ?? true, deposit: x.deposit ?? null, cancellation_policy: x.cancellation_policy ?? null })
/** Customers can book it: active and offered online or on the marketplace (model defaults: active, online). */
const serviceVisible = (x: any) => (x.status ?? "active") === "active" && ((x.online_bookable ?? true) === true || x.marketplace_visible === true)
const definedOnly = (o: any) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
async function storedService(ctx: any, id: string) {
  const [cur] = await svcOf(ctx).listBookingServices({ id, tenant_id: ctx.tenantId }, { take: 1 })
  return cur ?? null
}

defineCapability({
  name: "bookings.services.upsert", title: "Create or update a service",
  description: "Creates or updates a bookable service: bilingual name/description, category, images, price (exact decimal), duration, preparation/cleanup/buffer minutes, slot interval, notice and advance limits, locations, eligible staff, required resources, deposit, cancellation and rescheduling policies, online and marketplace visibility. By an AI assistant or integration, changing an existing service's price, currency, tax-inclusive setting, deposit or cancellation fee, creating a service customers can book at once, making a hidden service bookable, or hiding a paid service only creates an approval request for a manager or owner; hidden services can be prepared freely. Supports dry_run.",
  action: "write", scope: "bookings:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({
    id: id("bsvc").optional(), ...localized, description: z.string().max(4000).optional(), description_ar: z.string().max(4000).optional(),
    category: z.string().max(80).optional(), images: z.array(z.string().url()).max(10).optional(),
    price: money, currency_code: z.enum(["bhd", "usd", "sar", "aed", "kwd", "qar", "omr"]).optional().describe("Defaults to bhd when creating; an update keeps the stored currency unless this is sent"), tax_inclusive: z.boolean().optional(),
    duration_min: z.number().int().min(5).max(24 * 60), prep_min: z.number().int().min(0).max(240).optional(), cleanup_min: z.number().int().min(0).max(240).optional(), buffer_min: z.number().int().min(0).max(240).optional(),
    slot_interval_min: z.number().int().min(5).max(240).optional(), min_notice_min: z.number().int().min(0).max(43200).optional(), max_advance_days: z.number().int().min(1).max(365).optional(),
    location_ids: z.array(id("bloc")).min(1).max(50), staff_ids: z.array(id("bstf")).max(200).nullable().optional(),
    resource_requirements: z.array(z.object({ type: z.string().min(1).max(40), quantity: z.number().int().min(1).max(20) }).strict()).max(5).optional(),
    deposit: Deposit.optional(), cancellation_policy: Cancellation.optional(), reschedule_policy: z.object({ allowed_until_hours: z.number().int().min(0).max(720).optional() }).strict().optional(),
    online_bookable: z.boolean().optional(), marketplace_visible: z.boolean().optional(), requires_confirmation: z.boolean().optional(), status: z.enum(["active", "inactive"]).optional(),
  }).strict(),
  // MCP-S-02 (and its review): for API clients, approval is needed to change an existing service's money terms
  // (price, currency, tax-inclusive, deposit, cancellation fee), to create a service customers can book at once
  // (active and online or marketplace visible), to make a hidden service visible, and to hide a paid one
  // (create-then-swap). Hidden services stay free to prepare.
  // An existing service as it was when the person was asked.
  approvalBinding: async (ctx, i) => {
    if (!i.id) return undefined
    const cur: any = await storedService(ctx, i.id)
    if (!cur) return undefined
    // Money terms carry their own check (price_changed, price_check in the preview).
    const { created_at: _c, updated_at: _u, deleted_at: _d, price: _p, raw_price: _r, currency_code: _cc, tax_inclusive: _t, deposit: _dp, cancellation_policy: _cp, ...content } = cur
    return content
  },
  apiClientApproval: { reason: "money terms of an existing service, a visible new service, or changing a service's visibility", when: async (ctx, i) => {
    if (!i.id) return serviceVisible(i)
    const cur = await storedService(ctx, i.id)
    if (!cur) return false // the handler answers not_found
    if (stableHash(moneyTerms(cur)) !== stableHash(moneyTerms({ ...cur, ...definedOnly(i) }))) return true
    const before = serviceVisible(cur)
    const after = serviceVisible({ ...cur, ...definedOnly(i) })
    if (!before && after) return true
    return before && !after && Number(cur.price) > 0
  } },
  preview: async (ctx, i) => {
    const cur = i.id ? await storedService(ctx, i.id) : null
    assertServiceMoney(i, cur)
    return {
      would: i.id ? "update" : "create", payment_plan: paymentPlan({ price: i.price, deposit: i.deposit, currency_code: i.currency_code ?? cur?.currency_code ?? "bhd" }),
      ...(cur ? { money: { old: moneyTerms(cur), new: moneyTerms({ ...cur, ...definedOnly(i) }) }, visible: { old: serviceVisible(cur), new: serviceVisible({ ...cur, ...definedOnly(i) }) }, price_check: moneyTerms(cur) } : { visible: { new: serviceVisible(i) } }),
    }
  },
  handler: async (ctx, i) => {
    await owned(ctx, "BookingLocation", i.location_ids)
    if (i.staff_ids?.length) await owned(ctx, "BookingStaff", i.staff_ids)
    // No currency in an update means "keep the stored one": the key is left out so it is never overwritten.
    const data: any = { ...definedOnly(i), price: String(i.price) }
    if (i.id) {
      await owned(ctx, "BookingService", [i.id])
      const cur = await storedService(ctx, i.id)
      assertServiceMoney(i, cur)
      if (cur) await assertPriceUnchangedSinceRequest(ctx, "bookings.services.upsert", moneyTerms(cur))
      return serviceOut(await svcOf(ctx).updateBookingServices(data))
    }
    assertServiceMoney(i, null)
    return serviceOut(await svcOf(ctx).createBookingServices({ ...data, currency_code: i.currency_code ?? "bhd", tenant_id: ctx.tenantId }))
  },
})

defineCapability({
  name: "bookings.staff.list", returnsUntrustedContent: true, title: "List staff", description: "Service providers with locations, specialties and status.",
  action: "read", scope: "bookings:read", minRole: "viewer", tenantScoped: true, input: z.object({ location_id: id("bloc").optional() }).strict(),
  handler: async (ctx, i) => (await svcOf(ctx).listBookingStaffs({ tenant_id: ctx.tenantId }, { take: 500, order: { display_name: "ASC" } })).filter((s: any) => !i.location_id || (s.location_ids ?? []).includes(i.location_id)),
})

defineCapability({
  name: "bookings.staff.upsert", title: "Create or update a staff profile",
  description: "Creates or updates a service provider. user_id links an existing Sedra user who is a member of this business (no separate login is created). Supports dry_run.",
  action: "write", scope: "bookings:write", minRole: "manager", tenantScoped: true,
  input: z.object({ id: id("bstf").optional(), user_id: z.string().max(60).nullable().optional(), display_name: z.string().min(1).max(80), title: z.string().max(80).optional(), bio: z.string().max(2000).optional(), specialties: z.array(z.string().max(60)).max(20).optional(), location_ids: z.array(id("bloc")).min(1).max(50), bookable: z.boolean().optional(), status: z.enum(["active", "inactive"]).optional() }).strict(),
  handler: async (ctx, i) => {
    await owned(ctx, "BookingLocation", i.location_ids)
    if (i.user_id) {
      const [m] = await ctx.container.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: ctx.tenantId, actor_type: "user", actor_id: i.user_id }, { take: 1 })
      if (!m) throw new FouladError("invalid_input", "user_id must be a member of this business")
    }
    if (i.id) { await owned(ctx, "BookingStaff", [i.id]); return svcOf(ctx).updateBookingStaffs(i) }
    return svcOf(ctx).createBookingStaffs({ ...i, tenant_id: ctx.tenantId })
  },
})

defineCapability({
  name: "bookings.resources.list", returnsUntrustedContent: true, title: "List resources", description: "Rooms, chairs, stations and equipment with capacity and status.",
  action: "read", scope: "bookings:read", minRole: "viewer", tenantScoped: true, input: z.object({ location_id: id("bloc").optional() }).strict(),
  handler: async (ctx, i) => svcOf(ctx).listBookingResources({ tenant_id: ctx.tenantId, ...(i.location_id ? { location_id: i.location_id } : {}) }, { take: 500 }),
})

defineCapability({
  name: "bookings.resources.upsert", title: "Create or update a resource", description: "A room, chair, treatment station or equipment at a location. capacity > 1 allows that many simultaneous bookings; status maintenance makes it unavailable.",
  action: "write", scope: "bookings:write", minRole: "manager", tenantScoped: true,
  input: z.object({ id: id("bres").optional(), location_id: id("bloc"), name: z.string().min(1).max(80), type: z.string().regex(/^[a-z0-9_-]{2,40}$/), capacity: z.number().int().min(1).max(100).default(1), status: z.enum(["active", "maintenance", "inactive"]).optional() }).strict(),
  handler: async (ctx, i) => {
    await owned(ctx, "BookingLocation", [i.location_id])
    if (i.id) { await owned(ctx, "BookingResource", [i.id]); return svcOf(ctx).updateBookingResources(i) }
    return svcOf(ctx).createBookingResources({ ...i, tenant_id: ctx.tenantId })
  },
})

const Hours = z.object({ weekday: z.number().int().min(0).max(6), start_time: z.string().regex(HHMM), end_time: z.string().regex(HHMM) }).strict().refine((h) => h.start_time < h.end_time, "start_time must be before end_time")

defineCapability({
  name: "bookings.schedule.get", returnsUntrustedContent: true, title: "Get weekly hours and exceptions", description: "Weekly hours (local time; several rows per day = breaks) and upcoming exceptions for a location, staff member or resource.",
  action: "read", scope: "bookings:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ owner_type: z.enum(["location", "staff", "resource"]), owner_id: z.string() }).strict(),
  handler: async (ctx, i) => ({
    hours: await svcOf(ctx).listBookingRules({ tenant_id: ctx.tenantId, owner_type: i.owner_type, owner_id: i.owner_id }, { take: 200, order: { weekday: "ASC", start_time: "ASC" } }),
    exceptions: await svcOf(ctx).listBookingExceptions({ tenant_id: ctx.tenantId, owner_id: i.owner_id, ends_at: { $gt: new Date() } }, { take: 200, order: { starts_at: "ASC" } }),
  }),
})

defineCapability({
  name: "bookings.schedule.set", title: "Replace weekly hours", description: "Replaces the weekly hours of a location (opening hours), staff member (working hours, optionally per location) or resource. Use two ranges on one day for a break. Existing bookings are not changed. Supports dry_run.",
  action: "write", scope: "bookings:write", minRole: "manager", tenantScoped: true,
  input: z.object({ owner_type: z.enum(["location", "staff", "resource"]), owner_id: z.string(), location_id: id("bloc").optional(), hours: z.array(Hours).max(70) }).strict(),
  handler: async (ctx, i) => {
    await owned(ctx, i.owner_type === "location" ? "BookingLocation" : i.owner_type === "staff" ? "BookingStaff" : "BookingResource", [i.owner_id])
    const svc = svcOf(ctx)
    const old = await svc.listBookingRules({ tenant_id: ctx.tenantId, owner_id: i.owner_id, ...(i.location_id ? { location_id: i.location_id } : {}) }, { take: 500 })
    if (old.length) await svc.deleteBookingRules(old.map((r: any) => r.id))
    const rows = i.hours.length ? await svc.createBookingRules(i.hours.map((h) => ({ ...h, tenant_id: ctx.tenantId, owner_type: i.owner_type, owner_id: i.owner_id, location_id: i.location_id ?? null }))) : []
    return { replaced: old.length, hours: rows }
  },
})

defineCapability({
  name: "bookings.exceptions.add", title: "Add time off, holiday, maintenance or extra hours",
  description: "Adds an absolute exception (ISO times with offset): time_off/holiday/maintenance remove availability, extra_availability adds it. Existing bookings inside the period are reported, not cancelled. Supports dry_run.",
  action: "write", scope: "bookings:write", minRole: "manager", tenantScoped: true,
  inputAliases: { exception_reason: "reason" },
  input: z.object({ owner_type: z.enum(["location", "staff", "resource"]), owner_id: z.string(), kind: z.enum(["time_off", "holiday", "maintenance", "extra_availability"]), starts_at: iso, ends_at: iso, reason: z.string().max(200).optional() }).strict()
    .refine((e) => new Date(e.starts_at) < new Date(e.ends_at), "starts_at must be before ends_at"),
  handler: async (ctx, i) => {
    await owned(ctx, i.owner_type === "location" ? "BookingLocation" : i.owner_type === "staff" ? "BookingStaff" : "BookingResource", [i.owner_id])
    const e = await svcOf(ctx).createBookingExceptions({ ...i, starts_at: new Date(i.starts_at), ends_at: new Date(i.ends_at), tenant_id: ctx.tenantId })
    const affected = i.kind === "extra_availability" ? [] : await svcOf(ctx).listBookings({
      tenant_id: ctx.tenantId, status: ACTIVE, starts_at: { $lt: new Date(i.ends_at) }, ends_at: { $gt: new Date(i.starts_at) },
      ...(i.owner_type === "staff" ? { staff_id: i.owner_id } : i.owner_type === "location" ? { location_id: i.owner_id } : {}),
    }, { take: 200 })
    return { exception: e, affected_bookings: affected.map((b: any) => ({ id: b.id, reference: b.reference, starts_at: b.starts_at, status: b.status })) }
  },
})

defineCapability({
  name: "bookings.exceptions.remove", title: "Remove an exception", description: "Removes a time off, holiday, maintenance or extra-availability entry.",
  action: "write", scope: "bookings:write", minRole: "manager", tenantScoped: true, input: z.object({ id: id("bexc") }).strict(),
  handler: async (ctx, i) => {
    const [e] = await svcOf(ctx).listBookingExceptions({ id: i.id, tenant_id: ctx.tenantId }, { take: 1 })
    if (!e) throw new FouladError("not_found", "Exception not found")
    await svcOf(ctx).deleteBookingExceptions([i.id])
    return { removed: i.id }
  },
})

/* ------------------------------------------------------------------ availability and bookings */

defineCapability({
  name: "bookings.availability.search", returnsUntrustedContent: true, title: "Search available appointments",
  description: "Real available start times for a service at a location (optionally one staff member), computed from opening hours, staff schedules, time off, existing bookings and resource capacity. Never invents availability.",
  action: "read", scope: "bookings:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ service_id: id("bsvc"), location_id: id("bloc"), staff_id: id("bstf").optional(), from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), days: z.number().int().min(1).max(31).default(7) }).strict(),
  handler: async (ctx, i) => {
    const r = await computeSlots({ container: ctx.container, tenantId: ctx.tenantId! }, { serviceId: i.service_id, locationId: i.location_id, staffId: i.staff_id, fromDate: i.from_date, days: i.days })
    return { timezone: r.timezone, service_id: i.service_id, location_id: i.location_id, slots: r.slots }
  },
})

const BookingFilter = z.object({
  from: iso.optional(), to: iso.optional(), status: z.array(z.enum(STATUSES)).max(10).optional(), staff_id: id("bstf").optional(), location_id: id("bloc").optional(),
  customer_id: z.string().max(60).optional(), limit: z.number().int().min(1).max(200).default(50), offset: z.number().int().min(0).default(0),
}).strict()

defineCapability({
  name: "bookings.list", title: "List bookings", description: "Bookings in a period (default next 7 days), filterable by status, staff, location or customer (appointment history). Contact details are masked; for AI assistants the guest's name, email, phone and notes are withheld (has_* flags).",
  action: "read", scope: "bookings:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true, input: BookingFilter,
  handler: async (ctx, i) => {
    const filters: any = { tenant_id: ctx.tenantId }
    if (!i.customer_id) filters.starts_at = { $gte: i.from ? new Date(i.from) : new Date(), $lt: i.to ? new Date(i.to) : new Date(Date.now() + 7 * 864e5) }
    for (const k of ["staff_id", "location_id", "customer_id"] as const) if (i[k]) filters[k] = i[k]
    if (i.status) filters.status = i.status
    const [rows, count] = await svcOf(ctx).listAndCountBookings(filters, { take: i.limit, skip: i.offset, order: { starts_at: i.customer_id ? "DESC" : "ASC" } })
    return { bookings: rows.map((b: any) => bookingFor(ctx.actor, b)), count }
  },
})

defineCapability({
  name: "bookings.get", title: "Get a booking", description: "One booking with its full history (status changes, reassignments, notes, payments) and current cancellation terms.",
  action: "read", scope: "bookings:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true, input: z.object({ id: id("bkg") }).strict(),
  handler: async (ctx, i) => {
    const [b] = await owned(ctx, "Booking", [i.id])
    const history = await svcOf(ctx).listBookingEvents({ booking_id: b.id }, { take: 500, order: { created_at: "ASC" } })
    return { booking: bookingFor(ctx.actor, b, { internal_notes: b.internal_notes ?? [] }), cancellation_terms: ACTIVE.includes(b.status) ? cancellationTerms(b, new Date(), true) : null, history: historyFor(ctx.actor, history) }
  },
})

/** The customer's contact as signed-in staff enter it: resolved like orders.create (a verified contact of a customer this business already has, else staff_recorded). */
const BookingContact = z.object({ name: z.string().max(120).optional(), email: z.email().optional(), phone: z.string().max(40).optional() }).strict()
/** Deprecated alias of contact: the shipped Sedra app sends it. */
const GuestAlias = z.object({ name: z.string().min(1).max(120), email: z.string().email().optional(), phone: z.string().max(40).optional() }).strict()

defineCapability({
  name: "bookings.hold", title: "Create a booking hold",
  description: "Temporarily reserves a real available slot (default 10 minutes) for a customer. Prevents double booking. Confirm it with bookings.confirm. Requires idempotency_key. "
    + "Staff-assisted bookings are not a way round the prohibition of online guest checkout (owner decision 2026-12-04, interim rules until the next Apple build adds a customer picker and a controlled walk-in process). "
    + "API credentials, AI connections and devices send customer_id only, and that customer must already be linked to the business (409 customer_identification_required otherwise); contact and guest are refused with 403 staff_only. "
    + "Signed-in staff in the Sedra app (operator or higher) send customer_id, or contact (guest is its deprecated alias; the shipped app sends it) with a phone and/or an email (staff_identification_required otherwise), resolved exactly like orders.create: the booking is linked only when the contact is a verified contact of a customer this business already has; in every other case (no match, unverified, a customer of another business) it is recorded with identity staff_recorded and the typed contact, with an identical response. No customer and no business-customer link is created. "
    + "A staff_recorded booking can never take an online payment (staff_recorded_no_online_payment), is invisible to shopper routes and is never attached to a customer account; record payment offline with payments.record.",
  action: "write", scope: "bookings:write", minRole: "operator", tenantScoped: true,
  input: z.object({ service_id: id("bsvc"), location_id: id("bloc"), staff_id: id("bstf").optional(), starts_at: iso, customer_id: z.string().max(60).optional(),
    contact: BookingContact.optional(),
    /** @deprecated alias of contact, signed-in staff only (staff_only otherwise). */
    guest: GuestAlias.optional(),
    note: z.string().max(1000).optional(), hold_minutes: z.number().int().min(2).max(30).optional() }).strict()
    .refine((b) => !(b.contact && b.guest), "send contact or guest, not both"),
  preview: async (ctx, i) => {
    await resolveStaffBookingIdentity(ctx.container, ctx.tenantId!, ctx.actor, i)
    const r = await computeSlots({ container: ctx.container, tenantId: ctx.tenantId! }, { serviceId: i.service_id, locationId: i.location_id, staffId: i.staff_id, onlyStart: new Date(i.starts_at) })
    return { available: r.slots.length > 0, slot: r.slots[0] ?? null }
  },
  handler: async (ctx, i) => {
    const who = await resolveStaffBookingIdentity(ctx.container, ctx.tenantId!, ctx.actor, i)
    const r = await createHold({ container: ctx.container, tenantId: ctx.tenantId! }, { serviceId: i.service_id, locationId: i.location_id, staffId: i.staff_id, startsAt: new Date(i.starts_at), customerId: who.customer_id, guest: who.contact, staffRecorded: who.identity === "staff_recorded", channel: ctx.channel, createdBy: `${ctx.actor.type}:${ctx.actor.id}`, customerNote: i.note, holdMinutes: i.hold_minutes })
    return { booking: bookingFor(ctx.actor, r.booking) }
  },
})

const actorOf = (ctx: any) => `${ctx.actor.type}:${ctx.actor.id}`
const simple = (name: string, title: string, to: any, description: string, minRole: "operator" | "manager" = "operator") =>
  defineCapability({
    name, title, description, action: "write", scope: "bookings:write", minRole, tenantScoped: true, input: z.object({ id: id("bkg"), note: z.string().max(500).optional() }).strict(),
    handler: async (ctx, i) => {
      await owned(ctx, "Booking", [i.id])
      return { booking: bookingFor(ctx.actor, (await transition({ container: ctx.container, tenantId: ctx.tenantId! }, i.id, to, actorOf(ctx), { note: i.note ?? null })).booking) }
    },
  })

defineCapability({
  name: "bookings.confirm", title: "Confirm a booking hold",
  description: "Confirms a hold. Free and pay-at-location bookings confirm directly; deposit/prepaid bookings confirm only after the payment provider authorizes the payment server-side. accept_policy records the customer's acceptance of the cancellation policy when it has fees. "
    + "Interim rules (owner decision 2026-12-04): the booking must belong to a customer already linked to this business, or be a staff_recorded booking confirmed by a signed-in staff member; API credentials and AI connections confirm only bookings of a linked customer. Anything else is refused with 409 customer_identification_required, and nothing is ever attached to a customer here. "
    + "A staff_recorded booking is confirmed without an online payment (record any payment offline with payments.record).",
  action: "write", scope: "bookings:write", minRole: "operator", tenantScoped: true, input: z.object({ id: id("bkg"), accept_policy: z.boolean().optional() }).strict(),
  handler: async (ctx, i) => {
    const [b] = await owned(ctx, "Booking", [i.id])
    await assertStaffConfirmable(ctx.container, ctx.tenantId!, ctx.actor, b)
    return { booking: bookingFor(ctx.actor, (await confirmHold({ container: ctx.container, tenantId: ctx.tenantId! }, i.id, actorOf(ctx), { acceptPolicy: i.accept_policy, staff: true })).booking) }
  },
})
simple("bookings.approve", "Approve a pending booking", "confirmed", "Approves a booking waiting for merchant confirmation (services that require confirmation).", "manager")
simple("bookings.check_in", "Check a customer in", "checked_in", "Marks the customer as arrived.")
simple("bookings.start", "Start the appointment", "in_progress", "Marks the service as started.")
simple("bookings.complete", "Complete the appointment", "completed", "Marks the service as delivered.")
simple("bookings.no_show", "Mark as no-show", "no_show", "Marks a confirmed or checked-in booking as a no-show. Only money already paid under the accepted policy can be retained; nothing new is charged.")

defineCapability({
  name: "bookings.reschedule", title: "Reschedule a booking",
  description: "Moves a confirmed booking to another real available time (optionally another staff member) atomically: the new time is secured before the old one is released; payment and policy carry over. Customers are bound by the rescheduling window; merchants are not.",
  action: "write", scope: "bookings:write", minRole: "operator", tenantScoped: true,
  input: z.object({ id: id("bkg"), starts_at: iso, staff_id: id("bstf").optional() }).strict(),
  handler: async (ctx, i) => {
    await owned(ctx, "Booking", [i.id])
    const r = await rescheduleBooking({ container: ctx.container, tenantId: ctx.tenantId! }, i.id, actorOf(ctx), { startsAt: new Date(i.starts_at), staffId: i.staff_id, byMerchant: true, channel: ctx.channel })
    return { booking: bookingFor(ctx.actor, r.booking), previous_booking_id: r.previous_booking_id }
  },
})

defineCapability({
  name: "bookings.assign", title: "Reassign staff", description: "Moves the same time slot to another staff member who is free (same start time). Use bookings.reschedule to change the time.",
  action: "write", scope: "bookings:write", minRole: "operator", tenantScoped: true, input: z.object({ id: id("bkg"), staff_id: id("bstf") }).strict(),
  handler: async (ctx, i) => {
    const [b] = await owned(ctx, "Booking", [i.id])
    if (b.staff_id === i.staff_id) throw new FouladError("conflict", "Already assigned to this staff member")
    const r = await rescheduleBooking({ container: ctx.container, tenantId: ctx.tenantId! }, i.id, actorOf(ctx), { startsAt: new Date(b.starts_at), staffId: i.staff_id, byMerchant: true, channel: ctx.channel })
    return { booking: bookingFor(ctx.actor, r.booking), previous_booking_id: r.previous_booking_id }
  },
})

defineCapability({
  name: "bookings.note", title: "Add an internal note", description: "Adds an internal note to a booking (never shown to the customer).",
  action: "write", scope: "bookings:write", minRole: "operator", tenantScoped: true, input: z.object({ id: id("bkg"), note: z.string().min(1).max(2000) }).strict(),
  handler: async (ctx, i) => {
    const [b] = await owned(ctx, "Booking", [i.id])
    const notes = [...(b.internal_notes ?? []), { at: new Date().toISOString(), by: actorOf(ctx), note: i.note }]
    await svcOf(ctx).updateBookings({ id: b.id, internal_notes: notes })
    await svcOf(ctx).createBookingEvents({ tenant_id: ctx.tenantId, booking_id: b.id, type: "note", actor: actorOf(ctx), data: { length: i.note.length } })
    return { booking_id: b.id, notes: notes.length }
  },
})

defineCapability({
  name: "bookings.cancel", title: "Cancel a booking (staff)",
  description: "Cancels a booking on behalf of the business: full refund of anything paid online, time released. People only (the Sedra app); AI assistants use bookings.cancel_request, which needs approval.",
  action: "write", scope: "bookings:write", minRole: "operator", tenantScoped: true, humanOnly: true,
  input: z.object({ id: id("bkg"), reason: z.string().max(500).optional() }).strict(),
  handler: async (ctx, i) => {
    await owned(ctx, "Booking", [i.id])
    return { booking: bookingFor(ctx.actor, (await cancelBooking({ container: ctx.container, tenantId: ctx.tenantId! }, i.id, actorOf(ctx), { reason: i.reason, byMerchant: true })).booking) }
  },
})

defineCapability({
  name: "bookings.cancel_request", title: "Request a booking cancellation",
  description: "Asks a person to approve cancelling a booking (with a full refund of online payments). Nothing changes until a manager approves it in the Sedra app.",
  action: "sensitive", scope: "bookings:write", minRole: "manager", tenantScoped: true,
  inputAliases: { cancellation_reason: "reason" },
  input: z.object({ id: id("bkg"), reason: z.string().min(3).max(500) }).strict(),
  preview: async (ctx, i) => {
    const [b] = await owned(ctx, "Booking", [i.id])
    return { booking: { reference: b.reference, starts_at: b.starts_at, status: b.status }, terms: cancellationTerms(b, new Date(), true), reason: i.reason }
  },
  handler: async (ctx, i) => {
    await owned(ctx, "Booking", [i.id])
    return { booking: bookingFor(ctx.actor, (await cancelBooking({ container: ctx.container, tenantId: ctx.tenantId! }, i.id, actorOf(ctx), { reason: i.reason, byMerchant: true })).booking) }
  },
})

defineCapability({
  name: "bookings.payment.record", title: "Record an in-person payment",
  description: "Records money received at the location (cash or card terminal) against a booking. People only; does not move money. Kept for compatibility: payments.record is the general version (any offline method, reference, date, note, receipt).",
  action: "write", scope: "bookings:write", minRole: "operator", tenantScoped: true, humanOnly: true,
  input: z.object({ id: id("bkg"), amount: money, method: z.enum(["cash", "card_terminal", "other"]) }).strict(),
  handler: async (ctx, i) => {
    const [b] = await owned(ctx, "Booking", [i.id])
    if (["cancelled", "expired", "rescheduled"].includes(b.status)) throw new FouladError("conflict", `Booking is ${b.status}`)
    const amount = Number(i.amount)
    if (Number(b.paid_amount) + amount - Number(b.price) > 0.0005) throw new FouladError("invalid_input", "Total paid cannot exceed the price")
    // Same ledger as payments.record (method "cash" is cash at the location).
    const r = await recordPayment(ctx, { target: { type: "booking", id: b.id }, amount, method: (i.method === "cash" ? "cash_in_store" : i.method === "other" ? "other" : "card_terminal") as any, allow_duplicate: true, idempotency_key: ctx.idempotencyKey ?? null })
    return { booking_id: b.id, paid_amount: fmtMoney(String((r as any).balance?.paid ?? Number(b.paid_amount) + amount), b.currency_code), record_id: r.record.id }
  },
})

/* ------------------------------------------------------------------ calendar and reports */

defineCapability({
  name: "bookings.calendar", title: "Booking calendar", description: "Day, week (Saturday start) or month view of bookings for the business, a location or a staff member, in the location's time zone.",
  action: "read", scope: "bookings:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ view: z.enum(["day", "week", "month"]).default("week"), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), location_id: id("bloc").optional(), staff_id: id("bstf").optional() }).strict(),
  handler: async (ctx, i) => {
    const tz = i.location_id ? (await owned(ctx, "BookingLocation", [i.location_id]))[0].timezone : (await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)).timezone ?? "Asia/Bahrain"
    const w = windowFor(i.date, i.view, tz)
    const rows = await svcOf(ctx).listBookings({ tenant_id: ctx.tenantId, starts_at: { $gte: w.start, $lt: w.end }, status: ["hold", "pending_confirmation", "confirmed", "checked_in", "in_progress", "completed", "no_show"], ...(i.location_id ? { location_id: i.location_id } : {}), ...(i.staff_id ? { staff_id: i.staff_id } : {}) }, { take: 2000, order: { starts_at: "ASC" } })
    return { view: i.view, timezone: tz, from: w.from, to: w.to, bookings: rows.map((b: any) => bookingFor(ctx.actor, b, { block_starts_at: b.block_starts_at, block_ends_at: b.block_ends_at })) }
  },
})

defineCapability({
  name: "bookings.report", returnsUntrustedContent: true, title: "Booking report",
  description: "Counts by status, cancellation and no-show rates, completed service value vs money collected online vs outstanding, refunds and retained fees, staff and resource utilization for a period (default last 30 days).",
  action: "read", scope: "bookings:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ from: iso.optional(), to: iso.optional(), location_id: id("bloc").optional() }).strict(),
  handler: async (ctx, i) => {
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    const to = i.to ? new Date(i.to) : new Date()
    const from = i.from ? new Date(i.from) : new Date(to.getTime() - 30 * 864e5)
    if (to.getTime() - from.getTime() > 92 * 864e5) throw new FouladError("invalid_input", "Period can be at most 92 days")
    return bookingReport({ container: ctx.container, tenantId: ctx.tenantId! }, { from, to, tz: t.timezone ?? "Asia/Bahrain", locationId: i.location_id })
  },
})

void zonedToUtc
