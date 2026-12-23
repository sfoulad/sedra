import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { createOrderWorkflow, createShippingOptionsWorkflow, createStockLocationsWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderReturned } from "../../src/lib/foulad/erp/emit"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { setRootContainer } from "../../src/lib/foulad/root-container"
import { withOrderCreditLock } from "../../src/lib/foulad/order-credit-lock"
import { compensateOrphanReturnShipping } from "../../src/lib/foulad/store-return-guard"

jest.setTimeout(480 * 1000)

/**
 * Storefront return requests are authenticated and owner-bound; physical receipt stays with the merchant (owner decision 2026-12-23).
 * Real PostgreSQL, real HTTP, SYNTHETIC businesses, customers and orders only (nothing is delivered anywhere).
 *
 * POST /store/returns (Medusa's stock route is unauthenticated by design; store-return-guard.ts closes it):
 *   anonymous refused; another customer's order, another business's order and a missing order are the SAME opaque 404; receive_now is
 *   refused for everyone (owner included) and changes nothing; the owner's valid request still succeeds and stays a REQUEST (no receipt,
 *   no ERP credit event, no stock).
 * Receipt confirmation (/admin/returns/:id/receive*, receive-items, dismiss-items, receive/confirm) is reachable only by a platform
 * administrator (platformAdminGuard on /admin*): a customer token, an anonymous caller and a merchant user who is not a platform
 * administrator are refused and nothing changes; the authorised path still works and only then is the ERP credit event producible.
 */
