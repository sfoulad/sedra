import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { createOrderWorkflow, createShippingOptionsWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TenantScope } from "../../src/lib/foulad/scope"
import { setRootContainer } from "../../src/lib/foulad/root-container"

jest.setTimeout(480 * 1000)

/**
 * The content of a public return request (store-return-request-guard.ts), for the order's signed-in OWNER. Real PostgreSQL, real HTTP,
 * SYNTHETIC businesses, customers and orders only.
 *   - another business's return shipping option and stock location are refused with one answer (and the same answer as an unknown id);
 *   - the caller's `return_shipping.price` is never used (the measured case: a caller price of 5000 moved an order's total 22 -> 5022);
 *   - a refused request adds and charges nothing (no return, order change, shipping method, line or total);
 *   - N simultaneous requests for a 2-unit line: the canonical per-order credit lock serialises them, so exactly the returnable units
 *     are accepted, no item is duplicated and the total is not inflated.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("return request content (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      const cust: Record<string, { id: string; token: string }> = {}
      const secret = () => (c().resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret as string
      const bearer = (tok?: string) => (tok ? { authorization: `Bearer ${tok}` } : {})
      const store = (pk: string, tok?: string, extraHeaders: Record<string, string> = {}) => ({ headers: { "x-publishable-api-key": pk, ...bearer(tok), ...extraHeaders }, validateStatus: () => true }) as any
      const dec = (v: unknown) => Math.round(Number(v) * 1000)

      const makeCustomer = async (key: string) => {
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: `rq-${key}-${Date.now()}@example.com`, first_name: key, has_account: true }])
        const [ai] = await c().resolve(Modules.AUTH).createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: cu.email, user_metadata: { email: cu.email, email_verified: true } }], app_metadata: { customer_id: cu.id } }] as any)
        const token = generateJwtToken({ actor_id: cu.id, actor_type: "customer", auth_identity_id: ai.id, app_metadata: { customer_id: cu.id } }, { secret: secret(), expiresIn: "2h" } as any)
        return { id: cu.id as string, token }
      }

      /** A placed order of `customerId` in the business's sales channel with one line of 2 units that is delivered (so it is returnable). */
      const order = async (tenant: any, customerId: string | null) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", email: "rq@example.com", ...(customerId ? { customer_id: customerId } : {}), items: [{ title: "Widget", quantity: 2, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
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
          t[h] = await provisionTenant(c(), { handle: `rq-guard-${h}`, name: `rq-guard-${h}` })
          // A RETURN shipping option for the business (provisioning creates delivery options only), on the business's own service zone and profile.
          const { rows: [so] } = await pg().raw(`select service_zone_id, shipping_profile_id from shipping_option where deleted_at is null and shipping_option_type_id in (select id from shipping_option_type where code like ?) limit 1`, [`rq-guard-${h}-%`])
          const { result } = await createShippingOptionsWorkflow(c()).run({
            input: [{ name: `Return ${h}`, price_type: "flat", provider_id: "manual_manual", service_zone_id: so.service_zone_id, shipping_profile_id: so.shipping_profile_id, type: { label: "Return", description: "Return", code: `rq-guard-return-${h}` }, prices: [{ currency_code: "bhd", amount: 1 }, { region_id: t[h].region_id, amount: 1 }], rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "true", operator: "eq" }] }] as any,
          })
          t[h].return_option_id = (result as any)[0].id
        }
        cust.a1 = await makeCustomer("a1")
        cust.a2 = await makeCustomer("a2")
        cust.b1 = await makeCustomer("b1")
      })


      /** What the customer is charged for return shipping on this order: the sum of its shipping method amounts at the current order version. */
      const shippingSum = async (orderId: string) => dec((await pg().raw(`select coalesce(sum(sm.amount), 0)::text as s from order_shipping os join "order" o on o.id = os.order_id and os.version = o.version join order_shipping_method sm on sm.id = os.shipping_method_id where os.order_id = ? and os.deleted_at is null`, [orderId])).rows[0].s)
      const requestedUnits = async (orderId: string) => dec((await pg().raw(`select coalesce(max(oi.return_requested_quantity), 0)::text as s from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version where oi.order_id = ?`, [orderId])).rows[0].s)
      const lineCount = async (orderId: string) => Number((await pg().raw(`select count(*)::int as n from order_line_item li where li.id in (select item_id from order_item where order_id = ? )`, [orderId])).rows[0].n)

      it("baseline: the owner's own option, no price, no location is a valid request and charges the option's price", async () => {
        const o = await order(t.a, cust.a1.id)
        const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a1.token))
        expect([r.status, r.data?.message]).toEqual([200, undefined])
        expect(await shippingSum(o.id)).toBe(1000)
        expect(await requestedUnits(o.id)).toBe(1000)
      })

      describe("another business's option and location", () => {
        it("a return option of business B on A's order is refused with the same answer as an unknown option, and nothing changes", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const shipBefore = await shippingSum(o.id)
          const foreign = await api.post("/store/returns", retBody(o, "b"), store(t.a.publishable_key, cust.a1.token))
          const unknown = await api.post("/store/returns", { ...retBody(o, "a"), return_shipping: { option_id: "so_does_not_exist" } }, store(t.a.publishable_key, cust.a1.token))
          expect([foreign.status, foreign.data?.error?.details?.reason]).toEqual([400, "return_shipping_option_invalid"])
          expect(foreign.data).toEqual(unknown.data)
          expect(JSON.stringify(foreign.data)).not.toContain(t.b.return_option_id)
          expect(await snapshot(o.id)).toEqual(before)
          expect(await shippingSum(o.id)).toBe(shipBefore)
        })

        it("a stock location of business B (and an unknown location) is refused with one answer; the order's own location is accepted", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const [locB] = await TenantScope.stockLocationIds(c(), t.b.tenant.id)
          const [locA] = await TenantScope.stockLocationIds(c(), t.a.tenant.id)
          expect([locA, locB].every((x) => typeof x === "string" && x.startsWith("sloc_"))).toBe(true)
          const foreign = await api.post("/store/returns", retBody(o, "a", { location_id: locB }), store(t.a.publishable_key, cust.a1.token))
          const unknown = await api.post("/store/returns", retBody(o, "a", { location_id: "sloc_does_not_exist" }), store(t.a.publishable_key, cust.a1.token))
          expect([foreign.status, foreign.data?.error?.details?.reason]).toEqual([400, "return_location_invalid"])
          expect(foreign.data).toEqual(unknown.data)
          expect(await snapshot(o.id)).toEqual(before)
          const own = await api.post("/store/returns", retBody(o, "a", { location_id: locA }), store(t.a.publishable_key, cust.a1.token))
          expect(own.status).toBe(200)
          const { rows: [ret] } = await pg().raw(`select location_id from "return" where order_id = ? and deleted_at is null`, [o.id])
          expect(ret.location_id).toBe(locA)
        })

        it("business B's customer cannot use business A's option on B's order either (the reverse direction)", async () => {
          const o = await order(t.b, cust.b1.id)
          const before = await snapshot(o.id)
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.b.publishable_key, cust.b1.token))
          expect([r.status, r.data?.error?.details?.reason]).toEqual([400, "return_shipping_option_invalid"])
          expect(await snapshot(o.id)).toEqual(before)
        })
      })

      describe("the caller never sets the price (measured: price 5000 moved an order total 22 -> 5022)", () => {
        it("a caller price of 5000, of 0 and of a negative number is ignored: the charge is the option's own price", async () => {
          const prices: any[] = [5000, 0, -5, 0.001]
          const sums: number[] = []
          for (const price of prices) {
            const o = await order(t.a, cust.a1.id)
            const r = await api.post("/store/returns", { ...retBody(o, "a"), return_shipping: { option_id: t.a.return_option_id, price } }, store(t.a.publishable_key, cust.a1.token))
            expect([price, r.status]).toEqual([price, 200])
            sums.push(await shippingSum(o.id))
          }
          const o2 = await order(t.a, cust.a1.id)
          expect((await api.post("/store/returns", retBody(o2, "a"), store(t.a.publishable_key, cust.a1.token))).status).toBe(200)
          const honest = await shippingSum(o2.id)
          expect(honest).toBe(1000)
          expect(sums).toEqual(prices.map(() => honest))
        })
      })

      describe("a refused request adds and charges nothing", () => {
        it("more than the returnable units, an item of another order and no items: refused 400, no return, change, shipping method, line or charge", async () => {
          const o = await order(t.a, cust.a1.id)
          const other = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const lines = await lineCount(o.id)
          const cases: Array<[string, any, string]> = [
            ["3 of 2", { items: [{ id: o.item, quantity: 3 }] }, "return_quantity_exceeded"],
            ["1 + 2 of 2 in one body", { items: [{ id: o.item, quantity: 1 }, { id: o.item, quantity: 2 }] }, "return_quantity_exceeded"],
            ["item of another order", { items: [{ id: other.item, quantity: 1 }] }, "return_item_not_in_order"],
          ]
          for (const [name, extra, reason] of cases) {
            const r = await api.post("/store/returns", retBody(o, "a", extra), store(t.a.publishable_key, cust.a1.token))
            expect([name, r.status, r.data?.error?.details?.reason]).toEqual([name, 400, reason])
            expect(await snapshot(o.id)).toEqual(before)
            expect(await shippingSum(o.id)).toBe(0)
            expect(await lineCount(o.id)).toBe(lines)
          }
          // an empty items list never reaches the handler either
          const empty = await api.post("/store/returns", retBody(o, "a", { items: [] }), store(t.a.publishable_key, cust.a1.token))
          expect(empty.status).toBeGreaterThanOrEqual(400)
          expect(await snapshot(o.id)).toEqual(before)
          expect(await shippingSum(o.id)).toBe(0)
        })

        it("the units are used up: the third single-unit request on a 2-unit line is refused and adds no charge", async () => {
          const o = await order(t.a, cust.a1.id)
          const statuses: number[] = []
          for (let i = 0; i < 3; i++) statuses.push((await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a1.token))).status)
          expect(statuses).toEqual([200, 200, 400])
          expect(await shippingSum(o.id)).toBe(2000)
          expect(await requestedUnits(o.id)).toBe(2000)
          expect((await snapshot(o.id)).returns).toBe(2)
        })
      })

      describe("simultaneous requests for one order", () => {
        it("N parallel single-unit requests on a 2-unit line: exactly the returnable units are accepted, nothing is duplicated, the total is not inflated", async () => {
          const N = 4
          for (const round of [1, 2]) {
            const o = await order(t.a, cust.a1.id)
            const lines = await lineCount(o.id)
            const rs = await Promise.all(Array.from({ length: N }, () => api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a1.token))))
            const ok = rs.filter((r) => r.status === 200).length
            const refused = rs.filter((r) => r.status === 400 && r.data?.error?.details?.reason === "return_quantity_exceeded").length
            const busy = rs.filter((r) => r.status === 409 && r.data?.error?.details?.reason === "refund_in_progress").length
            expect([round, ok + refused + busy]).toEqual([round, N]) // nothing else (no 500, no unlocked duplicate)
            expect(ok).toBeLessThanOrEqual(2)
            expect(ok).toBeGreaterThanOrEqual(1)
            if (busy === 0) expect([round, ok]).toEqual([round, 2])
            const snap = await snapshot(o.id)
            expect(snap.returns).toBe(ok)
            expect(await requestedUnits(o.id)).toBe(ok * 1000)
            expect(await shippingSum(o.id)).toBe(ok * 1000) // the total is not inflated: one option price per accepted request
            expect(await lineCount(o.id)).toBe(lines) // no duplicated items
            expect(snap.received_returns).toBe(0)
            expect(snap.erp_outbox_all).toBe(0)
          }
        })
      })
    })
  },
})
