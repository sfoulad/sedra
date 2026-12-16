import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { normalizeNotificationSpecialists } from "../../src/lib/foulad/notification-inbox"

jest.setTimeout(240 * 1000)

/**
 * The list (rows, unread_count) and the summary derive from ONE query definition. Rows that differ in specialist
 * spelling, archive state, business, test-business and platform audience must land the same way in every view.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Notification unread consistency", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const get = async (token: string, path: string) => (await api.get(`/sedra/app/notifications${path}`, H(token))).data

      beforeEach(async () => {
        const c = getContainer()
        const access: any = c.resolve(APP_ACCESS_MODULE)
        const t = (await provisionTenant(c, { handle: "uc-main", name: "UC Main" })).tenant
        const t2 = (await provisionTenant(c, { handle: "uc-other", name: "UC Other" })).tenant
        const tt = (await provisionTenant(c, { handle: "uc-test", name: "UC Test", settings: { test_business: true } } as any)).tenant
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "khalid@uc.bh" }] } as any })
        const a = result[0].id as string
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([t, t2, tt].map((x: any) => ({ tenant_id: x.id, actor_type: "user", actor_id: a, role: "owner" })))
        ctx.token = (await issueSession(c, a, "email")).access_token
        Object.assign(ctx, { t, t2, tt })
        const row = (o: Record<string, any>) => ({ user_id: a, tenant_id: t.id, type: "order", title: "n", body: "b", data: null, specialist: null, ...o })
        const rows = [
          row({ specialist: "manager" }),
          row({ specialist: "manager" }),
          // Older rows: the specialist lives only in data.specialist (the list shows them as manager).
          row({ data: { specialist: "manager" } }),
          // Unknown specialist spelling: shown as general by the item contract.
          row({ specialist: "bogus" }),
          row({ specialist: "bogus" }),
          row({ data: { specialist: "nobody" } }),
          row({}),
          row({ specialist: "manager", read_at: new Date() }),
          row({ specialist: "manager", tenant_id: t2.id }),
          row({ specialist: "manager", tenant_id: tt.id }),
          row({ specialist: "manager", type: "platform_alert" }),
          row({ specialist: "manager", tenant_id: null }),
        ]
        const gone = await access.createAppNotifications([row({ specialist: "manager" }), row({})])
        await access.softDeleteAppNotifications(gone.map((g: any) => g.id))
        await access.createAppNotifications(rows)
        // The deploy script (notification-specialist-normalize-2026-12-07) runs once over stored rows.
        ctx.normalized = await normalizeNotificationSpecialists(c.resolve(ContainerRegistrationKeys.PG_CONNECTION))
      })

      const view = async (q: string) => {
        const list = await get(ctx.token, `?unread=1&${q}`)
        const tenant = q.split("&").filter((p) => p.startsWith("tenant_id")).join("&")
        const sum = await get(ctx.token, `/summary?group_by=specialist&${tenant}`)
        return { list, sum, group: (k: string) => sum.groups.find((g: any) => g.key === k)?.unread ?? 0 }
      }

      it("the deploy normalisation fixes older and unknown specialist values, and a second run changes nothing", async () => {
        expect(ctx.normalized.filled).toBeGreaterThanOrEqual(1)
        expect(ctx.normalized.cleared).toBeGreaterThanOrEqual(2)
        const again = await normalizeNotificationSpecialists(getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION))
        expect(again).toEqual({ filled: 0, cleared: 0 })
      })

      it("manager of one business: summary group == unread rows == unread_count", async () => {
        const v = await view(`specialist=manager&tenant_id=${ctx.t.id}&limit=100`)
        expect(v.list.notifications).toHaveLength(3)
        expect(v.list.unread_count).toBe(3)
        expect(v.group("manager")).toBe(3)
        expect(v.list.notifications.every((n: any) => n.specialist === "manager" && n.tenant_id === ctx.t.id)).toBe(true)
      })

      it("general of one business: summary group == unread rows == unread_count", async () => {
        const v = await view(`specialist=general&tenant_id=${ctx.t.id}&limit=100`)
        expect(v.list.notifications).toHaveLength(4)
        expect(v.list.unread_count).toBe(4)
        expect(v.group("general")).toBe(4)
      })

      it("every group of the summary equals its list, and the totals equal the unfiltered list's unread_count", async () => {
        const q = `tenant_id=${ctx.t.id}`
        const sum = await get(ctx.token, `/summary?group_by=specialist&${q}`)
        for (const g of sum.groups) {
          const l = await get(ctx.token, `?unread=1&specialist=${g.key}&${q}&limit=100`)
          expect([g.key, l.notifications.length, l.unread_count]).toEqual([g.key, g.unread, g.unread])
        }
        const all = await get(ctx.token, `?${q}&limit=100`)
        expect(sum.totals.unread).toBe(all.unread_count)
        expect(all.unread_count).toBe(7)
      })

      it("a test business is hidden from every view alike; account and other businesses stay separate", async () => {
        const tt = await view(`specialist=manager&tenant_id=${ctx.tt.id}`)
        expect([tt.list.notifications.length, tt.list.unread_count, tt.group("manager")]).toEqual([0, 0, 0])
        const acct = await view(`specialist=manager&tenant_id=account&limit=100`)
        expect([acct.list.notifications.length, acct.list.unread_count, acct.group("manager")]).toEqual([1, 1, 1])
        const other = await view(`specialist=manager&tenant_id=${ctx.t2.id}&limit=100`)
        expect([other.list.notifications.length, other.list.unread_count, other.group("manager")]).toEqual([1, 1, 1])
      })
    })
  },
})
