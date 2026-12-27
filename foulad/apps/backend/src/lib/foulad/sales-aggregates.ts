import { ContainerRegistrationKeys, MathBN } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { TenantScope } from "./scope"
import { Sum, averageMoney, currencyKey, fixedMoney, normalizeCurrency } from "./currency-totals"
import { assembleSalesSummary, returnedAddBack, returnedValue } from "./currency-reports"

/**
 * Exact, database-side aggregation of a business's orders for the money reports (sales summary, daily briefing).
 *
 * Owner rule: a financial report is never silently truncated. Totals, counts and group-bys are computed in SQL over the WHOLE
 * period, from the engine's exact decimal totals (`order_summary.totals.raw_current_order_total.value`, the same source as the
 * platform analytics), so no order is paged into memory and no row cap applies to the figures. Cost stays bounded:
 *  - every query filters by the tenant's sales channels and the created_at window (indexed), and reads the latest summary of an order
 *    with an index probe (lateral, limit 1), never a scan of the summary table;
 *  - a fixed number of statements (see `stats.queries`), whatever the number of orders;
 *  - one transaction with `statement_timeout`; a statement that exceeds it fails the report with `report_window_too_large`, it never
 *    returns a partial figure;
 *  - the only lists are by_day (one row per calendar day) and the top 10 products per currency (cut in SQL, and said so by its name).
 * Same orders as before: not a draft, tenant sales channel, any status (canceled ones are only counted), no sandbox/test exclusion.
 */
export const REPORT_STATEMENT_TIMEOUT_MS = 20000
export const TOP_PRODUCTS_PER_CURRENCY = 10
/**
 * Orders with returned units whose add-back is computed per order (the returned value needs the engine's line totals: price,
 * discounts, tax). Past this many in one period the report declares itself incomplete (`returned_orders_cap`), never a
 * figure that leaves returned-and-refunded goods out.
 */
export const RETURNED_ORDERS_CAP = 2000

const pg = (ctx: any) => ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
/** A decimal number in a jsonb text value; anything else (text, empty) is NOT cast: it is counted as invalid and the report declares itself incomplete. */
const NUM = (v: string) => `(case when ${v} ~ '^[+-]{0,1}[0-9]+(\\.[0-9]+){0,1}([eE][+-]{0,1}[0-9]+){0,1}$' then (${v})::numeric end)`
const SUMMARY_JOIN = `left join lateral (select ${NUM("totals->'raw_current_order_total'->>'value'")} as t from order_summary where order_id = o.id and deleted_at is null order by version desc limit 1) s on true`
/** The order's exact total; an order without a readable total contributes 0 here and is counted in `missing`. */
const TOTAL = `coalesce(s.t, 0)`
const BASE = (op: string) => `o.deleted_at is null and o.is_draft_order = false and o.sales_channel_id = any(?) and o.created_at >= ? and o.created_at ${op} ?`

/** Runs `fn` in one transaction with a statement timeout; a timeout becomes `report_window_too_large` (never a partial answer). */
export async function timed<T>(db: any, fn: (q: any) => Promise<T>, o: { timeoutMs?: number } = {}): Promise<T> {
  // Fail closed: a report read never runs without its statement timeout.
  if (typeof db?.transaction !== "function") throw new FouladError("unavailable", "Reports are temporarily unavailable")
  const ms = Math.max(1, Math.floor(o.timeoutMs ?? REPORT_STATEMENT_TIMEOUT_MS))
  try {
    return await db.transaction(async (trx: any) => {
      // One snapshot for every statement of the report: totals, refunds, days and products always agree with each other.
      await trx.raw("set transaction isolation level repeatable read read only")
      await trx.raw(`set local statement_timeout = ${ms}`)
      return fn(trx)
    })
  } catch (e: any) {
    if (e?.code === "57014" || /statement timeout/i.test(String(e?.message))) {
      throw new FouladError("report_window_too_large", "This period is too large to total; choose a shorter period.", { reason: "report_window_too_large", timeout_ms: ms })
    }
    throw e
  }
}

