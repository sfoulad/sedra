import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { performance } from "node:perf_hooks"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { BILLING_MODULE } from "../../src/modules/billing"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import * as next from "../../src/lib/foulad/reporting"
import * as ref from "./fixtures/reporting-reference"
import { measureEventLoop } from "../../src/lib/foulad/event-loop"

/**
 * The finance reports were rewritten for CPU (SQL instead of query.graph for order money, one set of reads per
 * request). This suite seeds varied data on real Postgres and asserts that every report is deep-equal to the previous
 * implementation (kept verbatim in fixtures/reporting-reference.ts), compared both as objects and as exact JSON
 * strings (money is decimal strings, so no float rounding can hide a difference). It also prints old vs new timings.
 *
 * Coverage: several businesses (single, operator-run marketplace, Sedra Marketplace, a "qa-" test business, a business
 * flagged test_business), currencies with 3 decimals (BHD, KWD, OMR) and 2 decimals (USD, EUR) in the same period,
 * tax-exclusive and tax-inclusive lines with one or two tax lines, item and shipping discounts (tax-inclusive and not),
 * credit lines, paid / partially paid / unpaid / partially refunded / fully refunded / canceled orders, returned
 * quantities, a second order version (order edit), manual, offline and sandbox payment providers, payment reversals,
 * reservations, marketplace shares with several commission rates, recipients and settlement states, and live vs
 * sandbox billing accounts, invoices (draft/open/paid/void) and ledger entries.
 */
jest.setTimeout(30 * 60 * 1000)

