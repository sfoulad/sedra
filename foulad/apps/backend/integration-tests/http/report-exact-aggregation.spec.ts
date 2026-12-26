import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import jwt from "jsonwebtoken"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(600 * 1000)

/**
 * Exact money reports at the HTTP layer (R3, money). Synthetic QA businesses only, created by bulk SQL inserts of minimal order
 * rows (never the order workflow): 999, 1,000, 1,001 and 10,000 orders, each in one currency and in several (BHD 3 decimals,
 * USD/SAR 2, JPY 0), with refunds. The expected figures are computed here in integer minor units with BigInt, independent of the
 * code under test. Anything that cannot be exact (missing or non-numeric totals, a refund in another currency than its order,
 * a non-numeric refund) must come back `completeness: "incomplete"` with null totals, on every route a client can use.
 */
const DEC: Record<string, number> = { bhd: 3, usd: 2, sar: 2, jpy: 0 }
const fmt = (m: bigint, d: number) => {
  if (d === 0) return m.toString()
  const s = m.toString().padStart(d + 1, "0")
  return `${s.slice(0, -d)}.${s.slice(-d)}`
}
const DAY = 864e5
const NOW = Date.now()

type Row = { i: number; cur: string; minor: bigint; canceled: boolean; refundMinor: bigint; created: Date; title: string; qty: number }
const gen = (n: number, currencies: string[], seed: number): Row[] => {
  let x = seed
  const next = () => { x = (x * 1103515245 + 12345) % 2147483648; return x }
  return Array.from({ length: n }, (_, i) => {
    const cur = currencies[i % currencies.length]
    const minor = BigInt(1 + (next() % 99999))
    const canceled = i % 7 === 3
    const refundMinor = !canceled && i % 11 === 0 ? minor / 3n : 0n
    // 2..21 days back: inside the default 30-day window, outside "today" and "yesterday".
    const created = new Date(NOW - (2 + (i % 20)) * DAY - (next() % 3600000))
    return { i, cur, minor, canceled, refundMinor, created, title: `P${i % 13}`, qty: 1 + (i % 3) }
  })
}