/**
 * Concurrency guard for the heavy report reads. Each read holds one pooled connection for up to its statement timeout and
 * the pool is small (5) and shared with the storefront API, so at most REPORT_SLOTS_GLOBAL reads run at once IN THIS PROCESS
 * and at most REPORT_SLOTS_PER_TENANT per business in this process; the others wait (bounded), then are refused (429).
 * The limit is per Core instance (in-memory): N instances allow N times as many reads and it does NOT protect the database
 * pool across instances. Slotted: the SQL aggregates (sales summary, briefing windows, top products, payouts, vendor sales)
 * and the vendor-seat report read (boundedPeriodOrders). Not slotted: other order reads (orders.list/get, dashboard,
 * promotions and product reports), which are paged and capped but unguarded.
 */
export const REPORT_SLOTS_GLOBAL = 3
export const REPORT_SLOTS_PER_TENANT = 1
const REPORT_SLOT_WAIT_MS = 15000
const slots = { global: 0, byTenant: new Map<string, number>(), waiters: [] as Array<() => void> }
export const reportSlotStats = () => ({ global: slots.global, tenants: slots.byTenant.size, waiting: slots.waiters.length })
export async function withReportSlot<T>(tenantId: string | null | undefined, fn: () => Promise<T>): Promise<T> {
  const key = tenantId ?? "-"
  const free = () => slots.global < REPORT_SLOTS_GLOBAL && (slots.byTenant.get(key) ?? 0) < REPORT_SLOTS_PER_TENANT
  const deadline = Date.now() + REPORT_SLOT_WAIT_MS
  while (!free()) {
    const left = deadline - Date.now()
    if (left <= 0) throw new FouladError("rate_limited", "Too many reports are running for this business; try again shortly.", { reason: "report_busy" })
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, Math.min(left, 250))
      slots.waiters.push(() => { clearTimeout(t); resolve() })
    })
  }
  slots.global++; slots.byTenant.set(key, (slots.byTenant.get(key) ?? 0) + 1)
  try { return await fn() } finally {
    slots.global--
    const n = (slots.byTenant.get(key) ?? 1) - 1
    if (n <= 0) slots.byTenant.delete(key); else slots.byTenant.set(key, n)
    slots.waiters.splice(0).forEach((w) => w())
  }
}

export type TenantSalesAggregate = {
  entries: any[]
  canceled: number
  /** Orders whose engine totals were not found: the figures would undercount, so the report declares itself incomplete. */
  missingTotals: number
  /** Amounts that are present but not decimal numbers (refunds, quantities, prices): the report is incomplete, they are never counted as 0. */
  invalidAmounts: number
  /** More orders with returned units than RETURNED_ORDERS_CAP: the add-back is not exact for the period, so the report is incomplete. */
  returnedOrdersCapped?: boolean
  stats: { queries: number }
}

