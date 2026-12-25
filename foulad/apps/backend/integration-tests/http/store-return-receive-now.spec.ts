import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { createOrderWorkflow, createShippingOptionsWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { setRootContainer } from "../../src/lib/foulad/root-container"

jest.setTimeout(480 * 1000)

/**
 * The public POST /store/returns never receives a return (lib/foulad/store-return-guard.ts). Real PostgreSQL, real HTTP, synthetic
 * businesses and orders only. A plain return request from the signed-in owner of the order still succeeds and stays a request (an anonymous
 * request is refused 401: store-return-security.spec.ts); receipt through the admin routes still works.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("POST /store/returns refuses receive_now (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let tenant: any
      let returnOptionId = ""
      let adminToken = ""
      let owner: { id: string; token: string }
      const secret = () => (c().resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret as string
      const store = (headers: Record<string, string> = {}) => ({ headers: { "x-publishable-api-key": tenant.publishable_key, ...headers }, validateStatus: () => true }) as any
      const admin = () => ({ headers: { authorization: `Bearer ${adminToken}` }, validateStatus: () => true }) as any

      /** A synthetic customer with an account (the owner of the orders that a plain return request is made on). */
      const makeCustomer = async () => {
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: `rn-owner-${Date.now()}@example.com`, first_name: "owner", has_account: true }])
        const [ai] = await c().resolve(Modules.AUTH).createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: cu.email, user_metadata: { email: cu.email, email_verified: true } }], app_metadata: { customer_id: cu.id } }] as any)
        return { id: cu.id as string, token: generateJwtToken({ actor_id: cu.id, actor_type: "customer", auth_identity_id: ai.id, app_metadata: { customer_id: cu.id } }, { secret: secret(), expiresIn: "2h" } as any) }
      }

      /** A placed order (of `customerId`, when given) with one delivered line of 2 units (so it is returnable). */
      const order = async (customerId?: string) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", email: "rn@example.com", ...(customerId ? { customer_id: customerId } : {}), items: [{ title: "Widget", quantity: 2, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        const o: any = result
        const raw = JSON.stringify({ value: "2", precision: 20 })
        await pg().raw(`update order_item set fulfilled_quantity = 2, raw_fulfilled_quantity = ?::jsonb, shipped_quantity = 2, raw_shipped_quantity = ?::jsonb, delivered_quantity = 2, raw_delivered_quantity = ?::jsonb where item_id = ?`, [raw, raw, raw, o.items[0].id])
        return { id: o.id as string, item: o.items[0].id as string }
      }
      const body = (o: { id: string; item: string }, extra: any = {}) => ({ order_id: o.id, items: [{ id: o.item, quantity: 1 }], return_shipping: { option_id: returnOptionId }, ...extra })

      /** A request for the WHOLE line with receive_now: the shape that Medusa's handler accepts and receives (it receives every ordered unit). */
      const receiveNow = (o: { id: string; item: string }, value: unknown = true) => body(o, { receive_now: value, items: [{ id: o.item, quantity: 2 }] })

      /** Everything a return writes, for the whole database (so a write against any order shows). */
      const snapshot = async () => {
        const n = async (sql: string) => Number((await pg().raw(sql)).rows[0].n)
        return {
          returns: await n(`select count(*) as n from "return"`),
          received: await n(`select count(*) as n from "return" where received_at is not null or status in ('received', 'partially_received')`),
          received_qty: await n(`select coalesce(sum(return_received_quantity), 0) as n from order_item`),
          changes: await n(`select count(*) as n from order_change`),
          fulfillments: await n(`select count(*) as n from fulfillment`),
          erp_returned: await n(`select count(*) as n from foulad_erp_outbox where type = 'order.returned'`),
        }
      }

      beforeAll(async () => {
        setRootContainer(c())
        tenant = await provisionTenant(c(), { handle: "store-rn", name: "store-rn" })
        await ensureErpBusiness(c(), tenant.tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
        await setErpProvisioningState(c(), tenant.tenant.id, "ready")
        const { rows: [so] } = await pg().raw(`select service_zone_id, shipping_profile_id from shipping_option where deleted_at is null and shipping_option_type_id in (select id from shipping_option_type where code like 'store-rn-%') limit 1`)
        const { result } = await createShippingOptionsWorkflow(c()).run({
          input: [{ name: "Return", price_type: "flat", provider_id: "manual_manual", service_zone_id: so.service_zone_id, shipping_profile_id: so.shipping_profile_id, type: { label: "Return", description: "Return", code: "store-rn-return" }, prices: [{ currency_code: "bhd", amount: 1 }, { region_id: tenant.region_id, amount: 1 }], rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "true", operator: "eq" }] }] as any,
        })
        returnOptionId = (result as any)[0].id
        const [pa] = await c().resolve("user").createUsers([{ email: `rn-admin-${Date.now()}@example.com` }])
        await (c().resolve(TENANT_MODULE) as any).createPlatformAdmins({ user_id: pa.id })
        owner = await makeCustomer()
        adminToken = generateJwtToken({ actor_id: pa.id, actor_type: "user", auth_identity_id: "", app_metadata: { user_id: pa.id } }, { secret: secret(), expiresIn: "2h" } as any)
      })

      describe("receive_now = true is refused 403 and writes nothing", () => {
        it.each([
          ["the route", "/store/returns"],
          ["a trailing slash", "/store/returns/"],
          ["upper case", "/STORE/RETURNS"],
          ["mixed case with a trailing slash", "/Store/Returns/"],
          ["a query string", "/store/returns?fields=id"],
        ])("%s", async (_name, path) => {
          const o = await order()
          const before = await snapshot()
          const r = await api.post(path, receiveNow(o), store())
          expect([r.status, r.data?.error?.details?.reason]).toEqual([403, "receive_not_allowed"])
          expect(await snapshot()).toEqual(before)
        })

        it("an order that does not exist gets the same 403 (no lookup decides the answer)", async () => {
          const before = await snapshot()
          const r = await api.post("/store/returns", receiveNow({ id: "order_does_not_exist", item: "item_none" }), store())
          expect([r.status, r.data?.error?.details?.reason]).toEqual([403, "receive_not_allowed"])
          expect(await snapshot()).toEqual(before)
        })

        it("an encoded path does not reach the handler (404) and writes nothing", async () => {
          const o = await order()
          const before = await snapshot()
          for (const path of ["/store/%72eturns", "/store%2Freturns", "/%73tore/returns"]) {
            const r = await api.post(path, receiveNow(o), store())
            expect([path, r.status]).toEqual([path, 404])
          }
          expect(await snapshot()).toEqual(before)
        })
      })

      describe("other encodings and value types are refused and write nothing", () => {
        it.each([["\"true\"", "true"], ["1", 1], ["[true]", [true]], ["[]", []], ["{}", {}], ["\"false\"", "false"], ["0", 0]])("receive_now = %s (400 from Medusa's body validator)", async (_name, value) => {
          const o = await order()
          const before = await snapshot()
          const r = await api.post("/store/returns", receiveNow(o, value), store())
          expect(r.status).toBe(400)
          expect(await snapshot()).toEqual(before)
        })

        it("form-encoded and text bodies", async () => {
          const o = await order()
          const before = await snapshot()
          const form = `order_id=${o.id}&items[0][id]=${o.item}&items[0][quantity]=2&return_shipping[option_id]=${returnOptionId}&receive_now=true`
          for (const [type, raw] of [["application/x-www-form-urlencoded", form], ["text/plain", JSON.stringify(receiveNow(o))]]) {
            const r = await api.post("/store/returns", raw, store({ "content-type": type }))
            expect([type, r.status >= 400 && r.status < 500]).toEqual([type, true])
          }
          expect(await snapshot()).toEqual(before)
        })

        it("an array of request bodies", async () => {
          const o = await order()
          const before = await snapshot()
          const r = await api.post("/store/returns", [receiveNow(o)], store())
          expect(r.status).toBe(400)
          expect(await snapshot()).toEqual(before)
        })
      })

      it("receive_now in the query string is not an input: Medusa's query validator answers 400 and nothing is written", async () => {
        const o = await order()
        const before = await snapshot()
        const r = await api.post("/store/returns?receive_now=true", body(o), store())
        expect(r.status).toBe(400)
        expect(await snapshot()).toEqual(before)
      })

      describe("unchanged behaviour", () => {
        it.each([
          ["receive_now absent", "/store/returns", {}],
          ["receive_now false", "/store/returns", { receive_now: false }],
        ])("a plain return request still succeeds and stays a request: %s", async (_name, path, extra) => {
          const o = await order(owner.id)
          const before = await snapshot()
          const r = await api.post(path, body(o, extra), store({ authorization: `Bearer ${owner.token}` }))
          expect([r.status, r.data?.message]).toEqual([200, undefined])
          const after = await snapshot()
          expect([after.returns, after.received, after.received_qty, after.erp_returned]).toEqual([before.returns + 1, before.received, before.received_qty, before.erp_returned])
          expect(r.data.return.status).toBe("requested")
        })

        it("a platform administrator still receives a requested return", async () => {
          const o = await order(owner.id)
          const created = await api.post("/store/returns", body(o), store({ authorization: `Bearer ${owner.token}` }))
          expect(created.status).toBe(200)
          const id = created.data.return.id
          const before = await snapshot()
          for (const [path, payload] of [[`/admin/returns/${id}/receive`, {}], [`/admin/returns/${id}/receive-items`, { items: [{ id: o.item, quantity: 1 }] }], [`/admin/returns/${id}/receive/confirm`, {}]] as Array<[string, any]>) {
            const r = await api.post(path, payload, admin())
            expect([path, r.status, r.data?.message]).toEqual([path, 200, undefined])
          }
          const after = await snapshot()
          expect([after.received, after.received_qty]).toEqual([before.received + 1, before.received_qty + 1])
        })
      })
    })
  },
})