const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("storefront return security (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      const cust: Record<string, { id: string; token: string }> = {}
      let adminToken = ""
      let merchantToken = "" // a merchant user (owner of business A) who is NOT a platform administrator
      const secret = () => (c().resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret as string
      const bearer = (tok?: string) => (tok ? { authorization: `Bearer ${tok}` } : {})
      const store = (pk: string, tok?: string) => ({ headers: { "x-publishable-api-key": pk, ...bearer(tok) }, validateStatus: () => true }) as any
      const admin = (tok?: string) => ({ headers: bearer(tok), validateStatus: () => true }) as any
      const dec = (v: unknown) => Math.round(Number(v) * 1000)

      const makeCustomer = async (key: string) => {
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: `sr-${key}-${Date.now()}@example.com`, first_name: key, has_account: true }])
        const [ai] = await c().resolve(Modules.AUTH).createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: cu.email, user_metadata: { email: cu.email, email_verified: true } }], app_metadata: { customer_id: cu.id } }] as any)
        const token = generateJwtToken({ actor_id: cu.id, actor_type: "customer", auth_identity_id: ai.id, app_metadata: { customer_id: cu.id } }, { secret: secret(), expiresIn: "2h" } as any)
        return { id: cu.id as string, token }
      }

      /** A placed order of `customerId` in the business's sales channel with one line of 2 units that is delivered (so it is returnable). */
      const order = async (tenant: any, customerId: string | null, qty = 2) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", email: "sr@example.com", ...(customerId ? { customer_id: customerId } : {}), items: [{ title: "Widget", quantity: qty, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        const o: any = result
        const raw = (n: number) => JSON.stringify({ value: String(n), precision: 20 })
        await pg().raw(`update order_item set fulfilled_quantity = ?, raw_fulfilled_quantity = ?::jsonb, shipped_quantity = ?, raw_shipped_quantity = ?::jsonb, delivered_quantity = ?, raw_delivered_quantity = ?::jsonb where item_id = ?`, [qty, raw(qty), qty, raw(qty), qty, raw(qty), o.items[0].id])
        return { id: o.id as string, item: o.items[0].id as string }
      }
      const retBody = (o: { id: string; item: string }, tenantKey: string, extra: any = {}) => ({ order_id: o.id, items: [{ id: o.item, quantity: 1 }], return_shipping: { option_id: t[tenantKey].return_option_id }, ...extra })

      const snapshot = async (orderId: string) => {
        const q = async (sql: string, args: any[]) => (await pg().raw(sql, args)).rows[0]
        return {
          returns: Number((await q(`select count(*)::int as n from "return" where order_id = ? and deleted_at is null`, [orderId])).n),
          received_returns: Number((await q(`select count(*)::int as n from "return" where order_id = ? and deleted_at is null and (received_at is not null or status in ('received', 'partially_received'))`, [orderId])).n),
          received_qty: dec((await q(`select coalesce(sum(return_received_quantity), 0)::text as s from order_item where order_id = ?`, [orderId])).s),
          erp_returned: Number((await q(`select count(*)::int as n from foulad_erp_outbox where deleted_at is null and type = 'order.returned' and payload->>'order_id' = ?`, [orderId])).n),
          order_status: (await q(`select status from "order" where id = ?`, [orderId])).status as string,
          // Everything else a return request writes: a refused request must leave ALL of it as it was (Guardian R3: it used to leave a charged shipping method).
          total: String((await (c().resolve(ContainerRegistrationKeys.QUERY) as any).graph({ entity: "order", fields: ["id", "total"], filters: { id: orderId } })).data[0].total),
          shipping_methods: Number((await q(`select count(distinct os.shipping_method_id)::int as n from order_shipping os join order_shipping_method sm on sm.id = os.shipping_method_id and sm.deleted_at is null where os.order_id = ? and os.deleted_at is null`, [orderId])).n),
          order_changes: Number((await q(`select count(*)::int as n from order_change where order_id = ? and deleted_at is null`, [orderId])).n),
          change_actions: Number((await q(`select count(*)::int as n from order_change_action where order_id = ? and deleted_at is null`, [orderId])).n),
          requested_qty: dec((await q(`select coalesce(sum(return_requested_quantity), 0)::text as s from order_item where order_id = ?`, [orderId])).s),
          order_items: Number((await q(`select count(distinct item_id)::int as n from order_item where order_id = ? and deleted_at is null`, [orderId])).n),
          fulfillments: Number((await q(`select count(*)::int as n from fulfillment where deleted_at is null`, [])).n),
          stock: JSON.stringify((await pg().raw(`select coalesce(sum(stocked_quantity), 0)::text as stocked, coalesce(sum(reserved_quantity), 0)::text as reserved from inventory_level`)).rows[0]),
          outbox: Number((await q(`select count(*)::int as n from foulad_erp_outbox where deleted_at is null`, [])).n),
        }
      }
      const NOTHING = { returns: 0, received_returns: 0, received_qty: 0, erp_returned: 0 }
      const expectUnchangedFrom = async (orderId: string, before: any) => expect(await snapshot(orderId)).toEqual(before)

      beforeAll(async () => {
        setRootContainer(c())
        for (const h of ["a", "b"]) {
          t[h] = await provisionTenant(c(), { handle: `store-ret-${h}`, name: `store-ret-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
          // A RETURN shipping option for the business (provisioning creates delivery options only), on the business's own service zone and profile.
          const { rows: [so] } = await pg().raw(`select service_zone_id, shipping_profile_id from shipping_option where deleted_at is null and shipping_option_type_id in (select id from shipping_option_type where code like ?) limit 1`, [`store-ret-${h}-%`])
          const { result } = await createShippingOptionsWorkflow(c()).run({
            input: [{ name: `Return ${h}`, price_type: "flat", provider_id: "manual_manual", service_zone_id: so.service_zone_id, shipping_profile_id: so.shipping_profile_id, type: { label: "Return", description: "Return", code: `store-ret-return-${h}` }, prices: [{ currency_code: "bhd", amount: 1 }, { region_id: t[h].region_id, amount: 1 }], rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "true", operator: "eq" }] }] as any,
          })
          t[h].return_option_id = (result as any)[0].id
        }
        cust.a1 = await makeCustomer("a1")
        cust.a2 = await makeCustomer("a2")
        cust.b1 = await makeCustomer("b1")

        const userSvc = c().resolve(Modules.USER)
        const [pa] = await userSvc.createUsers([{ email: `sr-admin-${Date.now()}@example.com` }])
        await (c().resolve(TENANT_MODULE) as any).createPlatformAdmins({ user_id: pa.id })
        const [mu] = await userSvc.createUsers([{ email: `sr-merchant-${Date.now()}@example.com` }])
        await (c().resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: t.a.tenant.id, actor_type: "user", actor_id: mu.id, role: "owner" }])
        const userToken = (id: string) => generateJwtToken({ actor_id: id, actor_type: "user", auth_identity_id: "", app_metadata: { user_id: id } }, { secret: secret(), expiresIn: "2h" } as any)
        adminToken = userToken(pa.id)
        merchantToken = userToken(mu.id)
      })

      it("baseline: the fixture is a valid return (the owner's own request below only fails for the reasons these tests name)", async () => {
        expect(t.a.return_option_id).toMatch(/^so_/)
        const o = await order(t.a, cust.a1.id)
        expect(await snapshot(o.id)).toMatchObject(NOTHING)
      })

      describe("POST /store/returns: authentication, ownership, tenant isolation", () => {
        it("anonymous (publishable key only, no customer token) is refused 401 and nothing changes", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key))
          expect(r.status).toBe(401)
          await expectUnchangedFrom(o.id, before)
        })

        it("a platform administrator's USER token is not a customer: refused 401, nothing changes", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, adminToken))
          expect(r.status).toBe(401)
          await expectUnchangedFrom(o.id, before)
        })

        it("another customer's order is refused with the SAME 404 as an order that does not exist", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const foreign = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a2.token))
          const missing = await api.post("/store/returns", retBody({ id: "order_does_not_exist", item: o.item }, "a"), store(t.a.publishable_key, cust.a2.token))
          const guest = await order(t.a, null) // a guest order (no customer) is nobody's to return here
          const guestRes = await api.post("/store/returns", retBody(guest, "a"), store(t.a.publishable_key, cust.a2.token))
          expect([foreign.status, missing.status, guestRes.status]).toEqual([404, 404, 404])
          expect(foreign.data).toEqual(missing.data)
          expect(guestRes.data).toEqual(missing.data)
          expect(JSON.stringify(foreign.data)).not.toContain(o.id)
          await expectUnchangedFrom(o.id, before)
          expect((await snapshot(guest.id)).returns).toBe(0)
        })

        it("cross-business: a customer and order of business B with business A's publishable key (and the reverse) are refused with the same 404", async () => {
          const ob = await order(t.b, cust.b1.id)
          const oa = await order(t.a, cust.a1.id)
          const missing = await api.post("/store/returns", retBody({ id: "order_does_not_exist", item: ob.item }, "b"), store(t.a.publishable_key, cust.b1.token))
          const bOnA = await api.post("/store/returns", retBody(ob, "b"), store(t.a.publishable_key, cust.b1.token)) // B's own customer, B's own order, A's key
          const aOnB = await api.post("/store/returns", retBody(oa, "a"), store(t.b.publishable_key, cust.a1.token)) // A's own customer, A's own order, B's key
          expect([bOnA.status, aOnB.status]).toEqual([404, 404])
          expect(bOnA.data).toEqual(missing.data)
          expect(aOnB.data).toEqual(missing.data)
          expect((await snapshot(ob.id)).returns).toBe(0)
          expect((await snapshot(oa.id)).returns).toBe(0)
        })

        it("a cancelled order is refused with the same 404", async () => {
          const o = await order(t.a, cust.a1.id)
          await pg().raw(`update "order" set status = 'canceled', canceled_at = now() where id = ?`, [o.id])
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a1.token))
          expect(r.status).toBe(404)
          expect((await snapshot(o.id)).returns).toBe(0)
        })

        it("receive_now is refused 403 for the order's OWNER, for anyone else and for anonymous, before any lookup, and changes nothing (a non-boolean value is a 400)", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const owner = await api.post("/store/returns", retBody(o, "a", { receive_now: true }), store(t.a.publishable_key, cust.a1.token))
          const other = await api.post("/store/returns", retBody(o, "a", { receive_now: true }), store(t.a.publishable_key, cust.a2.token))
          const anon = await api.post("/store/returns", retBody(o, "a", { receive_now: true }), store(t.a.publishable_key))
          const unknownOrder = await api.post("/store/returns", retBody({ id: "order_does_not_exist", item: o.item }, "a", { receive_now: true }), store(t.a.publishable_key, cust.a2.token))
          const asString = await api.post("/store/returns", retBody(o, "a", { receive_now: "true" }), store(t.a.publishable_key, cust.a1.token))
          for (const r of [owner, other, anon, unknownOrder]) expect([r.status, r.data?.error?.details?.reason]).toEqual([403, "receive_not_allowed"])
          expect(asString.status).toBe(400) // not a boolean: Medusa's own body validator refuses it before the guard (still a 4xx, nothing changes)
          await expectUnchangedFrom(o.id, before)
        })

        it("the owner's valid request for their own order still succeeds and stays a REQUEST: not received, no stock, no ERP credit event", async () => {
          const o = await order(t.a, cust.a1.id)
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a1.token))
          expect([r.status, r.data?.message]).toEqual([200, undefined])
          const snap = await snapshot(o.id)
          expect(snap).toMatchObject({ returns: 1, received_returns: 0, received_qty: 0, erp_returned: 0 })
          const { rows: [ret] } = await pg().raw(`select id, status, received_at from "return" where order_id = ? and deleted_at is null`, [o.id])
          expect(ret.received_at).toBeNull()
          expect(["requested", "open"]).toContain(ret.status)
          // Not even a direct call of the ERP emitter (sync ON, business ready) produces a credit event for a return that was only requested.
          expect(await emitOrderReturned(c(), o.id, ret.id, null, ON)).toEqual({ status: "skipped", reason: "return_not_received" })
          expect(await emitOrderReturned(c(), o.id, ret.id, null, ON)).toEqual({ status: "skipped", reason: "return_not_received" })
          expect((await snapshot(o.id)).erp_returned).toBe(0)
        })
      })

      describe("return shipping option, price, location, quantity and what a refused request leaves (Guardian R3 blockers 1-4)", () => {
        const call = (o: { id: string; item: string }, body: any, who = cust.a1, tenantKey = "a") => api.post("/store/returns", { order_id: o.id, items: [{ id: o.item, quantity: 1 }], return_shipping: { option_id: t[tenantKey].return_option_id }, ...body }, store(t[tenantKey].publishable_key, who.token))
        const refused = async (o: { id: string; item: string }, body: any, status: number, reason: string | undefined, extra: Record<string, unknown> = {}) => {
          const before = await snapshot(o.id)
          const r = await call(o, body)
          expect([r.status, r.data?.error?.details?.reason]).toEqual([status, reason])
          for (const [k, v] of Object.entries(extra)) expect((r.data?.error?.details as any)?.[k]).toEqual(v)
          // The order, its total, its shipping methods, order changes, stock and the ERP outbox are exactly as before the refused request.
          expect(await snapshot(o.id)).toEqual(before)
          return r
        }
        /** A return option of a business with its own price (the provisioning creates delivery options only). */
        const returnOption = async (key: "a" | "b", opts: { amount: number; enabled?: boolean; isReturn?: boolean; serviceZoneId?: string; code: string }) => {
          const { rows: [so] } = await pg().raw(`select service_zone_id, shipping_profile_id from shipping_option where deleted_at is null and shipping_option_type_id in (select id from shipping_option_type where code like ?) limit 1`, [`store-ret-${key}-%`])
          const { result } = await createShippingOptionsWorkflow(c()).run({
            input: [{ name: opts.code, price_type: "flat", provider_id: "manual_manual", service_zone_id: opts.serviceZoneId ?? so.service_zone_id, shipping_profile_id: so.shipping_profile_id, type: { label: opts.code, description: opts.code, code: opts.code }, prices: [{ currency_code: "bhd", amount: opts.amount }, { region_id: t[key].region_id, amount: opts.amount }], rules: [{ attribute: "enabled_in_store", value: String(opts.enabled ?? true), operator: "eq" }, { attribute: "is_return", value: String(opts.isReturn ?? true), operator: "eq" }] }] as any,
          })
          return (result as any)[0].id as string
        }

        it("POSITIVE CONTROL: the owner's valid request with the business's own return option works, the order total moves by exactly that option's price, and the fulfillment sits at the business's own stock location", async () => {
          const priced = await returnOption("a", { amount: 2.5, code: "store-ret-priced-a" })
          for (const [optionId, price] of [[t.a.return_option_id, 1000], [priced, 2500]] as Array<[string, number]>) {
            const o = await order(t.a, cust.a1.id)
            const before = await snapshot(o.id)
            const r = await call(o, { return_shipping: { option_id: optionId } })
            expect([r.status, r.data?.message]).toEqual([200, undefined])
            const after = await snapshot(o.id)
            expect(dec(after.total) - dec(before.total)).toBe(price)
            expect([after.returns, after.shipping_methods, after.order_changes, after.requested_qty]).toEqual([1, 1, 1, 1000])
            const { rows: [m] } = await pg().raw(`select sm.shipping_option_id, sm.amount::text as amount from order_shipping os join order_shipping_method sm on sm.id = os.shipping_method_id where os.order_id = ? and os.deleted_at is null`, [o.id])
            expect([m.shipping_option_id, dec(m.amount)]).toEqual([optionId, price])
            const { rows: [f] } = await pg().raw(`select location_id from fulfillment where deleted_at is null order by created_at desc limit 1`)
            expect(f.location_id).toBe(t.a.stock_location_id)
          }
        })

        it("blocker 1: another business's return option (and location) is refused identically to a missing option, whoever owns the order, and nothing changes", async () => {
          const o = await order(t.a, cust.a1.id)
          const foreign = await refused(o, { return_shipping: { option_id: t.b.return_option_id } }, 400, "return_shipping_option_unavailable")
          const missing = await refused(o, { return_shipping: { option_id: "so_does_not_exist" } }, 400, "return_shipping_option_unavailable")
          expect(foreign.data).toEqual(missing.data) // an id of another business cannot be told from a missing one
          expect(JSON.stringify(foreign.data)).not.toContain(t.b.return_option_id)
          // The reverse: business B's customer with B's key cannot use A's option either.
          const ob = await order(t.b, cust.b1.id)
          const before = await snapshot(ob.id)
          const r = await api.post("/store/returns", { order_id: ob.id, items: [{ id: ob.item, quantity: 1 }], return_shipping: { option_id: t.a.return_option_id } }, store(t.b.publishable_key, cust.b1.token))
          expect([r.status, r.data?.error?.details?.reason]).toEqual([400, "return_shipping_option_unavailable"])
          expect(await snapshot(ob.id)).toEqual(before)
        })

        it("blocker 1: a delivery option, a disabled return option and a return option on a stock location of the business that is NOT linked to the order's channel are refused the same way", async () => {
          const o = await order(t.a, cust.a1.id)
          const { rows: [deliv] } = await pg().raw(`select so.id from shipping_option so join shipping_option_type sot on sot.id = so.shipping_option_type_id where so.deleted_at is null and sot.code = 'store-ret-a-standard' limit 1`)
          await refused(o, { return_shipping: { option_id: deliv.id } }, 400, "return_shipping_option_unavailable")
          const disabled = await returnOption("a", { amount: 1, enabled: false, code: "store-ret-disabled-a" })
          await refused(o, { return_shipping: { option_id: disabled } }, 400, "return_shipping_option_unavailable")
          // A second stock location of business A (linked to A, not to the order's sales channel) with its own fulfillment set and a return option.
          const link: any = c().resolve(ContainerRegistrationKeys.LINK)
          const { result: [loc2] } = await createStockLocationsWorkflow(c()).run({ input: { locations: [{ name: "A second warehouse", address: { city: "Manama", country_code: "BH", address_1: "" }, metadata: { foulad_tenant_id: t.a.tenant.id, kind: "warehouse" } }] } })
          await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: loc2.id }, [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" } })
          const fset = await c().resolve(Modules.FULFILLMENT).createFulfillmentSets({ name: "A second set", type: "shipping", service_zones: [{ name: "A second zone", geo_zones: [{ country_code: "bh", type: "country" }] }] })
          await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: loc2.id }, [Modules.FULFILLMENT]: { fulfillment_set_id: fset.id } })
          await link.create({ foulad_tenant: { foulad_tenant_id: t.a.tenant.id }, [Modules.STOCK_LOCATION]: { stock_location_id: loc2.id } })
          const otherChannel = await returnOption("a", { amount: 1, serviceZoneId: fset.service_zones[0].id, code: "store-ret-otherchannel-a" })
          await refused(o, { return_shipping: { option_id: otherChannel } }, 400, "return_shipping_option_unavailable")
          // Linking that location to the order's channel makes the same option usable: the channel link is the rule, not an accident of the fixture.
          await link.create({ [Modules.SALES_CHANNEL]: { sales_channel_id: t.a.sales_channel_id }, [Modules.STOCK_LOCATION]: { stock_location_id: loc2.id } })
          const ok = await call(o, { return_shipping: { option_id: otherChannel } })
          expect(ok.status).toBe(200)
        })

        it("blocker 1 (tenant check on its own): a stock location of ANOTHER business that was wrongly linked to this order's sales channel is still refused", async () => {
          const o = await order(t.a, cust.a1.id)
          const link: any = c().resolve(ContainerRegistrationKeys.LINK)
          const pair = { [Modules.SALES_CHANNEL]: { sales_channel_id: t.a.sales_channel_id }, [Modules.STOCK_LOCATION]: { stock_location_id: t.b.stock_location_id } }
          await link.create(pair)
          try {
            await refused(o, { return_shipping: { option_id: t.b.return_option_id } }, 400, "return_shipping_option_unavailable")
          } finally { await link.dismiss(pair) }
        })

        it("blocker 2: the customer cannot set return_shipping.price (not 5000, not 0 to waive the fee, not negative) and nothing changes", async () => {
          const o = await order(t.a, cust.a1.id)
          for (const price of [5000, 0, -5, 0.001]) await refused(o, { return_shipping: { option_id: t.a.return_option_id, price } }, 400, "return_field_not_allowed", { field: "return_shipping.price" })
        })

        it("blocker 1+2: a caller-set location_id (the business's own, another business's, anything) and every other money or location field is refused, nothing changes", async () => {
          const o = await order(t.a, cust.a1.id)
          await refused(o, { location_id: t.b.stock_location_id }, 400, "return_field_not_allowed", { field: "location_id" })
          await refused(o, { location_id: t.a.stock_location_id }, 400, "return_field_not_allowed", { field: "location_id" })
          // A field that is not in Medusa's schema at the top level is refused by Medusa's own strict body validator (400 invalid_data) before this guard.
          for (const extra of [{ refund_amount: 9999 }, { created_by: "user_x" }, { additional_data: { x: 1 } }, { metadata: { a: 1 } }]) {
            const before = await snapshot(o.id)
            const r = await call(o, extra)
            expect([JSON.stringify(extra), r.status, r.data?.type]).toEqual([JSON.stringify(extra), 400, "invalid_data"])
            expect(await snapshot(o.id)).toEqual(before)
          }
          // Nested unknown fields are STRIPPED silently by Medusa's validator (return_shipping and items are not strict): this guard refuses them instead.
          await refused(o, { return_shipping: { option_id: t.a.return_option_id, custom_amount: 0 } }, 400, "return_field_not_allowed", { field: "return_shipping.custom_amount" })
          await refused(o, { return_shipping: { option_id: t.a.return_option_id, labels: [] } }, 400, "return_field_not_allowed", { field: "return_shipping.labels" })
          await refused(o, { items: [{ id: o.item, quantity: 1, unit_price: 0 }] }, 400, "return_field_not_allowed", { field: "items[0].unit_price" })
          await refused(o, { items: [{ id: o.item, quantity: 1, custom_price: 0 }] }, 400, "return_field_not_allowed", { field: "items[0].custom_price" })
          // A null location is "none chosen": the request is valid and the business's own location is used.
          expect((await call(o, { location_id: null })).status).toBe(200)
        })

        it("blocker 4: a quantity above what is returnable is refused 409 BEFORE any write: no shipping method, no total change, no order change (it used to leave a charged shipping method: 22 -> 23)", async () => {
          const o = await order(t.a, cust.a1.id)
          await refused(o, { items: [{ id: o.item, quantity: 3 }] }, 409, "return_quantity_exceeds_returnable", { requested: "3", returnable: "2" })
          await refused(o, { items: [{ id: o.item, quantity: 1 }, { id: o.item, quantity: 2 }] }, 409, "return_quantity_exceeds_returnable") // duplicates are summed
          await refused(o, { items: [{ id: "ordli_not_on_this_order", quantity: 1 }] }, 400, "return_item_not_in_order")
          const ok = await call(o, { items: [{ id: o.item, quantity: 2 }] })
          expect(ok.status).toBe(200)
          // Everything is requested now: one more unit is refused and leaves the (already requested) order exactly as it was.
          await refused(o, { items: [{ id: o.item, quantity: 1 }] }, 409, "return_quantity_exceeds_returnable", { returnable: "0" })
        })

        it("blocker 4: every refusal reason leaves the order, its total, shipping methods, changes, stock and the ERP outbox untouched (ownership, tenant, receive_now, option, price, location, quantity)", async () => {
          const o = await order(t.a, cust.a1.id)
          const before = await snapshot(o.id)
          const attempts: Array<[string, () => Promise<any>]> = [
            ["anonymous", () => api.post("/store/returns", { order_id: o.id, items: [{ id: o.item, quantity: 1 }], return_shipping: { option_id: t.a.return_option_id } }, store(t.a.publishable_key))],
            ["another customer", () => call(o, {}, cust.a2)],
            ["another business's key", () => call(o, {}, cust.a1, "b")],
            ["receive_now", () => call(o, { receive_now: true })],
            ["foreign option", () => call(o, { return_shipping: { option_id: t.b.return_option_id } })],
            ["price", () => call(o, { return_shipping: { option_id: t.a.return_option_id, price: 5000 } })],
            ["location", () => call(o, { location_id: t.b.stock_location_id })],
            ["quantity", () => call(o, { items: [{ id: o.item, quantity: 99 }] })],
            ["empty items", () => call(o, { items: [] })],
            ["no shipping", () => api.post("/store/returns", { order_id: o.id, items: [{ id: o.item, quantity: 1 }] }, store(t.a.publishable_key, cust.a1.token))],
          ]
          for (const [name, fire] of attempts) {
            const r = await fire()
            expect([name, r.status >= 400 && r.status < 500]).toEqual([name, true])
            expect([name, await snapshot(o.id)]).toEqual([name, before])
          }
        })

        it("blocker 3: 3 concurrent requests for the SAME single item are serialised: exactly one succeeds, the others are refused 409 with nothing written, the total moves once", async () => {
          for (let k = 0; k < Number(process.env.SEDRA_CREDIT_RUNS ?? 3); k++) {
            const o = await order(t.a, cust.a1.id, 1)
            const before = await snapshot(o.id)
            const results = await Promise.all([0, 1, 2].map(() => call(o, {})))
            const ok = results.filter((r) => r.status === 200)
            const refusedRes = results.filter((r) => r.status !== 200)
            expect(ok).toHaveLength(1)
            for (const r of refusedRes) expect([r.status, ["return_quantity_exceeds_returnable", "refund_in_progress"].includes(r.data?.error?.details?.reason)]).toEqual([409, true])
            const after = await snapshot(o.id)
            expect([after.returns, after.order_changes, after.shipping_methods, after.requested_qty, after.order_items]).toEqual([1, 1, 1, 1000, before.order_items])
            expect(dec(after.total) - dec(before.total)).toBe(1000) // ONE return shipping charge, never three
          }
        })

        it("the lock is taken AFTER the ownership check: with the order's key held, anonymous and foreign callers are answered at once (401/404), the owner waits", async () => {
          const o = await order(t.a, cust.a1.id)
          let release!: () => void
          const gate = new Promise<void>((r) => { release = r })
          let acquired = false
          const held = withOrderCreditLock(c(), t.a.tenant.id, [o.id], async () => { acquired = true; await gate }, { waitMs: 20000 })
          for (let i = 0; i < 100 && !acquired; i++) await new Promise((r) => setTimeout(r, 50))
          expect(acquired).toBe(true)
          try {
            const PENDING = Symbol("pending")
            const within = (p: Promise<any>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(PENDING), ms))])
            const anon: any = await within(api.post("/store/returns", { order_id: o.id, items: [{ id: o.item, quantity: 1 }], return_shipping: { option_id: t.a.return_option_id } }, store(t.a.publishable_key)), 2500)
            const foreign: any = await within(call(o, {}, cust.a2), 2500)
            expect([anon === PENDING ? "pending" : anon.status, foreign === PENDING ? "pending" : foreign.status]).toEqual([401, 404])
            const before = await snapshot(o.id)
            const owner = call(o, {})
            expect(await within(owner, 1500)).toBe(PENDING)
            expect(await snapshot(o.id)).toEqual(before) // waiting: nothing written
            release()
            await held
            expect((await owner).status).toBe(200)
          } finally { release(); await held.catch(() => {}) }
        })

        it("defence in depth: a return shipping method that Medusa inserted and left behind (no return) is removed, a real return's shipping method and the total of a valid return are not", async () => {
          const o = await order(t.a, cust.a1.id)
          expect((await call(o, { items: [{ id: o.item, quantity: 1 }] })).status).toBe(200)
          const mid = await snapshot(o.id)
          // Exactly what Medusa does on a refused request: createReturn inserts the shipping method, then fails on the quantity (Medusa's own rule).
          const orderSvc: any = c().resolve(Modules.ORDER)
          await expect(orderSvc.createReturn({ order_id: o.id, requested_at: new Date(), items: [{ id: o.item, quantity: 5 }], shipping_method: { name: "orphan", order_id: o.id, shipping_option_id: t.a.return_option_id, amount: 1, is_tax_inclusive: false, data: {}, tax_lines: [], adjustments: [] } })).rejects.toThrow()
          const orphaned = await snapshot(o.id)
          expect(orphaned.shipping_methods).toBe(mid.shipping_methods + 1) // the leak this guard prevents (and compensates if it ever happens)
          expect(dec(orphaned.total)).toBe(dec(mid.total) + 1000)
          const removed = await compensateOrphanReturnShipping(c(), o.id)
          expect(removed).toHaveLength(1)
          expect(await snapshot(o.id)).toEqual(mid)
          expect(await compensateOrphanReturnShipping(c(), o.id)).toEqual([]) // idempotent, and the real return's method stays
        })
      })

      describe("receipt confirmation is merchant-only", () => {
        /** A return REQUESTED by the owner through the storefront (the only way a customer can create one). */
        const requested = async () => {
          const o = await order(t.a, cust.a1.id)
          const r = await api.post("/store/returns", retBody(o, "a"), store(t.a.publishable_key, cust.a1.token))
          expect(r.status).toBe(200)
          const { rows: [ret] } = await pg().raw(`select id from "return" where order_id = ? and deleted_at is null`, [o.id])
          return { o, returnId: ret.id as string }
        }
        const RECEIPT_ROUTES = (id: string, item: string): Array<[string, any]> => [
          [`/admin/returns/${id}/receive`, {}],
          [`/admin/returns/${id}/receive-items`, { items: [{ id: item, quantity: 1 }] }],
          [`/admin/returns/${id}/dismiss-items`, { items: [{ id: item, quantity: 1 }] }],
          [`/admin/returns/${id}/receive/confirm`, {}],
        ]

        it("a customer token, an anonymous caller and a merchant user who is not a platform administrator are refused on every receipt route, and nothing changes", async () => {
          const { o, returnId } = await requested()
          const before = await snapshot(o.id)
          const callers: Array<[string, any, number[]]> = [
            ["customer (the order's owner)", admin(cust.a1.token), [401, 403]],
            ["anonymous", admin(), [401]],
            ["merchant user, not a platform administrator", admin(merchantToken), [403]],
          ]
          for (const [who, cfg, statuses] of callers) {
            for (const [path, body] of RECEIPT_ROUTES(returnId, o.item)) {
              const r = await api.post(path, body, cfg)
              expect([who, path, statuses.includes(r.status)]).toEqual([who, path, true])
            }
          }
          await expectUnchangedFrom(o.id, before)
          const { rows: [ret] } = await pg().raw(`select status, received_at from "return" where id = ?`, [returnId])
          expect(ret.received_at).toBeNull()
        })

        it("the authorised path (platform administrator) still receives the return; only then is the ERP credit event producible", async () => {
          const { o, returnId } = await requested()
          expect((await snapshot(o.id)).received_returns).toBe(0)
          const begin = await api.post(`/admin/returns/${returnId}/receive`, {}, admin(adminToken))
          expect([begin.status, begin.data?.message]).toEqual([200, undefined])
          const items = await api.post(`/admin/returns/${returnId}/receive-items`, { items: [{ id: o.item, quantity: 1 }] }, admin(adminToken))
          expect([items.status, items.data?.message]).toEqual([200, undefined])
          expect((await snapshot(o.id)).received_returns).toBe(0) // nothing is received until the confirm
          const confirm = await api.post(`/admin/returns/${returnId}/receive/confirm`, {}, admin(adminToken))
          expect([confirm.status, confirm.data?.message]).toEqual([200, undefined])
          const after = await snapshot(o.id)
          expect(after.received_returns).toBe(1)
          expect(after.received_qty).toBe(1000)
          const { rows: [ret] } = await pg().raw(`select received_at from "return" where id = ?`, [returnId])
          expect(ret.received_at).not.toBeNull()
          // The emitter no longer skips for "not received" (it may hold or skip for its own reasons, e.g. no invoice event yet in this synthetic order).
          const e = await emitOrderReturned(c(), o.id, returnId, null, ON)
          expect(e).not.toEqual({ status: "skipped", reason: "return_not_received" })
        })
      })
    })
  },
})