/** Per-currency sales of the whole period (see the file header). Entries have the shape of `summariseSales` entries. */
export async function aggregateTenantSales(ctx: any, o: { from: Date; to: Date; exclusiveTo?: boolean }): Promise<TenantSalesAggregate> {
  const scIds = await TenantScope.salesChannelIds(ctx.container, ctx.tenantId)
  if (!scIds.length) return { entries: [], canceled: 0, missingTotals: 0, invalidAmounts: 0, stats: { queries: 0 } }
  const binds = [scIds, o.from.toISOString(), o.to.toISOString()]
  const base = BASE(o.exclusiveTo ? "<" : "<=")
  return withReportSlot(ctx.tenantId, () => timed(pg(ctx), async (q) => {
    const orders = (await q.raw(
      `select o.currency_code, count(*) filter (where o.status <> 'canceled')::int as orders, count(*) filter (where o.status = 'canceled')::int as canceled,
              coalesce(sum(${TOTAL}) filter (where o.status <> 'canceled'), 0)::text as revenue,
              count(*) filter (where o.status <> 'canceled' and s.t is null)::int as missing
         from "order" o ${SUMMARY_JOIN} where ${base} group by o.currency_code`, binds)).rows
    const refunds = (await q.raw(
      `select o.currency_code, coalesce(sum(coalesce(${NUM("pc.raw_refunded_amount->>'value'")}, 0)) filter (where lower(btrim(pc.currency_code)) = lower(btrim(o.currency_code))), 0)::text as refunded,
              count(*) filter (where pc.raw_refunded_amount->>'value' is not null and (${NUM("pc.raw_refunded_amount->>'value'")} is null or (lower(btrim(pc.currency_code)) <> lower(btrim(o.currency_code)) and ${NUM("pc.raw_refunded_amount->>'value'")} <> 0)))::int as invalid
         from "order" o join order_payment_collection opc on opc.order_id = o.id and opc.deleted_at is null
         join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
        where ${base} and o.status <> 'canceled' group by o.currency_code`, binds)).rows
    const days = (await q.raw(
      `select o.currency_code, to_char(o.created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as orders, coalesce(sum(${TOTAL}), 0)::text as revenue
         from "order" o ${SUMMARY_JOIN} where ${base} and o.status <> 'canceled' group by 1, 2 order by 2`, binds)).rows
    const products = (await q.raw(
      `select currency_code, title, units::text, revenue::text, invalid_all as invalid from (
         select o.currency_code, li.title, sum(coalesce(${NUM("oi.raw_quantity->>'value'")}, 0)) as units,
                sum(coalesce(${NUM("oi.raw_quantity->>'value'")}, 0) * coalesce(${NUM("coalesce(oi.raw_unit_price, li.raw_unit_price)->>'value'")}, 0)) as revenue,
                count(*) filter (where (oi.raw_quantity->>'value' is not null and ${NUM("oi.raw_quantity->>'value'")} is null) or (coalesce(oi.raw_unit_price, li.raw_unit_price)->>'value' is not null and ${NUM("coalesce(oi.raw_unit_price, li.raw_unit_price)->>'value'")} is null))::int as invalid,
                sum(count(*) filter (where (oi.raw_quantity->>'value' is not null and ${NUM("oi.raw_quantity->>'value'")} is null) or (coalesce(oi.raw_unit_price, li.raw_unit_price)->>'value' is not null and ${NUM("coalesce(oi.raw_unit_price, li.raw_unit_price)->>'value'")} is null))) over (partition by o.currency_code)::int as invalid_all,
                row_number() over (partition by o.currency_code order by sum(coalesce(${NUM("oi.raw_quantity->>'value'")}, 0) * coalesce(${NUM("coalesce(oi.raw_unit_price, li.raw_unit_price)->>'value'")}, 0)) desc, li.title asc) as rn
           from "order" o join order_item oi on oi.order_id = o.id and oi.version = o.version and oi.deleted_at is null
           join order_line_item li on li.id = oi.item_id and li.deleted_at is null
          where ${base} and o.status <> 'canceled' group by o.currency_code, li.title) t where rn <= ${TOP_PRODUCTS_PER_CURRENCY} order by currency_code, rn`, binds)).rows

    // Returned goods count as sold up to the amount refunded on the order (returnedAddBack): the engine's current total leaves them
    // out while their refund is subtracted as a refund, so without this they would be subtracted twice. Only orders that have
    // returned units are read (bounded by RETURNED_ORDERS_CAP), and the value is computed with the engine's own line totals.
    const returned = await returnedAddBacks(q, base, binds)

    type Acc = { code: string; orders: number; revenue: Sum; refunded: Sum; days: Map<string, { orders: number; revenue: Sum }>; products: Map<string, { units: number; revenue: Sum }> }
    const by = new Map<string, Acc>()
    const acc = (raw: unknown) => {
      const k = currencyKey(raw)
      const a = by.get(k) ?? { code: k, orders: 0, revenue: new Sum(), refunded: new Sum(), days: new Map(), products: new Map() }
      by.set(k, a)
      return a
    }
    let canceled = 0, missing = 0, invalid = 0
    for (const r of orders) { canceled += r.canceled; missing += r.missing; if (r.orders > 0) { const a = acc(r.currency_code); a.orders += r.orders; a.revenue.add(r.revenue) } }
    for (const r of refunds) { invalid += r.invalid; if (by.has(currencyKey(r.currency_code))) acc(r.currency_code).refunded.add(r.refunded) }
    for (const r of days) { const a = acc(r.currency_code); const d = a.days.get(r.day) ?? { orders: 0, revenue: new Sum() }; d.orders += r.orders; d.revenue.add(r.revenue); a.days.set(r.day, d) }
    invalid += returned.invalid
    for (const b of returned.backs) {
      if (!by.has(currencyKey(b.currency_code))) continue
      const a = acc(b.currency_code)
      a.revenue.add(b.add)
      const d = a.days.get(b.day)
      if (d) d.revenue.add(b.add)
    }
    const invalidSeen = new Set<string>()
    for (const r of products) { const ck = currencyKey(r.currency_code); if (!invalidSeen.has(ck)) { invalidSeen.add(ck); invalid += r.invalid } const a = acc(r.currency_code); const p = a.products.get(r.title) ?? { units: 0, revenue: new Sum() }; p.units += Number(r.units); p.revenue.add(r.revenue); a.products.set(r.title, p) }
    const entries = [...by.values()].filter((a) => a.orders > 0).sort((x, y) => x.code.localeCompare(y.code)).map((a) => {
      const cur = a.code
      return {
        currency_code: cur,
        orders: a.orders,
        canceled_orders: orders.filter((r: any) => currencyKey(r.currency_code) === cur).reduce((n: number, r: any) => n + r.canceled, 0),
        revenue: a.revenue.format(cur),
        refunded: a.refunded.format(cur),
        net_revenue: fixedMoney(a.revenue.value().minus(a.refunded.value()), cur),
        average_order_value: averageMoney(a.revenue.value(), a.orders, cur) ?? fixedMoney(0, cur),
        by_day: [...a.days.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([day, v]) => ({ day, orders: v.orders, revenue: v.revenue.format(cur) })),
        top_products: [...a.products.entries()].sort((x, y) => (y[1].revenue.value().gt(x[1].revenue.value()) ? 1 : y[1].revenue.value().lt(x[1].revenue.value()) ? -1 : 0)).slice(0, TOP_PRODUCTS_PER_CURRENCY).map(([title, v]) => ({ title, units: v.units, revenue: v.revenue.format(cur) })),
      }
    })
    return { entries, canceled, missingTotals: missing, invalidAmounts: invalid, returnedOrdersCapped: returned.capped, stats: { queries: 4 + returned.queries } }
  }))
}

