import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { createOrderWorkflow, createShippingOptionsWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderReturned } from "../../src/lib/foulad/erp/emit"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { setRootContainer } from "../../src/lib/foulad/root-container"

jest.setTimeout(480 * 1000)

/**
 * Public return requests (owner decision 2026-12-23; standalone fix, independent of the order-mutation lock).
 * Real PostgreSQL, real HTTP, SYNTHETIC businesses, customers and orders only (nothing is delivered anywhere).
 *
 * POST /store/returns (Medusa's stock route is unauthenticated by design; lib/foulad/store-return-guard.ts closes it):
 *   - receive_now is refused for everyone (anonymous, the owner, another customer, a missing order) with every body shape that can carry
 *     it, and a refusal changes NOTHING: no return row, no order change, no shipping method, no total, no stock, no ERP outbox event;
 *   - anonymous is refused 401; another customer's order, another business's order (both directions), a guest order, a cancelled order
 *     and a missing order are the SAME opaque 404;
 *   - the owner's valid request creates a REQUEST that is not received and has no credit note; a replay does not receive or credit either.
 * Not covered here (separate work): concurrency of two requests, caller-chosen shipping price / location / a foreign return option,
 * merchant receipt (an admin receive is exercised once to show the emitter credits only after a confirmed receipt).
 */
