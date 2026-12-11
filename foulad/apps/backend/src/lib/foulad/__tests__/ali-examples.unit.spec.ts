jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import * as fs from "fs"
import * as path from "path"
import "../capabilities"
import { getSkill } from "../workforce"
import { resolveParams } from "../workforce/params"
import { rebuildPrepared } from "../workforce/actions"
import { isKnownTarget } from "../workforce/targets"

/**
 * Published examples of Ali's (operations and inventory) notifications for the Apple integration: the real output of each skill's
 * evaluate and notice builders on synthetic data, with placeholder action ids (wfact_example_N). Regenerate with WRITE_FIXTURES=1.
 */
const FIXTURE = path.resolve(__dirname, "../../../../../../docs/contracts/ali-notification-examples.json")
const now = new Date("2026-12-10T10:00:00Z")
const tenant = { id: "ten_example", name: "Example Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-01-01T00:00:00Z", status: "active" }
const AR = /[؀-ۿ]/

function ctxFor(key: string, answers: Record<string, any>) {
  const skill = getSkill(key)!
  const ans = (cap: string, i: any) => (typeof answers[cap] === "function" ? answers[cap](i) : answers[cap])
  const ctx: any = {
    now, tenant, tenantId: "ten_example", params: resolveParams(skill, {}), run: { id: "run_example", dry_run: false }, openedAt: async () => new Map(),
    call: async (cap: string, i: any) => ans(cap, i),
    tryCall: async (cap: string, i: any) => { const d = ans(cap, i); return d === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: d } },
    notify: async () => 1, ai: async (_o: any, fb: any) => ({ text: fb, ai: false }),
  }
  return { skill, ctx }
}
const bind = async (n: any) => { let seq = 0; return rebuildPrepared(n.data ?? {}, (_i: number, p: any) => ({ id: `wfact_example_${++seq}`, kind: String(p.id), status: "prepared", expires_at: new Date(now.getTime() + 7 * 864e5) })) }
const reports = (m: Record<string, any>) => (i: any) => (m[i.report] === undefined ? { available: false } : { available: true, currency: "BHD", data: typeof m[i.report] === "function" ? m[i.report](i) : m[i.report] })

async function example(key: string, answers: Record<string, any>, pick: string) {
  const { skill, ctx } = ctxFor(key, answers)
  const ev = await skill.evaluate!(ctx)
  const b = ev.breaches.find((x: any) => x.subject_key === pick)
  if (!b) throw new Error(`no breach ${pick} for ${key}: ${ev.breaches.map((x: any) => x.subject_key)}`)
  const n = skill.notice!(ctx, "opened", [{ data: b.data, subject_key: b.subject_key, severity: b.severity }])!
  const d: any = await bind(n)
  const extra: any = {}
  for (const k of ["purchase_draft", "missing", "reorder_levels", "items", "buckets", "days_of_cover", "suggested_qty"]) if ((b.data as any)[k] !== undefined) extra[k] = (b.data as any)[k]
  return { skill_key: key, subject: pick, severity: n.severity, title: n.title, body: n.body, episode_data: extra, data: { type: "workforce", specialist: skill.specialist, skill_key: key, route: "business.workforce.specialist", ...d } }
}

const lvl = (variant_id: string, product_id: string, qty: number, o: any = {}) => ({ product_id, product: o.product ?? "Product", variant_id, variant: o.variant ?? "Default variant", sku: o.sku ?? `SKU-${variant_id}`, location_id: o.location_id ?? "loc_main", stocked_quantity: o.stocked ?? qty, reserved_quantity: o.reserved ?? 0, available_quantity: qty })
const daysAgo = (d: number) => new Date(now.getTime() - d * 864e5 - 3600e3).toISOString()
const sales = (v: string, perDay: number, days = 30) => Array.from({ length: days }, (_, d) => ({ id: `ord_${v}_${d}`, display_id: 2000 + d, status: "pending", created_at: daysAgo(d), preparation_status: "ready", items: [{ variant_id: v, quantity: perDay }] }))
const orders = (list: any[]) => ({ "orders.list": (i: any) => ({ orders: i.offset ? [] : list }) })
const old = (n: number, d: number) => Array.from({ length: n }, (_, i) => ({ id: `ord_old_${d}_${i}`, display_id: 3000 + d * 10 + i, status: "pending", created_at: daysAgo(d), preparation_status: "placed" }))

