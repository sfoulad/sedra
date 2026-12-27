import { ContainerRegistrationKeys, MathBN } from "@medusajs/framework/utils"
import { returnedAddBack, returnedValue } from "./currency-reports"
import { platformRevenue } from "./billing"
import { testBusinessSql } from "./test-business"
import { operationsSplit } from "./production-metrics"

/**
 * Platform analytics as single aggregate SQL queries (no per-business loops). Money comes from the
 * engine's exact decimal totals (order_summary.totals.raw_*.value) and is returned as decimal strings.
 * Wording matters: these are MERCHANT sales (GMV). Sedra's own revenue is reported separately.
 */
type Container = any
export type Interval = "day" | "week" | "month" | "quarter" | "year"

const pg = (c: Container) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const LATEST_SUMMARY = `(select distinct on (order_id) order_id, totals from order_summary where deleted_at is null order by order_id, version desc)`
const money = (key: string) => `coalesce((s.totals->'${key}'->>'value')::numeric, 0)`
/** An order without engine totals is never omitted or counted as 0: the money of every row it falls in is withheld. */
const MISSING = `count(*) filter (where s.totals->'raw_current_order_total'->>'value' is null)::int as missing_totals`
const complete = (rows: any[], keys: string[]) => rows.map(({ missing_totals, ...r }: any) =>
  Number(missing_totals) > 0 ? { ...r, ...Object.fromEntries(keys.map((k) => [k, null])), completeness: "incomplete" } : { ...r, completeness: "complete" })
const VALID_ORDER = `o.deleted_at is null and o.is_draft_order = false and o.status <> 'canceled'`
const TENANT_LINK = `join foulad_tenant_foulad_tenant_sales_channel_sales_channel l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null`
/** Test businesses (QA fixtures) never appear in platform analytics. */
const NOT_TEST = `not exists (select 1 from foulad_tenant_foulad_tenant_sales_channel_sales_channel lx join foulad_tenant tx on tx.id = lx.foulad_tenant_id where lx.sales_channel_id = o.sales_channel_id and lx.deleted_at is null and ${testBusinessSql("tx")})`

const RETURNED = `exists (select 1 from order_item r where r.order_id = o.id and r.version = o.version and r.deleted_at is null
  and coalesce((r.raw_return_received_quantity->>'value')::numeric, 0) + coalesce((r.raw_return_dismissed_quantity->>'value')::numeric, 0) > 0)`

/**
 * Orders with returned units among those the caller sums, each with the amount to add back to its current total: the
 * returned value, never more than was refunded (returnedAddBack). The current total leaves returned goods out while their
 * refund is also subtracted. `from` is the caller's own from/where clause.
 */
async function addBacks(c: Container, select: string, from: string, bindings: any[]) {
  const k = pg(c)
  const { rows: orders } = await k.raw(`select o.id, o.currency_code, ${money("raw_refunded_total")}::text as refunded${select} ${from} and ${RETURNED}`, bindings)
  if (!orders.length) return []
  const { rows: items } = await k.raw(
    `select oi.order_id, oi.item_id, oi.version, oi.raw_quantity, coalesce(oi.raw_unit_price, li.raw_unit_price) as raw_unit_price, li.is_tax_inclusive,
            oi.raw_return_received_quantity, oi.raw_return_dismissed_quantity
       from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version join order_line_item li on li.id = oi.item_id and li.deleted_at is null
      where oi.order_id = any(?) and oi.deleted_at is null`, [orders.map((o: any) => o.id)])
  const ids = items.map((i: any) => i.item_id)
  const { rows: taxes } = await k.raw(`select item_id, raw_rate from order_line_item_tax_line where item_id = any(?) and deleted_at is null`, [ids])
  const { rows: adjustments } = await k.raw(`select item_id, version, raw_amount, is_tax_inclusive from order_line_item_adjustment where item_id = any(?) and deleted_at is null`, [ids])
  return orders.map((o: any) => {
    const value = returnedValue({ items: items.filter((i: any) => i.order_id === o.id).map((i: any) => ({
      is_tax_inclusive: i.is_tax_inclusive, quantity: MathBN.convert(i.raw_quantity), unit_price: MathBN.convert(i.raw_unit_price),
      tax_lines: taxes.filter((t: any) => t.item_id === i.item_id).map((t: any) => ({ rate: MathBN.convert(t.raw_rate) })),
      adjustments: adjustments.filter((a: any) => a.item_id === i.item_id && a.version === i.version).map((a: any) => ({ amount: MathBN.convert(a.raw_amount), is_tax_inclusive: a.is_tax_inclusive })),
      detail: { return_received_quantity: i.raw_return_received_quantity?.value ?? 0, return_dismissed_quantity: i.raw_return_dismissed_quantity?.value ?? 0 },
    })) })
    return { ...o, add: returnedAddBack(value, o.refunded) }
  })
}

