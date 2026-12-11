jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { assertLeastPrivilege, getSkill, specialistActor } from "../workforce"
import { resolveParams } from "../workforce/params"
import { defaultFor } from "../workforce/defaults"
import { isKnownTarget } from "../workforce/targets"
import { loadStock, loadVelocity } from "../workforce/ops-kit"
import { transferQty } from "../workforce/ops-engines"

const AR = /[؀-ۿ]/
export const now = new Date("2026-12-10T10:00:00Z")
export const tenant = { id: "ten_1", name: "Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-01-01T00:00:00Z", status: "active" }
export const ALI = ["inventory.stockout_risk", "inventory.reorder_points", "inventory.replenishment_plan", "inventory.oversell_guard", "inventory.stale_reservations", "inventory.dead_stock", "inventory.overstock_watch", "inventory.location_balancing", "inventory.hide_out_of_stock", "inventory.supplier_lateness", "inventory.supplier_cost_trend", "inventory.fulfilment_backlog"]
/** Never declared by a skill: only prepared for a person (or not at all). */
const NEVER_DECLARED = ["finance.purchases.invoice", "finance.purchases.pay", "inventory.levels.set", "inventory.levels.bulk_set", "catalog.products.update", "orders.fulfillment.create", "support.conversations.create"]

function fake(key: string, o: { caps?: Record<string, any>; reports?: Record<string, any>; params?: Record<string, any>; tenant?: any } = {}) {
  const skill: any = getSkill(key)!
  const calls: any[] = []
  const answer = (cap: string, input: any) => {
    if (cap === "finance.erp_report") { const d = o.reports?.[input.report]; return d === undefined ? { available: false } : { available: true, currency: "BHD", data: typeof d === "function" ? d(input) : d } }
    const a = o.caps?.[cap]
    return typeof a === "function" ? a(input) : a
  }
  const ctx: any = {
    now, tenant: { ...tenant, ...(o.tenant ?? {}) }, tenantId: "ten_1", params: resolveParams(skill, o.params ?? {}), run: { id: "run_1", dry_run: false },
    openedAt: async () => new Map(),
    call: async (cap: string, input: any) => { calls.push({ cap, input }); return answer(cap, input) },
    tryCall: async (cap: string, input: any) => { calls.push({ cap, input }); const r = answer(cap, input); return r === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: r } },
    notify: async () => 1, ai: async (_o: any, fb: any) => ({ text: fb, ai: false }),
  }
  return { ctx, skill, calls }
}
const lvl = (variant_id: string, product_id: string, qty: number, o: any = {}) => ({ product_id, product: o.product ?? `Product ${product_id}`, variant_id, variant: o.variant ?? "Default variant", sku: o.sku ?? `SKU-${variant_id}`, location_id: o.location_id ?? "loc_1", stocked_quantity: o.stocked ?? qty, reserved_quantity: o.reserved ?? 0, available_quantity: qty })
const daysAgo = (d: number) => new Date(now.getTime() - d * 864e5 - 3600e3).toISOString()
/** `perDay` units of variant `v` on each of the last `days` days. */
const sales = (v: string, perDay: number, days = 30) => Array.from({ length: days }, (_, d) => ({ id: `o_${v}_${d}`, display_id: 1000 + d, status: "pending", created_at: daysAgo(d), fulfillment_status: "fulfilled", preparation_status: "ready", items: [{ variant_id: v, quantity: perDay }] }))
const orderCaps = (orders: any[]) => ({ "orders.list": (i: any) => ({ orders: (i.offset ?? 0) === 0 ? orders : [] }) })
const adviceOf = (b: any) => b.data.advice
const caps = (b: any) => adviceOf(b).prepared.map((p: any) => p.capability)