async function build() {
  const stock = [lvl("var_coffee", "prod_coffee", 14, { product: "Arabic coffee 500g", sku: "COF-500" }), lvl("var_tea", "prod_tea", 0, { product: "Black tea 250g", sku: "TEA-250" }), lvl("var_cup", "prod_cup", 600, { product: "Paper cups", sku: "CUP-100" })]
  const orderList = [...sales("var_coffee", 2), ...sales("var_tea", 1), ...sales("var_cup", 1)]
  const costs = { product_profitability: { rows: [{ sku: "COF-500", qty: "100", cogs: "250.000", revenue: "500.000" }] }, commitments: { open_purchase_orders: [] } }
  return [
    await example("inventory.stockout_risk", { "inventory.levels.list": stock, ...orders(orderList) }, "ops.cover:var_coffee"),
    await example("inventory.reorder_points", { "inventory.levels.list": stock, ...orders(orderList) }, "ops.reorder_points:2026-W50"),
    await example("inventory.replenishment_plan", { "inventory.levels.list": stock, ...orders(orderList), "finance.erp_report": reports(costs) }, "ops.replenishment:2026-W50"),
    await example("inventory.oversell_guard", { "inventory.levels.list": [lvl("var_mug", "prod_mug", -3, { product: "Ceramic mug", stocked: 2, reserved: 5 })], "orders.list": { orders: [{ id: "ord_77", display_id: 1042, status: "pending", items: [{ variant_id: "var_mug", quantity: 5 }] }] } }, "ops.oversold:var_mug:loc_main"),
    await example("inventory.stale_reservations", { "inventory.levels.list": [lvl("var_pan", "prod_pan", 5, { product: "Frying pan", stocked: 12, reserved: 7 })], "orders.list": (i: any) => ({ orders: i.fulfillment_status === "not_fulfilled" && !i.offset ? [{ id: "ord_5", status: "pending", items: [{ variant_id: "var_pan", quantity: 2 }] }] : [] }) }, "ops.stale_reservation:var_pan"),
    await example("inventory.dead_stock", { "inventory.levels.list": [lvl("var_old", "prod_old", 40, { product: "Old model mug", sku: "MUG-OLD" }), ...stock], "reports.product_performance": { products: [{ product_id: "prod_cup", units: 900 }, { product_id: "prod_coffee", units: 60 }, { product_id: "prod_tea", units: 30 }], truncated: false }, "finance.erp_report": reports({ product_profitability: { rows: [{ sku: "MUG-OLD", qty: "10", cogs: "20.000" }] } }) }, "ops.dead_stock:2026-12"),
    await example("inventory.overstock_watch", { "inventory.levels.list": stock, ...orders(orderList) }, "ops.overstock:2026-12"),
    await example("inventory.location_balancing", { "inventory.levels.list": [lvl("var_coffee", "prod_coffee", 1, { location_id: "loc_shop" }), lvl("var_coffee", "prod_coffee", 20, { location_id: "loc_wh" })], "inventory.stock_locations.list": [{ id: "loc_shop", name: "Shop" }, { id: "loc_wh", name: "Warehouse" }] }, "ops.balance:var_coffee"),
    await example("inventory.hide_out_of_stock", { "inventory.levels.list": [lvl("var_tea", "prod_tea", 0, { product: "Black tea 250g" })], "reports.product_performance": { products: [{ product_id: "prod_tea", units: 30 }], truncated: false }, "catalog.products.get": { id: "prod_tea", status: "published" } }, "ops.hide_oos:prod_tea"),
    await example("inventory.supplier_lateness", { "finance.erp_report": reports({ commitments: { open_purchase_orders: [{ order: "PO-0007", supplier: "Gulf Paper Co", required_by: "2026-11-20", open_balance: "300.000" }] } }) }, "ops.po_late:PO-0007"),
    await example("inventory.supplier_cost_trend", { "finance.erp_report": reports({ product_profitability: (i: any) => ({ rows: [i.from >= "2026-11-01" ? { sku: "COF-500", name: "Arabic coffee 500g", qty: "20", cogs: "60", revenue: "100" } : { sku: "COF-500", name: "Arabic coffee 500g", qty: "50", cogs: "100", revenue: "250" }] }) }) }, "ops.cost_trend:2026-12"),
    await example("inventory.fulfilment_backlog", { "orders.list": (i: any) => ({ orders: i.offset ? [] : i.fulfillment_status === "not_fulfilled" ? [...old(2, 4), ...old(1, 9), ...old(1, 16)] : [] }) }, "ops.fulfilment_backlog:2026-W50"),
  ]
}

describe("Ali notification examples", () => {
  it("every example is bilingual, links only known screens and prepares only tasks or a person-run product action", async () => {
    for (const x of await build()) {
      expect(x.title.ar).toMatch(AR)
      expect(x.body.ar).toMatch(AR)
      const d: any = x.data
      const screens = new Set<string>()
      if (d.target) screens.add(d.target.screen)
      for (const a of d.advice ?? []) {
        if (a.target) screens.add(a.target.screen)
        for (const p of a.prepared ?? []) { if (p.target) screens.add(p.target.screen); expect(p.id).toMatch(/^wfact_example_/); expect(["memory.assignments.save", "catalog.products.update"]).toContain(p.capability) }
      }
      for (const s of screens) expect(isKnownTarget(s)).toBe(true)
    }
  })
  it("matches the published examples file (regenerate with WRITE_FIXTURES=1)", async () => {
    const doc = { note: "Real output of Ali's skills on synthetic data with placeholder action ids (wfact_example_N). Stock quantities are Core records; accounting figures come from the ledger; projection is computed forward from stated assumptions; commerce_estimate comes from orders. Production ids are wfact_<ulid>.", generated_for: "Apple integration, docs/contracts/workforce-operations-ali.md", examples: await build() }
    const text = JSON.stringify(doc, null, 2) + "\n"
    if (process.env.WRITE_FIXTURES === "1") { fs.mkdirSync(path.dirname(FIXTURE), { recursive: true }); fs.writeFileSync(FIXTURE, text) }
    expect(fs.readFileSync(FIXTURE, "utf8")).toBe(text)
  })
})