type ReturnedBack = { currency_code: string; day: string; add: any }

/**
 * Per order with returned (received or dismissed) units: the amount to add back to its current total, from exact decimals
 * (returnedValue / returnedAddBack, the same functions as the in-memory path). Statements: 1 for the orders (with their refunded
 * amount in the order's own currency), plus 3 for items, tax lines and adjustments of those orders; none when there are none.
 * A value that cannot be read exactly is counted in `invalid` (the report becomes incomplete), never skipped silently.
 */
export async function returnedAddBacks(q: any, base: string, binds: any[]): Promise<{ backs: ReturnedBack[]; invalid: number; capped: boolean; queries: number }> {
  const none = { backs: [] as ReturnedBack[], invalid: 0, capped: false, queries: 1 }
  const Q = (c: string) => `coalesce(${NUM(`r.${c}->>'value'`)}, 0)`
  const { rows: orders } = await q.raw(
    `select o.id, o.currency_code, to_char(o.created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
            (select coalesce(sum(coalesce(${NUM("pc.raw_refunded_amount->>'value'")}, 0)), 0)::text
               from order_payment_collection opc join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
              where opc.order_id = o.id and opc.deleted_at is null and lower(btrim(pc.currency_code)) = lower(btrim(o.currency_code))) as refunded
       from "order" o
      where ${base} and o.status <> 'canceled'
        and exists (select 1 from order_item r where r.order_id = o.id and r.version = o.version and r.deleted_at is null
                      and ${Q("raw_return_received_quantity")} + ${Q("raw_return_dismissed_quantity")} > 0)
      order by o.created_at, o.id limit ${RETURNED_ORDERS_CAP + 1}`, binds)
  if (!orders.length) return none
  if (orders.length > RETURNED_ORDERS_CAP) return { ...none, capped: true }
  const ids = orders.map((o: any) => o.id)
  const { rows: items } = await q.raw(
    `select oi.order_id, oi.item_id, oi.version, oi.raw_quantity, coalesce(oi.raw_unit_price, li.raw_unit_price) as raw_unit_price, li.is_tax_inclusive,
            oi.raw_return_received_quantity, oi.raw_return_dismissed_quantity
       from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version join order_line_item li on li.id = oi.item_id and li.deleted_at is null
      where oi.order_id = any(?) and oi.deleted_at is null`, [ids])
  const itemIds = items.map((i: any) => i.item_id)
  const { rows: taxes } = await q.raw(`select item_id, raw_rate from order_line_item_tax_line where item_id = any(?) and deleted_at is null`, [itemIds])
  const { rows: adjustments } = await q.raw(`select item_id, version, raw_amount, is_tax_inclusive from order_line_item_adjustment where item_id = any(?) and deleted_at is null`, [itemIds])
  const taxBy = new Map<string, any[]>(), adjBy = new Map<string, any[]>(), itemBy = new Map<string, any[]>()
  const push = (m: Map<string, any[]>, k: string, v: any) => m.set(k, [...(m.get(k) ?? []), v])
  for (const t of taxes) push(taxBy, t.item_id, t)
  for (const a of adjustments) push(adjBy, `${a.item_id}:${a.version}`, a)
  for (const i of items) push(itemBy, i.order_id, i)
  let invalid = 0
  const backs: ReturnedBack[] = []
  for (const o of orders) {
    try {
      const value = returnedValue({ items: (itemBy.get(o.id) ?? []).map((i: any) => ({
        is_tax_inclusive: i.is_tax_inclusive, quantity: MathBN.convert(i.raw_quantity), unit_price: MathBN.convert(i.raw_unit_price),
        tax_lines: (taxBy.get(i.item_id) ?? []).map((t: any) => ({ rate: MathBN.convert(t.raw_rate) })),
        adjustments: (adjBy.get(`${i.item_id}:${i.version}`) ?? []).map((a: any) => ({ amount: MathBN.convert(a.raw_amount), is_tax_inclusive: a.is_tax_inclusive })),
        detail: { return_received_quantity: i.raw_return_received_quantity?.value ?? 0, return_dismissed_quantity: i.raw_return_dismissed_quantity?.value ?? 0 },
      })) })
      backs.push({ currency_code: o.currency_code, day: o.day, add: returnedAddBack(value, o.refunded) })
    } catch { invalid++ }
  }
  return { backs, invalid, capped: false, queries: 4 }
}

