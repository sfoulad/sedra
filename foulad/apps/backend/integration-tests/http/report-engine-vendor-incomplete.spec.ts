import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { timed, REPORT_STATEMENT_TIMEOUT_MS } from "../../src/lib/foulad/sales-aggregates"
import "../../src/lib/foulad/capabilities"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { syncMarketplaceModule } from "../../src/lib/foulad/business-modules"

jest.setTimeout(300 * 1000)

/**
 * Review follow-ups for the exact report aggregation (R3), on real Postgres and the real HTTP routes:
 *  - engine-created orders, including an EDITED order (version 2): the SQL totals equal what `order.total` gave before;
 *  - the statement timeout against a real database (service level, not HTTP: the route's 20 s limit cannot be forced from a test);
 *  - the vendor-seat read cap, `marketplace.payouts.summary` and `marketplace.vendors.list` incomplete paths, and what
 *    clients that send only `grouped` (not `completeness`) are shown for them.
 * QA data only.
 */
const AWARE = { "x-sedra-currency-reports": "grouped, completeness" }
const GROUPED_ONLY = { "x-sedra-currency-reports": "grouped" }

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("engine orders, timeout, vendor seats and incomplete marketplace reports", () => {
      // The test runner clears the database between describe blocks, so everything is set up once, here, for the whole file.
      const setups: Array<() => Promise<void>> = []
      beforeAll(async () => { for (const f of setups) await f() })
      const pg = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const session = async (email: string, memberships: any[]) => {
        const c = getContainer()
        const uid = ((await createUsersWorkflow(c).run({ input: { users: [{ email }] } as any })).result as any)[0].id as string
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers(memberships.map((m) => ({ actor_type: "user", actor_id: uid, ...m })))
        return uid
      }
      // `who` is a user id; every call signs in with a fresh app session (the access token of a session is short lived)
      const call = async (who: string, cap: string, handle: string, input: any = {}, headers: Record<string, string> = AWARE) => {
        const token = (await issueSession(getContainer(), who, "email")).access_token
        const r = await api.post(`/sedra/app/invoke/${cap}`, { tenant: handle, input, idempotency_key: `rv-${Math.random()}` }, { headers: { authorization: `Bearer ${token}`, ...headers }, validateStatus: () => true })
        if (r.status === 401 || (r.status === 403 && process.env.RV_DEBUG)) throw new Error(`${r.status} for ${cap}: ${JSON.stringify(r.data)}`)
        return r
      }
      const from = new Date(Date.now() - 30 * 864e5).toISOString()
      const to = new Date(Date.now() + 60000).toISOString()
      const milli = (v: any) => BigInt(Math.round(Number(v) * 1000))

      {
        let t: any, owner: string, vendorTok: string, vendorA: string, vendorB: string

        setups.push(async () => {
          const c = getContainer()
          t = await provisionTenant(c, { handle: `rvven${Date.now()}`, name: "Vendor Reports Market", currency_code: "bhd" } as any)
          await (c.resolve(TENANT_MODULE) as any).updateTenants({ id: t.tenant.id, mode: "marketplace", settings: { accepting_vendors: true } })
          await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t.tenant.id, key: "modules.marketplace", value: true, reason: "integration test", granted_by: "system:test" })
          await syncMarketplaceModule(c, t.tenant.id, "marketplace")
          const mk: any = c.resolve(MARKETPLACE_MODULE)
          const [va, vb] = await mk.createVendors([
            { tenant_id: t.tenant.id, handle: `rva${Date.now()}`, name: "Vendor A", commission_rate: 10 },
            { tenant_id: t.tenant.id, handle: `rvb${Date.now()}`, name: "Vendor B", commission_rate: 10 },
          ])
          vendorA = va.id; vendorB = vb.id
          const om: any = c.resolve(Modules.ORDER)
          const orders = await om.createOrders(Array.from({ length: 5 }, (_, i) => ({
            email: "ven@example.com", currency_code: "bhd", sales_channel_id: t.sales_channel_id, region_id: t.region_id, status: "pending",
            items: [{ title: `Item ${i}`, quantity: 1, unit_price: 2 }],
          })))
          await mk.createVendorOrders(orders.map((o: any) => ({ tenant_id: t.tenant.id, vendor_id: vendorA, order_id: o.id, item_ids: [o.items[0].id], currency_code: "bhd", subtotal: 2, commission: 0.2, payout: 1.8, status: "fulfilled" })))
          owner = await session(`rv-own-${Date.now()}@example.test`, [{ tenant_id: t.tenant.id, role: "owner" }])
          vendorTok = await session(`rv-vnd-${Date.now()}@example.test`, [{ tenant_id: t.tenant.id, role: "viewer", vendor_id: vendorA }])
          // vendor B has one share too (clean)
          const [ob] = await om.createOrders([{ email: "ven@example.com", currency_code: "bhd", sales_channel_id: t.sales_channel_id, region_id: t.region_id, status: "pending", items: [{ title: "B item", quantity: 1, unit_price: 3 }] }])
          await mk.createVendorOrders([{ tenant_id: t.tenant.id, vendor_id: vendorB, order_id: ob.id, item_ids: [ob.items[0].id], currency_code: "bhd", subtotal: 3, commission: 0.3, payout: 2.7, status: "open" }])
        })
        afterEach(() => { delete process.env.SEDRA_REPORT_ROW_CAP })

        it("vendor seat under the row cap: complete and exact", async () => {
          const r = await call(vendorTok, "reports.sales_summary", t.tenant.handle, { from, to })
          expect(r.status).toBe(200)
          expect(r.data.data).toMatchObject({ completeness: "complete", truncated: false, orders: 5, revenue: 10 })
        })

        it("vendor seat over the row cap: incomplete, null totals, partial_* labelled; a grouped-only build is refused; the refusal is audited", async () => {
          process.env.SEDRA_REPORT_ROW_CAP = "3"
          const r = await call(vendorTok, "reports.sales_summary", t.tenant.handle, { from, to })
          expect(r.status).toBe(200)
          expect(r.data.data).toMatchObject({ completeness: "incomplete", truncated: true, completeness_reason: "row_cap", revenue: null, net_revenue: null, average_order_value: null })
          expect(r.data.data.currencies[0]).toMatchObject({ revenue: null, partial: true, partial_revenue: "6.000" })
          const old = await call(vendorTok, "reports.sales_summary", t.tenant.handle, { from, to }, GROUPED_ONLY)
          expect(old.status).toBe(403)
          expect(old.data.error.details.reason).toBe("app_update_required")
          expect(JSON.stringify(old.data)).not.toMatch(/6\.000|partial/)
          const none = await call(vendorTok, "reports.sales_summary", t.tenant.handle, { from, to }, {})
          expect(none.status).toBe(403)
          const audits = await pg().raw(`select actor_id, capability, input_redacted from foulad_audit_log where capability = 'app.legacy_currency_view_refused' and tenant_id = ?`, [t.tenant.id])
          expect(audits.rows.length).toBeGreaterThanOrEqual(2)
          expect(audits.rows.every((a: any) => !!a.actor_id)).toBe(true)
          expect(JSON.stringify(audits.rows)).toMatch(/reports\.sales_summary/)
          expect(JSON.stringify(audits.rows)).not.toMatch(/6\.000/)
        })

        it("vendor seat briefing over the cap: incomplete with null money; grouped-only builds get today and yesterday null", async () => {
          process.env.SEDRA_REPORT_ROW_CAP = "3"
          const r = await call(vendorTok, "reports.daily_briefing", t.tenant.handle)
          expect(r.status).toBe(200)
          expect(r.data.data).toMatchObject({ completeness: "incomplete", truncated: true })
          expect(r.data.data.today.revenue).toBeNull()
          const old = await call(vendorTok, "reports.daily_briefing", t.tenant.handle, {}, GROUPED_ONLY)
          expect(old.data.data).toMatchObject({ today: null, yesterday: null, completeness: "incomplete" })
        })

        it("payouts.summary and vendors.list: exact when the share amounts are readable", async () => {
          const p = await call(owner, "marketplace.payouts.summary", t.tenant.handle, { from, to })
          expect(p.status).toBe(200)
          expect(p.data.data).toMatchObject({ completeness: "complete", truncated: false })
          const a = p.data.data.vendors.find((v: any) => v.vendor_id === vendorA)
          expect(a).toMatchObject({ orders: 5, sales: 10, commission: 1, payable: 9, pending: 0 })
          const l = await call(owner, "marketplace.vendors.list", t.tenant.handle)
          expect(l.status).toBe(200)
          expect(l.data.data.find((v: any) => v.id === vendorA)).toMatchObject({ orders_30d: 5, sales_30d: 10, completeness: "complete" })
          expect(l.data.data.every((v: any) => v.list_truncated === undefined)).toBe(true)
        })

        it("an unreadable share amount: payouts.summary and vendors.list are incomplete with null money (no 500); grouped-only builds are refused", async () => {
          await pg().raw(`update foulad_vendor_order set raw_subtotal = '{"value":"abc","precision":20}'::jsonb where tenant_id = ? and vendor_id = ? and id = (select id from foulad_vendor_order where tenant_id = ? and vendor_id = ? limit 1)`, [t.tenant.id, vendorA, t.tenant.id, vendorA])
          const p = await call(owner, "marketplace.payouts.summary", t.tenant.handle, { from, to })
          expect(p.status).toBe(200)
          expect(p.data.data).toMatchObject({ completeness: "incomplete", truncated: true, completeness_reason: "invalid_amounts", invalid_amounts: 1 })
          const a = p.data.data.vendors.find((v: any) => v.vendor_id === vendorA)
          expect(a).toMatchObject({ sales: null, commission: null, payable: null, pending: null })
          expect(a.currencies[0]).toMatchObject({ sales: null, partial: true })
          const l = await call(owner, "marketplace.vendors.list", t.tenant.handle)
          expect(l.status).toBe(200)
          expect(l.data.data.find((v: any) => v.id === vendorA)).toMatchObject({ completeness: "incomplete", truncated: true, sales_30d: null })
          expect(l.data.data.find((v: any) => v.id === vendorB)).toMatchObject({ completeness: "complete", sales_30d: 3 })
          for (const cap of ["marketplace.payouts.summary", "marketplace.vendors.list"]) {
            const old = await call(owner, cap, t.tenant.handle, cap === "marketplace.vendors.list" ? {} : { from, to }, GROUPED_ONLY)
            expect({ cap, status: old.status }).toEqual({ cap, status: 403 })
            expect(JSON.stringify(old.data)).not.toMatch(/partial|"sales":null/)
          }
          // the vendor seat's own payouts line is incomplete too
          const mine = await call(vendorTok, "marketplace.payouts.summary", t.tenant.handle, { from, to })
          expect(mine.data.data).toMatchObject({ completeness: "incomplete" })
        })
      }

      {
        // A business with more vendors than the list cap: the bare array keeps its shape, the envelope meta and a header say it is cut.
        let t: any, owner: string
        setups.push(async () => {
          const c = getContainer()
          t = await provisionTenant(c, { handle: `rvcap${Date.now()}`, name: "Many Vendors", currency_code: "bhd" } as any)
          await (c.resolve(TENANT_MODULE) as any).updateTenants({ id: t.tenant.id, mode: "marketplace", settings: { accepting_vendors: true } })
          await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t.tenant.id, key: "modules.marketplace", value: true, reason: "integration test", granted_by: "system:test" })
          await syncMarketplaceModule(c, t.tenant.id, "marketplace")
          await (c.resolve(MARKETPLACE_MODULE) as any).createVendors(Array.from({ length: 501 }, (_, i) => ({ tenant_id: t.tenant.id, handle: `mv${i}-${Date.now()}`, name: `Vendor ${i}`, commission_rate: 10 })))
          owner = await session(`rv-cap-${Date.now()}@example.test`, [{ tenant_id: t.tenant.id, role: "owner" }])
        })

        it("vendors.list over 500 vendors: still a bare array of 500 rows, flagged per row, in meta.list_truncated and in the X-Sedra-List-Truncated header", async () => {
          const token = (await issueSession(getContainer(), owner, "email")).access_token
          const r = await api.post("/sedra/app/invoke/marketplace.vendors.list", { tenant: t.tenant.handle, input: {}, idempotency_key: `cap-${Math.random()}` }, { headers: { authorization: `Bearer ${token}`, ...AWARE }, validateStatus: () => true })
          expect(r.status).toBe(200)
          expect(Array.isArray(r.data.data)).toBe(true)
          expect(r.data.data).toHaveLength(500)
          expect(r.data.data.every((v: any) => v.list_truncated === true && v.list_cap === 500)).toBe(true)
          expect(r.data.meta).toMatchObject({ list_truncated: true, list_cap: 500 })
          expect(r.headers["x-sedra-list-truncated"]).toBe("true")
          const small = await call(owner, "marketplace.vendors.list", t.tenant.handle, { status: "suspended" })
          expect(small.data.meta.list_truncated).toBeUndefined()
          expect(small.headers["x-sedra-list-truncated"]).toBeUndefined()
        })
      }

      {
        let t: any, token: string
        const expectedMilli = { revenue: 0n, orders: 0 }
        let editedId = ""

        setups.push(async () => {
          const c = getContainer()
          t = await provisionTenant(c, { handle: `rveng${Date.now()}`, name: "Engine Orders", currency_code: "bhd" } as any)
          token = await session(`rv-eng-${Date.now()}@example.test`, [{ tenant_id: t.tenant.id, role: "owner" }])
          const om: any = c.resolve(Modules.ORDER)
          const tax = [{ code: "VAT", rate: 10, description: "VAT" }]
          const base = (items: any[], extra: any = {}) => ({ email: "eng@example.com", currency_code: "bhd", sales_channel_id: t.sales_channel_id, region_id: t.region_id, status: "pending", items, ...extra })
          const made = await om.createOrders([
            base([{ title: "Tea", quantity: 3, unit_price: 4.125, tax_lines: tax }], { shipping_methods: [{ name: "Courier", amount: 2.5, tax_lines: tax }] }),
            base([{ title: "Cup", quantity: 2, unit_price: 7.5, tax_lines: tax, adjustments: [{ code: "PROMO", amount: 1.25 }] }]),
            base([{ title: "Pot", quantity: 1, unit_price: 12.999 }]),
            base([{ title: "Edit me", quantity: 2, unit_price: 5, tax_lines: tax }], { shipping_methods: [{ name: "Courier", amount: 1, tax_lines: tax }] }),
            base([{ title: "Gone", quantity: 1, unit_price: 99 }], { status: "canceled" }),
          ])
          // createOrders does not promise to return the orders in input order (ids created in the same millisecond), so find the order by its line.
          const target = made.find((o: any) => o.items?.[0]?.title === "Edit me")
          expect(target).toBeTruthy()
          editedId = target.id
          const item = (target as any).items[0]
          const change = await om.createOrderChange({ order_id: target.id, actions: [{ action: "ITEM_UPDATE", reference: "order", reference_id: target.id, details: { reference_id: item.id, quantity: 5, unit_price: 6.2 } }] })
          await om.confirmOrderChange(change.id ?? change[0]?.id, { confirmed_by: "test" } as any)
        })

        it("an order that was edited really is version > 1, and has one summary row per version", async () => {
          const o = await pg().raw(`select version from "order" where id = ?`, [editedId])
          expect(o.rows[0].version).toBeGreaterThan(1)
          const s = await pg().raw(`select count(*)::int as n, max(version)::int as v from order_summary where order_id = ?`, [editedId])
          expect(s.rows[0].n).toBeGreaterThanOrEqual(2)
          expect(s.rows[0].v).toBe(o.rows[0].version)
        })

        it("SQL revenue equals the sum of the engine's order.total (what the reports summed before), for plain, taxed, discounted, shipped and edited orders", async () => {
          const query: any = getContainer().resolve(ContainerRegistrationKeys.QUERY)
          const { data } = await query.graph({ entity: "order", fields: ["id", "version", "status", "total", "items.title", "items.quantity", "items.unit_price"], filters: { sales_channel_id: t.sales_channel_id } })
          const live = data.filter((o: any) => o.status !== "canceled")
          expect(live).toHaveLength(4)
          let rev = 0n
          for (const o of live) rev += milli(o.total)
          expect(live.find((o: any) => o.id === editedId).version).toBeGreaterThan(1)
          const r = await call(token, "reports.sales_summary", t.tenant.handle, { from, to })
          expect(r.status).toBe(200)
          expect(r.data.data).toMatchObject({ completeness: "complete", orders: 4, canceled_orders: 1 })
          expect(milli(r.data.data.revenue)).toBe(rev)
          // top products use the CURRENT version's lines (the edited item is 5 x 6.200, not 2 x 5.000)
          const edit = r.data.data.currencies[0].top_products.find((p: any) => p.title === "Edit me")
          expect(edit).toMatchObject({ units: 5, revenue: "31.000" })
          expectedMilli.revenue = rev
        })

        it("the daily briefing window sums the same engine totals", async () => {
          const r = await call(token, "reports.daily_briefing", t.tenant.handle)
          expect(r.status).toBe(200)
          expect(r.data.data.completeness).toBe("complete")
          expect(milli(r.data.data.today.revenue)).toBe(expectedMilli.revenue)
        })
      }

      {
        it("a statement over its timeout is a report_window_too_large refusal, never a partial answer, and the setting does not leak to the pool", async () => {
          const db = pg()
          const started = Date.now()
          await expect(timed(db, (q) => q.raw("select pg_sleep(5)"), { timeoutMs: 100 })).rejects.toMatchObject({ code: "report_window_too_large", details: { reason: "report_window_too_large", timeout_ms: 100 } })
          expect(Date.now() - started).toBeLessThan(4000)
          // `set local` ended with the transaction: a plain query on the pool has no short timeout
          const after = await db.raw("show statement_timeout")
          expect(String(after.rows[0].statement_timeout)).not.toMatch(/^100ms$/)
          // a statement inside the limit succeeds and returns its rows
          const ok = await timed(db, async (q) => (await q.raw("select 1 as one")).rows[0].one, { timeoutMs: 5000 })
          expect(ok).toBe(1)
          expect(REPORT_STATEMENT_TIMEOUT_MS).toBe(20000)
        })
      }
    })
  },
})
