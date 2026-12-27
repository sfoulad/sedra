import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import { getCapability } from "../../src/lib/foulad/registry"
import { TenantScope } from "../../src/lib/foulad/scope"
import { DEVICE_MODULE } from "../../src/modules/device"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

/** Defects seen in a live assistant connector session: briefing duplicates, customer list vs search, vend references, customer query probing. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("assistant connector findings", () => {
      const c = () => getContainer() as any
      let t: string
      let other: string
      let n = 0
      const user = (role: any) => ({ type: "user" as const, id: `user_lf_${role}`, scopes: "*" as const, platformAdmin: false, memberships: { [t]: role } })
      const assistant = () => ({ type: "api_client" as const, id: "cl_lf", scopes: "*" as const, platformAdmin: false, memberships: { [t]: "manager" as const } })
      const run = async (actor: any, capability: string, input: any = {}) => invoke(c(), actor, { capability, tenant: t, input, idempotency_key: `lf-${++n}-${Date.now()}-key` }, { channel: "app" }) as Promise<any>
      const data = async (actor: any, capability: string, input: any = {}) => {
        const r = await run(actor, capability, input)
        expect(r.error).toBeUndefined()
        expect(r).toMatchObject({ ok: true })
        return r.data
      }
      const link = (module: string, key: string, id: string, tenant = t) => c().resolve(ContainerRegistrationKeys.LINK).create({ foulad_tenant: { foulad_tenant_id: tenant }, [module]: { [key]: id } })

      beforeEach(async () => {
        t = (await provisionTenant(c(), { handle: `lf-a-${Date.now()}`, name: "Live Findings A" })).tenant.id
        other = (await provisionTenant(c(), { handle: `lf-b-${Date.now()}`, name: "Live Findings B" })).tenant.id
      })

      it("daily briefing lists a low variant once, with stock summed across locations", async () => {
        const owner = user("owner")
        await data(owner, "catalog.products.create", { title: "Two Shelf Mug", status: "published", variants: [{ sku: "LF-LOW", price: 2, initial_stock: 1 }] })
        await data(owner, "catalog.products.create", { title: "Split Stock Cup", status: "published", variants: [{ sku: "LF-SPLIT", price: 2, initial_stock: 2 }] })
        const second = await c().resolve(Modules.STOCK_LOCATION).createStockLocations({ name: "Second shelf" })
        await link(Modules.STOCK_LOCATION, "stock_location_id", second.id)
        const levels = await data(owner, "inventory.levels.list")
        const item = (sku: string) => levels.find((r: any) => r.sku === sku).inventory_item_id
        await c().resolve(Modules.INVENTORY).createInventoryLevels([
          { inventory_item_id: item("LF-LOW"), location_id: second.id, stocked_quantity: 2 },
          { inventory_item_id: item("LF-SPLIT"), location_id: second.id, stocked_quantity: 40 },
        ])
        const b = await data(owner, "reports.daily_briefing")
        // LF-LOW: 1 + 2 = 3, one line. LF-SPLIT: 2 + 40 is not low for the business.
        expect(b.low_stock.map((r: any) => [r.sku, r.available])).toEqual([["LF-LOW", 3]])
      })

      it("customers.list and customers.search agree on matches, counts and contact presence", async () => {
        const customers = c().resolve(Modules.CUSTOMER)
        const made = await customers.createCustomers([
          { email: "mona_k@example.com", first_name: "Mona", last_name: "Khalil", has_account: true },
          { email: "guest-1@phone.sedra.invalid", first_name: "Phone", phone: "+97333000111" },
        ])
        for (const cu of made) await link(Modules.CUSTOMER, "customer_id", cu.id)
        const viewer = user("manager")
        await data(viewer, "customers.kind.set", { customer_id: made[0].id, kind: "business", business: { company_name: "Pearl Trading WLL" } })
        for (const q of [undefined, "mona_k", "Pearl Trading"]) {
          const list = await data(viewer, "customers.list", q ? { q } : {})
          const search = await data(viewer, "customers.search", q ? { q } : {})
          expect([q, list.count, list.customers.map((x: any) => x.id).sort()]).toEqual([q, search.count, search.customers.map((x: any) => x.id).sort()])
          expect([q, list.count]).toEqual([q, q ? 1 : 2])
        }
        const byId = (d: any) => Object.fromEntries(d.customers.map((x: any) => [x.id, [x.has_email, x.has_phone]]))
        const ai = assistant()
        expect(byId(await data(ai, "customers.list"))).toEqual(byId(await data(ai, "customers.search")))
        const page = await data(viewer, "customers.list", { limit: 1, offset: 1 })
        expect([page.count, page.customers.length]).toEqual([2, 1])
        expect(page.customers[0].last_name === null || page.customers[0].last_name.length === 2).toBe(true)
      })

      it("vends carry the order reference once an order exists, and only the business's own", async () => {
        const order = async (tenant: string) => {
          const [sc] = await TenantScope.salesChannelIds(c(), tenant)
          return c().resolve(Modules.ORDER).createOrders({ sales_channel_id: sc, currency_code: "bhd", items: [{ title: "Water", quantity: 1, unit_price: 1 }] })
        }
        const mine = await order(t)
        const theirs = await order(other)
        const vend = (order_id: string | null, status: string) => c().resolve(DEVICE_MODULE).createVendTransactions({ device_id: "dev_lf", tenant_id: t, order_id, status, items: [], currency_code: "bhd" })
        await vend(mine.id, "paid")
        await vend(null, "created")
        await vend(theirs.id, "paid")
        // The handler itself: the Vending machines module is off for a new business, which is not what is under test.
        const rows = await getCapability("devices.vends.list")!.handler({ container: c(), actor: user("viewer"), tenantId: t } as any, { limit: 20 }) as any[]
        const ref = (orderId: string | null) => rows.find((r: any) => r.order_id === orderId)?.order_display_id
        expect(ref(mine.id)).toEqual(mine.display_id)
        expect(ref(mine.id)).toBeTruthy()
        expect(ref(null)).toBeNull()
        expect(ref(theirs.id)).toBeNull()
      })

      it("a phone or VAT query matches only for roles that see those values, in list and search alike", async () => {
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: "probe@example.com", first_name: "Probe", phone: "+97333999888" }])
        await link(Modules.CUSTOMER, "customer_id", cu.id)
        await data(user("manager"), "customers.kind.set", { customer_id: cu.id, kind: "business", business: { company_name: "Delta WLL", cr_number: "55555-1", vat_number: "200000000000009" } })
        const count = async (role: string, capability: string, q: string) => (await data(user(role), capability, { q })).count
        for (const capability of ["customers.list", "customers.search"]) {
          for (const q of ["33999", "20000000000"]) {
            expect([capability, q, await count("viewer", capability, q), await count("operator", capability, q), await count("manager", capability, q)]).toEqual([capability, q, 0, 0, 1])
          }
          // The CR number and company name are shown to every role, so they still match.
          expect([await count("viewer", capability, "55555"), await count("viewer", capability, "Delta")]).toEqual([1, 1])
        }
        expect((await data(user("viewer"), "customers.search", { q: "33999" })).counts.all).toBe(0)
      })

      it("a partial email or last name matches only for roles that see the whole value, in list and search alike", async () => {
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: "zed.hidden_part@example.com", first_name: "Yara", last_name: "Qassimi" }])
        await link(Modules.CUSTOMER, "customer_id", cu.id)
        const count = async (role: string, capability: string, q: string) => (await data(user(role), capability, { q })).count
        const counts = async (capability: string, q: string) => [capability, q, await count("viewer", capability, q), await count("operator", capability, q), await count("manager", capability, q)]
        for (const capability of ["customers.list", "customers.search"]) {
          for (const q of ["hidden", "zed.hidden_part", "@example.com", "Qass", "assimi"]) {
            expect(await counts(capability, q)).toEqual([capability, q, 0, 0, 1])
          }
          // The whole value (someone who already has it) still finds the customer; "_" is not a wildcard.
          for (const q of ["ZED.hidden_part@example.com", "qassimi", "Yar"]) {
            expect(await counts(capability, q)).toEqual([capability, q, 1, 1, 1])
          }
          expect(await counts(capability, "zed.hidden.part@example.com")).toEqual([capability, "zed.hidden.part@example.com", 0, 0, 0])
        }
        expect((await data(user("viewer"), "customers.search", { q: "hidden" })).counts.all).toBe(0)
      })

      it("order search follows the same role rule for email and names, also through knowledge search", async () => {
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: "acct.holder_x@example.com", first_name: "Yara", last_name: "Qassimi" }])
        const [sc] = await TenantScope.salesChannelIds(c(), t)
        const order = await c().resolve(Modules.ORDER).createOrders({
          sales_channel_id: sc, currency_code: "bhd", customer_id: cu.id, email: "ship.to_me@example.com",
          shipping_address: { first_name: "Norah", last_name: "Vanterpool", country_code: "bh" },
          items: [{ title: "Water", quantity: 1, unit_price: 1 }],
        })
        const found = async (role: string, q: string) => (await data(user(role), "orders.list", { q })).orders.length
        const counts = async (q: string) => [q, await found("viewer", q), await found("operator", q), await found("manager", q)]
        for (const q of ["to_me@", "ship.to", "Nora", "anterp", "assimi", "Yara Qass"]) expect(await counts(q)).toEqual([q, 0, 0, 1])
        for (const q of ["SHIP.to_me@example.com", "Norah Vanterpool", "vanterpool", "Yar", "Qassimi", "yara qassimi", `#${order.display_id}`]) {
          expect(await counts(q)).toEqual([q, 1, 1, 1])
        }
        expect(await counts("ship.to.me@example.com")).toEqual(["ship.to.me@example.com", 0, 0, 0])
        const viaKnowledge = async (role: string, q: string) => (await data(user(role), "knowledge.search", { query: q, types: ["order"] })).results.length
        expect([await viaKnowledge("viewer", "anterp"), await viaKnowledge("viewer", "Vanterpool"), await viaKnowledge("manager", "anterp")]).toEqual([0, 1, 1])
      })

      it("name order does not depend on hidden parts for roles that see them masked", async () => {
        // Fixed ids: the one that sorts first by id is the one that sorts last by full last name.
        const made = await c().resolve(Modules.CUSTOMER).createCustomers([
          { id: `cus_lfa${Date.now()}`, email: "one@example.com", first_name: "Sam", last_name: "Kz" },
          { id: `cus_lfb${Date.now()}`, email: "two@example.com", first_name: "Sam", last_name: "Ka" },
        ])
        for (const cu of made) await link(Modules.CUSTOMER, "customer_id", cu.id)
        const ids = async (role: string) => (await data(user(role), "customers.search", { order_by: "name" })).customers.map((x: any) => x.id)
        const byId = made.map((x: any) => x.id).sort()
        expect(byId[0]).toContain("cus_lfa")
        expect(await ids("viewer")).toEqual(byId)
        expect(await ids("operator")).toEqual(byId)
        expect(await ids("manager")).toEqual([made[1].id, made[0].id])
      })

      it("list, search and get never reach another business's customer", async () => {
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: "only-b@example.com", first_name: "Bravo", phone: "+97333777666" }])
        await link(Modules.CUSTOMER, "customer_id", cu.id, other)
        const owner = user("owner")
        for (const capability of ["customers.list", "customers.search"]) {
          for (const input of [{}, { q: "Bravo" }, { q: "only-b@" }, { q: "33777" }]) {
            const out = await data(owner, capability, input)
            expect([capability, input, out.count, out.customers]).toEqual([capability, input, 0, []])
          }
        }
        expect((await run(owner, "customers.get", { customer_id: cu.id })).error.code).toBe("not_found")
        const foreign = await invoke(c(), owner, { capability: "customers.list", tenant: other, input: {} }, { channel: "app" }) as any
        expect(foreign.ok).toBe(false)
      })
    })
  },
})
