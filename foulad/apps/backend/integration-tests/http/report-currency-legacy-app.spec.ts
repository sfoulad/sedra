import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(240 * 1000)

/**
 * The older-build currency layer over HTTP (R3, money, temporary): a synthetic business that sold in BHD, USD and JPY is
 * refused `app_update_required` on /sedra/app and /foulad/app without `X-Sedra-Currency-Reports: grouped`, and gets the
 * grouped shape (null legacy money, exact per-currency strings) with it. A single-currency business is unchanged.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("older app builds and a multi-currency business", () => {
      it("without the header: refused, with it: grouped; same on both app prefixes", async () => {
        const c = getContainer()
        const mixed = await provisionTenant(c, { handle: `legmix${Date.now()}`, name: "Legacy Mixed", currency_code: "bhd" } as any)
        const single = await provisionTenant(c, { handle: `legone${Date.now()}`, name: "Legacy Single", currency_code: "bhd" } as any)
        const mk = (t: any, cur: string, amount: number, qty = 1) => ({ email: "legacy@example.com", currency_code: cur, sales_channel_id: t.sales_channel_id, region_id: t.region_id, status: "pending", items: [{ title: "Tea", quantity: qty, unit_price: amount }] })
        await c.resolve(Modules.ORDER).createOrders([mk(mixed, "bhd", 10.1), mk(mixed, "bhd", 20.2), mk(mixed, "usd", 100.05), mk(mixed, "jpy", 5000), mk(single, "bhd", 10.1)] as any)
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "owner@legacy.test" }] } as any })
        const uid = result[0].id as string
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([
          { tenant_id: mixed.tenant.id, actor_type: "user", actor_id: uid, role: "owner" },
          { tenant_id: single.tenant.id, actor_type: "user", actor_id: uid, role: "owner" },
        ])
        const token = (await issueSession(c, uid, "email")).access_token
        const post = (prefix: string, handle: string, extra: Record<string, string> = {}) =>
          api.post(`${prefix}/app/invoke/reports.sales_summary`, { tenant: handle, input: {}, idempotency_key: `leg-${Math.random()}` }, { headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })

        for (const prefix of ["/sedra", "/foulad"]) {
          const legacy = await post(prefix, mixed.tenant.handle)
          expect(legacy.status).toBe(422)
          expect(legacy.data.error).toMatchObject({ code: "unprocessable", details: { reason: "app_update_required" } })
          expect(JSON.stringify(legacy.data)).not.toMatch(/30\.300|5000|100\.05/)

          const grouped = await post(prefix, mixed.tenant.handle, { "x-sedra-currency-reports": "grouped" })
          expect(grouped.status).toBe(200)
          const d = grouped.data.data
          expect(d.mixed_currency).toBe(true)
          for (const k of ["currency_code", "revenue", "refunded", "net_revenue", "average_order_value"]) expect(d[k]).toBeNull()
          const by = (code: string) => d.currencies.find((x: any) => x.currency_code === code)
          expect(by("bhd")).toMatchObject({ orders: 2, revenue: "30.300" })
          expect(by("usd")).toMatchObject({ orders: 1, revenue: "100.05" })
          expect(by("jpy")).toMatchObject({ orders: 1, revenue: "5000" })

          for (const headers of [{}, { "x-sedra-currency-reports": "grouped" }] as Record<string, string>[]) {
            const one = await post(prefix, single.tenant.handle, headers)
            expect(one.status).toBe(200)
            expect(one.data.data).toMatchObject({ mixed_currency: false, currency_code: "bhd", revenue: 10.1, orders: 1 })
            expect(one.data.meta.legacy_currency_view).toBeUndefined()
          }
        }
      })
    })
  },
})