/** Adds each order's add-back to the listed money columns of the result row it was summed into. */
function addInto(rows: any[], backs: any[], same: (row: any, back: any) => boolean, columns: string[]) {
  for (const b of backs) {
    const row = rows.find((r) => same(r, b))
    if (row) for (const col of columns) row[col] = MathBN.add(row[col], b.add).toString()
  }
  return rows
}

export async function salesSeries(c: Container, o: { from: Date; to: Date; interval: Interval; tenantId?: string }) {
  const bindings: any[] = [o.interval, o.from.toISOString(), o.to.toISOString()]
  let tenantFilter = ""
  if (o.tenantId) {
    tenantFilter = "and l.foulad_tenant_id = ?"
    bindings.push(o.tenantId)
  }
  const { rows } = await pg(c).raw(
    `select date_trunc(?, o.created_at at time zone 'UTC') as bucket, o.currency_code,
            count(*)::int as orders,
            sum(${money("raw_current_order_total")})::text as gross,
            sum(${money("raw_refunded_total")})::text as refunded,
            sum(${money("raw_current_order_total")} - ${money("raw_refunded_total")})::text as net,
            ${MISSING}
       from "order" o
       left join ${LATEST_SUMMARY} s on s.order_id = o.id
       ${TENANT_LINK}
      where ${VALID_ORDER} and ${o.tenantId ? "true" : NOT_TEST} and o.created_at >= ? and o.created_at < ? ${tenantFilter}
      group by 1, 2 order by 1, 2`,
    bindings
  )
  const backs = await addBacks(c, `, date_trunc(?, o.created_at at time zone 'UTC') as bucket`,
    `from "order" o join ${LATEST_SUMMARY} s on s.order_id = o.id ${TENANT_LINK}
      where ${VALID_ORDER} and ${o.tenantId ? "true" : NOT_TEST} and o.created_at >= ? and o.created_at < ? ${tenantFilter}`, bindings)
  addInto(rows, backs, (r, b) => +new Date(r.bucket) === +new Date(b.bucket) && r.currency_code === b.currency_code, ["gross", "net"])
  return complete(rows, ["gross", "refunded", "net"]).map((r: any) => ({ bucket: new Date(r.bucket).toISOString(), currency_code: r.currency_code, orders: r.orders, gross: r.gross, refunded: r.refunded, net: r.net, completeness: r.completeness }))
}

export async function salesByBusiness(c: Container, o: { from: Date; to: Date }) {
  const { rows } = await pg(c).raw(
    `select l.foulad_tenant_id as tenant_id, t.handle, t.name, o.currency_code,
            count(*)::int as orders,
            sum(${money("raw_current_order_total")})::text as gross,
            sum(${money("raw_refunded_total")})::text as refunded,
            ${MISSING}
       from "order" o
       left join ${LATEST_SUMMARY} s on s.order_id = o.id
       ${TENANT_LINK}
       join foulad_tenant t on t.id = l.foulad_tenant_id
      where ${VALID_ORDER} and ${NOT_TEST} and o.created_at >= ? and o.created_at < ?
      group by 1, 2, 3, 4
      order by o.currency_code, sum(${money("raw_current_order_total")}) desc`,
    [o.from.toISOString(), o.to.toISOString()]
  )
  const backs = await addBacks(c, ", l.foulad_tenant_id as tenant_id",
    `from "order" o join ${LATEST_SUMMARY} s on s.order_id = o.id ${TENANT_LINK}
      where ${VALID_ORDER} and ${NOT_TEST} and o.created_at >= ? and o.created_at < ?`, [o.from.toISOString(), o.to.toISOString()])
  addInto(rows, backs, (r, b) => r.tenant_id === b.tenant_id && r.currency_code === b.currency_code, ["gross"])
  const ordered = backs.length ? rows.sort((x: any, y: any) => String(x.currency_code).localeCompare(String(y.currency_code)) || Number(y.gross) - Number(x.gross)) : rows
  return complete(ordered, ["gross", "refunded"])
}