const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("public return requests (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      const cust: Record<string, { id: string; token: string }> = {}
      let adminToken = ""
      const secret = () => (c().resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret as string
      const bearer = (tok?: string) => (tok ? { authorization: `Bearer ${tok}` } : {})
      const store = (pk: string, tok?: string, extraHeaders: Record<string, string> = {}) => ({ headers: { "x-publishable-api-key": pk, ...bearer(tok), ...extraHeaders }, validateStatus: () => true }) as any
      const admin = (tok?: string) => ({ headers: bearer(tok), validateStatus: () => true }) as any
      const dec = (v: unknown) => Math.round(Number(v) * 1000)

      const makeCustomer = async (key: string) => {
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: `rn-${key}-${Date.now()}@example.com`, first_name: key, has_account: true }])
        const [ai] = await c().resolve(Modules.AUTH).createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: cu.email, user_metadata: { email: cu.email, email_verified: true } }], app_metadata: { customer_id: cu.id } }] as any)
        const token = generateJwtToken({ actor_id: cu.id, actor_type: "customer", auth_identity_id: ai.id, app_metadata: { customer_id: cu.id } }, { secret: secret(), expiresIn: "2h" } as any)
        return { id: cu.id as string, token }
      }

      /** A placed order of `customerId` in the business's sales channel with one line of 2 units that is delivered (so it is returnable). */
      const order = async (tenant: any, customerId: string | null) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", email: "rn@example.com", ...(customerId ? { customer_id: customerId } : {}), items: [{ title: "Widget", quantity: 2, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        const o: any = result
        const raw = (n: number) => JSON.stringify({ value: String(n), precision: 20 })
        await pg().raw(`update order_item set fulfilled_quantity = 2, raw_fulfilled_quantity = ?::jsonb, shipped_quantity = 2, raw_shipped_quantity = ?::jsonb, delivered_quantity = 2, raw_delivered_quantity = ?::jsonb where item_id = ?`, [raw(2), raw(2), raw(2), o.items[0].id])
        return { id: o.id as string, item: o.items[0].id as string }
      }
      const retBody = (o: { id: string; item: string }, tenantKey: string, extra: any = {}) => ({ order_id: o.id, items: [{ id: o.item, quantity: 1 }], return_shipping: { option_id: t[tenantKey].return_option_id }, ...extra })

      /** Everything a return could touch for one order, plus global stock and outbox counters. A refusal must leave all of it as it was. */
      const snapshot = async (orderId: string) => {
        const q = async (sql: string, args: any[] = []) => (await pg().raw(sql, args)).rows[0]
        return {
          returns: Number((await q(`select count(*)::int as n from "return" where order_id = ? and deleted_at is null`, [orderId])).n),
          received_returns: Number((await q(`select count(*)::int as n from "return" where order_id = ? and deleted_at is null and (received_at is not null or status in ('received', 'partially_received'))`, [orderId])).n),
          received_qty: dec((await q(`select coalesce(sum(return_received_quantity), 0)::text as s from order_item where order_id = ?`, [orderId])).s),
          order_changes: Number((await q(`select count(*)::int as n from order_change where order_id = ?`, [orderId])).n),
          shipping_methods: Number((await q(`select count(*)::int as n from order_shipping where order_id = ?`, [orderId])).n),
          order_total: String((await q(`select coalesce(sum(unit_price * quantity), 0)::text as s from (select oli.unit_price, oi.quantity from order_item oi join order_line_item oli on oli.id = oi.item_id where oi.order_id = ? and oi.deleted_at is null) x`, [orderId])).s),
          order_status: (await q(`select status from "order" where id = ?`, [orderId])).status as string,
          erp_returned_for_order: Number((await q(`select count(*)::int as n from foulad_erp_outbox where deleted_at is null and type = 'order.returned' and payload->>'order_id' = ?`, [orderId])).n),
          erp_outbox_all: Number((await q(`select count(*)::int as n from foulad_erp_outbox where deleted_at is null`)).n),
          stock: dec((await q(`select coalesce(sum(stocked_quantity), 0)::text as s from inventory_level where deleted_at is null`)).s),
          reserved: dec((await q(`select coalesce(sum(reserved_quantity), 0)::text as s from inventory_level where deleted_at is null`)).s),
          returns_all: Number((await q(`select count(*)::int as n from "return" where deleted_at is null`)).n),
        }
      }

      beforeAll(async () => {
        setRootContainer(c())
        for (const h of ["a", "b"]) {
          t[h] = await provisionTenant(c(), { handle: `rn-guard-${h}`, name: `rn-guard-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
          // A RETURN shipping option for the business (provisioning creates delivery options only), on the business's own service zone and profile.
          const { rows: [so] } = await pg().raw(`select service_zone_id, shipping_profile_id from shipping_option where deleted_at is null and shipping_option_type_id in (select id from shipping_option_type where code like ?) limit 1`, [`rn-guard-${h}-%`])
          const { result } = await createShippingOptionsWorkflow(c()).run({
            input: [{ name: `Return ${h}`, price_type: "flat", provider_id: "manual_manual", service_zone_id: so.service_zone_id, shipping_profile_id: so.shipping_profile_id, type: { label: "Return", description: "Return", code: `rn-guard-return-${h}` }, prices: [{ currency_code: "bhd", amount: 1 }, { region_id: t[h].region_id, amount: 1 }], rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "true", operator: "eq" }] }] as any,
          })
          t[h].return_option_id = (result as any)[0].id
        }
        cust.a1 = await makeCustomer("a1")
        cust.a2 = await makeCustomer("a2")
        cust.b1 = await makeCustomer("b1")

        const userSvc = c().resolve(Modules.USER)
        const [pa] = await userSvc.createUsers([{ email: `rn-admin-${Date.now()}@example.com` }])
        await (c().resolve(TENANT_MODULE) as any).createPlatformAdmins({ user_id: pa.id })
        adminToken = generateJwtToken({ actor_id: pa.id, actor_type: "user", auth_identity_id: "", app_metadata: { user_id: pa.id } }, { secret: secret(), expiresIn: "2h" } as any)
      })

      it("baseline: the fixture is a valid return (the owner's request below only fails for the reasons these tests name)", async () => {
        expect(t.a.return_option_id).toMatch(/^so_/)
        const o = await order(t.a, cust.a1.id)
        expect(await snapshot(o.id)).toMatchObject({ returns: 0, received_returns: 0, received_qty: 0, erp_returned_for_order: 0 })
      })

      describe("receive_now is refused on the public route and changes nothing", () => {
        const refused = (r: any) => [r.status, r.data?.error?.details?.reason]

        it("403 receive_not_allowed for the order's owner, another customer, anonymous and a missing order, before any lookup", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const owner = await api.post("/store/returns", retBody(o, "a", { receive_now: true }), store(t.a.publishable_key, cust.a1.token))
          const other = await api.post("/store/returns", retBody(o, "a", { receive_now: true }), store(t.a.publishable_key, cust.a2.token))
          const anon = await api.post("/store/returns", retBody(o, "a", { receive_now: true }), store(t.a.publishable_key))
          const anonNoKey = await api.post("/store/returns", retBody(o, "a", { receive_now: true }), { validateStatus: () => true } as any)
          const missing = await api.post("/store/returns", retBody({ id: "order_does_not_exist", item: o.item }, "a", { receive_now: true }), store(t.a.publishable_key, cust.a2.token))
          const foreignBusiness = await api.post("/store/returns", retBody(o, "a", { receive_now: true }), store(t.b.publishable_key, cust.b1.token))
          for (const r of [owner, other, anon, missing, foreignBusiness]) expect(refused(r)).toEqual([403, "receive_not_allowed"])
          // No publishable key at all: Medusa's own key check may answer first (400); it must never reach the handler.
          expect(anonNoKey.status).toBeGreaterThanOrEqual(400)
          expect(await snapshot(o.id)).toEqual(before)
        })

        it("every body shape that can carry it is refused (403, or a 4xx from Medusa's own validator) and a refusal is never a 2xx", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const shapes: Array<[string, any]> = [
            ["boolean true", { receive_now: true }],
            ["string true", { receive_now: "true" }],
            ["string TRUE", { receive_now: "TRUE" }],
            ["number 1", { receive_now: 1 }],
            ["array [true]", { receive_now: [true] }],
            ["array [false]", { receive_now: [false] }],
            ["object", { receive_now: { v: true } }],
            ["empty string", { receive_now: "" }],
            ["string false", { receive_now: "false" }],
            ["number 0", { receive_now: 0 }],
          ]
          for (const who of [undefined, cust.a1.token, cust.a2.token]) {
            for (const [name, extra] of shapes) {
              const r = await api.post("/store/returns", retBody(o, "a", extra), store(t.a.publishable_key, who))
              expect([name, who ? "customer" : "anonymous", r.status >= 400 && r.status < 500]).toEqual([name, who ? "customer" : "anonymous", true])
              // Only a plain boolean reaches the guard (403): Medusa's own strict body validator answers every other type with 400 first. Either way nothing is created.
              if (name === "boolean true") expect([name, r.status]).toEqual([name, 403])
            }
          }
          expect(await snapshot(o.id)).toEqual(before)
        })

        it("urlencoded and JSON-with-parameters forms: receive_now in a form body, a query string or a header never produces a received return", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const form = await api.post("/store/returns", `order_id=${o.id}&receive_now=true&return_shipping[option_id]=${t.a.return_option_id}`, { ...store(t.a.publishable_key, cust.a1.token), headers: { ...store(t.a.publishable_key, cust.a1.token).headers, "content-type": "application/x-www-form-urlencoded" } })
          expect(form.status).toBeGreaterThanOrEqual(400)
          expect(form.status).toBeLessThan(500)
          expect(await snapshot(o.id)).toEqual(before)
          // A query string or a header is not part of the body. Medusa's strict validator answers an unknown query key 400; if it ever accepted one,
          // the result must still be a plain REQUEST (never received, no stock, no credit).
          const q = await api.post(`/store/returns?receive_now=true`, retBody(o, "a"), store(t.a.publishable_key, cust.a1.token, { "x-receive-now": "true" }))
          expect([200, 400]).toContain(q.status)
          expect(await snapshot(o.id)).toMatchObject({ returns: before.returns + (q.status === 200 ? 1 : 0), received_returns: 0, received_qty: 0, erp_returned_for_order: 0, stock: before.stock })
        })

        it("a differently cased or spelled key is refused by Medusa's strict validator; if one were ever accepted it must stay a REQUEST (not received, no stock, no credit)", async () => {
          for (const key of ["Receive_Now", "RECEIVE_NOW", "receiveNow", "receive-now"]) {
            const o = await order(t.a, cust.a1.id)
            const before = await snapshot(o.id)
            const r = await api.post("/store/returns", retBody(o, "a", { [key]: true }), store(t.a.publishable_key, cust.a1.token))
            expect([key, [200, 400].includes(r.status)]).toEqual([key, true])
            expect(await snapshot(o.id)).toMatchObject({ returns: before.returns + (r.status === 200 ? 1 : 0), received_returns: 0, received_qty: 0, erp_returned_for_order: 0, stock: before.stock, erp_outbox_all: before.erp_outbox_all })
          }
        })

        it("path and method variants do not reach Medusa's handler around the guard", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const body = retBody(o, "a", { receive_now: true })
          const results: Array<[string, number]> = []
          for (const p of ["/store/returns/", "/store/Returns", "/STORE/RETURNS", "/store//returns", "/store/returns%2F", "/store/%72eturns", "/store/returns/%2e", "/store/returns;x=1", "/store/returns?x=1#f"]) {
            const r = await api.post(p, body, store(t.a.publishable_key))
            results.push([p, r.status])
          }
          // A refused path is a 403 from the guard (the same route) or a 404/4xx (a different path); never a success, never a changed order.
          for (const [p, s] of results) expect([p, s >= 400 && s < 500]).toEqual([p, true])
          // HTTP method override headers: the route only exists for POST; PUT/PATCH/GET with an override header are not it.
          for (const m of ["put", "patch", "delete"] as const) {
            const r = await api.request({ method: m, url: "/store/returns", data: body, validateStatus: () => true, headers: { "x-publishable-api-key": t.a.publishable_key, "x-http-method-override": "POST", "x-http-method": "POST", "x-method-override": "POST" } } as any)
            expect([m, r.status >= 400]).toEqual([m, true])
          }
          const g = await api.get("/store/returns?receive_now=true", store(t.a.publishable_key))
          expect(g.status).toBeGreaterThanOrEqual(400)
          expect(await snapshot(o.id)).toEqual(before)
        })

        it("no other installed store route creates or receives a return, exchange or claim (the unit spec walks the installed routes for receive_now; here the live ones)", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const attempts: Array<[string, string, any]> = [
            ["post", `/store/orders/${o.id}/returns`, { items: [{ id: o.item, quantity: 1 }], receive_now: true }],
            ["post", `/store/orders/${o.id}/exchanges`, { receive_now: true }],
            ["post", `/store/orders/${o.id}/claims`, { receive_now: true }],
            ["post", `/store/order-edits`, { order_id: o.id, receive_now: true }],
            ["post", `/store/return-reasons`, { receive_now: true }],
            ["post", `/store/orders/${o.id}`, { receive_now: true }],
          ]
          for (const [m, p, b] of attempts) {
            const r = await (api as any)[m](p, b, store(t.a.publishable_key, cust.a1.token))
            expect([p, r.status >= 400 && r.status < 500]).toEqual([p, true])
          }
          expect(await snapshot(o.id)).toEqual(before)
        })
      })

      describe("POST /store/returns: authentication, ownership, tenant isolation", () => {
        it("anonymous (publishable key only, no customer token) is refused 401 and nothing changes", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key))
          expect(r.status).toBe(401)
          expect(await snapshot(o.id)).toEqual(before)
        })

        it("a platform administrator's USER token is not a customer: refused 401, nothing changes", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, adminToken))
          expect(r.status).toBe(401)
          expect(await snapshot(o.id)).toEqual(before)
        })

        it("another customer's order, a guest order and a missing order are the SAME 404, with the same body", async () => {
          const o = await order(t.a, cust.a1.id)
          const guest = await order(t.a, null)
          const before = await snapshot(o.id)
          const beforeGuest = await snapshot(guest.id)
          const foreign = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a2.token))
          const missing = await api.post("/store/returns", retBody({ id: "order_does_not_exist", item: o.item }, "a"), store(t.a.publishable_key, cust.a2.token))
          const guestRes = await api.post("/store/returns", retBody(guest, "a"), store(t.a.publishable_key, cust.a2.token))
          expect([foreign.status, missing.status, guestRes.status]).toEqual([404, 404, 404])
          expect(foreign.data).toEqual(missing.data)
          expect(guestRes.data).toEqual(missing.data)
          expect(JSON.stringify(foreign.data)).not.toContain(o.id)
          expect(await snapshot(o.id)).toEqual(before)
          expect(await snapshot(guest.id)).toEqual(beforeGuest)
        })

        it("cross-business: business B's customer and order with A's key, and the reverse, get the same 404 (the other business is untouched)", async () => {
          const ob = await order(t.b, cust.b1.id)
          const oa = await order(t.a, cust.a1.id)
          const beforeB = await snapshot(ob.id)
          const beforeA = await snapshot(oa.id)
          const missing = await api.post("/store/returns", retBody({ id: "order_does_not_exist", item: ob.item }, "b"), store(t.a.publishable_key, cust.b1.token))
          const bOnA = await api.post("/store/returns", retBody(ob, "b"), store(t.a.publishable_key, cust.b1.token)) // B's own customer, B's own order, A's key
          const aOnB = await api.post("/store/returns", retBody(oa, "a"), store(t.b.publishable_key, cust.a1.token)) // A's own customer, A's own order, B's key
          expect([bOnA.status, aOnB.status]).toEqual([404, 404])
          expect(bOnA.data).toEqual(missing.data)
          expect(aOnB.data).toEqual(missing.data)
          expect(await snapshot(ob.id)).toEqual(beforeB)
          expect(await snapshot(oa.id)).toEqual(beforeA)
        })

        it("a cancelled order is refused with the same 404", async () => {
          const o = await order(t.a, cust.a1.id)
          await pg().raw(`update "order" set status = 'canceled', canceled_at = now() where id = ?`, [o.id])
          const before = await snapshot(o.id)
          const missing = await api.post("/store/returns", retBody({ id: "order_does_not_exist", item: o.item }, "a"), store(t.a.publishable_key, cust.a1.token))
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a1.token))
          expect(r.status).toBe(404)
          expect(r.data).toEqual(missing.data)
          expect(await snapshot(o.id)).toEqual(before)
        })

        it("a malformed or missing order id is a 4xx and never a lookup of someone's order", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          for (const body of [{ items: [{ id: o.item, quantity: 1 }], return_shipping: { option_id: t.a.return_option_id } }, retBody({ id: "", item: o.item }, "a"), { ...retBody(o, "a"), order_id: [o.id] }, { ...retBody(o, "a"), order_id: { id: o.id } }]) {
            const r = await api.post("/store/returns", body, store(t.a.publishable_key, cust.a1.token))
            expect(r.status).toBeGreaterThanOrEqual(400)
            expect(r.status).toBeLessThan(500)
          }
          expect(await snapshot(o.id)).toEqual(before)
        })
      })

      describe("the owner's valid request", () => {
        it("creates a REQUEST: not received, no stock, no ERP credit event, and the emitter skips it", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a1.token))
          expect([r.status, r.data?.message]).toEqual([200, undefined])
          const snap = await snapshot(o.id)
          expect(snap).toMatchObject({ returns: 1, received_returns: 0, received_qty: 0, erp_returned_for_order: 0, stock: before.stock, reserved: before.reserved, erp_outbox_all: before.erp_outbox_all })
          const { rows: [ret] } = await pg().raw(`select id, status, received_at from "return" where order_id = ? and deleted_at is null`, [o.id])
          expect(ret.received_at).toBeNull()
          expect(["requested", "open"]).toContain(ret.status)
          // Not even a direct call of the ERP emitter (sync ON, business ready) credits a return that was only requested.
          expect(await emitOrderReturned(c(), o.id, ret.id, null, ON)).toEqual({ status: "skipped", reason: "return_not_received" })
          expect(await emitOrderReturned(c(), o.id, ret.id, null, ON)).toEqual({ status: "skipped", reason: "return_not_received" })
          expect((await snapshot(o.id)).erp_returned_for_order).toBe(0)
        })

        it("replay (sequential): repeating the same request never receives, moves stock or credits; the sweep and the emitter stay silent", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const statuses: number[] = []
          for (let i = 0; i < 3; i++) statuses.push((await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a1.token))).status)
          // Medusa's own returnable-quantity check (2 units ordered, 1 per request) answers the third request 400; sequential only, no concurrency claim.
          expect(statuses).toEqual([200, 200, 400])
          const snap = await snapshot(o.id)
          expect(snap).toMatchObject({ received_returns: 0, received_qty: 0, erp_returned_for_order: 0, stock: before.stock, reserved: before.reserved, erp_outbox_all: before.erp_outbox_all })
          const { rows } = await pg().raw(`select id from "return" where order_id = ? and deleted_at is null`, [o.id])
          for (const ret of rows) expect(await emitOrderReturned(c(), o.id, ret.id, null, ON)).toEqual({ status: "skipped", reason: "return_not_received" })
          expect((await snapshot(o.id)).erp_returned_for_order).toBe(0)
        })
      })

      describe("receipt is unchanged (merchant side)", () => {
        it("a platform administrator still receives a requested return; only then does the emitter stop skipping it as not received", async () => {
          const o = await order(t.a, cust.a1.id)
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a1.token))
          expect(r.status).toBe(200)
          const { rows: [ret] } = await pg().raw(`select id from "return" where order_id = ? and deleted_at is null`, [o.id])
          expect((await snapshot(o.id)).received_returns).toBe(0)
          const begin = await api.post(`/admin/returns/${ret.id}/receive`, {}, admin(adminToken))
          expect([begin.status, begin.data?.message]).toEqual([200, undefined])
          const items = await api.post(`/admin/returns/${ret.id}/receive-items`, { items: [{ id: o.item, quantity: 1 }] }, admin(adminToken))
          expect([items.status, items.data?.message]).toEqual([200, undefined])
          expect((await snapshot(o.id)).received_returns).toBe(0) // nothing is received until the confirm
          const confirm = await api.post(`/admin/returns/${ret.id}/receive/confirm`, {}, admin(adminToken))
          expect([confirm.status, confirm.data?.message]).toEqual([200, undefined])
          const after = await snapshot(o.id)
          expect(after.received_returns).toBe(1)
          expect(after.received_qty).toBe(1000)
          const { rows: [done] } = await pg().raw(`select received_at from "return" where id = ?`, [ret.id])
          expect(done.received_at).not.toBeNull()
          // The emitter no longer skips for "not received" (it may hold or skip for its own reasons, e.g. no invoice event yet in this synthetic order).
          expect(await emitOrderReturned(c(), o.id, ret.id, null, ON)).not.toEqual({ status: "skipped", reason: "return_not_received" })
        })
      })
    })
  },
})