const ORDERS_PER_TENANT = Number(process.env.FINANCE_EQ_ORDERS ?? 60)

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("finance reports: rewritten implementation equals the previous one", () => {
      it("produces identical reports for every filter combination", async () => {
        const c = getContainer()
        const seeded = await seed(c)
        const now = new Date()
        const q = (extra: Record<string, any> = {}) => ({ from: new Date(now.getTime() - 400 * 864e5).toISOString(), to: new Date(now.getTime() + 864e5).toISOString(), ...extra })

        const combos: Array<[string, Record<string, any>]> = [
          ["default", q()],
          ["sandbox", q({ environment: "sandbox" })],
          ["month/Asia/Bahrain", q({ interval: "month", timezone: "Asia/Bahrain" })],
          ["week/UTC", q({ interval: "week" })],
          ["tenant", q({ tenant: seeded.handles.shop })],
          ["tenant+sandbox", q({ tenant: seeded.handles.qa, environment: "sandbox" })],
          ["marketplace tenant", q({ tenant: seeded.handles.mkt })],
          ["currency bhd", q({ currency: "bhd" })],
          ["currency usd", q({ currency: "usd" })],
          ["currency kwd", q({ currency: "kwd" })],
          ["channel marketplace", q({ channel: "marketplace" })],
          ["category product", q({ category: "product" })],
          ["category reservation", q({ category: "reservation" })],
          ["payment_status partially_refunded", q({ payment_status: "partially_refunded" })],
          ["payment_status refunded", q({ payment_status: "refunded" })],
          ["payment_status paid", q({ payment_status: "paid" })],
          ["payment_status not_paid", q({ payment_status: "not_paid" })],
          ["payment_status partially_paid", q({ payment_status: "partially_paid" })],
          ["payment_provider manual", q({ payment_provider: "pp_system_default" })],
          ["marketplace filter", q({ marketplace: seeded.handles.sedraMkt })],
          ["vendor + settlement", q({ vendor: seeded.vendorHandle, settlement_status: "payable" })],
          ["subscriptions status/plan", q({ status: "active", plan: "growth" })],
          ["invoice_status paid", q({ invoice_status: "paid" })],
          ["invoice_status open sandbox", q({ invoice_status: "open", environment: "sandbox" })],
          ["short period", { from: new Date(now.getTime() - 20 * 864e5).toISOString(), to: now.toISOString() }],
        ]

        const mismatches: string[] = []
        const check = (label: string, a: any, b: any) => {
          const sa = JSON.stringify(a), sb = JSON.stringify(b)
          if (sa !== sb) mismatches.push(`${label}\n old: ${sb.slice(0, 3000)}\n new: ${sa.slice(0, 3000)}`)
        }
        for (const [label, query] of combos) {
          const fNew = await next.parseFilters(c, query)
          const fOld = await ref.parseFilters(c, query)
          const oldAll = {
            merchant_sales: await ref.salesReport(c, fOld), subscriptions: await ref.subscriptionsReport(c, fOld),
            marketplace_commissions: await ref.commissionsReport(c, fOld), sedra_platform: await ref.platformOverview(c, fOld),
          }
          check(`${label}: admin finance reports`, await next.adminFinanceReports(c, fNew), oldAll)
          check(`${label}: salesReport`, await next.salesReport(c, fNew), oldAll.merchant_sales)
          check(`${label}: salesReport no breakdowns`, await next.salesReport(c, fNew, { breakdowns: false }), await ref.salesReport(c, fOld, { breakdowns: false }))
          check(`${label}: salesTransactions`, await next.salesTransactions(c, { ...fNew, limit: 200 }), await ref.salesTransactions(c, { ...fOld, limit: 200 }))
          for (const includeCanceled of [undefined, true, false]) {
            check(`${label}: salesTransactions include_canceled=${includeCanceled}`, await next.salesTransactions(c, { ...fNew, limit: 200 }, { includeCanceled }), await ref.salesTransactions(c, { ...fOld, limit: 200 }, { includeCanceled }))
          }
          check(`${label}: salesTransactions by total`, await next.salesTransactions(c, { ...fNew, sort: "-total", limit: 200 }), await ref.salesTransactions(c, { ...fOld, sort: "-total", limit: 200 }))
          check(`${label}: subscriptionsReport`, await next.subscriptionsReport(c, fNew), oldAll.subscriptions)
          check(`${label}: commissionsReport`, await next.commissionsReport(c, fNew), oldAll.marketplace_commissions)
          check(`${label}: platformOverview`, await next.platformOverview(c, fNew), oldAll.sedra_platform)
          for (const tid of seeded.tenantIds) {
            check(`${label}: merchantMarketplaceSales ${tid}`, await next.merchantMarketplaceSales(c, { ...fNew, tenantId: tid }), await ref.merchantMarketplaceSales(c, { ...fOld, tenantId: tid }))
          }
          check(`${label}: operator commissions`, await next.commissionsReport(c, { ...fNew, tenantId: undefined, marketplaceId: seeded.mktId }), await ref.commissionsReport(c, { ...fOld, tenantId: undefined, marketplaceId: seeded.mktId }))
        }
        if (mismatches.length) console.error(mismatches.join("\n\n"))
        expect(mismatches).toEqual([])

        // The seeded data must actually exercise what the comparison claims to cover.
        const f = await next.parseFilters(c, q())
        const all = await next.adminFinanceReports(c, f)
        const cur = (r: any[]) => r.map((x: any) => x.currency_code).sort()
        expect(cur(all.merchant_sales.summary.by_currency)).toEqual(expect.arrayContaining(["bhd", "eur", "kwd", "omr", "usd"]))
        const statuses = all.merchant_sales.breakdowns.by_payment_status.map((x: any) => x.key)
        expect(statuses).toEqual(expect.arrayContaining(["paid", "partially_paid", "not_paid", "partially_refunded", "refunded"]))
        expect(all.merchant_sales.summary.by_currency.some((x: any) => x.canceled_count > 0)).toBe(true)
        expect(all.marketplace_commissions.summary.by_currency.flatMap((x: any) => x.commission_rates).length).toBeGreaterThan(1)
        expect(all.sedra_platform.by_currency.length).toBeGreaterThan(0)
        const sandbox = await next.adminFinanceReports(c, await next.parseFilters(c, q({ environment: "sandbox" })))
        expect(sandbox.subscriptions.invoices.issued_in_period.length).toBeGreaterThan(0)
        expect(all.subscriptions.invoices.issued_in_period.length).toBeGreaterThan(0)

        // Benchmark only (SEDRA_BENCHMARK=1: nightly and manual runs, see .github/workflows/foulad-ci.yml). The equality
        // assertions above run on every pull request; this part only measures and asserts nothing.
        if (process.env.SEDRA_BENCHMARK) {
          // Timing on the seeded data (same process, warm): previous implementation vs new, median of 5 runs each.
          const time = async (fn: () => Promise<any>) => {
            const runs: number[] = []
            for (let i = 0; i < 5; i++) { const t = performance.now(); await fn(); runs.push(performance.now() - t) }
            return Math.round(runs.sort((a, b) => a - b)[2])
          }
          const fo = await ref.parseFilters(c, q())
          const oldMs = await time(async () => Promise.all([ref.salesReport(c, fo), ref.subscriptionsReport(c, fo), ref.commissionsReport(c, fo), ref.platformOverview(c, fo)]))
          const newMs = await time(async () => next.adminFinanceReports(c, await next.parseFilters(c, q())))
          const oldOrders = await time(async () => ref.salesRows(c, fo))
          const newOrders = await time(async () => next.salesRows(c, await next.parseFilters(c, q())))
          const loopOld = (await measureEventLoop(async () => Promise.all([ref.salesReport(c, fo), ref.subscriptionsReport(c, fo), ref.commissionsReport(c, fo), ref.platformOverview(c, fo)]))).loop
          const loopNew = (await measureEventLoop(async () => next.adminFinanceReports(c, await next.parseFilters(c, q())))).loop
          console.log(`[finance-equality] event loop during the request: old p99 ${loopOld.p99_ms} ms max ${loopOld.max_ms} ms; new p99 ${loopNew.p99_ms} ms max ${loopNew.max_ms} ms`)
          console.log(`[finance-equality] orders=${seeded.orders} combos=${combos.length} admin finance reports: old ${oldMs} ms, new ${newMs} ms; salesRows: old ${oldOrders} ms, new ${newOrders} ms`)
        }
      })

      it("matches on engine edge cases (review of #66)", async () => {
        const c = getContainer()
        const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const orderSvc: any = c.resolve(Modules.ORDER)
        const { tenant } = await provisionTenant(c, { handle: "rv-shop", name: "Rv shop", currency_code: "bhd" } as any)
        const { rows: links } = await pg.raw(`select sales_channel_id from foulad_tenant_foulad_tenant_sales_channel_sales_channel where foulad_tenant_id = ? and deleted_at is null`, [tenant.id])
        const sc = links[0].sales_channel_id
        const base = (cur: string, extra: any = {}) => ({ currency_code: cur, sales_channel_id: sc, email: "rv@example.test", status: "pending", ...extra })
        const item = (p: string, q = 1, incl = false, extra: any = {}) => ({ title: "X", quantity: q, unit_price: p, is_tax_inclusive: incl, tax_lines: [{ code: "VAT", rate: 10 }], ...extra })
        const ship = (a: string, incl = false) => ({ name: "S", amount: a, is_tax_inclusive: incl, tax_lines: [{ code: "VAT", rate: 10 }], adjustments: [{ code: "SH", amount: "0.3" }] })
        const named: Record<string, string> = {}
        const mk = async (name: string, data: any) => { const [o] = await orderSvc.createOrders([data]); named[name] = o.id; return o }

        await mk("shipping_only", base("bhd", { items: [], shipping_methods: [ship("1.5", true)] }))
        await mk("jpy", base("jpy", { items: [item("1999", 3, true, { adjustments: [{ code: "P", amount: "333", is_tax_inclusive: true }] })], shipping_methods: [ship("500")] }))
        await mk("neg_credit", base("usd", { items: [item("10.00", 1)], credit_lines: [{ amount: "-2.5", reference: "x", reference_id: "y" }] }))
        await mk("repeating", base("kwd", { items: [item("0.333333333333333333", 7, true, { tax_lines: [{ code: "A", rate: 7.775 }, { code: "B", rate: 3.333 }] })], shipping_methods: [ship("0.777", true)] }))
        await mk("refund_gt_paid", base("bhd", { items: [item("5.000", 1)] }))
        await mk("del_taxline", base("bhd", { items: [item("5.000", 2)], shipping_methods: [ship("1")] }))
        await mk("del_lineitem", base("bhd", { items: [item("5.000", 2), item("3.000", 1)] }))
        await mk("del_adjust", base("bhd", { items: [item("5.000", 2, false, { adjustments: [{ code: "P", amount: "1" }] })] }))
        await mk("del_credit", base("bhd", { items: [item("5.000", 2)], credit_lines: [{ amount: "1", reference: "x", reference_id: "y" }] }))
        await mk("no_summary", base("bhd", { items: [item("5.000", 2)] }))
        await mk("return", base("bhd", { items: [item("4.000", 3)], shipping_methods: [ship("1")] }))
        await mk("exchange", base("bhd", { items: [item("4.000", 3)], shipping_methods: [ship("1")] }))
        await mk("claim", base("bhd", { items: [item("4.000", 3)], shipping_methods: [ship("1")] }))
        await mk("edit", base("bhd", { items: [item("4.000", 3, false, { adjustments: [{ code: "P", amount: "0.5" }] })], shipping_methods: [ship("1")] }))
        await mk("two_summaries", base("bhd", { items: [item("6.000", 1)] }))
        // Fallback path (summary without original_order_total) with credit lines below the old fixed 0.01 threshold
        // in the currency's own unit: the engine must not get the currency, or these totals would change.
        await mk("jpy_credit_no_orig", base("jpy", { items: [item("19.987333", 3, true)], credit_lines: [{ amount: "-1", reference: "x", reference_id: "y" }] }))
        await mk("bhd_credit_no_orig", base("bhd", { items: [item("5.125", 2)], credit_lines: [{ amount: "0.005", reference: "x", reference_id: "y" }] }))

        const steps: string[] = []
        const tryStep = async (label: string, fn: () => Promise<any>) => { try { await fn(); steps.push(`ok ${label}`) } catch (e: any) { steps.push(`FAILED ${label}: ${e.message}`) } }
        const full = await orderSvc.listOrders({ id: Object.values(named) }, { select: ["id", "total"], relations: ["items"], take: 100 })
        const byId = new Map<string, any>(full.map((o: any) => [o.id, o]))
        await tryStep("refund_gt_paid", () => orderSvc.addOrderTransactions([{ order_id: named.refund_gt_paid, amount: 2, currency_code: "bhd", reference: "capture" }, { order_id: named.refund_gt_paid, amount: -4, currency_code: "bhd", reference: "refund" }]))
        await tryStep("jpy paid", () => orderSvc.addOrderTransactions([{ order_id: named.jpy, amount: Number(byId.get(named.jpy).total), currency_code: "jpy", reference: "capture" }]))
        await tryStep("del_taxline", () => pg.raw(`update order_line_item_tax_line set deleted_at = now() where item_id in (select item_id from order_item where order_id = ?)`, [named.del_taxline]).then(() => pg.raw(`update order_shipping_method_tax_line set deleted_at = now() where shipping_method_id in (select shipping_method_id from order_shipping where order_id = ?)`, [named.del_taxline])))
        await tryStep("del_lineitem", () => pg.raw(`update order_line_item set deleted_at = now() where id = (select item_id from order_item where order_id = ? order by id limit 1)`, [named.del_lineitem]))
        await tryStep("del_adjust", () => pg.raw(`update order_line_item_adjustment set deleted_at = now() where item_id in (select item_id from order_item where order_id = ?)`, [named.del_adjust]))
        await tryStep("del_credit", () => pg.raw(`update order_credit_line set deleted_at = now() where order_id = ?`, [named.del_credit]))
        await tryStep("no_summary", () => pg.raw(`delete from order_summary where order_id = ?`, [named.no_summary]))
        for (const n of ["jpy_credit_no_orig", "bhd_credit_no_orig"]) await tryStep(`${n} strip original total`, () => pg.raw(`update order_summary set totals = totals - 'original_order_total' - 'raw_original_order_total' where order_id = ?`, [named[n]]))
        await tryStep("two_summaries", () => pg.raw(`insert into order_summary (id, order_id, version, totals, created_at, updated_at) select 'ordsum_00000rv', order_id, version, jsonb_set(totals, '{paid_total}', '999'), now(), now() from order_summary where order_id = ?`, [named.two_summaries]))
        const itemOf = (n: string) => byId.get(named[n]).items[0].id
        for (const n of ["return", "exchange", "claim"]) await tryStep(`fulfill ${n}`, () => orderSvc.registerFulfillment({ order_id: named[n], items: [{ id: itemOf(n), quantity: 3 }] }))
        await tryStep("return create+receive", async () => {
          const r = await orderSvc.createReturn({ order_id: named.return, items: [{ id: itemOf("return"), quantity: 1 }] })
          await orderSvc.receiveReturn({ return_id: r.id, items: [{ id: itemOf("return"), quantity: 1 }] })
      })
        await tryStep("exchange", () => orderSvc.createExchange({ order_id: named.exchange, return_items: [{ id: itemOf("exchange"), quantity: 1 }], additional_items: [{ title: "New", quantity: 2, unit_price: 2.5, tax_lines: [{ code: "VAT", rate: 10 }] }] as any }))
        await tryStep("claim", () => orderSvc.createClaim({ order_id: named.claim, type: "replace", claim_items: [{ id: itemOf("claim"), quantity: 1 }], additional_items: [{ title: "Repl", quantity: 1, unit_price: 4, tax_lines: [{ code: "VAT", rate: 10 }] }] as any }))
        await tryStep("edit", async () => {
          const o = byId.get(named.edit)
          const ch = await orderSvc.createOrderChange({ order_id: o.id, change_type: "edit" })
          await orderSvc.addOrderAction({ order_change_id: ch.id, order_id: o.id, version: ch.version, action: "ITEM_UPDATE", details: { reference_id: o.items[0].id, quantity: 5 } })
          await orderSvc.confirmOrderChange(ch.id)
      })
        await tryStep("edit paid+refund", () => orderSvc.addOrderTransactions([{ order_id: named.edit, amount: 13.42, currency_code: "bhd", reference: "capture" }, { order_id: named.edit, amount: -1.005, currency_code: "bhd", reference: "refund" }]))
        const { rows: vers } = await pg.raw(`select id, version from "order" where id = any(?)`, [Object.values(named)])
        console.log("[rv66] steps\n" + steps.join("\n") + "\n" + JSON.stringify(vers))

        // A real return and a real exchange cannot be seeded: the order module throws while setting them up (see the
        // steps log). Everything else must have been applied, or the comparison below would not cover it.
        for (const label of ["refund_gt_paid", "jpy paid", "del_taxline", "del_lineitem", "del_adjust", "del_credit", "no_summary", "two_summaries", "jpy_credit_no_orig strip original total", "bhd_credit_no_orig strip original total", "fulfill claim", "claim", "edit", "edit paid+refund"]) {
          expect(steps).toContain(`ok ${label}`)
        }
        expect(vers.find((v: any) => v.id === named.edit).version).toBeGreaterThan(1)

        const now = Date.now()
        const q = { from: new Date(now - 864e5).toISOString(), to: new Date(now + 864e5).toISOString() }
        const diffs: string[] = []
        const { rows: stripped } = await pg.raw(`select count(*)::int as n from order_summary where order_id = any(?) and not jsonb_exists(totals, 'original_order_total')`, [[named.jpy_credit_no_orig, named.bhd_credit_no_orig]])
        expect(stripped[0].n).toBe(2)
        for (const extra of [{}, { payment_status: "not_paid" }, { payment_status: "refunded" }, { currency: "jpy" }, { currency: "kwd" }, { currency: "bhd" }]) {
          const fN = await next.parseFilters(c, { ...q, ...extra } as any), fO = await ref.parseFilters(c, { ...q, ...extra } as any)
          const rn = await next.salesRows(c, fN), ro = await ref.salesRows(c, fO)
          for (const [name, id] of Object.entries(named)) {
            const a = JSON.stringify(rn.find((r) => r.id === id)), b = JSON.stringify(ro.find((r) => r.id === id))
            if (a !== b) diffs.push(`${JSON.stringify(extra)} ${name}\n old ${b}\n new ${a}`)
          }
          if (JSON.stringify(rn) !== JSON.stringify(ro)) diffs.push(`${JSON.stringify(extra)} salesRows differ`)
          for (const includeCanceled of [undefined, true, false]) {
            if (JSON.stringify(await next.salesTransactions(c, { ...fN, limit: 200 }, { includeCanceled })) !== JSON.stringify(await ref.salesTransactions(c, { ...fO, limit: 200 }, { includeCanceled }))) diffs.push(`${JSON.stringify(extra)} transactions include_canceled=${includeCanceled} differ`)
          }
          const A = JSON.stringify(await next.adminFinanceReports(c, fN))
          const B = JSON.stringify({ merchant_sales: await ref.salesReport(c, fO), subscriptions: await ref.subscriptionsReport(c, fO), marketplace_commissions: await ref.commissionsReport(c, fO), sedra_platform: await ref.platformOverview(c, fO) })
          if (A !== B) diffs.push(`${JSON.stringify(extra)} admin reports differ`)
        }
        // Both credit-line orders are in the report (so the equality above covered them).
        const rowsAll = await next.salesRows(c, await next.parseFilters(c, q as any))
        for (const n of ["jpy_credit_no_orig", "bhd_credit_no_orig"]) expect(rowsAll.find((r) => r.id === named[n])).toBeDefined()
        if (diffs.length) console.error("[finance-equality] edge-case diffs\n" + diffs.join("\n\n"))
        expect(diffs).toEqual([])

        // Safety net: a period with more orders than the bound is refused before anything is loaded.
        const prev = process.env.SEDRA_REPORT_MAX_ORDERS
        process.env.SEDRA_REPORT_MAX_ORDERS = "3"
        try {
          const err: any = await next.adminFinanceReports(c, await next.parseFilters(c, q as any)).then(() => null, (e) => e)
          expect(err?.code).toBe("report_window_too_large")
          expect(err?.status).toBe(422)
          expect(err?.toJSON().user_message).toEqual({ en: "Choose a shorter period", ar: "اختر فترة أقصر" })
          expect(err?.details).toEqual(expect.objectContaining({ reason: "report_window_too_large", max_orders: 3 }))
        } finally {
          if (prev === undefined) delete process.env.SEDRA_REPORT_MAX_ORDERS
          else process.env.SEDRA_REPORT_MAX_ORDERS = prev
        }
      })
    })
  },
})

