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
      const order = async (tenant: any, customerId: string | null) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", email: "sr@example.com", ...(customerId ? { customer_id: customerId } : {}), items: [{ title: "Widget", quantity: 2, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        const o: any = result
        const raw = (n: number) => JSON.stringify({ value: String(n), precision: 20 })
        await pg().raw(`update order_item set fulfilled_quantity = 2, raw_fulfilled_quantity = ?::jsonb, shipped_quantity = 2, raw_shipped_quantity = ?::jsonb, delivered_quantity = 2, raw_delivered_quantity = ?::jsonb where item_id = ?`, [raw(2), raw(2), raw(2), o.items[0].id])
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
