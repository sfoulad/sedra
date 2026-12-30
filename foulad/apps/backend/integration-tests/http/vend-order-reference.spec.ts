import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { getCapability } from "../../src/lib/foulad/registry"
import { TenantScope } from "../../src/lib/foulad/scope"
import { DEVICE_MODULE } from "../../src/modules/device"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

/** devices.vends.list: explicit order_reference_reason, recovery of a paid vend whose order_id was never stored, and never another business's order. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("vend order reference", () => {
      const c = () => getContainer() as any
      let t: string
      let other: string
      const viewer = () => ({ type: "user" as const, id: "user_vr", scopes: "*" as const, platformAdmin: false, memberships: { [t]: "viewer" as const } })
      const order = async (tenant: string) => {
        const [sc] = await TenantScope.salesChannelIds(c(), tenant)
        return c().resolve(Modules.ORDER).createOrders({ sales_channel_id: sc, currency_code: "bhd", items: [{ title: "Water", quantity: 1, unit_price: 1 }] })
      }
      const cartFor = async (orderId: string) => {
        const cart = await c().resolve(Modules.CART).createCarts({ currency_code: "bhd" })
        await c().resolve(ContainerRegistrationKeys.LINK).create({ [Modules.ORDER]: { order_id: orderId }, [Modules.CART]: { cart_id: cart.id } })
        return cart.id as string
      }
      const vend = (v: any) => c().resolve(DEVICE_MODULE).createVendTransactions({ device_id: "dev_vr", tenant_id: t, items: [], currency_code: "bhd", ...v })
      const list = async () => (await getCapability("devices.vends.list")!.handler({ container: c(), actor: viewer(), tenantId: t } as any, { limit: 50 })) as any[]

      beforeEach(async () => {
        t = (await provisionTenant(c(), { handle: `vr-a-${Date.now()}`, name: "Vend Ref A" })).tenant.id
        other = (await provisionTenant(c(), { handle: `vr-b-${Date.now()}`, name: "Vend Ref B" })).tenant.id
      })

      it("gives a reason where there is no order, and the number where there is", async () => {
        const mine = await order(t)
        await vend({ status: "dispensed", order_id: mine.id })
        await vend({ status: "created" })
        await vend({ status: "cancelled" })
        await vend({ status: "paid" })
        const rows = await list()
        const by = (status: string) => rows.find((r) => r.status === status)
        expect(by("dispensed")).toMatchObject({ order_id: mine.id, order_display_id: mine.display_id, order_reference_reason: null })
        expect(by("created")).toMatchObject({ order_id: null, order_display_id: null, order_reference_reason: "not_paid_yet" })
        expect(by("cancelled")).toMatchObject({ order_id: null, order_reference_reason: "cancelled_before_payment" })
        expect(by("paid")).toMatchObject({ order_id: null, order_reference_reason: "order_not_found" })
      })

      it("recovers a paid vend whose order_id was never stored through its cart", async () => {
        const mine = await order(t)
        await vend({ status: "paid", cart_id: await cartFor(mine.id) })
        const [row] = await list()
        expect(row).toMatchObject({ order_id: mine.id, order_display_id: mine.display_id, order_reference_reason: null })
      })

      it("never reveals another business's order, stored or reached through a cart link", async () => {
        const theirs = await order(other)
        await vend({ status: "dispensed", order_id: theirs.id })
        await vend({ status: "paid", cart_id: await cartFor(theirs.id) })
        const rows = await list()
        expect(rows).toHaveLength(2)
        for (const r of rows) expect(r.order_display_id).toBeNull()
        expect(rows.find((r) => r.status === "paid")).toMatchObject({ order_id: null, order_reference_reason: "order_not_found" })
        expect(rows.find((r) => r.status === "dispensed")).toMatchObject({ order_display_id: null, order_reference_reason: "order_not_found" })
        expect(JSON.stringify(rows)).not.toContain(String(theirs.display_id) === "1" ? "\"order_display_id\":1" : `"order_display_id":${theirs.display_id}`)
      })
    })
  },
})