/** The sales summary of a business (not a vendor seat) from exact SQL aggregates: complete unless engine totals were missing. */
export async function salesSummaryFromDb(ctx: any, from: Date, to: Date) {
  const agg = await aggregateTenantSales(ctx, { from, to })
  const incomplete = agg.missingTotals > 0 || agg.invalidAmounts > 0 || agg.returnedOrdersCapped === true
  const out = assembleSalesSummary(agg.entries, agg.canceled, from, to, { incomplete, reason: incomplete ? (agg.missingTotals > 0 ? "order_totals_unavailable" : agg.invalidAmounts > 0 ? "invalid_amounts" : "returned_orders_cap") : undefined, coveredOrders: agg.entries.reduce((n, e) => n + e.orders, 0) - agg.missingTotals })
  return agg.invalidAmounts > 0 ? { ...out, invalid_amounts: agg.invalidAmounts } : out
}

/** One daily-briefing window: orders and revenue per currency (canceled excluded), end exclusive. */
export async function briefingWindowFromDb(ctx: any, from: Date, to: Date) {
  const agg = await aggregateTenantBriefing(ctx, from, to)
  return agg
}

async function aggregateTenantBriefing(ctx: any, from: Date, to: Date) {
  const scIds = await TenantScope.salesChannelIds(ctx.container, ctx.tenantId)
  if (!scIds.length) return { orders: 0, byCurrency: [] as any[], rows: [] as any[], truncated: false, incomplete: false }
  const binds = [scIds, from.toISOString(), to.toISOString()]
  return withReportSlot(ctx.tenantId, () => timed(pg(ctx), async (q) => {
    const rows = (await q.raw(
      `select o.currency_code, count(*)::int as orders, coalesce(sum(${TOTAL}), 0)::text as revenue, count(*) filter (where s.t is null)::int as missing
         from "order" o ${SUMMARY_JOIN} where ${BASE("<")} and o.status <> 'canceled' group by o.currency_code`, binds)).rows
    const by = new Map<string, { orders: number; sum: Sum }>()
    let missing = 0
    for (const r of rows) { const k = normalizeCurrency(r.currency_code); const a = by.get(k) ?? { orders: 0, sum: new Sum() }; a.orders += r.orders; a.sum.add(r.revenue); missing += r.missing; by.set(k, a) }
    const byCurrency = [...by.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([code, a]) => ({ currency_code: code, orders: a.orders, revenue: a.sum.format(code), invalid: 0 }))
    return { orders: byCurrency.reduce((n, c) => n + c.orders, 0), byCurrency, rows: [] as any[], truncated: false, incomplete: missing > 0 }
  }))
}