const expectedFor = (rows: Row[]) => {
  const out = new Map<string, any>()
  for (const r of rows) {
    const e = out.get(r.cur) ?? { orders: 0, canceled: 0, minor: 0n, refund: 0n, days: new Map<string, { orders: number; minor: bigint }>(), products: new Map<string, { units: number; minor: bigint }>() }
    out.set(r.cur, e)
    if (r.canceled) { e.canceled++; continue }
    e.orders++; e.minor += r.minor; e.refund += r.refundMinor
    const day = r.created.toISOString().slice(0, 10)
    const d = e.days.get(day) ?? { orders: 0, minor: 0n }; d.orders++; d.minor += r.minor; e.days.set(day, d)
    const p = e.products.get(r.title) ?? { units: 0, minor: 0n }; p.units += r.qty; p.minor += BigInt(r.qty) * r.minor; e.products.set(r.title, p)
  }
  return out
}

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("report totals are exact over the whole period or declared incomplete", () => {
      const tenants: Record<string, any> = {}
      const data: Record<string, Row[]> = {}
      let token = ""
      let aiToken = ""
      let adminToken = ""
      const pg = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const from = new Date(NOW - 40 * DAY).toISOString()
      const to = new Date(NOW + 60000).toISOString()

      const insertOrders = async (t: any, rows: Row[], o: { tag: string; noSalesChannel?: boolean; noSummary?: Set<number>; badTotal?: Set<number>; badRefund?: Set<number>; refundOtherCurrency?: Set<number> }) => {
        const db = pg()
        const id = (r: Row) => `ord_${o.tag}_${r.i}`
        for (let k = 0; k < rows.length; k += 2500) {
          const chunk = rows.slice(k, k + 2500)
          const orders = chunk.map((r) => ({ id: id(r), cur: r.cur, st: r.canceled ? "canceled" : "pending", sc: o.noSalesChannel ? null : t.sales_channel_id, at: r.created.toISOString() }))
          await db.raw(
            `insert into "order" (id, version, currency_code, status, is_draft_order, sales_channel_id, region_id, created_at, updated_at)
             select x.id, 1, x.cur, x.st::order_status_enum, false, x.sc, ?, x.at::timestamptz, x.at::timestamptz from jsonb_to_recordset(?::jsonb) as x(id text, cur text, st text, sc text, at text)`,
            [t.region_id, JSON.stringify(orders)])
          const sums = chunk.filter((r) => !o.noSummary?.has(r.i)).map((r) => {
            const value = o.badTotal?.has(r.i) ? "n/a" : fmt(r.minor, DEC[r.cur] ?? 2)
            return { id: `ordsum_${o.tag}_${r.i}`, oid: id(r), totals: { raw_current_order_total: { value, precision: 20 }, current_order_total: 0 } }
          })
          await db.raw(
            `insert into order_summary (id, order_id, version, totals, created_at, updated_at) select x.id, x.oid, 1, x.totals, now(), now() from jsonb_to_recordset(?::jsonb) as x(id text, oid text, totals jsonb)`,
            [JSON.stringify(sums)])
          const lines = chunk.map((r) => ({ id: `ordli_${o.tag}_${r.i}`, oid: id(r), title: r.title, qty: String(r.qty), price: fmt(r.minor, DEC[r.cur] ?? 2) }))
          await db.raw(
            `insert into order_line_item (id, title, requires_shipping, is_discountable, is_tax_inclusive, unit_price, raw_unit_price, created_at, updated_at, is_custom_price, is_giftcard)
             select x.id, x.title, false, false, false, x.price::numeric, jsonb_build_object('value', x.price, 'precision', 20), now(), now(), false, false from jsonb_to_recordset(?::jsonb) as x(id text, title text, price text)`,
            [JSON.stringify(lines)])
          await db.raw(
            `insert into order_item (id, order_id, version, item_id, quantity, raw_quantity, fulfilled_quantity, raw_fulfilled_quantity, shipped_quantity, raw_shipped_quantity, return_requested_quantity, raw_return_requested_quantity,
                                    return_received_quantity, raw_return_received_quantity, return_dismissed_quantity, raw_return_dismissed_quantity, written_off_quantity, raw_written_off_quantity, delivered_quantity, raw_delivered_quantity, created_at, updated_at)
             select 'orditem_' || x.id, x.oid, 1, x.id, x.qty::numeric, jsonb_build_object('value', x.qty, 'precision', 20), 0, '{"value":"0","precision":20}'::jsonb, 0, '{"value":"0","precision":20}'::jsonb, 0, '{"value":"0","precision":20}'::jsonb,
                    0, '{"value":"0","precision":20}'::jsonb, 0, '{"value":"0","precision":20}'::jsonb, 0, '{"value":"0","precision":20}'::jsonb, 0, '{"value":"0","precision":20}'::jsonb, now(), now() from jsonb_to_recordset(?::jsonb) as x(id text, oid text, qty text)`,
            [JSON.stringify(lines)])
          const refunds = chunk.filter((r) => !r.canceled && (r.refundMinor > 0n || o.badRefund?.has(r.i) || o.refundOtherCurrency?.has(r.i)))
          if (refunds.length) {
            const pcs = refunds.map((r) => {
              const cur = o.refundOtherCurrency?.has(r.i) ? (r.cur === "bhd" ? "usd" : "bhd") : r.cur
              const value = o.badRefund?.has(r.i) ? "abc" : fmt(r.refundMinor > 0n ? r.refundMinor : 1n, DEC[cur] ?? 2)
              return { id: `pay_${o.tag}_${r.i}`, oid: id(r), cur, value }
            })
            await db.raw(
              `insert into payment_collection (id, currency_code, amount, raw_amount, refunded_amount, raw_refunded_amount, status, created_at, updated_at)
               select x.id, x.cur, 1, '{"value":"1","precision":20}'::jsonb, case when x.value ~ '^[0-9.]+$' then x.value::numeric end, jsonb_build_object('value', x.value, 'precision', 20), 'completed', now(), now() from jsonb_to_recordset(?::jsonb) as x(id text, oid text, cur text, value text)`,
              [JSON.stringify(pcs)])
            await db.raw(
              `insert into order_payment_collection (id, order_id, payment_collection_id, created_at, updated_at) select 'opc_' || x.id, x.oid, x.id, now(), now() from jsonb_to_recordset(?::jsonb) as x(id text, oid text)`,
              [JSON.stringify(pcs)])
          }
        }
      }

      const mkTenant = async (key: string) => {
        const t = await provisionTenant(getContainer(), { handle: `ex${key}${Date.now()}`.toLowerCase(), name: `Exact ${key}`, currency_code: "bhd", settings: { test_business: true } } as any)
        tenants[key] = t
        return t
      }
      const appCall = (cap: string, handle: string, input: any = {}, grouped = true) =>
        api.post(`/sedra/app/invoke/${cap}`, { tenant: handle, input, idempotency_key: `ex-${Math.random()}` }, { headers: { authorization: `Bearer ${token}`, ...(grouped ? { "x-sedra-currency-reports": "grouped, completeness" } : {}) }, validateStatus: () => true })
      const agentCall = (cap: string, handle: string, input: any = {}) =>
        api.post(`/sedra/agent/invoke/${cap}`, { tenant: handle, input, idempotency_key: `ex-${Math.random()}` }, { headers: { authorization: `Bearer ${aiToken}` }, validateStatus: () => true })

      const SIZES = [999, 1000, 1001, 10000]
      const MULTI = ["bhd", "usd", "sar", "jpy"]
      const incomplete: Record<string, { rows: Row[]; opts: any }> = {}

      beforeAll(async () => {
        const c = getContainer()
        for (const n of SIZES) {
          for (const mode of ["single", "multi"] as const) {
            const key = `${mode}${n}`
            const t = await mkTenant(key)
            data[key] = gen(n, mode === "single" ? ["bhd"] : MULTI, n * 31 + (mode === "single" ? 1 : 2))
            await insertOrders(t, data[key], { tag: key })
            // Orders without a sales channel belong to no business: never counted, however large.
            await insertOrders(t, gen(40, ["bhd"], 77).map((r) => ({ ...r, minor: 99999999n })), { tag: `${key}nosc`, noSalesChannel: true })
          }
        }
        const cases: Record<string, any> = {
          missingtotals: { noSummary: new Set([3, 8]) },
          badtotal: { badTotal: new Set([5]) },
          badrefund: { badRefund: new Set([11]) },
          refundothercur: { refundOtherCurrency: new Set([22]) },
        }
        for (const [key, opts] of Object.entries(cases)) {
          const t = await mkTenant(key)
          const rows = gen(60, ["bhd", "usd"], 5).map((r) => ({ ...r, canceled: false, refundMinor: r.i % 11 === 0 ? 100n : 0n }))
          incomplete[key] = { rows, opts }
          await insertOrders(t, rows, { tag: key, ...opts })
        }
        // Empty, padded and invalid currency codes: grouped under one explicit unknown_currency group (padded codes are normalised).
        const tu = await mkTenant("unknown")
        const urows = gen(12, ["bhd", "", "  USD ", "xx"], 9).map((r) => ({ ...r, canceled: false, refundMinor: 0n }))
        data.unknown = urows
        await insertOrders(tu, urows, { tag: "unknown" })

        // Bulk-inserted rows have no planner statistics until autovacuum runs; production tables are analysed continuously.
        await pg().raw(`analyze "order", order_summary, order_item, order_line_item, payment_collection, order_payment_collection`)
        const u = ((await createUsersWorkflow(c).run({ input: { users: [{ email: `exact-${Date.now()}@example.test` }] } as any })).result as any)[0].id as string
        const svc: any = c.resolve(TENANT_MODULE)
        await svc.createTenantMembers(Object.values(tenants).map((t: any) => ({ tenant_id: t.tenant.id, actor_type: "user", actor_id: u, role: "owner" })))
        token = (await issueSession(c, u, "email")).access_token
        const s = generateSecret("fos_ai")
        const client = await svc.createApiClients({ name: "exact-agent", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES.filter((x) => x !== "payments:sensitive") } })
        await svc.createTenantMembers(Object.values(tenants).map((t: any) => ({ tenant_id: t.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })))
        aiToken = s.token
        const secret = (c.resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret
        adminToken = jwt.sign({ actor_id: u, actor_type: "user", auth_identity_id: `authid_${u}`, app_metadata: { user_id: u } }, secret, { expiresIn: "1h" })
      })

      const assertExact = (d: any, rows: Row[]) => {
        const exp = expectedFor(rows)
        expect(d.completeness).toBe("complete")
        expect(d.truncated).toBe(false)
        expect(d.completeness_reason).toBeUndefined()
        expect(d.currencies.map((c: any) => c.currency_code)).toEqual([...exp.keys()].sort())
        for (const [cur, e] of exp) {
          const got = d.currencies.find((c: any) => c.currency_code === cur)
          const dp = DEC[cur]
          expect(got.orders).toBe(e.orders)
          expect(got.canceled_orders).toBe(e.canceled)
          expect(got.revenue).toBe(fmt(e.minor, dp))
          expect(got.refunded).toBe(fmt(e.refund, dp))
          expect(got.net_revenue).toBe(fmt((e.minor as bigint) - (e.refund as bigint), dp))
          expect(got.average_order_value).toBe(fmt((2n * e.minor + BigInt(e.orders)) / (2n * BigInt(e.orders)), dp))
          expect(got.by_day).toEqual([...e.days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, v]: any) => ({ day, orders: v.orders, revenue: fmt(v.minor, dp) })))
          const top = [...e.products.entries()].sort((a: any, b: any) => (a[1].minor === b[1].minor ? (a[0] < b[0] ? -1 : 1) : a[1].minor > b[1].minor ? -1 : 1)).slice(0, 10)
          expect(got.top_products).toEqual(top.map(([title, v]: any) => ({ title, units: v.units, revenue: fmt(v.minor, dp) })))
          expect(got.partial).toBeUndefined()
        }
        if (exp.size > 1) {
          expect(d.mixed_currency).toBe(true)
          for (const k of ["revenue", "refunded", "net_revenue", "average_order_value", "currency_code"]) expect(d[k]).toBeNull()
        }
      }

      for (const n of SIZES) {
        for (const mode of ["single", "multi"] as const) {
          it(`${mode} currency, ${n} orders: totals equal an independent per-order exact sum (app route, agent route)`, async () => {
            const key = `${mode}${n}`
            const t = tenants[key]
            const app = await appCall("reports.sales_summary", t.tenant.handle, { from, to })
            expect(app.status).toBe(200)
            assertExact(app.data.data, data[key])
            const exp = expectedFor(data[key])
            const dp = DEC[[...exp.keys()][0]]
            if (mode === "single") {
              // Same figures as legacy numbers, and an older client (no header) still gets a complete single-currency answer.
              const e = [...exp.values()][0]
              const legacy = await appCall("reports.sales_summary", t.tenant.handle, { from, to }, false)
              expect(legacy.status).toBe(200)
              expect(legacy.data.data).toMatchObject({ completeness: "complete", currency_code: "bhd", revenue: Number(fmt(e.minor, dp)), orders: e.orders })
            } else {
              // An older client cannot read a mixed answer: refused, no money in the refusal.
              const legacy = await appCall("reports.sales_summary", t.tenant.handle, { from, to }, false)
              expect(legacy.status).toBe(403)
              expect(legacy.data.error.details.reason).toBe("app_update_required")
              expect(JSON.stringify(legacy.data)).not.toMatch(/revenue/)
            }
            const ai = await agentCall("reports.sales_summary", t.tenant.handle, { from, to })
            expect(ai.status).toBe(200)
            assertExact(ai.data.data, data[key])
          })
        }
      }

      it("fixture size proof: the orders really are in the database (999, 1000, 1001, 10000, none counted from outside the business)", async () => {
        for (const n of SIZES) {
          for (const mode of ["single", "multi"]) {
            const c = await pg().raw(`select count(*)::int as n from "order" where id like ?`, [`ord\\_${mode}${n}\\_%`])
            expect(c.rows[0].n).toBe(n)
            const o = await pg().raw(`select count(*)::int as n from "order" where id like ? and sales_channel_id is null`, [`ord\\_${mode}${n}nosc\\_%`])
            expect(o.rows[0].n).toBe(40)
          }
        }
      })

      it("empty, padded and invalid currency codes: one explicit unknown_currency group, padded codes normalised, exact", async () => {
        const r = await appCall("reports.sales_summary", tenants.unknown.tenant.handle, { from, to })
        expect(r.status).toBe(200)
        const exp = new Map<string, bigint>()
        for (const o of data.unknown) {
          const k = (o.cur ?? "").trim().toLowerCase()
          const key = /^[a-z]{3}$/.test(k) ? k : "unknown_currency"
          exp.set(key, (exp.get(key) ?? 0n) + o.minor)
        }
        expect(r.data.data.currencies.map((c: any) => c.currency_code)).toEqual([...exp.keys()].sort())
        expect(r.data.data.mixed_currency).toBe(true)
        expect(r.data.data.completeness).toBe("complete")
        const unknown = r.data.data.currencies.find((c: any) => c.currency_code === "unknown_currency")
        expect(unknown.revenue).toBe(fmt(exp.get("unknown_currency")!, 2))
        const usd = r.data.data.currencies.find((c: any) => c.currency_code === "usd")
        expect(usd.revenue).toBe(fmt(exp.get("usd")!, 2))
      })

      for (const key of ["missingtotals", "badtotal", "badrefund", "refundothercur"]) {
        it(`${key}: declared incomplete on the app route (grouped and older client), the agent route and the briefing; null totals, partial_* labelled, never a total`, async () => {
          const h = tenants[key].tenant.handle
          const grouped = await appCall("reports.sales_summary", h, { from, to })
          expect(grouped.status).toBe(200)
          const d = grouped.data.data
          expect(d).toMatchObject({ completeness: "incomplete", truncated: true, revenue: null, refunded: null, net_revenue: null, average_order_value: null })
          expect(typeof d.completeness_reason).toBe("string")
          expect(d.covered.orders).toBeLessThanOrEqual(60)
          for (const c of d.currencies) {
            expect(c).toMatchObject({ revenue: null, refunded: null, net_revenue: null, average_order_value: null, partial: true })
            expect(c.by_day ?? []).toEqual([])
            expect(typeof c.partial_revenue).toBe("string")
          }
          // A build that sends only `grouped` (from before `completeness`) is refused too: it must never see null money beside real counts.
          const groupedOnly = await api.post("/sedra/app/invoke/reports.sales_summary", { tenant: h, input: { from, to }, idempotency_key: `ex-${Math.random()}` }, { headers: { authorization: `Bearer ${token}`, "x-sedra-currency-reports": "grouped" }, validateStatus: () => true })
          expect(groupedOnly.status).toBe(403)
          expect(groupedOnly.data.error.details.reason).toBe("app_update_required")
          expect(JSON.stringify(groupedOnly.data)).not.toMatch(/revenue|partial/)
          // An older Apple client (no header): refused, nothing that looks like a total.
          const legacy = await appCall("reports.sales_summary", h, { from, to }, false)
          expect(legacy.status).toBe(403)
          expect(legacy.data.error.details.reason).toBe("app_update_required")
          expect(JSON.stringify(legacy.data)).not.toMatch(/revenue/)
          const ai = await agentCall("reports.sales_summary", h, { from, to })
          expect(ai.status).toBe(200)
          expect(ai.data.data).toMatchObject({ completeness: "incomplete", revenue: null, net_revenue: null })
          // compare_businesses: the business is not comparable and its totals are labelled incomplete.
          const cmp = await appCall("reports.compare_businesses", h, { from, to })
          // It compares every business of the caller: this business is flagged incomplete with no money, the clean ones are untouched.
          expect(cmp.status).toBe(200)
          const me = cmp.data.data.businesses.find((b: any) => b.tenant === h)
          expect(me.completeness).toBe("incomplete")
          expect(JSON.stringify(me)).not.toMatch(/"revenue":"[0-9]/)
          expect(cmp.data.data.totals_by_currency.some((x: any) => x.completeness === "incomplete" || x.revenue === null)).toBe(true)
        })
      }

      it("missing totals: the exact orders are still counted correctly in what is labelled partial (not hidden, not mixed with a total)", async () => {
        const r = await appCall("reports.sales_summary", tenants.missingtotals.tenant.handle, { from, to })
        const { rows, opts } = incomplete.missingtotals
        const exp = new Map<string, bigint>()
        for (const o of rows) if (!opts.noSummary.has(o.i)) exp.set(o.cur, (exp.get(o.cur) ?? 0n) + o.minor)
        for (const [cur, m] of exp) expect(r.data.data.currencies.find((c: any) => c.currency_code === cur).partial_revenue).toBe(fmt(m, DEC[cur]))
      })

      it("the daily briefing: complete figures for a clean business, incomplete (null money, no percentages) otherwise; older client never sees a total", async () => {
        const db = pg()
        const BH = 3 * 3600 * 1000
        const n = new Date(Date.now() + BH); n.setUTCHours(0, 0, 0, 0)
        const todayStart = n.getTime() - BH
        const fresh = async (key: string, bad = false) => {
          const t = tenants[key]
          const mkrows = (len: number, at: number, seed: number) => gen(len, ["bhd"], seed).map((r) => ({ ...r, canceled: false, refundMinor: 0n, created: new Date(at) }))
          const today = mkrows(5, Math.min(Date.now() - 1000, todayStart + 2000), 41)
          const yesterday = mkrows(4, todayStart - 6 * 3600 * 1000, 43).map((r) => ({ ...r, i: r.i + 100 }))
          await insertOrders(t, [...today, ...yesterday], { tag: `${key}brief`, ...(bad ? { noSummary: new Set([today[0].i]) } : {}) })
          return { today, yesterday }
        }
        const clean = await fresh("single999")
        const r = await appCall("reports.daily_briefing", tenants.single999.tenant.handle)
        expect(r.status).toBe(200)
        const sum = (rows: Row[]) => rows.reduce((a, x) => a + x.minor, 0n)
        expect(r.data.data.completeness).toBe("complete")
        expect(r.data.data.truncated).toBe(false)
        expect(r.data.data.today).toMatchObject({ orders: 5, revenue: Number(fmt(sum(clean.today), 3)) })
        expect(r.data.data.yesterday).toMatchObject({ orders: 4, revenue: Number(fmt(sum(clean.yesterday), 3)) })
        // older client on a complete single-currency briefing: unchanged
        expect((await appCall("reports.daily_briefing", tenants.single999.tenant.handle, {}, false)).data.data.completeness).toBe("complete")
        await fresh("missingtotals", true)
        const bad = await appCall("reports.daily_briefing", tenants.missingtotals.tenant.handle)
        expect(bad.status).toBe(200)
        expect(bad.data.data.completeness).toBe("incomplete")
        expect(bad.data.data.truncated).toBe(true)
        expect(bad.data.data.today.revenue).toBeNull()
        expect(bad.data.data.today.vs_last_week_pct).toBeNull()
        expect(bad.data.data.yesterday.revenue).toBeNull()
        const old = await appCall("reports.daily_briefing", tenants.missingtotals.tenant.handle, {}, false)
        expect(old.status).toBe(200)
        expect(old.data.data.today).toBeNull()
        expect(old.data.data.yesterday).toBeNull()
        void db
      })

      it("the admin overview: exact per-currency figures for a clean business, 'incomplete' with null money otherwise", async () => {
        const res = await api.get("/admin/foulad/overview", { headers: { authorization: `Bearer ${adminToken}` }, validateStatus: () => true })
        expect(res.status).toBe(200)
        const row = (key: string) => res.data.tenants.find((t: any) => t.handle === tenants[key].tenant.handle)
        const clean = row("multi1001").sales_30d
        assertExact(clean, data.multi1001)
        const bad = row("badrefund").sales_30d
        expect(bad).toMatchObject({ completeness: "incomplete", truncated: true, revenue: null, net_revenue: null })
        for (const c of bad.currencies) expect(c.revenue).toBeNull()
      })
      // The statement timeout is tested against real Postgres in report-engine-vendor-incomplete.spec.ts (service level, pg_sleep).
    })
  },
})