/** Finance view with strictly separated ledgers. */
export async function financeSummary(c: Container, o: { from: Date; to: Date }) {
  const k = pg(c)
  const range = [o.from.toISOString(), o.to.toISOString()]
  const sales = await k.raw(
    `select o.currency_code, count(*)::int as orders,
            sum(${money("raw_current_order_total")})::text as gross,
            sum(${money("raw_paid_total")})::text as paid,
            sum(${money("raw_refunded_total")})::text as refunded,
            sum(${money("raw_pending_difference")})::text as outstanding,
            ${MISSING}
       from "order" o
       left join ${LATEST_SUMMARY} s on s.order_id = o.id
      where ${VALID_ORDER} and ${NOT_TEST} and o.created_at >= ? and o.created_at < ?
      group by 1`,
    range
  )
  const backs = await addBacks(c, "", `from "order" o join ${LATEST_SUMMARY} s on s.order_id = o.id
      where ${VALID_ORDER} and ${NOT_TEST} and o.created_at >= ? and o.created_at < ?`, range)
  addInto(sales.rows, backs, (r, b) => r.currency_code === b.currency_code, ["gross"])
  const marketplace = await k.raw(
    `select currency_code, status, count(*)::int as shares,
            sum((raw_subtotal->>'value')::numeric)::text as vendor_sales,
            sum((raw_commission->>'value')::numeric)::text as commission,
            sum((raw_payout->>'value')::numeric)::text as payable
       from foulad_vendor_order v
      where v.deleted_at is null and v.created_at >= ? and v.created_at < ?
        and not exists (select 1 from foulad_tenant tx where tx.id = v.tenant_id and ${testBusinessSql("tx")})
      group by 1, 2`,
    range
  )
  const byCurrency = complete(sales.rows, ["gross", "paid", "refunded", "outstanding"])
  return {
    period: { from: range[0], to: range[1] },
    merchant_sales: {
      description: "Gross merchandise value of merchant orders. Belongs to the merchants; NOT Sedra revenue.",
      by_currency: byCurrency,
      completeness: byCurrency.some((r: any) => r.completeness === "incomplete") ? "incomplete" : "complete",
    },
    marketplace: {
      description: "Marketplace vendor shares. Commission belongs to the marketplace operator; payable is owed to vendors (reported, not transferred).",
      by_currency_and_status: marketplace.rows,
    },
    sedra_platform_revenue: {
      description: "Sedra subscription income from the platform ledger only (paid Sedra invoices). Sandbox invoices are test data and are listed apart; they are not revenue.",
      ...(await platformRevenue(c, o).then((r) => ({ by_currency: r.live, sandbox_test: r.sandbox_test }))),
    },
  }
}

/**
 * One query for the whole platform's 24-hour operation counts by channel and status. QA traffic is not platform
 * activity: rows attributed to QA by authoritative flags (production-metrics.ts: ".qa" channel, test-business flag,
 * flagged test identity or QA credential, including rows without a business) are left out unless `includeTest`.
 */
export async function operationsByChannel(c: Container, since: Date, o: { includeTest?: boolean } = {}) {
  const split = await operationsSplit(c, since)
  if (!o.includeTest) return split.production
  const m = new Map<string, any>()
  for (const r of [...split.production, ...split.qa]) {
    const k = `${r.channel}|${r.status}`
    m.set(k, { ...r, calls: (m.get(k)?.calls ?? 0) + r.calls })
  }
  return [...m.values()]
}