/* ------------------------------------------------------------------ seed */

async function seed(c: any) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const tenants = c.resolve(TENANT_MODULE)
  const link = c.resolve(ContainerRegistrationKeys.LINK)
  const orderSvc = c.resolve(Modules.ORDER)
  const paymentSvc = c.resolve(Modules.PAYMENT)

  const handles = { shop: "eq-shop", mkt: "eq-mkt", sedraMkt: "sedra", qa: "qa-eq", flagged: "eq-flagged" }
  const made: Record<string, any> = {}
  for (const [key, handle] of Object.entries(handles)) {
    const { tenant } = await provisionTenant(c, { handle, name: `Eq ${key}`, currency_code: "bhd", ...(key === "flagged" ? { settings: { test_business: true } } : {}) } as any)
    made[key] = tenant
  }
  await tenants.updateTenants({ id: made.mkt.id, mode: "marketplace" })
  await tenants.updateTenants({ id: made.sedraMkt.id, mode: "marketplace" })
  const { rows: links } = await pg.raw(`select foulad_tenant_id, sales_channel_id from foulad_tenant_foulad_tenant_sales_channel_sales_channel where deleted_at is null`)
  const scOf = (tid: string) => links.find((l: any) => l.foulad_tenant_id === tid).sales_channel_id

  const currencies = ["bhd", "usd", "kwd", "eur", "omr"]
  const price = (cur: string, i: number) => (["bhd", "kwd", "omr"].includes(cur) ? `${(1 + (i % 7)) * 1.125 + 0.333}` : `${(3 + (i % 5)) * 2.49 + 0.01}`)
  let n = 0
  const orderIds: Array<{ id: string; cur: string; kind: number; tenant: string }> = []
  for (const key of ["shop", "mkt", "sedraMkt", "qa", "flagged"]) {
    const batch: any[] = []
    for (let i = 0; i < ORDERS_PER_TENANT; i++) {
      const cur = currencies[(i + n) % currencies.length]
      const kind = i % 10
      const incl = kind % 2 === 1
      const p = price(cur, i)
      batch.push({
        currency_code: cur, sales_channel_id: scOf(made[key].id), email: `eq${n}-${i}@example.test`, status: "pending",
        items: [
          { title: "A", quantity: 1 + (i % 3), unit_price: p, is_tax_inclusive: incl, tax_lines: [{ code: "VAT", rate: 10 }], adjustments: kind === 3 ? [{ code: "PROMO", amount: "0.5", is_tax_inclusive: incl }] : [] },
          { title: "B", quantity: 2, unit_price: price(cur, i + 3), is_tax_inclusive: !incl, tax_lines: kind === 4 ? [{ code: "VAT", rate: 5 }, { code: "CITY", rate: 2.5 }] : [{ code: "VAT", rate: 10 }] },
          ...(kind === 5 ? [{ title: "C", quantity: 3, unit_price: "0.333", tax_lines: [] }] : []),
        ],
        shipping_methods: kind === 6 ? [] : [{ name: "Standard", amount: cur === "bhd" ? "1.5" : "2.99", is_tax_inclusive: kind === 7, tax_lines: [{ code: "VAT", rate: 10 }], adjustments: kind === 8 ? [{ code: "FREESHIP", amount: "1" }] : [] }],
        ...(kind === 9 ? { credit_lines: [{ amount: "0.25", reference: "test", reference_id: "eq" }] } : {}),
      })
    }
    const created = await orderSvc.createOrders(batch)
    created.forEach((o: any, i: number) => orderIds.push({ id: o.id, cur: o.currency_code, kind: i % 10, tenant: key }))
    n++
  }

  // Money states: paid, partially paid, refunds (partial and full), unpaid, canceled.
  const full = await orderSvc.listOrders({ id: orderIds.map((o) => o.id) }, { select: ["id", "total", "currency_code"], take: orderIds.length })
  const totalOf = new Map<string, number>(full.map((o: any) => [o.id, Number(o.total)]))
  const tx: any[] = []
  for (const [i, o] of orderIds.entries()) {
    const total = totalOf.get(o.id)!
    const state = i % 6
    if (state === 0) tx.push({ order_id: o.id, amount: total, currency_code: o.cur, reference: "capture" })
    if (state === 1) tx.push({ order_id: o.id, amount: Math.round(total * 500) / 1000, currency_code: o.cur, reference: "capture" })
    if (state === 2) tx.push({ order_id: o.id, amount: total, currency_code: o.cur, reference: "capture" }, { order_id: o.id, amount: -Math.round(total * 300) / 1000, currency_code: o.cur, reference: "refund" })
    if (state === 3) tx.push({ order_id: o.id, amount: total, currency_code: o.cur, reference: "capture" }, { order_id: o.id, amount: -total, currency_code: o.cur, reference: "refund" })
  }
  await orderSvc.addOrderTransactions(tx)
  const canceled = orderIds.filter((_, i) => i % 6 === 4).map((o) => o.id)
  await pg.raw(`update "order" set status = 'canceled' where id = any(?)`, [canceled])
  // Spread creation dates over the last year (buckets, timezone edges at midnight UTC).
  // Distinct instants (ties in created_at have no defined order in SQL, in either implementation).
  await pg.raw(`update "order" o set created_at = now() - ((('x' || substr(md5(o.id), 1, 6))::bit(24)::int % 360) || ' days')::interval - interval '23 hours' - (x.n || ' seconds')::interval
                  from (select id, row_number() over (order by id) as n from "order" where id = any(?)) x where x.id = o.id`, [orderIds.map((o) => o.id)])
  // Returned quantities (item subtotal uses the current quantity).
  await pg.raw(`update order_item set return_received_quantity = 1, raw_return_received_quantity = '{"value":"1","precision":20}' where order_id = any(?) and quantity >= 2 and item_id in (select id from order_line_item where title = 'B')`, [orderIds.filter((_, i) => i % 11 === 0).map((o) => o.id)])
  // A second order version (order edit): items, shipping, adjustments and summary of version 2 must be used.
  const edited = orderIds[7].id
  await pg.raw(`insert into order_item (id, order_id, version, item_id, quantity, raw_quantity, fulfilled_quantity, raw_fulfilled_quantity, shipped_quantity, raw_shipped_quantity,
                  return_requested_quantity, raw_return_requested_quantity, return_received_quantity, raw_return_received_quantity, return_dismissed_quantity, raw_return_dismissed_quantity,
                  written_off_quantity, raw_written_off_quantity, delivered_quantity, raw_delivered_quantity, unit_price, raw_unit_price, created_at, updated_at)
                select 'ordit_eqv2_' || substr(md5(id), 1, 10), order_id, 2, item_id, quantity + 1, jsonb_build_object('value', (quantity + 1)::text, 'precision', 20), 0, '{"value":"0","precision":20}', 0, '{"value":"0","precision":20}',
                  0, '{"value":"0","precision":20}', 0, '{"value":"0","precision":20}', 0, '{"value":"0","precision":20}', 0, '{"value":"0","precision":20}', 0, '{"value":"0","precision":20}',
                  4.2, '{"value":"4.2","precision":20}', now(), now()
                  from order_item where order_id = ? and version = 1`, [edited])
  await pg.raw(`insert into order_shipping (id, order_id, version, shipping_method_id, created_at, updated_at) select 'ordspmv_eqv2_' || substr(md5(id), 1, 8), order_id, 2, shipping_method_id, now(), now() from order_shipping where order_id = ? and version = 1`, [edited])
  await pg.raw(`insert into order_summary (id, order_id, version, totals, created_at, updated_at) select 'ordsum_eqv2', order_id, 2, totals, now(), now() from order_summary where order_id = ? and version = 1`, [edited])
  await pg.raw(`update "order" set version = 2 where id = ?`, [edited])

  // Payments: manual, offline (with method), sandbox sessions; one reversal of a recorded payment.
  const pcs = await paymentSvc.createPaymentCollections(orderIds.slice(0, 40).map((o) => ({ currency_code: o.cur, amount: totalOf.get(o.id) ?? 1 })))
  await link.create(pcs.map((pc: any, i: number) => ({ [Modules.ORDER]: { order_id: orderIds[i].id }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })))
  for (const [i, pc] of pcs.entries()) {
    const provider = i % 4 === 0 ? "pp_system_default" : i % 4 === 1 ? "pp_offline_sedra" : i % 4 === 2 ? "pp_sedra_sandbox" : "pp_stripe_stripe"
    await pg.raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at)
                  values (?, ?, 1, '{"value":"1","precision":20}', ?, ?, '{}', 'authorized', ?, now(), now())`, [`payses_eq${i}`, pc.currency_code, provider, JSON.stringify(provider === "pp_offline_sedra" ? { method: "benefit_transfer" } : {}), pc.id])
    if (i % 2 === 0) {
      await pg.raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, created_at, updated_at)
                    values (?, 1, '{"value":"1","precision":20}', ?, ?, ?, ?, ?, now(), now())`, [`pay_eq${i}`, pc.currency_code, provider, JSON.stringify(provider === "pp_offline_sedra" ? { method: "cash" } : {}), pc.id, `payses_eq${i}`])
    }
  }
  const mp = c.resolve(MERCHANT_PAYMENTS_MODULE)
  await mp.createPaymentRecords([orderIds[2], orderIds[8]].map((o) => ({ tenant_id: made[o.tenant].id, target_type: "order", target_id: o.id, kind: "reversal", method: "cash", amount: "0.125", currency_code: o.cur, received_at: new Date(), recorded_by: "eq" })))

  // Reservations.
  const bk = c.resolve(BOOKING_MODULE)
  const bstat = ["confirmed", "completed", "cancelled", "hold", "no_show"]
  const bpay = ["paid", "deposit_paid", "unpaid", "refunded", "partially_refunded"]
  await bk.createBookings(Array.from({ length: 25 }, (_, i) => {
    const start = new Date(Date.now() - (i * 9 + 1) * 864e5)
    return {
      tenant_id: [made.shop, made.mkt, made.qa][i % 3].id, reference: `EQ-${i}`, location_id: "loc_eq", service_id: "svc_eq",
      starts_at: start, ends_at: new Date(+start + 3600e3), block_starts_at: start, block_ends_at: new Date(+start + 3600e3),
      status: bstat[i % 5], price: i % 2 ? "12.500" : "7.25", currency_code: i % 2 ? "bhd" : "usd", deposit_amount: "0", paid_amount: i % 3 ? "7.25" : "0",
      payment_mode: i % 4 === 0 ? "pay_at_location" : "full", payment_status: bpay[i % 5], channel: i % 2 ? "marketplace" : "app",
    }
  }))

  await pg.raw(`update foulad_booking set created_at = starts_at - interval '2 days' where reference like 'EQ-%'`)

  // Marketplace: vendors, participation, shares with several rates, recipients and settlement states.
  const mk = c.resolve(MARKETPLACE_MODULE)
  const vendors = await mk.createVendors([
    { tenant_id: made.mkt.id, handle: "eq-vendor-a", name: "Vendor A", commission_rate: 10 },
    { tenant_id: made.sedraMkt.id, handle: "eq-vendor-b", name: "Vendor B", commission_rate: 12.5 },
    { tenant_id: made.sedraMkt.id, handle: "eq-vendor-c", name: "Vendor C", commission_rate: 7 },
  ])
  await mk.createMarketplaceParticipations([{ marketplace_tenant_id: made.sedraMkt.id, merchant_tenant_id: made.shop.id, vendor_id: vendors[1].id, status: "approved", requested_by: "eq" }])
  const mktOrders = orderIds.filter((o) => o.tenant === "mkt" || o.tenant === "sedraMkt")
  const shares: any[] = []
  for (const [i, o] of mktOrders.entries()) {
    const v = o.tenant === "mkt" ? vendors[0] : vendors[1 + (i % 2)]
    const rate = [10, 12.5, 7, 15][i % 4]
    const subtotal = o.cur === "bhd" || o.cur === "kwd" || o.cur === "omr" ? "10.125" : "19.99"
    const commission = (Number(subtotal) * rate / 100).toFixed(4)
    shares.push({
      tenant_id: o.tenant === "mkt" ? made.mkt.id : made.sedraMkt.id, vendor_id: v.id, order_id: o.id, item_ids: [], currency_code: o.cur,
      subtotal, commission, payout: (Number(subtotal) - Number(commission)).toFixed(4), status: ["open", "fulfilled", "canceled"][i % 3], commission_rate: rate,
      commission_basis: "vendor_line_subtotal", commission_recipient: i % 5 === 0 ? null : o.tenant === "mkt" ? "operator" : "sedra",
      settlement_status: i % 4 === 0 ? null : ["pending", "payable", "settled"][i % 3], settled_at: i % 3 === 2 ? new Date() : null, settlement_reference: i % 3 === 2 ? `SET-${i}` : null,
    })
  }
  await mk.createVendorOrders(shares)
  await pg.raw(`update foulad_vendor_order v set created_at = o.created_at + interval '1 second' from "order" o where o.id = v.order_id`)

  // Subscriptions: plans with prices, live and sandbox accounts, invoices in every status, ledger entries.
  const biz = c.resolve(BUSINESS_MODULE)
  await biz.createPlans([
    { code: "growth", version: 1, name: "Growth", status: "active", entitlements: {}, prices: { bhd: { monthly: "9.900", yearly: "99.000" }, usd: { monthly: "26.00", yearly: "260.00" } } },
    { code: "pro", version: 1, name: "Pro", status: "active", entitlements: {}, prices: { bhd: { monthly: "19.500", yearly: "195.000" }, kwd: { monthly: "7.250", yearly: "72.500" } } },
  ])
  const billing = c.resolve(BILLING_MODULE)
  const day = 864e5
  const acc = await billing.createBillingAccounts([
    { tenant_id: made.shop.id, plan_code: "growth", cycle: "monthly", currency_code: "bhd", status: "active", mode: "live", activated_at: new Date(Date.now() - 500 * day), current_period_end: new Date(Date.now() + 10 * day) },
    { tenant_id: made.mkt.id, plan_code: "pro", cycle: "yearly", currency_code: "kwd", status: "past_due", mode: "live", activated_at: new Date(Date.now() - 450 * day), current_period_end: new Date(Date.now() + 5 * day) },
    { tenant_id: made.sedraMkt.id, plan_code: "growth", cycle: "yearly", currency_code: "usd", status: "cancelled", mode: "live", activated_at: new Date(Date.now() - 600 * day), cancelled_at: new Date(Date.now() - 20 * day) },
    { tenant_id: made.qa.id, plan_code: "pro", cycle: "monthly", currency_code: "bhd", status: "active", mode: "live", activated_at: new Date(Date.now() - 100 * day) },
    { tenant_id: made.flagged.id, plan_code: "growth", cycle: "monthly", currency_code: "bhd", status: "trialing", mode: "sandbox", trial_ends_at: new Date(Date.now() + 3 * day) },
  ])
  const invoices: any[] = []
  for (const [ai, a] of acc.entries()) {
    for (let k = 0; k < 6; k++) {
      const start = new Date(Date.now() - (k * 31 + 5) * day), end = new Date(+start + 30 * day)
      const status = ["paid", "open", "void", "draft", "paid", "paid"][k]
      const total = a.currency_code === "usd" ? "26.00" : a.currency_code === "kwd" ? "7.975" : "10.890"
      invoices.push({
        tenant_id: a.tenant_id, account_id: a.id, number: `EQ-${ai}-${k}`, period: start.toISOString().slice(0, 7), status, mode: a.mode, currency_code: a.currency_code,
        lines: [{ description: "Plan", quantity: 1, service_start: start.toISOString(), service_end: end.toISOString() }],
        subtotal: total, tax: "0", total, issued_at: status === "draft" ? null : start, paid_at: status === "paid" ? new Date(+start + 2 * day) : null, voided_at: status === "void" ? new Date(+start + day) : null,
      })
    }
  }
  const inv = await billing.createBillingInvoices(invoices)
  await billing.createBillingLedgerEntries(inv.filter((i: any) => i.status === "paid").flatMap((i: any, k: number) => [
    { tenant_id: i.tenant_id, invoice_id: i.id, kind: "invoice_paid", mode: i.mode, currency_code: i.currency_code, amount: i.total, occurred_at: i.paid_at },
    ...(k % 3 === 0 ? [{ tenant_id: i.tenant_id, invoice_id: i.id, kind: k % 2 ? "credit" : "refund", mode: i.mode, currency_code: i.currency_code, amount: "1.005", occurred_at: i.paid_at }] : []),
  ]))

  return {
    handles, orders: orderIds.length, tenantIds: Object.values(made).map((t: any) => t.id), mktId: made.mkt.id, vendorHandle: "eq-vendor-b",
  }
}
