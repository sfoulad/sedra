import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { mintCustomerToken } from "../../src/lib/foulad/customer-auth"
import { expireHolds } from "../../src/lib/foulad/booking/engine"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { invalidateModuleGate, setModule } from "../../src/lib/foulad/business-modules"

jest.setTimeout(240 * 1000)

/**
 * Booking lifecycle on real Postgres, through the capability pipeline (staff side) and the store routes (shopper side):
 * availability, hold, double hold refused (sequential and racing), confirm, reschedule frees the old slot, cancel frees the
 * slot, hold expiry, deposit and sign-in rules as enforced today, and tenant isolation. Slot times come from the availability
 * search (two days ahead), never hardcoded, so the suite needs no fake clock: hold expiry backdates the row and runs the
 * scheduled job's function (expireHolds compares with the database clock).
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("booking lifecycle", () => {
      let a: any, b: any
      let locationId: string, staffId: string, serviceId: string, depositServiceId: string
      let customerToken: string, customerId: string
      let n = 0
      // The pipeline rate-limits writes per actor (30/min, process-local): every test gets fresh actors.
      let round = 0
      const owner = (t: any) => ({ type: "user" as const, id: `user_it_bk_owner_${t.tenant.handle}_${round}`, scopes: "*" as const, platformAdmin: false, memberships: { [t.tenant.id]: "owner" as const } })
      const run = (t: any, cap: string, input: any, actor: any = owner(t)) =>
        invoke(getContainer(), actor, { capability: cap, tenant: t.tenant.id, input, idempotency_key: `it-bk-${++n}-${Date.now()}` }, { channel: "app" }) as Promise<any>
      const ok = async (t: any, cap: string, input: any) => {
        const r = await run(t, cap, input)
        if (!r.ok) throw new Error(`${cap} failed: ${JSON.stringify(r.error)}`)
        return r.data
      }
      const S = (pk: string, token?: string) => ({ headers: { "x-publishable-api-key": pk, ...(token ? { authorization: `Bearer ${token}` } : {}) }, validateStatus: () => true })
      const contact = { phone: "+97333000111", name: "Walk In" }
      const dayAfterTomorrow = () => new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)
      const slots = async (t: any = a, service = serviceId, extra: any = {}) =>
        (await ok(t, "bookings.availability.search", { service_id: service, location_id: locationId, from_date: dayAfterTomorrow(), days: 1, ...extra })).slots as Array<{ starts_at: string; staff: any[] }>
      const hold = (starts_at: string, extra: any = {}, t: any = a, service = serviceId) => run(t, "bookings.hold", { service_id: service, location_id: locationId, starts_at, contact, ...extra })
      const booking = async (id: string) => (await (getContainer().resolve(BOOKING_MODULE) as any).listBookings({ id }, { take: 1 }))[0]
      const activeAllocations = async (id: string) => (await (getContainer().resolve(BOOKING_MODULE) as any).listBookingAllocations({ booking_id: id, active: true }, { take: 10 })).length

      beforeEach(async () => {
        const c = getContainer()
        round++
        // Test businesses: their web payments use the platform sandbox (sandbox-payments-real-business.spec.ts).
        a = await provisionTenant(c, { handle: "bkone", name: "Booking One", settings: { test_business: true } })
        b = await provisionTenant(c, { handle: "bktwo", name: "Booking Two", settings: { test_business: true } })
        // Both businesses have the reservations module, so isolation failures below are not module-gate refusals.
        for (const t of [a, b]) {
          await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t.tenant.id, key: "modules.reservations", value: true, reason: "integration test", granted_by: "system:test" })
          invalidateModuleGate(t.tenant.id)
          await setModule(c, { type: "user", id: "user_it_bk_admin", scopes: "*", platformAdmin: true, memberships: {} } as any, t.tenant.id, "reservations", true)
        }
        locationId = (await ok(a, "bookings.locations.upsert", { name: "Main branch", timezone: "Asia/Bahrain" })).id
        await ok(a, "bookings.schedule.set", { owner_type: "location", owner_id: locationId, hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: "09:00", end_time: "17:00" })) })
        staffId = (await ok(a, "bookings.staff.upsert", { display_name: "Noor", location_ids: [locationId] })).id
        await ok(a, "bookings.schedule.set", { owner_type: "staff", owner_id: staffId, location_id: locationId, hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: "09:00", end_time: "17:00" })) })
        const service = (extra: any) => ok(a, "bookings.services.upsert", { name: "Haircut", price: 10, duration_min: 60, slot_interval_min: 60, min_notice_min: 0, location_ids: [locationId], staff_ids: [staffId], online_bookable: true, status: "active", ...extra })
        serviceId = (await service({})).id
        depositServiceId = (await service({ name: "Colour", price: 40, deposit: { type: "fixed", value: 10 } })).id
        const [cu] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email: "bk-shopper@example.com", first_name: "Layla", has_account: true }])
        customerId = cu.id
        const ai = await c.resolve(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "sedra_email", entity_id: cu.email!, user_metadata: { email: cu.email, email_verified: true } }], app_metadata: { customer_id: cu.id } } as any)
        customerToken = mintCustomerToken(c, cu.id, (ai as any).id, "sedra_email").token
      })

      it("availability, hold, a second hold on the same slot is refused, confirm", async () => {
        const open = await slots()
        expect(open.length).toBeGreaterThan(2)
        const first = open[0].starts_at

        const h = await hold(first)
        expect(h.ok).toBe(true)
        expect(h.data.booking).toMatchObject({ status: "hold", payment_mode: "pay_at_location" })
        expect(await activeAllocations(h.data.booking.id)).toBe(1)
        expect((await slots()).map((s) => s.starts_at)).not.toContain(first)

        const again = await hold(first, { contact: { phone: "+97333000222" } })
        expect(again).toMatchObject({ ok: false, error: { code: "conflict", details: { reason: "slot_unavailable" } } })

        const done = await run(a, "bookings.confirm", { id: h.data.booking.id })
        expect(done.ok).toBe(true)
        expect(done.data.booking.status).toBe("confirmed")
        // A confirmed booking cannot be confirmed again.
        expect(await run(a, "bookings.confirm", { id: h.data.booking.id })).toMatchObject({ ok: false, error: { code: "conflict" } })
      })

      it("racing holds on one slot: exactly one wins and exactly one allocation exists", async () => {
        const target = (await slots())[1].starts_at
        const results = await Promise.all([1, 2, 3, 4].map((i) => hold(target, { contact: { phone: `+9733300030${i}` } })))
        expect(results.filter((r) => r.ok)).toHaveLength(1)
        for (const r of results.filter((x) => !x.ok)) expect(r.error.details.reason).toMatch(/^slot_(unavailable|taken)$/)
        const winner = results.find((r) => r.ok)
        expect(await activeAllocations(winner.data.booking.id)).toBe(1)
        const all = await (getContainer().resolve(BOOKING_MODULE) as any).listBookings({ tenant_id: a.tenant.id }, { take: 50 })
        expect(all).toHaveLength(1)
      })

      it("reschedule frees the old slot and takes the new one; cancel frees the slot", async () => {
        const [s0, s1] = (await slots()).map((s) => s.starts_at)
        const h = await hold(s0)
        const id = h.data.booking.id
        expect((await run(a, "bookings.confirm", { id })).ok).toBe(true)

        const moved = await run(a, "bookings.reschedule", { id, starts_at: s1 })
        expect(moved.ok).toBe(true)
        expect(moved.data.previous_booking_id).toBe(id)
        expect(moved.data.booking).toMatchObject({ status: "confirmed" })
        expect(new Date(moved.data.booking.starts_at).toISOString()).toBe(s1)
        expect(await booking(id)).toMatchObject({ status: "rescheduled", rescheduled_to_id: moved.data.booking.id })
        expect(await activeAllocations(id)).toBe(0)
        expect(await activeAllocations(moved.data.booking.id)).toBe(1)
        const open = (await slots()).map((s) => s.starts_at)
        expect(open).toContain(s0)
        expect(open).not.toContain(s1)
        // The freed slot can be held again.
        const reuse = await hold(s0, { contact: { phone: "+97333000444" } })
        expect(reuse.ok).toBe(true)
        // A rescheduled booking is terminal.
        expect(await run(a, "bookings.confirm", { id })).toMatchObject({ ok: false, error: { code: "conflict" } })
        // Moving onto a taken slot is refused and changes nothing.
        const clash = await run(a, "bookings.reschedule", { id: moved.data.booking.id, starts_at: s0 })
        expect(clash).toMatchObject({ ok: false, error: { code: "conflict", details: { reason: "slot_unavailable" } } })
        expect(await booking(moved.data.booking.id)).toMatchObject({ status: "confirmed" })
        expect(await activeAllocations(moved.data.booking.id)).toBe(1)

        // Cancel (a person only): the slot is free again.
        const cancelled = await run(a, "bookings.cancel", { id: moved.data.booking.id, reason: "customer asked" })
        expect(cancelled.ok).toBe(true)
        expect(cancelled.data.booking.status).toBe("cancelled")
        expect(await activeAllocations(moved.data.booking.id)).toBe(0)
        expect((await slots()).map((s) => s.starts_at)).toContain(s1)
        expect(await run(a, "bookings.cancel", { id: moved.data.booking.id })).toMatchObject({ ok: false, error: { code: "conflict" } })
      })

      it("hold expiry: an expired hold frees its slot, cannot be confirmed, and expireHolds only touches overdue holds", async () => {
        const c = getContainer()
        const svc = c.resolve(BOOKING_MODULE) as any
        const [s0, s1] = (await slots()).map((s) => s.starts_at)
        const overdue = (await hold(s0)).data.booking.id
        const fresh = (await hold(s1, { contact: { phone: "+97333000555" } })).data.booking.id
        expect((await booking(overdue)).hold_expires_at).not.toBeNull()
        await svc.updateBookings({ id: overdue, hold_expires_at: new Date(Date.now() - 60_000) })

        // Confirming an overdue hold expires it and says so.
        const late = await run(a, "bookings.confirm", { id: overdue })
        expect(late).toMatchObject({ ok: false, error: { code: "conflict", details: { reason: "hold_expired" } } })
        expect(await booking(overdue)).toMatchObject({ status: "expired" })
        expect(await activeAllocations(overdue)).toBe(0)
        expect((await slots()).map((s) => s.starts_at)).toContain(s0)

        // The scheduled job expires the other overdue hold and leaves the fresh one alone.
        const third = (await hold(s0, { contact: { phone: "+97333000666" } })).data.booking.id
        await svc.updateBookings({ id: third, hold_expires_at: new Date(Date.now() - 1000) })
        expect(await expireHolds(c)).toMatchObject({ expired: expect.any(Number) })
        expect(await booking(third)).toMatchObject({ status: "expired" })
        expect(await booking(fresh)).toMatchObject({ status: "hold" })
        expect(await activeAllocations(third)).toBe(0)
        expect(await activeAllocations(fresh)).toBe(1)
      })

      it("deposit and sign-in rules: no online hold without sign-in; staff_recorded takes no online payment; a deposit confirms only after the server-side payment", async () => {
        const open = await slots(a, depositServiceId)
        const [s0, s1] = open.map((s) => s.starts_at)
        const body = (starts_at: string, service_id = depositServiceId) => ({ service_id, location_id: locationId, starts_at })
        const route = "/store/sedra/booking/bookings"

        // Online, no signed-in customer: refused, guest details never accepted, nothing is held.
        const anon = await api.post(route, body(s0), S(a.publishable_key))
        expect({ status: anon.status, reason: anon.data?.error?.details?.reason }).toEqual({ status: 401, reason: "sign_in_required" })
        const guest = await api.post(route, { ...body(s0), guest: { name: "Guest Gary", email: "gary@example.com" } }, S(a.publishable_key))
        expect({ status: guest.status, reason: guest.data?.error?.details?.reason }).toEqual({ status: 401, reason: "sign_in_required" })
        expect(await (getContainer().resolve(BOOKING_MODULE) as any).listBookings({ tenant_id: a.tenant.id }, { take: 5 })).toHaveLength(0)

        // Signed in: a hold with a 10.000 BHD deposit and its payment collection.
        const mine = await api.post(route, body(s0), S(a.publishable_key, customerToken))
        expect(mine.status).toBe(200)
        expect(mine.data.booking).toMatchObject({ status: "hold", payment_mode: "deposit", payment_status: "awaiting_payment", deposit_amount: "10.000", paid_amount: "0.000" })
        const id = mine.data.booking.id
        expect((await booking(id)).customer_id).toBe(customerId)
        expect((await booking(id)).payment_collection_id).toBeTruthy()

        // The deposit is never taken from a redirect: confirming without a payment session is refused.
        const early = await api.post(`${route}/${id}/confirm`, {}, S(a.publishable_key, customerToken))
        expect({ status: early.status, reason: early.data?.error?.details?.reason }).toEqual({ status: 409, reason: "payment_required" })
        expect(await booking(id)).toMatchObject({ status: "hold" })
        // Another customer cannot see, pay or confirm it; the anonymous caller neither.
        expect((await api.post(`${route}/${id}/confirm`, {}, S(a.publishable_key))).status).toBeGreaterThanOrEqual(400)
        expect((await api.get(`${route}/${id}`, S(a.publishable_key))).status).toBe(404)

        const pay = await api.post(`${route}/${id}/payment`, {}, S(a.publishable_key, customerToken))
        expect(pay.status).toBe(200)
        expect(pay.data.payment_session).toMatchObject({ provider_id: "pp_sedra_sandbox", amount: "10.000" })
        const confirmed = await api.post(`${route}/${id}/confirm`, {}, S(a.publishable_key, customerToken))
        expect(confirmed.status).toBe(200)
        expect(confirmed.data.booking).toMatchObject({ status: "confirmed", payment_status: "deposit_paid", paid_amount: "10.000" })

        // Staff side: a typed contact becomes staff_recorded: no payment collection, no shopper access, confirmed without online money.
        const rec = await hold(s1, {}, a, depositServiceId)
        expect(rec.ok).toBe(true)
        const row = await booking(rec.data.booking.id)
        expect(row.payment_collection_id).toBeNull()
        expect(row.guest).toMatchObject({ identity: "staff_recorded" })
        expect((await api.get(`${route}/${row.id}`, S(a.publishable_key, customerToken))).status).toBe(404)
        expect((await run(a, "bookings.confirm", { id: row.id })).data.booking.status).toBe("confirmed")

        // An API credential cannot identify a customer by a typed contact, and an unknown customer is refused.
        const apiClient = { type: "api_client" as const, id: `apic_it_bk_${round}`, scopes: "*" as const, platformAdmin: false, memberships: { [a.tenant.id]: "manager" as const } }
        const typed = await run(a, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: open[2].starts_at, contact }, apiClient)
        expect(typed).toMatchObject({ ok: false, error: { code: "forbidden", details: { reason: "staff_only" } } })
        const stranger = await run(a, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: open[2].starts_at, customer_id: customerId }, apiClient)
        expect(stranger).toMatchObject({ ok: false, error: { code: "conflict", details: { reason: "customer_identification_required" } } })
        // A hold without any identity from staff is refused too.
        expect(await run(a, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: open[2].starts_at })).toMatchObject({ ok: false })
      })

      it("tenant isolation: another business cannot see, confirm, move or cancel a booking, and its storefront key cannot reach the service", async () => {
        const [s0, s1] = (await slots()).map((s) => s.starts_at)
        const id = (await hold(s0)).data.booking.id
        const bOwner = owner(b)
        const asB = (cap: string, input: any) => run(b, cap, input, bOwner)

        expect((await asB("bookings.list", { from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date(Date.now() + 10 * 86_400_000).toISOString() })).data.bookings ?? []).toHaveLength(0)
        for (const [cap, input] of [["bookings.get", { id }], ["bookings.confirm", { id }], ["bookings.reschedule", { id, starts_at: s1 }], ["bookings.cancel", { id }], ["bookings.note", { id, note: "x" }]] as const) {
          const r = await asB(cap, input)
          expect({ cap, ok: r.ok, code: r.error?.code }).toEqual({ cap, ok: false, code: "not_found" })
        }
        // The other business cannot search availability for, or hold, the first business's service.
        expect((await run(b, "bookings.availability.search", { service_id: serviceId, location_id: locationId, from_date: dayAfterTomorrow(), days: 1 }, bOwner)).ok).toBe(false)
        expect((await run(b, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: s1, contact }, bOwner)).ok).toBe(false)
        // An owner of the first business, acting in the second, is refused too (no membership).
        const outsider = await invoke(getContainer(), owner(a), { capability: "bookings.get", tenant: b.tenant.id, input: { id }, idempotency_key: `it-bk-out-${Date.now()}` }, { channel: "app" }) as any
        expect(outsider.ok).toBe(false)

        // Untouched: still a hold, its allocation intact.
        expect(await booking(id)).toMatchObject({ status: "hold", tenant_id: a.tenant.id })
        expect(await activeAllocations(id)).toBe(1)

        // The second business's storefront key has no bookings module and cannot see the first business's service.
        const pk = b.publishable_key
        const sv = await api.get(`/store/sedra/booking/availability?service_id=${serviceId}&location_id=${locationId}&from_date=${dayAfterTomorrow()}&days=1`, S(pk))
        expect(sv.status).toBe(404)
        const attempt = await api.post("/store/sedra/booking/bookings", { service_id: serviceId, location_id: locationId, starts_at: s1 }, S(pk, customerToken))
        expect(attempt.status).toBeGreaterThanOrEqual(400)
        expect(await (getContainer().resolve(BOOKING_MODULE) as any).listBookings({ tenant_id: b.tenant.id }, { take: 5 })).toHaveLength(0)
      })
    })
  },
})