/** The best-selling products (by units) of a window, across the business's orders (units are not money; an unreadable quantity counts as 0, it can only change the ranking). */
export async function topUnitsFromDb(ctx: any, from: Date, to: Date, limit = 3): Promise<Array<{ title: string; units: number }>> {
  const scIds = await TenantScope.salesChannelIds(ctx.container, ctx.tenantId)
  if (!scIds.length) return []
  const Q = `coalesce(${NUM("oi.raw_quantity->>'value'")}, 0)`
  const { rows } = await withReportSlot(ctx.tenantId, () => timed<any>(pg(ctx), (q) => q.raw(
    `select li.title, sum(${Q})::text as units
       from "order" o join order_item oi on oi.order_id = o.id and oi.version = o.version and oi.deleted_at is null
       join order_line_item li on li.id = oi.item_id and li.deleted_at is null
      where ${BASE("<")} and o.status <> 'canceled' group by li.title order by sum(${Q}) desc, li.title asc limit ${Math.max(1, Math.min(limit, 20))}`, [scIds, from.toISOString(), to.toISOString()])))
  return rows.map((r: any) => ({ title: r.title, units: Number(r.units) }))
}

/** Sum of a jsonb money column that never throws on bad data: unreadable values are left out and counted (`invalid`). */
const SAFE_SUM = (col: string, filter = "") => `coalesce(sum(coalesce(${NUM(`${col}->>'value'`)}, 0))${filter ? ` filter (where ${filter})` : ""}, 0)::text`
const BAD = (col: string) => `(${col}->>'value' is not null and ${NUM(`${col}->>'value'`)} is null)`

export type PayoutRow = { vendor_id: string; currency_code: string; orders: number; sales: string; commission: string; payable: string; pending: string; invalid: number }

/** Exact per-vendor, per-currency payout groups of the period (canceled shares left out). `invalid` counts shares with an unreadable amount: the caller declares the report incomplete. */
export async function payoutGroupsFromDb(ctx: any, o: { from: Date; to: Date }): Promise<PayoutRow[]> {
  const { rows } = await withReportSlot(ctx.tenantId, () => timed<any>(pg(ctx), (q) => q.raw(
    `select vendor_id, currency_code, count(*)::int as orders, ${SAFE_SUM("raw_subtotal")} as sales, ${SAFE_SUM("raw_commission")} as commission,
            ${SAFE_SUM("raw_payout", "status = 'fulfilled'")} as payable, ${SAFE_SUM("raw_payout", "status <> 'fulfilled'")} as pending,
            count(*) filter (where ${BAD("raw_subtotal")} or ${BAD("raw_commission")} or ${BAD("raw_payout")})::int as invalid
       from foulad_vendor_order where deleted_at is null and tenant_id = ? ${ctx.vendorId ? "and vendor_id = ?" : ""} and created_at >= ? and created_at <= ? and status <> 'canceled'
      group by vendor_id, currency_code`, [ctx.tenantId, ...(ctx.vendorId ? [ctx.vendorId] : []), o.from.toISOString(), o.to.toISOString()])))
  return rows
}

export type VendorSalesRow = { vendor_id: string; currency_code: string; orders: number; sales: string; invalid: number }

/** Exact per-vendor, per-currency sales of the shares created since `since` (canceled left out); `invalid` as above. */
export async function vendorSalesGroupsFromDb(ctx: any, since: Date): Promise<VendorSalesRow[]> {
  const { rows } = await withReportSlot(ctx.tenantId, () => timed<any>(pg(ctx), (q) => q.raw(
    `select vendor_id, currency_code, count(*)::int as orders, ${SAFE_SUM("raw_subtotal")} as sales, count(*) filter (where ${BAD("raw_subtotal")})::int as invalid from foulad_vendor_order
      where deleted_at is null and tenant_id = ? and created_at >= ? and status <> 'canceled' group by vendor_id, currency_code`, [ctx.tenantId, since.toISOString()])))
  return rows
}