describe("Ali: registration and least privilege", () => {
  it("all twelve skills are safe, default-on, inventory, bilingual, with known targets and no write capability declared", () => {
    for (const k of ALI) {
      const s = getSkill(k)!
      expect(s).toBeDefined()
      expect(s.specialist).toBe("inventory")
      expect(() => assertLeastPrivilege(s)).not.toThrow()
      expect(defaultFor(k)).toMatchObject({ classification: "safe", default: "on" })
      expect(s.title.ar).toMatch(AR)
      expect(s.description.ar).toMatch(AR)
      expect(specialistActor("ten_1", s).platformAdmin).toBe(false)
      for (const c of s.capabilities) expect(NEVER_DECLARED).not.toContain(c)
      for (const p of Object.values(s.params)) { expect(p.label.ar).toMatch(AR); expect(p.help.ar).toMatch(AR) }
    }
    expect(new Set(ALI).size).toBe(12)
  })
})

describe("inventory.stockout_risk", () => {
  const stock = [lvl("v1", "p1", 14, { product: "Coffee" }), lvl("v2", "p2", 500), lvl("v3", "p3", 0)]
  const orders = [...sales("v1", 2), ...sales("v2", 1), ...sales("v3", 1)]
  it("flags an item that runs out within the window, with a projection and a reorder task", async () => {
    const { ctx, skill } = fake("inventory.stockout_risk", { params: { lead_time_days: 3 }, caps: { "inventory.levels.list": stock, ...orderCaps(orders) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["ops.cover:v1"])
    const a = adviceOf(ev.breaches[0])
    expect(a.supporting.find((f: any) => f.label.en === "Days of cover").source).toBe("projection")
    expect(a.supporting.find((f: any) => f.label.en.startsWith("Sold per day")).source).toBe("commerce_estimate")
    expect(caps(ev.breaches[0])).toEqual(["memory.assignments.save"])
    expect(ev.breaches[0].severity).toBe("info")
  })
  it("is urgent when cover is shorter than the supplier lead time", async () => {
    const { ctx, skill } = fake("inventory.stockout_risk", { params: { lead_time_days: 14 }, caps: { "inventory.levels.list": stock, ...orderCaps(orders) } })
    expect((await skill.evaluate!(ctx)).breaches[0].severity).toBe("warning")
  })
  it("is silent without stock, without orders history, and for a new business", async () => {
    expect((await fake("inventory.stockout_risk", {}).skill.evaluate!(fake("inventory.stockout_risk", {}).ctx)).breaches).toEqual([])
    const f = fake("inventory.stockout_risk", { caps: { "inventory.levels.list": stock, ...orderCaps(orders) }, tenant: { created_at: "2026-12-05T00:00:00Z" } })
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
  })
  it("ignores cancelled orders and uses sandbox orders for a test business", async () => {
    const cancelled = orders.map((o) => ({ ...o, status: "canceled" }))
    const a = fake("inventory.stockout_risk", { caps: { "inventory.levels.list": stock, ...orderCaps(cancelled) } })
    expect((await a.skill.evaluate!(a.ctx)).breaches).toEqual([])
    const t = fake("inventory.stockout_risk", { tenant: { is_test: true }, caps: { "inventory.levels.list": stock, ...orderCaps(orders) } })
    await t.skill.evaluate!(t.ctx)
    expect(t.calls.find((c) => c.cap === "orders.list").input.environment).toBe("sandbox")
  })
})

describe("inventory.reorder_points", () => {
  it("lists items whose reorder level is well above the flat alert level, once per week", async () => {
    const { ctx, skill } = fake("inventory.reorder_points", { caps: { "inventory.levels.list": [lvl("v1", "p1", 100), lvl("v2", "p2", 100)], ...orderCaps([...sales("v1", 3), ...sales("v2", 0.1 as any)]) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["ops.reorder_points:2026-W50"])
    expect(ev.breaches[0].data.reorder_levels.map((r: any) => r.variant_id)).toEqual(["v1"])
  })
  it("is silent when there is not enough history", async () => {
    const { ctx, skill } = fake("inventory.reorder_points", { caps: { "inventory.levels.list": [lvl("v1", "p1", 1)], ...orderCaps(sales("v1", 3, 5)) }, tenant: { created_at: "2026-12-01T00:00:00Z" } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("inventory.replenishment_plan", () => {
  const stock = [lvl("v1", "p1", 3, { product: "Coffee", sku: "COF-1" }), lvl("v2", "p2", 0, { sku: "TEA-1" }), lvl("v3", "p3", 900)]
  const orders = [...sales("v1", 2), ...sales("v2", 1), ...sales("v3", 1)]
  const base = { caps: { "inventory.levels.list": stock, ...orderCaps(orders) } }
  it("prepares an editable draft purchase list: no purchase order is created, cost only from the ledger", async () => {
    const { ctx, skill, calls } = fake("inventory.replenishment_plan", { ...base, reports: { product_profitability: { rows: [{ sku: "COF-1", qty: "100", cogs: "250.000", revenue: "500" }] }, commitments: { open_purchase_orders: [{ order: "PO-1", supplier: "Gulf", required_by: "2026-12-20", open_balance: "100" }] } } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toHaveLength(1)
    const d = ev.breaches[0].data.purchase_draft
    expect(d).toMatchObject({ kind: "draft_purchase_list", status: "draft", po_supported: false, not_a_purchase_order: true, supplier: null })
    expect(d.lines.map((l: any) => l.sku)).toEqual(["TEA-1", "COF-1"])
    const cof = d.lines.find((l: any) => l.sku === "COF-1")
    expect(cof).toMatchObject({ unit_cost: 2.5, cost_source: "accounting" })
    expect(cof.line_cost).toBeCloseTo(2.5 * cof.suggested_qty, 3)
    expect(d.lines.find((l: any) => l.sku === "TEA-1")).toMatchObject({ unit_cost: null, line_cost: null, cost_source: null })
    expect(d.totals.uncosted_lines).toBe(1)
    expect(d.missing.map((m: any) => m.code)).toEqual(expect.arrayContaining(["purchase_order_capability", "supplier_per_item"]))
    expect(d.assumptions.length).toBeGreaterThanOrEqual(3)
    const a = adviceOf(ev.breaches[0])
    expect(caps(ev.breaches[0])).toEqual(["memory.assignments.save"])
    expect(a.prepared[0].input.detail).toContain("TEA-1")
    expect(a.prepared[0].preview.en).toContain("not an order")
    expect(a.supporting.some((f: any) => f.source === "accounting")).toBe(true)
    expect(calls.some((c) => /purchases\.(invoice|pay)/.test(c.cap))).toBe(false)
  })
  it("without a ledger shows no cost at all and says unit costs are missing", async () => {
    const { ctx, skill } = fake("inventory.replenishment_plan", base)
    const d = (await skill.evaluate!(ctx)).breaches[0].data.purchase_draft
    expect(d.totals.cost).toBeNull()
    expect(d.lines.every((l: any) => l.unit_cost === null)).toBe(true)
    expect(d.missing.map((m: any) => m.code)).toContain("unit_cost")
  })
  it("rounds to the order multiple and is silent when nothing needs ordering", async () => {
    const m = fake("inventory.replenishment_plan", { ...base, params: { order_multiple: 12 } })
    for (const l of (await m.skill.evaluate!(m.ctx)).breaches[0].data.purchase_draft.lines) expect(l.suggested_qty % 12).toBe(0)
    const s = fake("inventory.replenishment_plan", { caps: { "inventory.levels.list": [lvl("v3", "p3", 900)], ...orderCaps(sales("v3", 1)) } })
    expect((await s.skill.evaluate!(s.ctx)).breaches).toEqual([])
  })
})

describe("inventory.oversell_guard and stale_reservations", () => {
  it("names the shortfall and the open orders holding the item", async () => {
    const { ctx, skill } = fake("inventory.oversell_guard", { caps: { "inventory.levels.list": [lvl("v1", "p1", -3, { stocked: 2, reserved: 5 }), lvl("v2", "p2", 4)], "orders.list": { orders: [{ id: "o1", display_id: 1042, status: "pending", items: [{ variant_id: "v1", quantity: 5 }] }] } } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["ops.oversold:v1:loc_1"])
    expect(adviceOf(ev.breaches[0]).supporting.map((f: any) => f.value)).toContain("#1042")
    expect(adviceOf(ev.breaches[0]).specialist).toBe("sales")
  })
  it("flags reserved stock that no open order needs, and stays silent when open orders are incomplete", async () => {
    const stock = [lvl("v1", "p1", 5, { stocked: 12, reserved: 7 }), lvl("v2", "p2", 5, { stocked: 8, reserved: 3 })]
    const open = { orders: [{ id: "o1", status: "pending", items: [{ variant_id: "v1", quantity: 2 }, { variant_id: "v2", quantity: 3 }] }] }
    const a = fake("inventory.stale_reservations", { caps: { "inventory.levels.list": stock, "orders.list": (i: any) => (i.fulfillment_status === "not_fulfilled" && !i.offset ? open : { orders: [] }) } })
    expect((await a.skill.evaluate!(a.ctx)).breaches.map((b) => b.subject_key)).toEqual(["ops.stale_reservation:v1"])
    const full = Array.from({ length: 100 }, (_, n) => ({ id: `o${n}`, status: "pending", items: [] }))
    const b = fake("inventory.stale_reservations", { caps: { "inventory.levels.list": stock, "orders.list": () => ({ orders: full }) } })
    expect((await b.skill.evaluate!(b.ctx)).breaches).toEqual([])
  })
})

describe("Ali review follow-ups", () => {
  it("treats a non-finite available quantity as unknown and skips the row", async () => {
    const bad = { ...lvl("v2", "p2", 5), available_quantity: "n/a" }
    const nul = { ...lvl("v3", "p3", 5), available_quantity: null }
    const { ctx } = fake("inventory.stockout_risk", { caps: { "inventory.levels.list": [lvl("v1", "p1", 4), bad, nul] } })
    const rows = await loadStock(ctx)
    expect(rows!.map((r) => r.variant_id)).toEqual(["v1"])
    expect(rows![0].available).toBe(4)
  })
  it("a missing tenant.created_at does not understate rates: the observed span of the orders is used", async () => {
    const { ctx } = fake("inventory.stockout_risk", { tenant: { created_at: null }, caps: orderCaps(sales("v1", 4, 20)) })
    const v = await loadVelocity(ctx, 90)
    expect(v!.window_days).toBeLessThanOrEqual(21)
    const rate = v!.daily.get("v1")!.reduce((a, n) => a + n, 0) / v!.window_days
    expect(rate).toBeGreaterThan(3.5)
    const none = fake("inventory.stockout_risk", { tenant: { created_at: null }, caps: orderCaps([]) })
    expect((await loadVelocity(none.ctx, 90))!.complete).toBe(false)
  })
  it("stale_reservations reads open orders without a date window, so an old holder is not flagged falsely", async () => {
    const stock = [lvl("v1", "p1", 5, { stocked: 12, reserved: 7 })]
    const seen: any[] = []
    const { ctx, skill } = fake("inventory.stale_reservations", { caps: { "inventory.levels.list": stock, "orders.list": (i: any) => { seen.push(i); return { orders: i.fulfillment_status === "not_fulfilled" && !i.offset ? [{ id: "old", status: "pending", created_at: "2024-01-01T00:00:00Z", items: [{ variant_id: "v1", quantity: 7 }] }] : [] } } } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
    expect(seen.length).toBeGreaterThan(0)
    for (const i of seen) expect(i.since).toBeUndefined()
  })
  it("transferQty uses half of the spare stock", async () => {
    expect(transferQty(30, 0, { short_units: 10, min: 2 })).toBe(10)
  })
})

describe("inventory.dead_stock and overstock_watch", () => {
  const stock = [lvl("v1", "p1", 40, { product: "Old mug", sku: "MUG-1" }), lvl("v2", "p2", 50, { product: "Fast", sku: "F-1" }), lvl("v3", "p3", 2)]
  const perf = (products: any[], extra: any = {}) => ({ products, truncated: false, ...extra })
  it("lists dead stock with the value from the ledger, once per month", async () => {
    const { ctx, skill } = fake("inventory.dead_stock", { caps: { "inventory.levels.list": stock, "reports.product_performance": perf([{ product_id: "p2", units: 400 }]) }, reports: { product_profitability: { rows: [{ sku: "MUG-1", qty: "10", cogs: "20.000" }] } } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["ops.dead_stock:2026-12"])
    const it0 = ev.breaches[0].data.items[0]
    expect(it0).toMatchObject({ name: "Old mug", state: "dead", value: 80, value_source: "accounting" })
    expect(ev.breaches[0].data.items.map((i: any) => i.name)).not.toContain("Fast")
  })
  it("shows no value without a ledger, and is silent when the sales list may be truncated or the business is young", async () => {
    const a = fake("inventory.dead_stock", { caps: { "inventory.levels.list": stock, "reports.product_performance": perf([]) } })
    expect((await a.skill.evaluate!(a.ctx)).breaches[0].data.items[0].value).toBeNull()
    const b = fake("inventory.dead_stock", { caps: { "inventory.levels.list": stock, "reports.product_performance": perf([], { truncated: true }) } })
    expect((await b.skill.evaluate!(b.ctx)).breaches).toEqual([])
    const c = fake("inventory.dead_stock", { tenant: { created_at: "2026-11-01T00:00:00Z" }, caps: { "inventory.levels.list": stock, "reports.product_performance": perf([]) } })
    expect((await c.skill.evaluate!(c.ctx)).breaches).toEqual([])
  })
  it("overstock lists selling items with very long cover, not dead ones", async () => {
    const { ctx, skill } = fake("inventory.overstock_watch", { caps: { "inventory.levels.list": [lvl("v1", "p1", 500), lvl("v2", "p2", 500), lvl("v3", "p3", 5)], ...orderCaps([...sales("v1", 1), ...sales("v2", 50)]) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches[0].subject_key).toBe("ops.overstock:2026-12")
    expect(ev.breaches[0].data.items).toHaveLength(1)
  })
})

describe("inventory.location_balancing and hide_out_of_stock", () => {
  it("suggests a transfer only for an item held in two locations", async () => {
    const stock = [lvl("v1", "p1", 1, { location_id: "a" }), lvl("v1", "p1", 20, { location_id: "b" }), lvl("v2", "p2", 1, { location_id: "a" })]
    const { ctx, skill } = fake("inventory.location_balancing", { caps: { "inventory.levels.list": stock, "inventory.stock_locations.list": [{ id: "a", name: "Shop" }, { id: "b", name: "Warehouse" }] } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["ops.balance:v1"])
    expect(adviceOf(ev.breaches[0]).what.en).toContain("Warehouse")
    expect(caps(ev.breaches[0])).toEqual(["memory.assignments.save"])
    const one = fake("inventory.location_balancing", { caps: { "inventory.levels.list": [stock[2]] } })
    expect((await one.skill.evaluate!(one.ctx)).breaches).toEqual([])
  })
  it("prepares hiding a published, sold-out product that sells; the person runs it", async () => {
    const answers = { "inventory.levels.list": [lvl("v1", "p1", 0, { product: "Mug" }), lvl("v2", "p2", 0)], "reports.product_performance": { products: [{ product_id: "p1", units: 9 }], truncated: false }, "catalog.products.get": (i: any) => ({ id: i.id, status: i.id === "p1" ? "published" : "draft" }) }
    const { ctx, skill } = fake("inventory.hide_out_of_stock", { caps: answers })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["ops.hide_oos:p1"])
    const p = adviceOf(ev.breaches[0]).prepared
    expect(p[0]).toMatchObject({ capability: "catalog.products.update", input: { id: "p1", status: "draft" }, requires_approval: false })
    expect(p[1].capability).toBe("memory.assignments.save")
    const draft = fake("inventory.hide_out_of_stock", { caps: { ...answers, "catalog.products.get": { id: "p1", status: "draft" } } })
    expect((await draft.skill.evaluate!(draft.ctx)).breaches).toEqual([])
  })
})

describe("inventory.supplier_lateness and supplier_cost_trend", () => {
  it("flags a late open purchase order with an editable draft message and never sends one", async () => {
    const reports = { commitments: { open_purchase_orders: [{ order: "PO-7", supplier: "Gulf Paper", required_by: "2026-11-20", open_balance: "300.000" }, { order: "PO-8", supplier: "Gulf Ink", required_by: "2026-12-09", open_balance: "10" }, { order: "PO-9", supplier: "X", required_by: "2026-11-01", open_balance: "0" }] } }
    const { ctx, skill } = fake("inventory.supplier_lateness", { reports })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["ops.po_late:PO-7"])
    expect(ev.breaches[0].severity).toBe("critical")
    const t = adviceOf(ev.breaches[0]).prepared[0]
    expect(t.capability).toBe("memory.assignments.save")
    expect(t.input.detail).toContain("Draft message")
    expect(adviceOf(ev.breaches[0]).supporting[0].source).toBe("accounting")
    const none = fake("inventory.supplier_lateness", {})
    expect((await none.skill.evaluate!(none.ctx)).breaches).toEqual([])
  })
  it("flags a rising unit cost between two ledger windows", async () => {
    const reports = { product_profitability: (i: any) => ({ rows: [i.from >= "2026-11-01" ? { sku: "A", name: "Beans", qty: "20", cogs: "60", revenue: "100" } : { sku: "A", name: "Beans", qty: "50", cogs: "100", revenue: "250" }, { sku: "B", qty: "20", cogs: "20", revenue: "50" }] }) }
    const { ctx, skill } = fake("inventory.supplier_cost_trend", { reports })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches[0].subject_key).toBe("ops.cost_trend:2026-12")
    expect(ev.breaches[0].data.items.map((r: any) => [r.sku, r.change_pct])).toEqual([["A", 50]])
    const none = fake("inventory.supplier_cost_trend", {})
    expect((await none.skill.evaluate!(none.ctx)).breaches).toEqual([])
  })
})

describe("inventory.fulfilment_backlog", () => {
  const old = (n: number, d: number, extra: any = {}) => Array.from({ length: n }, (_, i) => ({ id: `o${d}_${i}`, display_id: d * 10 + i, status: "pending", created_at: daysAgo(d), preparation_status: "placed", ...extra }))
  it("sends one weekly digest of ageing, never per order", async () => {
    const { ctx, skill } = fake("inventory.fulfilment_backlog", { caps: { "orders.list": (i: any) => ({ orders: i.offset ? [] : i.fulfillment_status === "not_fulfilled" ? [...old(2, 4), ...old(1, 9), ...old(1, 16), ...old(5, 1)] : [] }) } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["ops.fulfilment_backlog:2026-W50"])
    expect(ev.breaches[0].data.buckets).toEqual({ over_3d: 4, over_7d: 2, over_14d: 1, shipped_undelivered: 0 })
    expect(ev.breaches[0].severity).toBe("warning")
  })
  it("is silent for a healthy backlog", async () => {
    const { ctx, skill } = fake("inventory.fulfilment_backlog", { caps: { "orders.list": { orders: old(5, 1) } } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("Ali: no cross-specialist subject key collisions", () => {
  it("every Ali subject key starts with ops.", async () => {
    const f = fake("inventory.oversell_guard", { caps: { "inventory.levels.list": [lvl("v1", "p1", -1)], "orders.list": { orders: [] } } })
    for (const b of (await f.skill.evaluate!(f.ctx)).breaches) expect(b.subject_key.startsWith("ops.")).toBe(true)
    for (const k of ALI) expect(k.startsWith("inventory.")).toBe(true)
    expect(isKnownTarget("reports.inventory")).toBe(true)
  })
})
