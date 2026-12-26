import { adviceNotice, fact, taskAction, type Advice, type PreparedAction } from "./advice"
import { dailyStats } from "./ops-engines"
import { erpReport, num } from "./finance-kit"
import { dayMs, pagedOrders } from "./sales-kit"
import type { Breach, L10n, Severity } from "./types"

/**
 * Shared helpers for Ali (operations and inventory). Ali reads stock, orders and the accounting ledger and PREPARES: tasks and draft
 * purchase lists a person reads, edits and acts on. Skills declare reads (plus `memory.assignments.save` for tasks) only; the one
 * non-task prepared action is `hide_product` (inventory.hide_out_of_stock), which the person runs. Ali never creates a purchase order (Core has no purchase order capability, see
 * foulad/docs/contracts/workforce-operations-ali.md) and never messages a supplier or a customer. Fact labels: stock quantities are
 * Core's own records (no label); a unit cost from the ledger is `accounting`; demand measured from orders is `commerce_estimate`;
 * anything computed forward (days of cover, reorder quantities) is `projection`.
 */
export const ymd = (d: Date) => d.toISOString().slice(0, 10)
export const isoWeekKey = (d: Date) => {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7))
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1))
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t.getTime() - y0.getTime()) / dayMs + 1) / 7)).padStart(2, "0")}`
}
export const monthOf = (d: Date) => d.toISOString().slice(0, 7)

export const commerce = (en: string, ar: string, v: string | number) => fact(en, ar, v, "commerce_estimate")
export const projection = (en: string, ar: string, v: string | number) => fact(en, ar, v, "projection")
export const accounting = (en: string, ar: string, v: string | number) => fact(en, ar, v, "accounting")
export { fact }

/** Advice from Ali (inventory). */
export const aadvice = (a: Omit<Advice, "specialist"> & { specialist?: Advice["specialist"] }): Advice => ({ specialist: "inventory", ...a } as Advice)

/** One finding of an Ali monitor. The subject key is prefixed `ops.` so it never collides with another specialist's or stock_watch's keys. */
export function obreach(key: string, type: string, id: string, severity: Severity, label: string, advice: Advice, extra: Record<string, unknown> = {}): Breach {
  return { subject_key: `ops.${key}`.slice(0, 200), subject_type: type, subject_id: id.slice(0, 120), severity, data: { label, advice, ...extra } }
}

/** A task for the team's own list (no approval, nothing external). */
export function otask(ctx: any, o: { id: string; label: L10n; title: string; detail: string; priority?: "low" | "normal" | "high" | "urgent"; dueInDays?: number; target?: { screen: string; id?: string }; preview?: L10n }): PreparedAction {
  const days = o.dueInDays ?? 3
  return taskAction({
    id: o.id, now: ctx.now, label: o.label, title: o.title, detail: o.detail, priority: o.priority ?? "normal", dueInDays: days, target: o.target ?? { screen: "reports.inventory" },
    preview: o.preview ?? { en: `A task is added to your work list, due in ${days} days. You can edit its title and details first.`, ar: `ستُضاف مهمة إلى قائمة عملك تستحق خلال ${days} أيام. يمكنك تعديل عنوانها وتفاصيلها أولًا.` },
  })
}

/** The usual notice: tell people when episodes open; resolving is silent. */
export const onotice = (one: L10n, many: (n: number) => L10n, severity: Severity = "warning") =>
  (_ctx: any, kind: "opened" | "escalated" | "resolved", eps: any[]) => (kind === "opened" ? adviceNotice({ one, many }, eps, severity) : null)

export const label = (r: { product?: string | null; variant?: string | null; sku?: string | null; variant_id?: string }) =>
  [r.product, r.variant && !/^default( variant)?$/i.test(String(r.variant).trim()) ? r.variant : null].filter(Boolean).join(" / ") || r.sku || r.variant_id || "item"

/* ------------------------------------------------------------------ stock */

export type Loc = { location_id: string; available: number; stocked: number; reserved: number }
export type StockRow = { variant_id: string; product_id: string | null; product: string | null; variant: string | null; sku: string | null; available: number; stocked: number; reserved: number; locations: Loc[] }

/** Inventory levels grouped per variant (all locations of the business). Null when the stock cannot be read. */
export async function loadStock(ctx: any): Promise<StockRow[] | null> {
  const r: any = await ctx.tryCall("inventory.levels.list", {})
  if (!r.ok) return null
  const rows: any[] = Array.isArray(r.data) ? r.data : r.data?.levels ?? []
  const by = new Map<string, StockRow>()
  for (const x of rows) {
    const id = String(x.variant_id ?? "")
    if (!id) continue
    const cur = by.get(id) ?? { variant_id: id, product_id: x.product_id ?? null, product: x.product ?? null, variant: x.variant ?? null, sku: x.sku ?? null, available: 0, stocked: 0, reserved: 0, locations: [] as Loc[] }
    // A non-finite available quantity is unknown, never a number: the row is skipped.
    const available = Number(x.available_quantity)
    if (x.available_quantity === null || x.available_quantity === undefined || !Number.isFinite(available)) continue
    const stocked = Number(x.stocked_quantity), reserved = Number(x.reserved_quantity)
    const st = Number.isFinite(stocked) ? stocked : 0, rs = Number.isFinite(reserved) ? reserved : 0
    cur.available += available, cur.stocked += st, cur.reserved += rs
    cur.locations.push({ location_id: String(x.location_id), available, stocked: st, reserved: rs })
    by.set(id, cur)
  }
  return [...by.values()]
}

/* ------------------------------------------------------------------ demand */

export type Velocity = {
  /** Window actually measured, in days (never longer than the business has existed, shortened when the order cap was reached). */
  window_days: number
  /** False when the order cap was reached: the window is then the most recent days only. */
  complete: boolean
  orders: number
  /** Units sold per variant per day. */
  daily: Map<string, number[]>
  units: Map<string, number>
}
export const MAX_ORDER_PAGES = 8

/** Units sold per variant from real (non-cancelled) orders in the last `days`. Null when orders cannot be read. */
export async function loadVelocity(ctx: any, days: number, minHistoryDays = 14): Promise<Velocity | null> {
  const since = new Date(ctx.now.getTime() - days * dayMs)
  let orders: any[]
  try {
    orders = await pagedOrders(ctx, { since: since.toISOString(), environment: ctx.tenant.is_test ? "sandbox" : "production" }, { pages: MAX_ORDER_PAGES })
  } catch { return null }
  const capped = orders.length >= MAX_ORDER_PAGES * 100
  const createdAt = ctx.tenant.created_at ? new Date(ctx.tenant.created_at).getTime() : NaN
  // A missing creation date is never treated as epoch 0 (that would understate rates): the observed span of the orders read is used instead.
  const observed = orders.map((o) => new Date(o.created_at).getTime()).filter(Number.isFinite)
  const created = Number.isFinite(createdAt) ? createdAt : observed.length ? Math.min(...observed) : ctx.now.getTime()
  let start = Math.max(since.getTime(), created)
  if (capped) { const oldest = Math.min(...orders.map((o) => new Date(o.created_at).getTime())); if (Number.isFinite(oldest)) start = Math.max(start, oldest) }
  const window = Math.max(1, Math.floor((ctx.now.getTime() - start) / dayMs))
  const daily = new Map<string, number[]>(), units = new Map<string, number>()
  for (const o of orders) {
    if (o.status === "canceled") continue
    const age = Math.floor((ctx.now.getTime() - new Date(o.created_at).getTime()) / dayMs)
    if (age >= window || age < 0) continue
    for (const it of o.items ?? []) {
      if (!it.variant_id) continue
      const arr = daily.get(it.variant_id) ?? new Array(window).fill(0)
      arr[age] += Number(it.quantity ?? 0)
      daily.set(it.variant_id, arr)
      units.set(it.variant_id, (units.get(it.variant_id) ?? 0) + Number(it.quantity ?? 0))
    }
  }
  if (window < minHistoryDays) return { window_days: window, complete: false, orders: orders.length, daily: new Map(), units: new Map() }
  return { window_days: window, complete: !capped, orders: orders.length, daily, units }
}
export const enoughHistory = (v: Velocity | null, min = 14): v is Velocity => !!v && v.window_days >= min
export const rateOf = (v: Velocity, variantId: string) => dailyStats(v.daily.get(variantId) ?? []).mean
export const statsOf = (v: Velocity, variantId: string) => dailyStats(v.daily.get(variantId) ?? [])

/** Units sold per product over `days` (reports.product_performance). `complete` is false when the list or the order scan was truncated: absence then proves nothing. */
export async function loadProductSales(ctx: any, days: number): Promise<{ units: Map<string, number>; complete: boolean } | null> {
  const r: any = await ctx.tryCall("reports.product_performance", { from: new Date(ctx.now.getTime() - days * dayMs).toISOString(), to: ctx.now.toISOString(), sort: "units", limit: 100 })
  if (!r.ok || r.data?.completeness === "incomplete") return null
  const products: any[] = r.data?.products ?? []
  const units = new Map<string, number>()
  for (const p of products) if (p.product_id) units.set(p.product_id, (units.get(p.product_id) ?? 0) + Number(p.units ?? 0))
  return { units, complete: !r.data?.truncated && products.length < 100 }
}

/* ------------------------------------------------------------------ costs */

/** Unit cost per SKU from the ledger's product profitability (cost of goods sold / quantity) over a window. Null without a ledger. */
export async function loadUnitCosts(ctx: any, fromDay: string, toDay: string): Promise<{ costs: Map<string, { unit_cost: number; qty: number; revenue: number }>; currency: string } | null> {
  const r = await erpReport(ctx, "product_profitability", { from: fromDay, to: toDay })
  if (!r) return null
  const costs = new Map<string, { unit_cost: number; qty: number; revenue: number }>()
  for (const row of r.data.rows ?? []) {
    const qty = num(row.qty), cogs = num(row.cogs)
    if (!row.sku || !(qty > 0) || !(cogs > 0)) continue
    costs.set(String(row.sku), { unit_cost: cogs / qty, qty, revenue: num(row.revenue) })
  }
  return { costs, currency: r.currency }
}

export const fmt3 = (n: number) => n.toFixed(3)
export const moneyOf = (n: number, cur: string) => `${fmt3(n)} ${cur}`.trim()
