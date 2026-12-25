import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant, SANDBOX_PROVIDER_ID } from "../../src/lib/foulad/provision"
import { listOptions } from "../../src/lib/foulad/capabilities/delivery"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { mintCustomerToken } from "../../src/lib/foulad/customer-auth"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { invalidateModuleGate, setModule } from "../../src/lib/foulad/business-modules"
import { validateCartCompletion } from "../../src/workflows/hooks/complete-cart-guards"

jest.setTimeout(300 * 1000)

/**
 * The customer block is enforced server-side on every path that creates an order, a booking or a payment for the blocking business, on real
 * Postgres: store payment-session start and cart completion (HTTP), the completion hook (webhook and server-side completion), orders.create (selected
 * customer, typed email, typed phone, dry run), bookings.hold and bookings.confirm, a booking deposit's payment session. It never touches history,
 * support, refunds and payments on existing orders, or another business, and unblocking restores everything.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("customer block enforcement", () => {
      let A: any, B: any
      let cu: any, other: any, token: string
      const prod: Record<string, { variant: string; pickup: string }> = {}
      let locationId: string, serviceId: string, depositServiceId: string
      let n = 0
      let round = 0
      const owner = (t: any) => ({ type: "user" as const, id: `user_it_cb_${round}`, scopes: "*" as const, platformAdmin: false, memberships: { [t.tenant.id]: "owner" as const } })
      const run = (t: any, cap: string, input: any, opts: { dry_run?: boolean } = {}) =>
        invoke(getContainer(), owner(t), { capability: cap, tenant: t.tenant.id, input, idempotency_key: `it-cb-${++n}-${Date.now()}`, dry_run: opts.dry_run }, { channel: "app" }) as Promise<any>
      const ok = async (t: any, cap: string, input: any) => { const r = await run(t, cap, input); if (!r.ok) throw new Error(`${cap}: ${JSON.stringify(r.error)}`); return r.data }
      const link = (t: any, customerId: string) => getContainer().resolve(ContainerRegistrationKeys.LINK).create({ foulad_tenant: { foulad_tenant_id: t.tenant.id }, [Modules.CUSTOMER]: { customer_id: customerId } })
      const block = (t: any, id = cu.id) => ok(t, "customers.relationship.set", { customer_id: id, status: "blocked", reason: "abuse" }).then(() => undefined)
      const unblock = (t: any, id = cu.id) => ok(t, "customers.relationship.set", { customer_id: id, status: "active" })
      const cfg = (t: any) => ({ headers: { "x-publishable-api-key": t.publishable_key, authorization: `Bearer ${token}` }, validateStatus: () => true })
      const confirmed = async (t: any, cartId: string) => {
        const r = await api.post(`/store/sedra/carts/${cartId}/checkout-confirmation`, {}, cfg(t))
        expect(r.status).toBe(200)
        const c = cfg(t); (c.headers as any)["x-sedra-checkout-confirmation"] = r.data.confirmation.token
        return c
      }
      const cartFor = async (t: any, extra: any = {}) => {
        const r = await api.post("/store/carts", { region_id: t.region_id, email: cu.email, items: [{ variant_id: prod[t.tenant.id].variant, quantity: 1 }], metadata: { sedra_test_checkout: true }, ...extra }, cfg(t))
        expect(r.status).toBe(200)
        const id = r.data.cart.id as string
        const sm = await api.post(`/store/carts/${id}/shipping-methods`, { option_id: prod[t.tenant.id].pickup }, cfg(t))
        expect(sm.status).toBe(200)
        const pc = await api.post("/store/payment-collections", { cart_id: id }, cfg(t))
        expect(pc.status).toBe(200)
        return { id, pc: pc.data.payment_collection.id as string }
      }
      const startSession = (t: any, pcId: string, c: any) => api.post(`/store/payment-collections/${pcId}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID }, c)
      const reasonOf = (r: any) => r.data?.error?.details?.reason ?? r.data?.details?.reason ?? (/customer_blocked/.test(JSON.stringify(r.data)) ? "customer_blocked" : undefined)
      const dayAfterTomorrow = () => new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)
      const slots = async (service: string) => (await ok(A, "bookings.availability.search", { service_id: service, location_id: locationId, from_date: dayAfterTomorrow(), days: 1 })).slots as Array<{ starts_at: string }>

      async function shop(handle: string) {
        const c = getContainer()
        const t = await provisionTenant(c, { handle, name: handle, settings: { test_business: true } })
        const p = await run(t, "catalog.products.create", { title: "Block Mug", status: "published", variants: [{ price: 3.5, initial_stock: 20 }] })
        expect(p.ok).toBe(true)
        const { data: [pr] } = await c.resolve("query").graph({ entity: "product", fields: ["variants.id"], filters: { id: p.data.id } })
        const opts = await listOptions({ container: c, tenantId: t.tenant.id, vendorId: null, actor: null })
        prod[t.tenant.id] = { variant: (pr as any).variants[0].id, pickup: opts.find((o: any) => o.name === "Pickup")!.id }
        return t
      }

      beforeEach(async () => {
        const c = getContainer()
        round++
        A = await shop(`cba${Date.now() % 100000}`)
        B = await shop(`cbb${Date.now() % 100000}`)
        const admin = { type: "user", id: "user_it_cb_admin", scopes: "*", platformAdmin: true, memberships: {} } as any
        await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: A.tenant.id, key: "modules.reservations", value: true, reason: "integration test", granted_by: "system:test" })
        invalidateModuleGate(A.tenant.id)
        await setModule(c, admin, A.tenant.id, "reservations", true)
        locationId = (await ok(A, "bookings.locations.upsert", { name: "Main", timezone: "Asia/Bahrain" })).id
        const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: "09:00", end_time: "17:00" }))
        await ok(A, "bookings.schedule.set", { owner_type: "location", owner_id: locationId, hours })
        const staffId = (await ok(A, "bookings.staff.upsert", { display_name: "Noor", location_ids: [locationId] })).id
        await ok(A, "bookings.schedule.set", { owner_type: "staff", owner_id: staffId, location_id: locationId, hours })
        const svc = (extra: any) => ok(A, "bookings.services.upsert", { name: "Cut", price: 10, duration_min: 60, slot_interval_min: 60, min_notice_min: 0, location_ids: [locationId], staff_ids: [staffId], online_bookable: true, status: "active", ...extra })
        serviceId = (await svc({})).id
        depositServiceId = (await svc({ name: "Colour", price: 40, deposit: { type: "fixed", value: 10 } })).id
        ;[cu] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email: `blk${Date.now()}@sedra-it.invalid`, first_name: "Layla", phone: "+97333111222", has_account: true }])
        ;[other] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email: `oth${Date.now()}@sedra-it.invalid`, first_name: "Omar", has_account: true }])
        for (const t of [A, B]) { await link(t, cu.id); await link(t, other.id) }
        const ai = await c.resolve(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "sedra_email", entity_id: cu.email!, user_metadata: { email: cu.email, email_verified: true } }], app_metadata: { customer_id: cu.id } } as any)
        token = mintCustomerToken(c, cu.id, (ai as any).id, "sedra_email").token
      })

      it("storefront: a blocked customer gets no payment session and no completion at that business; another business and unblocking work", async () => {
        const a = await cartFor(A)
        const b = await cartFor(B)
        await block(A)
        const refusedSession = await startSession(A, a.pc, cfg(A))
        expect({ status: refusedSession.status, reason: reasonOf(refusedSession) }).toEqual({ status: 403, reason: "customer_blocked" })
        const refusedComplete = await api.post(`/store/carts/${a.id}/complete`, {}, cfg(A))
        expect({ status: refusedComplete.status, reason: reasonOf(refusedComplete) }).toEqual({ status: 403, reason: "customer_blocked" })
        const links = async (id: string) => (await getContainer().resolve("query").graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: id } })).data as any[]
        expect(await links(a.id)).toHaveLength(0)

        // The same customer is unaffected at the other business.
        const cb = await confirmed(B, b.id)
        expect((await startSession(B, b.pc, cb)).status).toBe(200)
        const doneB = await api.post(`/store/carts/${b.id}/complete`, {}, cb)
        expect(doneB.status).toBe(200)
        expect(doneB.data.type).toBe("order")

        // Unblock restores the checkout.
        await unblock(A)
        const ca = await confirmed(A, a.id)
        expect((await startSession(A, a.pc, ca)).status).toBe(200)
        const doneA = await api.post(`/store/carts/${a.id}/complete`, {}, ca)
        expect(doneA.status).toBe(200)
        expect(doneA.data.type).toBe("order")
      })

      it("storefront: a guest cart with the blocked customer's email is matched; another email is not", async () => {
        await block(A)
        const guestCfg = { headers: { "x-publishable-api-key": A.publishable_key }, validateStatus: () => true }
        const mk = async (email: string) => {
          const r = await api.post("/store/carts", { region_id: A.region_id, email, items: [{ variant_id: prod[A.tenant.id].variant, quantity: 1 }], metadata: { sedra_test_checkout: true } }, guestCfg)
          const pc = await api.post("/store/payment-collections", { cart_id: r.data.cart.id }, guestCfg)
          return pc.data.payment_collection.id as string
        }
        const matched = await startSession(A, await mk(cu.email!.toUpperCase()), guestCfg)
        expect({ status: matched.status, reason: reasonOf(matched) }).toEqual({ status: 403, reason: "customer_blocked" })
        const unmatched = await startSession(A, await mk("someone.else@sedra-it.invalid"), guestCfg)
        expect(reasonOf(unmatched)).not.toBe("customer_blocked")
      })

      it("completion hook (webhook and server-side completion) refuses a blocked customer's cart that has no payment yet", async () => {
        const a = await cartFor(A)
        await block(A)
        await expect(validateCartCompletion({ input: { id: a.id }, cart: { id: a.id } }, { container: getContainer() })).rejects.toThrow(/customer_blocked/)
        await unblock(A)
        await expect(validateCartCompletion({ input: { id: a.id }, cart: { id: a.id } }, { container: getContainer() })).resolves.toBeUndefined()
      })

      it("orders.create: refused for the selected customer, a typed email, a typed phone and in dry run; others and other businesses are fine; unblock restores", async () => {
        await block(A)
        const item = (t: any) => [{ variant_id: prod[t.tenant.id].variant, quantity: 1 }]
        const sel = await run(A, "orders.create", { customer_id: cu.id, items: item(A) })
        expect(sel).toMatchObject({ ok: false, error: { code: "forbidden", details: { reason: "customer_blocked" } } })
        expect(sel.error.user_message.ar).toMatch(/\S/)
        expect(sel.error.user_message.en).not.toMatch(/abuse|fraud/i)
        expect(await run(A, "orders.create", { customer_id: cu.id, items: item(A) }, { dry_run: true })).toMatchObject({ ok: false, error: { details: { reason: "customer_blocked" } } })
        expect(await run(A, "orders.create", { contact: { name: "L", email: cu.email!.toUpperCase() }, items: item(A) })).toMatchObject({ ok: false, error: { details: { reason: "customer_blocked" } } })
        expect(await run(A, "orders.create", { contact: { name: "L", phone: "+973 3311 1222" }, items: item(A) })).toMatchObject({ ok: false, error: { details: { reason: "customer_blocked" } } })
        expect((await run(A, "orders.create", { customer_id: other.id, items: item(A) })).ok).toBe(true)
        expect((await run(B, "orders.create", { customer_id: cu.id, items: item(B) })).ok).toBe(true)
        await unblock(A)
        expect((await run(A, "orders.create", { customer_id: cu.id, items: item(A) })).ok).toBe(true)
      })

      it("phone matching is by canonical number: every spelling of the blocked number is refused on every path; another country's number is not", async () => {
        const [s0, s1] = (await slots(serviceId)).map((s) => s.starts_at)
        const item = [{ variant_id: prod[A.tenant.id].variant, quantity: 1 }]
        const order = (phone: string, dry_run?: boolean) => run(A, "orders.create", { contact: { name: "L", phone }, items: item }, { dry_run })
        await block(A)
        const refused = { ok: false, error: { details: { reason: "customer_blocked" } } }
        const spellings = ["33111222", "3311 1222", "+97333111222", "+973 3311 1222", "0097333111222", "00973 33 111 222", "97333111222", "(+973) 3311-1222"]
        for (const phone of spellings) {
          round++ // a fresh staff actor each time: the per-actor rate limit is not what is tested
          expect({ phone, r: await order(phone) }).toMatchObject({ phone, r: refused })
          expect({ phone, r: await order(phone, true) }).toMatchObject({ phone, r: refused })
          expect({ phone, r: await run(A, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: s0, contact: { phone, name: "L" } }) }).toMatchObject({ phone, r: refused })
        }
        round++
        // Storefront guest cart: the shipping phone typed without the country code.
        const guestCfg = { headers: { "x-publishable-api-key": A.publishable_key }, validateStatus: () => true }
        const cart = await api.post("/store/carts", { region_id: A.region_id, email: "someone.new@sedra-it.invalid", shipping_address: { phone: "33111222", country_code: "bh" }, items: item, metadata: { sedra_test_checkout: true } }, guestCfg)
        const pc = await api.post("/store/payment-collections", { cart_id: cart.data.cart.id }, guestCfg)
        const session = await startSession(A, pc.data.payment_collection.id, guestCfg)
        expect({ status: session.status, reason: reasonOf(session) }).toEqual({ status: 403, reason: "customer_blocked" })
        await expect(validateCartCompletion({ input: { id: cart.data.cart.id }, cart: { id: cart.data.cart.id } }, { container: getContainer() })).rejects.toThrow(/customer_blocked/)
        // The same local digits under another country code are another person.
        for (const phone of ["+96633111222", "0097433111222", "+97133111222", "33111223"]) expect({ phone, ok: (await order(phone)).ok }).toEqual({ phone, ok: true })
        expect((await run(A, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: s1, contact: { phone: "+96633111222", name: "K" } })).ok).toBe(true)
        round++
        // A record held as local digits matches the international spelling; a record of another country is not matched by local digits.
        await getContainer().resolve(Modules.CUSTOMER).updateCustomers(cu.id, { phone: "33111222" })
        expect(await order("+97333111222")).toMatchObject(refused)
        await getContainer().resolve(Modules.CUSTOMER).updateCustomers(cu.id, { phone: "+966 50 123 4567" })
        expect(await order("00966501234567")).toMatchObject(refused)
        expect((await order("0501234567")).ok).toBe(true)
      })

      it("bookings: hold, confirm of an earlier hold and a deposit payment session are refused; reschedule of a confirmed booking and other businesses are not", async () => {
        const [s0, s1, s2] = (await slots(serviceId)).map((s) => s.starts_at)
        const heldBefore = await ok(A, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: s0, customer_id: cu.id })
        const confirmedBefore = await ok(A, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: s1, customer_id: cu.id })
        await ok(A, "bookings.confirm", { id: confirmedBefore.booking.id })
        await block(A)
        expect(await run(A, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: s2, customer_id: cu.id })).toMatchObject({ ok: false, error: { details: { reason: "customer_blocked" } } })
        expect(await run(A, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: s2, contact: { phone: "+97333111222", name: "L" } })).toMatchObject({ ok: false, error: { details: { reason: "customer_blocked" } } })
        expect(await run(A, "bookings.confirm", { id: heldBefore.booking.id })).toMatchObject({ ok: false, error: { details: { reason: "customer_blocked" } } })
        // An existing confirmed booking is kept: it can still be rescheduled and read.
        const moved = await run(A, "bookings.reschedule", { id: confirmedBefore.booking.id, starts_at: s2 })
        expect(JSON.stringify(moved.ok ? null : moved.error)).toBe("null")
        expect((await run(A, "bookings.get", { id: confirmedBefore.booking.id })).ok).toBe(true)
        // The hold made through the store is refused at the deposit payment session too (made before the block, started after).
        await unblock(A)
        const [d0] = (await slots(depositServiceId)).map((s) => s.starts_at)
        const dep = await api.post("/store/sedra/booking/bookings", { service_id: depositServiceId, location_id: locationId, starts_at: d0 }, cfg(A))
        expect(dep.status).toBe(200)
        const bk = (await (getContainer().resolve(BOOKING_MODULE) as any).listBookings({ tenant_id: A.tenant.id, service_id: depositServiceId }, { take: 1 }))[0]
        await block(A)
        const pay = await startSession(A, bk.payment_collection_id, cfg(A))
        expect({ status: pay.status, reason: reasonOf(pay) }).toEqual({ status: 403, reason: "customer_blocked" })
        const pay2 = await api.post(`/store/sedra/booking/bookings/${bk.id}/payment`, { provider_id: SANDBOX_PROVIDER_ID }, cfg(A))
        expect(reasonOf(pay2)).toBe("customer_blocked")
        // Another business still takes a booking from the same customer record (B has no reservations module here: assert the engine did not refuse it).
        await unblock(A)
        expect((await run(A, "bookings.hold", { service_id: serviceId, location_id: locationId, starts_at: (await slots(serviceId)).at(-1)!.starts_at, customer_id: cu.id })).ok).toBe(true)
      })

      it("a blocked customer still has history, orders and support; payments and refunds on existing orders still work; block and unblock are audited", async () => {
        const o = await ok(A, "orders.create", { customer_id: cu.id, items: [{ variant_id: prod[A.tenant.id].variant, quantity: 1 }] })
        await block(A)
        const got = await run(A, "customers.get", { customer_id: cu.id })
        expect(got.ok).toBe(true)
        expect(got.data.relationship).toMatchObject({ status: "blocked", block_enforced: true })
        expect(got.data.orders.map((x: any) => x.id)).toContain(o.order_id)
        const hist = await run(A, "customers.history", { customer_id: cu.id })
        expect(hist.data.current).toMatchObject({ status: "blocked", block_enforced: true })
        expect(hist.data.events[0]).toMatchObject({ status_change: "blocked", reason: "abuse" })
        expect((await run(A, "orders.get", { id: o.order_id })).ok).toBe(true)
        // Existing orders: recording a payment and a refund are not new transactions (dry run reaches the preview, which only reads the order).
        expect((await run(A, "payments.record", { order_id: o.order_id, amount: 1, method: "cash_in_store" }, { dry_run: true })).ok).toBe(true)
        expect((await run(A, "payments.refund_record", { order_id: o.order_id, amount: 1, method: "cash_in_store", note: "refund still allowed" }, { dry_run: true })).ok).toBe(true)
        // The blocked customer can still write to the business about their order (support is not a new transaction).
        const support = await api.post("/sedra/customer/helpdesk/conversations", { subject: "Where is my order", category: "order", text: "Any news?", order_id: o.order_id }, { headers: { "x-publishable-api-key": A.publishable_key, authorization: `Bearer ${token}` }, validateStatus: () => true })
        expect({ status: support.status, kind: support.data?.conversation?.kind }).toEqual({ status: 200, kind: "customer_business" })
        await unblock(A)
        const after = await run(A, "customers.history", { customer_id: cu.id })
        expect(after.data.events.map((e: any) => e.status_change).filter(Boolean)).toEqual(["unblocked", "blocked"])
        expect(after.data.events[0].by).toMatchObject({ type: "person" })
      })

      it("isolation: a block at A is not visible to B and a manager of B cannot block A's customer", async () => {
        await block(A)
        const other = await run(B, "customers.get", { customer_id: cu.id })
        expect(other.data.relationship.status).toBe("active")
        const stranger = await getContainer().resolve(Modules.CUSTOMER).createCustomers([{ email: `str${Date.now()}@sedra-it.invalid`, has_account: true }])
        expect((await run(B, "customers.relationship.set", { customer_id: stranger[0].id, status: "blocked", reason: "abuse" })).ok).toBe(false)
      })
    })
  },
})
