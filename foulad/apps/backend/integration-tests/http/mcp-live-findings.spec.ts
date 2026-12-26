import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { z } from "zod"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import { defineCapability, getCapability } from "../../src/lib/foulad/registry"
import { TenantScope } from "../../src/lib/foulad/scope"
import { DEVICE_MODULE } from "../../src/modules/device"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

defineCapability({
  name: "test.live_probe",
  title: "Live-findings probe",
  description: "Integration-test capability that always needs a person's approval.",
  action: "write",
  scope: "write",
  minRole: "manager",
  tenantScoped: true,
  humanApproval: true,
  mcpExempt: "integration test only",
  input: z.object({ marker: z.string() }).strict(),
  handler: async (_ctx, input) => ({ done: input.marker }),
} as any)

/** Defects seen in a live assistant connector session: briefing duplicates, customer list vs search, vend references, approval audit. */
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
        const rows = await getCapability("devices.vends.list")!.handler({ container: c(), actor: user("viewer"), tenantId: t } as any, { limit: 20 })
        const ref = (orderId: string | null) => rows.find((r: any) => r.order_id === orderId)?.order_display_id
        expect(ref(mine.id)).toEqual(mine.display_id)
        expect(ref(mine.id)).toBeTruthy()
        expect(ref(null)).toBeNull()
        expect(ref(theirs.id)).toBeNull()
      })

      it("audit views show managers who decided an approval and when; viewers do not see who", async () => {
        const proposed = await run(assistant(), "test.live_probe", { marker: "x" })
        expect(proposed.status).toBe("pending_approval")
        const owner = user("owner")
        await c().resolve("foulad_tenant").createTenantMembers({ tenant_id: t, actor_type: "user", actor_id: owner.id, role: "owner" })
        await decideApproval(c(), owner, proposed.approval_id, "approve")
        const entries = (await data(user("manager"), "operations.audit_log")).filter((e: any) => e.approval_id === proposed.approval_id)
        expect(entries.length).toBeGreaterThan(0)
        expect(entries[0].approval).toEqual({ status: "executed", decided_at: expect.anything(), decided_by: `user:${owner.id}`, decided_by_role: "owner" })
        const [seen] = await data(user("manager"), "approvals.list", { id: proposed.approval_id })
        expect(seen).toMatchObject({ decided_by: `user:${owner.id}`, decided_at: expect.anything() })
        const [forViewer] = await data(user("viewer"), "approvals.list", { id: proposed.approval_id })
        expect(forViewer.decided_at).toBeTruthy()
        expect(forViewer).not.toHaveProperty("decided_by")
        expect((await run(user("viewer"), "operations.audit_log")).ok).toBe(false)
      })
    })
  },
})
