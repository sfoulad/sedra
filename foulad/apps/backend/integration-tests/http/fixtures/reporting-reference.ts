// REFERENCE ONLY (tests). A verbatim copy of src/lib/foulad/reporting.ts as on foulad/main before the finance CPU rewrite
// (refreshed after merging #34 include_canceled); only the import paths differ. finance-report-equality.spec.ts asserts
// that the current implementation returns deep-equal reports. Do not import from application code; do not edit.
import { ContainerRegistrationKeys, MathBN, getLineItemsTotals } from "@medusajs/framework/utils"
import { isTestBusiness } from "../../../src/lib/foulad/test-business"
import { DEVICE_MODULE } from "../../../src/modules/device"
import { BILLING_MODULE } from "../../../src/modules/billing"
import { BUSINESS_MODULE } from "../../../src/modules/business"
import { TENANT_MODULE } from "../../../src/modules/tenant"
import { reversalsByOrder } from "../../../src/lib/foulad/offline-payments"
import { FouladError } from "../../../src/lib/foulad/errors"
import { fmtMoney } from "../../../src/lib/foulad/booking/engine"
import { priceOf } from "../../../src/lib/foulad/billing"
import { isSedraMarketplace } from "../../../src/lib/foulad/architecture"
import { resolveTenant } from "../../../src/lib/foulad/pipeline"

/** The same rule as reporting.ts: returned goods count as sold up to the amount refunded. */
function returnsSold(t: any, refunded: any) {
  let value = MathBN.convert(0)
  const all = { item_subtotal: MathBN.convert(0), discount_total: MathBN.convert(0), tax_total: MathBN.convert(0) }
  for (const i of t.items ?? []) {
    const d = i.detail ?? {}
    if (!MathBN.gt(MathBN.add(d.return_received_quantity ?? 0, d.return_dismissed_quantity ?? 0), 0)) continue
    const line = (detail: any) => (getLineItemsTotals([{ ...i, id: "line", quantity: i.quantity, detail }], {}) as any).line
    const full = line({}), now = line(d)
    value = MathBN.add(value, MathBN.sub(full.total, now.total))
    all.item_subtotal = MathBN.add(all.item_subtotal, MathBN.sub(full.subtotal, now.subtotal))
    all.discount_total = MathBN.add(all.discount_total, MathBN.sub(full.discount_total, now.discount_total))
    all.tax_total = MathBN.add(all.tax_total, MathBN.sub(full.tax_total, now.tax_total))
  }
  const share = (k: keyof typeof all) => (MathBN.gt(value, 0) ? MathBN.add(rawOf(t, k), MathBN.div(MathBN.mult(all[k], MathBN.min(value, MathBN.max(refunded ?? 0, 0))), value)) : rawOf(t, k))
  return { gross: share("item_subtotal"), discounts: share("discount_total"), tax: share("tax_total") }
}

/**
 * Sedra financial reporting. Three domains that are never added together:
 *  A. merchant sales (orders + reservations; merchants' money, never Sedra revenue),
 *  B. Sedra subscriptions (platform billing ledger),
 *  C. marketplace commissions (vendor order shares; only commission_recipient = "sedra" is Sedra's).
 * One filter parser, one row set per domain: summaries, chart series, breakdowns and transaction lists are all
 * computed from the same filtered rows, so they always agree. Money is exact (MathBN), formatted per currency
 * (BHD 3 decimals) and never summed across currencies. Sandbox and test data are excluded unless environment=sandbox.
 * See docs/finance.md for every metric's definition.
 */
type C = any
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const SC_LINK = "foulad_tenant_foulad_tenant_sales_channel_sales_channel"
export type Interval = "day" | "week" | "month" | "quarter" | "year"
const INTERVALS: Interval[] = ["day", "week", "month", "quarter", "year"]

export type Filters = {
  from: Date; to: Date; timezone: string; interval: Interval; environment: "production" | "sandbox"
  tenantId?: string; currency?: string; channel?: string; payment_provider?: string; payment_status?: string
  category?: "product" | "reservation"; vendor?: string; marketplaceId?: string; settlement_status?: string
  plan?: string; status?: string; invoice_status?: string
  sort?: string; limit: number; offset: number
}

export const FILTER_METADATA = {
  date_semantics: "from is inclusive and to is exclusive (instants, ISO 8601). Orders and reservations are dated by when they were placed (created_at). Buckets are calendar periods in the requested timezone (default UTC); weeks start on Monday.",
  intervals: INTERVALS,
  environments: ["production", "sandbox"],
  channels: ["website", "marketplace", "vending"],
  categories: ["product", "reservation"],
  payment_statuses: ["not_paid", "partially_paid", "paid", "partially_refunded", "refunded"],
  settlement_statuses: ["pending", "payable", "settled", "reversed"],
  invoice_statuses: ["draft", "open", "paid", "void"],
  subscription_statuses: ["trialing", "active", "past_due", "suspended", "cancelled", "complimentary"],
  max_period_days: 1830,
}

const validTz = (tz: string) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true } catch { return false } }

export async function parseFilters(c: C, q: Record<string, any>, fixedTenantId?: string, defaultDays = 30): Promise<Filters> {
  const to = q.to ? new Date(String(q.to)) : new Date()
  const from = q.from ? new Date(String(q.from)) : new Date(to.getTime() - defaultDays * 864e5)
  if (isNaN(+from) || isNaN(+to) || from >= to) throw new FouladError("invalid_input", "from/to must be ISO dates with from < to", { reason: "invalid_period" })
  if (+to - +from > FILTER_METADATA.max_period_days * 864e5) throw new FouladError("invalid_input", "Period can be at most 5 years", { reason: "period_too_long" })
  const timezone = String(q.timezone ?? q.tz ?? "UTC")
  if (!validTz(timezone)) throw new FouladError("invalid_input", "Unknown timezone (use an IANA name such as Asia/Bahrain)", { reason: "invalid_timezone" })
  const interval = String(q.interval ?? "day") as Interval
  if (!INTERVALS.includes(interval)) throw new FouladError("invalid_input", `interval must be one of ${INTERVALS.join(", ")}`, { reason: "invalid_interval" })
  const environment = q.environment === "sandbox" ? "sandbox" : "production"
  let tenantId = fixedTenantId
  if (!tenantId && q.tenant) {
    const t = await resolveTenant(c, String(q.tenant))
    if (!t) throw new FouladError("not_found", "Business not found")
    tenantId = t.id
  }
  let marketplaceId: string | undefined
  if (q.marketplace) {
    const m = await resolveTenant(c, String(q.marketplace))
    if (!m) throw new FouladError("not_found", "Marketplace not found")
    marketplaceId = m.id
  }
  const s = (v: any) => (v === undefined || v === null || v === "" ? undefined : String(v).slice(0, 60))
  const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 200)
  const offset = q.cursor ? Number(Buffer.from(String(q.cursor), "base64url").toString()) : 0
  if (!Number.isInteger(offset) || offset < 0) throw new FouladError("invalid_input", "Invalid cursor")
  return {
    from, to, timezone, interval, environment, tenantId, marketplaceId,
    currency: s(q.currency)?.toLowerCase(), channel: s(q.channel), payment_provider: s(q.payment_provider ?? q.gateway), payment_status: s(q.payment_status),
    category: q.category === "product" || q.category === "reservation" ? q.category : undefined,
    vendor: s(q.vendor), settlement_status: s(q.settlement_status), plan: s(q.plan), status: s(q.status), invoice_status: s(q.invoice_status),
    sort: s(q.sort), limit, offset,
  }
}

export const periodView = (f: Filters) => ({ from: f.from.toISOString(), to: f.to.toISOString(), interval: f.interval, timezone: f.timezone, boundaries: "from inclusive, to exclusive" })
export const filtersView = (f: Filters) => Object.fromEntries(Object.entries({ environment: f.environment, tenant_id: f.tenantId, currency: f.currency, channel: f.channel, payment_provider: f.payment_provider, payment_status: f.payment_status, category: f.category, vendor: f.vendor, marketplace_id: f.marketplaceId, settlement_status: f.settlement_status, plan: f.plan, status: f.status, invoice_status: f.invoice_status }).filter(([, v]) => v !== undefined))

/** Calendar bucket label of an instant in a timezone: 2026-11-28 | 2026-11-23 (week, Monday) | 2026-11 | 2026-Q4 | 2026. */
export function bucketOf(d: Date, interval: Interval, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" }).formatToParts(d).map((x) => [x.type, x.value]))
  const y = Number(p.year), m = Number(p.month), day = Number(p.day)
  if (interval === "year") return `${y}`
  if (interval === "quarter") return `${y}-Q${Math.floor((m - 1) / 3) + 1}`
  if (interval === "month") return `${y}-${p.month}`
  if (interval === "week") {
    const wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(String(p.weekday))
    const local = new Date(Date.UTC(y, m - 1, day - wd))
    return local.toISOString().slice(0, 10)
  }
  return `${y}-${p.month}-${p.day}`
}

const add = (a: any, b: any) => MathBN.add(a ?? 0, b ?? 0)
const sub = (a: any, b: any) => MathBN.sub(a ?? 0, b ?? 0)
const gt = (a: any, b: any) => MathBN.gt(a ?? 0, b ?? 0)
const rawOf = (o: any, k: string) => o?.[`raw_${k}`]?.value ?? o?.[k] ?? 0
const isSandboxProvider = (p: string) => /sandbox/i.test(p)
const methodOf = (p?: string) => (!p ? "none" : p === "pp_system_default" ? "manual" : p === "pp_offline_sedra" ? "offline" : isSandboxProvider(p) ? "sandbox" : p.replace(/^pp_/, ""))

/* ================================================================== A. merchant sales */

export type SaleRow = {
  kind: "order" | "reservation"; id: string; reference: string; created_at: Date; tenant_id: string; handle: string; business: string
  channel: string; currency_code: string; environment: "production" | "sandbox"; payment_method: string; payment_status: string; canceled: boolean
  gross: any; discounts: any; refunds: any; shipping: any; tax: any; total: any; paid: any
}

async function deviceChannels(c: C) {
  const d = await c.resolve(DEVICE_MODULE).listDevices({}, { take: 5000, select: ["sales_channel_id"] })
  return new Set(d.map((x: any) => x.sales_channel_id).filter(Boolean))
}

export async function salesRows(c: C, f: Filters): Promise<SaleRow[]> {
  const binds: any[] = [f.from.toISOString(), f.to.toISOString()]
  const tf = f.tenantId ? (binds.push(f.tenantId), "and l.foulad_tenant_id = ?") : ""
  const cf = f.currency ? (binds.push(f.currency), "and o.currency_code = ?") : ""
  const rows: SaleRow[] = []
  if (f.category !== "reservation") {
    const { rows: orders } = await pg(c).raw(
      `select o.id, o.display_id, o.created_at, o.currency_code, o.status, o.sales_channel_id, l.foulad_tenant_id as tenant_id, t.handle, t.name, t.mode, t.settings,
              coalesce((select array_agg(distinct p.provider_id) from order_payment_collection opc join payment p on p.payment_collection_id = opc.payment_collection_id and p.deleted_at is null
                         where opc.order_id = o.id and opc.deleted_at is null), '{}') as providers,
              coalesce((select array_agg(distinct ps.provider_id) from order_payment_collection opc join payment_session ps on ps.payment_collection_id = opc.payment_collection_id and ps.deleted_at is null
                         where opc.order_id = o.id and opc.deleted_at is null), '{}') as session_providers,
              (select coalesce(p.data->>'method', ps.data->>'method') from order_payment_collection opc
                 left join payment p on p.payment_collection_id = opc.payment_collection_id and p.deleted_at is null and p.provider_id = 'pp_offline_sedra'
                 left join payment_session ps on ps.payment_collection_id = opc.payment_collection_id and ps.deleted_at is null and ps.provider_id = 'pp_offline_sedra'
                where opc.order_id = o.id and opc.deleted_at is null and coalesce(p.id, ps.id) is not null order by opc.created_at limit 1) as offline_method
         from "order" o join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null join foulad_tenant t on t.id = l.foulad_tenant_id
        where o.deleted_at is null and o.is_draft_order = false and o.created_at >= ? and o.created_at < ? ${tf} ${cf}
        order by o.created_at`, binds)
    if (orders.length > 20000) throw new FouladError("invalid_input", "Too many orders in this period; narrow the filters", { reason: "too_many_rows", rows: orders.length })
    const devices = await deviceChannels(c)
    const totals = new Map<string, any>()
    const query = c.resolve(ContainerRegistrationKeys.QUERY)
    for (let i = 0; i < orders.length; i += 200) {
      const { data } = await query.graph({ entity: "order", fields: ["id", "raw_total", "raw_item_subtotal", "raw_discount_total", "raw_shipping_total", "raw_tax_total", "raw_paid_total", "raw_refunded_total", "total", "item_subtotal", "discount_total", "shipping_total", "tax_total", "paid_total", "refunded_total", "summary.*", "items.*", "items.tax_lines.*", "items.adjustments.*", "items.detail.*"] as any, filters: { id: orders.slice(i, i + 200).map((o: any) => o.id) } })
      for (const o of data as any[]) totals.set(o.id, o)
    }
    // Reversals of manually recorded payments are corrections, not refunds: excluded from paid and refunds.
    const reversals = await reversalsByOrder(c, orders.map((o: any) => o.id))
    for (const o of orders) {
      const t = totals.get(o.id) ?? {}
      const provider = (o.providers[0] ?? o.session_providers[0]) as string | undefined
      const sandbox = [...o.providers, ...o.session_providers].some(isSandboxProvider) || isTestBusiness({ handle: o.handle, settings: o.settings })
      const rev = reversals.get(o.id) ?? 0
      // Order money comes from Medusa's order summary (captures and refunds). Refunds lower Medusa's current
      // total (credit lines), so sales use the original order total and refunds are reported separately.
      const sm = t.summary ?? {}
      const total = sm.original_order_total !== undefined ? rawOf(sm, "original_order_total") : rawOf(t, "total")
      const paid0 = sm.paid_total !== undefined ? rawOf(sm, "paid_total") : rawOf(t, "paid_total")
      const ref0 = sm.refunded_total !== undefined ? rawOf(sm, "refunded_total") : rawOf(t, "refunded_total")
      const paid = rev ? MathBN.sub(paid0, rev) : paid0, refunded = rev ? MathBN.sub(ref0, rev) : ref0
      const sold = returnsSold(t, refunded)
      rows.push({
        kind: "order", id: o.id, reference: `#${o.display_id}`, created_at: new Date(o.created_at), tenant_id: o.tenant_id, handle: o.handle, business: o.name,
        channel: devices.has(o.sales_channel_id) ? "vending" : o.mode === "marketplace" ? "marketplace" : "website",
        currency_code: o.currency_code, environment: sandbox ? "sandbox" : "production", payment_method: o.offline_method ?? methodOf(provider),
        payment_status: gt(refunded, 0) ? (MathBN.gte(refunded, paid) ? "refunded" : "partially_refunded") : !gt(paid, 0) ? "not_paid" : MathBN.gte(paid, total) ? "paid" : "partially_paid",
        canceled: o.status === "canceled",
        gross: sold.gross, discounts: sold.discounts, refunds: refunded, shipping: rawOf(t, "shipping_total"), tax: sold.tax, total, paid,
      })
    }
  }
  if (f.category !== "product") {
    const b2: any[] = [f.from.toISOString(), f.to.toISOString()]
    const tf2 = f.tenantId ? (b2.push(f.tenantId), "and b.tenant_id = ?") : ""
    const cf2 = f.currency ? (b2.push(f.currency), "and b.currency_code = ?") : ""
    const { rows: bookings } = await pg(c).raw(
      `select b.id, b.reference, b.created_at, b.currency_code, b.status, b.channel, b.payment_status, b.payment_mode, b.price::text as price, b.paid_amount::text as paid, b.tenant_id, t.handle, t.name, t.settings,
              coalesce((select array_agg(distinct p.provider_id) from payment p where p.payment_collection_id = b.payment_collection_id and p.deleted_at is null), '{}') as providers
         from foulad_booking b join foulad_tenant t on t.id = b.tenant_id
        where b.deleted_at is null and b.status not in ('hold','expired','rescheduled') and b.created_at >= ? and b.created_at < ? ${tf2} ${cf2}
        order by b.created_at`, b2)
    for (const b of bookings) {
      const sandbox = b.providers.some(isSandboxProvider) || isTestBusiness({ handle: b.handle, settings: b.settings })
      const refunded = b.payment_status === "refunded"
      rows.push({
        kind: "reservation", id: b.id, reference: b.reference, created_at: new Date(b.created_at), tenant_id: b.tenant_id, handle: b.handle, business: b.name,
        channel: b.channel === "marketplace" ? "marketplace" : "website", currency_code: b.currency_code, environment: sandbox ? "sandbox" : "production",
        payment_method: b.payment_mode === "pay_at_location" ? "pay_at_location" : methodOf(b.providers[0]),
        payment_status: refunded ? "refunded" : b.payment_status === "partially_refunded" ? "partially_refunded" : ["paid"].includes(b.payment_status) ? "paid" : b.payment_status === "deposit_paid" ? "partially_paid" : "not_paid",
        canceled: b.status === "cancelled",
        // Reservations: gross = service price; refunds are recorded on the payment, not itemised here (0).
        gross: b.price, discounts: 0, refunds: 0, shipping: 0, tax: 0, total: b.price, paid: b.paid,
      })
    }
  }
  return rows.filter((r) =>
    r.environment === f.environment && (!f.channel || r.channel === f.channel) && (!f.payment_status || r.payment_status === f.payment_status) &&
    (!f.payment_provider || r.payment_method === f.payment_provider || r.payment_method === f.payment_provider.replace(/^pp_/, "")))
}

type Agg = { currency_code: string; orders: number; reservations: number; canceled: number; gross: any; discounts: any; refunds: any; net: any; shipping: any; tax: any; total: any; paid: any; outstanding: any }
function aggregate(rows: SaleRow[]) {
  const by = new Map<string, Agg>()
  for (const r of rows) {
    const a = by.get(r.currency_code) ?? { currency_code: r.currency_code, orders: 0, reservations: 0, canceled: 0, gross: 0, discounts: 0, refunds: 0, net: 0, shipping: 0, tax: 0, total: 0, paid: 0, outstanding: 0 }
    if (r.canceled) { a.canceled++; by.set(r.currency_code, a); continue }
    r.kind === "order" ? a.orders++ : a.reservations++
    a.gross = add(a.gross, r.gross); a.discounts = add(a.discounts, r.discounts); a.refunds = add(a.refunds, r.refunds)
    a.shipping = add(a.shipping, r.shipping); a.tax = add(a.tax, r.tax); a.total = add(a.total, r.total); a.paid = add(a.paid, r.paid)
    const due = sub(r.total, r.paid)
    if (gt(due, 0)) a.outstanding = add(a.outstanding, due)
    by.set(r.currency_code, a)
  }
  return [...by.values()].map((a) => {
    const m = (v: any) => fmtMoney(v, a.currency_code)
    return {
      currency_code: a.currency_code, orders_count: a.orders, reservations_count: a.reservations, canceled_count: a.canceled,
      gross_sales: m(a.gross), discounts: m(a.discounts), refunds: m(a.refunds), net_sales: m(sub(sub(a.gross, a.discounts), a.refunds)),
      shipping: m(a.shipping), taxes: m(a.tax), total_sales: m(a.total), paid: m(a.paid), outstanding: m(a.outstanding), processing_fees: null,
    }
  })
}
const groupAgg = (rows: SaleRow[], key: (r: SaleRow) => string, extra?: (r: SaleRow) => Record<string, any>) => {
  const g = new Map<string, SaleRow[]>()
  for (const r of rows) g.set(key(r), [...(g.get(key(r)) ?? []), r])
  return [...g.entries()].map(([k, rs]) => ({ key: k, ...(extra ? extra(rs[0]) : {}), by_currency: aggregate(rs) }))
}

export const SALES_DEFINITIONS = {
  gross_sales: "Item prices x quantities before discounts, shipping and tax (orders); service price (reservations). Returned goods count only up to the amount refunded.",
  discounts: "Promotion and discount amounts applied to orders.",
  refunds: "Amounts refunded on order payments in the period's orders (may include tax and shipping).",
  net_sales: "gross_sales - discounts - refunds.",
  shipping: "Shipping charged.", taxes: "Tax charged.",
  total_sales: "Order value charged to customers: items - discounts + shipping + tax (orders); price (reservations).",
  paid: "Payments captured for these orders and reservations (collected money, not order value).",
  outstanding: "total_sales - paid where positive (not yet collected).",
  processing_fees: "Not reported by the payment providers yet (null).",
  orders_count: "Placed orders that are not canceled or draft.", canceled_count: "Canceled orders and reservations (excluded from every amount).",
  marketplace_orders: "Each marketplace order is counted once, under the marketplace business. Vendor shares are allocations inside those orders and are never added to sales.",
  sedra_revenue: "None of these amounts is Sedra revenue.",
}

export async function salesReport(c: C, f: Filters, opts: { breakdowns?: boolean } = {}) {
  const rows = await salesRows(c, f)
  const live = rows.filter((r) => !r.canceled)
  const series = groupAgg(rows, (r) => bucketOf(r.created_at, f.interval, f.timezone)).map(({ key, by_currency }) => ({ bucket: key, by_currency })).sort((a, b) => a.bucket.localeCompare(b.bucket))
  const out: any = {
    domain: "merchant_sales", is_sedra_revenue: false, period: periodView(f), filters: filtersView(f),
    summary: { by_currency: aggregate(rows) }, series,
    definitions: SALES_DEFINITIONS,
  }
  if (opts.breakdowns !== false) {
    out.breakdowns = {
      by_category: groupAgg(rows, (r) => (r.kind === "order" ? "product" : "reservation")),
      by_channel: groupAgg(rows, (r) => r.channel),
      by_payment_method: groupAgg(rows, (r) => r.payment_method),
      by_payment_status: groupAgg(live, (r) => r.payment_status),
      by_business: groupAgg(rows, (r) => r.tenant_id, (r) => ({ tenant_id: r.tenant_id, handle: r.handle, name: r.business })),
      by_vendor: await vendorSales(c, f),
    }
  }
  return out
}

/** Payment statuses that mean "money still expected". A canceled order or reservation is never waiting for payment. */
const UNPAID_STATUSES = new Set(["not_paid", "partially_paid"])

/**
 * Rows a transaction list shows. With an unpaid filter (not_paid or partially_paid) canceled rows are left out,
 * unless includeCanceled is true. Without an unpaid filter canceled rows stay (marked canceled), unless
 * includeCanceled is explicitly false.
 */
export function transactionRows(rows: SaleRow[], paymentStatus: string | undefined, includeCanceled?: boolean): SaleRow[] {
  const include = includeCanceled ?? !(paymentStatus && UNPAID_STATUSES.has(paymentStatus))
  return include ? rows : rows.filter((r) => !r.canceled)
}

/** The include_canceled query parameter: "true" or "false"; anything else means "use the default". */
export function includeCanceledParam(v: unknown): boolean | undefined {
  return v === "true" || v === true ? true : v === "false" || v === false ? false : undefined
}

/** Transactions behind the same report (same filters), newest first by default. sort: created_at | -created_at | total | -total. */
export async function salesTransactions(c: C, f: Filters, opts: { includeCanceled?: boolean } = {}) {
  const rows = transactionRows(await salesRows(c, f), f.payment_status, opts.includeCanceled)
  const dir = f.sort?.startsWith("-") ? -1 : 1
  const key = (f.sort ?? "-created_at").replace(/^-/, "")
  if (!["created_at", "total"].includes(key)) throw new FouladError("invalid_input", "sort must be created_at or total (prefix - for descending)")
  // Deliberate change since the frozen implementation: totals of different currencies are not comparable, so a total sort orders by currency code first.
  rows.sort((a, b) => (key === "total" ? String(a.currency_code).toLowerCase().localeCompare(String(b.currency_code).toLowerCase()) : 0) || (key === "total" ? (MathBN.gt(a.total, b.total) ? 1 : MathBN.lt(a.total, b.total) ? -1 : 0) : +a.created_at - +b.created_at) * (f.sort ? dir : -1))
  const page = rows.slice(f.offset, f.offset + f.limit)
  const m = (v: any, cur: string) => fmtMoney(v, cur)
  return {
    period: periodView(f), filters: filtersView(f), count: rows.length,
    next_cursor: f.offset + page.length < rows.length ? Buffer.from(String(f.offset + page.length)).toString("base64url") : null,
    transactions: page.map((r) => ({
      kind: r.kind, id: r.id, reference: r.reference, created_at: r.created_at.toISOString(), bucket: bucketOf(r.created_at, f.interval, f.timezone),
      tenant_id: r.tenant_id, business: r.business, channel: r.channel, environment: r.environment, payment_method: r.payment_method, payment_status: r.payment_status, canceled: r.canceled,
      currency_code: r.currency_code, gross_sales: m(r.gross, r.currency_code), discounts: m(r.discounts, r.currency_code), refunds: m(r.refunds, r.currency_code),
      shipping: m(r.shipping, r.currency_code), taxes: m(r.tax, r.currency_code), total_sales: m(r.total, r.currency_code), paid: m(r.paid, r.currency_code),
    })),
  }
}

/* ================================================================== C. marketplace commissions */

export async function shareRows(c: C, f: Filters) {
  const b: any[] = [f.from.toISOString(), f.to.toISOString()]
  const extra = [
    f.marketplaceId ? (b.push(f.marketplaceId), "and v.tenant_id = ?") : "",
    f.tenantId ? (b.push(f.tenantId, f.tenantId), "and (v.tenant_id = ? or p.merchant_tenant_id = ?)") : "",
    f.vendor ? (b.push(f.vendor, f.vendor), "and (v.vendor_id = ? or ven.handle = ?)") : "",
    f.currency ? (b.push(f.currency), "and v.currency_code = ?") : "",
  ].join(" ")
  const { rows } = await pg(c).raw(
    `select v.id, v.order_id, v.vendor_id, ven.handle as vendor_handle, ven.name as vendor_name, v.tenant_id as marketplace_tenant_id, t.handle as marketplace_handle, t.name as marketplace_name, t.settings as marketplace_settings, t.mode as marketplace_mode,
            p.merchant_tenant_id, mt.handle as merchant_handle, mt.settings as merchant_settings, v.currency_code, v.status, v.created_at, (v.raw_subtotal->>'value') as subtotal, (v.raw_commission->>'value') as commission, (v.raw_payout->>'value') as payout,
            v.commission_rate, v.commission_recipient, v.settlement_status, v.settled_at, v.settlement_reference,
            coalesce((select array_agg(distinct pay.provider_id) from order_payment_collection opc join payment pay on pay.payment_collection_id = opc.payment_collection_id and pay.deleted_at is null where opc.order_id = v.order_id and opc.deleted_at is null), '{}') as providers
       from foulad_vendor_order v join foulad_vendor ven on ven.id = v.vendor_id join foulad_tenant t on t.id = v.tenant_id
       left join foulad_marketplace_participation p on p.vendor_id = v.vendor_id and p.deleted_at is null
       left join foulad_tenant mt on mt.id = p.merchant_tenant_id
      where v.deleted_at is null and v.created_at >= ? and v.created_at < ? ${extra}
      order by v.created_at`, b)
  return rows.map((r: any) => {
    const sedra = r.commission_recipient ? r.commission_recipient === "sedra" : isSedraMarketplace({ handle: r.marketplace_handle, mode: r.marketplace_mode, settings: r.marketplace_settings })
    const settlement = r.settlement_status ?? (r.status === "canceled" ? "reversed" : r.status === "fulfilled" ? "payable" : "pending")
    const env = r.providers.some(isSandboxProvider) || isTestBusiness({ handle: r.marketplace_handle, settings: r.marketplace_settings }) || isTestBusiness({ handle: r.merchant_handle, settings: r.merchant_settings }) ? "sandbox" : "production"
    return { ...r, recipient: sedra ? "sedra" : "operator", settlement, environment: env, created_at: new Date(r.created_at) }
  }).filter((r: any) => r.environment === f.environment && (!f.settlement_status || r.settlement === f.settlement_status))
}

function shareAgg(rows: any[]) {
  const by = new Map<string, any>()
  for (const r of rows) {
    const a = by.get(r.currency_code) ?? { currency_code: r.currency_code, shares: 0, reversed_shares: 0, base: 0, sedra: 0, operator: 0, reversed: 0, vendor_gross: 0, vendor_net: 0, pending: 0, payable: 0, settled: 0, rates: new Set<number>() }
    if (r.settlement === "reversed") { a.reversed_shares++; a.reversed = add(a.reversed, r.commission) }
    else {
      a.shares++; a.base = add(a.base, r.subtotal); a.vendor_gross = add(a.vendor_gross, r.subtotal); a.vendor_net = add(a.vendor_net, r.payout)
      r.recipient === "sedra" ? (a.sedra = add(a.sedra, r.commission)) : (a.operator = add(a.operator, r.commission))
      a[r.settlement] = add(a[r.settlement], r.payout)
    }
    if (r.commission_rate !== null && r.commission_rate !== undefined) a.rates.add(Number(r.commission_rate))
    by.set(r.currency_code, a)
  }
  return [...by.values()].map((a) => {
    const m = (v: any) => fmtMoney(v, a.currency_code)
    return {
      currency_code: a.currency_code, shares_count: a.shares, reversed_shares_count: a.reversed_shares,
      commission_base: m(a.base), commission_rates: [...a.rates].sort((x, y) => x - y),
      commission_earned: { sedra: m(a.sedra), operators: m(a.operator) }, commission_reversed: m(a.reversed),
      vendor_gross_earnings: m(a.vendor_gross), vendor_net_earnings: m(a.vendor_net),
      vendor_payable: { pending: m(a.pending), payable: m(a.payable), settled: m(a.settled) },
      processing_fees: null,
    }
  })
}

export const COMMISSION_DEFINITIONS = {
  marketplace_gross_transaction_volume: "Total value of marketplace orders (counted once, under the marketplace).",
  commission_base: "Vendor line subtotal (unit price x quantity) before order discounts, shipping and tax; stored on each share at order time.",
  commission_rates: "Rates (percent) recorded on the shares; later rate changes never change these records.",
  commission_earned: "sedra = commission on Sedra Marketplace shares (Sedra revenue); operators = commission earned by merchant-run marketplaces (their revenue, never Sedra's).",
  commission_reversed: "Commission on canceled shares (not earned).",
  vendor_gross_earnings: "Commission base of the vendor's shares.", vendor_net_earnings: "Vendor gross earnings - commission.",
  vendor_payable: "Vendor net earnings by settlement status: pending (order open), payable (fulfilled, not paid out), settled (payout confirmed with a reference).",
  processing_fees: "Not reported by the payment providers yet (null).",
}

export async function commissionsReport(c: C, f: Filters) {
  const rows = await shareRows(c, f)
  const sales = await salesRows(c, { ...f, category: "product", channel: "marketplace", tenantId: f.marketplaceId ?? f.tenantId })
  const gtv = aggregate(sales.filter((s) => !f.marketplaceId || s.tenant_id === f.marketplaceId)).map((a) => ({ currency_code: a.currency_code, orders_count: a.orders_count, total_sales: a.total_sales }))
  const g = (k: (r: any) => string, meta: (r: any) => any) => {
    const m = new Map<string, any[]>()
    for (const r of rows) m.set(k(r), [...(m.get(k(r)) ?? []), r])
    return [...m.values()].map((rs) => ({ ...meta(rs[0]), by_currency: shareAgg(rs) }))
  }
  return {
    domain: "marketplace_commissions", period: periodView(f), filters: filtersView(f),
    marketplace_gross_transaction_volume: gtv,
    summary: { by_currency: shareAgg(rows) },
    series: g((r) => bucketOf(r.created_at, f.interval, f.timezone), (r) => ({ bucket: bucketOf(r.created_at, f.interval, f.timezone) })).sort((a, b) => a.bucket.localeCompare(b.bucket)),
    by_marketplace: g((r) => r.marketplace_tenant_id, (r) => ({ tenant_id: r.marketplace_tenant_id, handle: r.marketplace_handle, name: r.marketplace_name, commission_recipient: r.recipient })),
    by_vendor: g((r) => r.vendor_id, (r) => ({ vendor_id: r.vendor_id, handle: r.vendor_handle, name: r.vendor_name, merchant_tenant_id: r.merchant_tenant_id ?? null })),
    payouts: { enabled: process.env.SEDRA_PAYOUTS_ENABLED === "1", confirmed: rows.filter((r) => r.settlement === "settled").length, note: "Payouts are not enabled yet; payable amounts accrue and nothing is paid out. Only shares marked settled with a payout reference count as paid out. Nothing here moves money." },
    definitions: COMMISSION_DEFINITIONS,
  }
}

async function vendorSales(c: C, f: Filters) {
  if (f.category === "reservation") return []
  const rows = await shareRows(c, { ...f, marketplaceId: undefined })
  const m = new Map<string, any[]>()
  for (const r of rows) m.set(r.vendor_id, [...(m.get(r.vendor_id) ?? []), r])
  return [...m.values()].map((rs) => ({
    vendor_id: rs[0].vendor_id, handle: rs[0].vendor_handle, name: rs[0].vendor_name, marketplace_tenant_id: rs[0].marketplace_tenant_id,
    note: "Allocation inside marketplace orders (already included once in the marketplace's sales; not additive).",
    by_currency: shareAgg(rs).map((a) => ({ currency_code: a.currency_code, shares_count: a.shares_count, vendor_gross_sales: a.vendor_gross_earnings, commission: fmtMoney(MathBN.add(a.commission_earned.sedra, a.commission_earned.operators), a.currency_code), vendor_net: a.vendor_net_earnings })),
  }))
}

/* ================================================================== B. Sedra subscriptions */

export const SUBSCRIPTION_DEFINITIONS = {
  mrr: "Monthly recurring revenue: sum over accounts that are active or past_due with a priced plan of the monthly price (yearly price / 12). Trials, complimentary, suspended and cancelled accounts are excluded. An annual payment is never counted as one month's revenue.",
  arr: "mrr x 12.",
  invoiced: "Invoices issued (issued_at) in the period.", collected: "Cash recorded in the platform ledger (invoice_paid - refunds) in the period.",
  recognized: "Paid invoice amounts recognized pro rata over their service period, for the part that falls in the period.",
  outstanding: "Open invoices (issued, not paid) now.", churn_rate: "cancelled_in_period / active_at_period_start (null when no account was active at the start or cancellation dates are unknown).",
  environment: "production = live billing (none yet: live billing is not activated). sandbox = test invoices; never Sedra revenue.",
}

export async function subscriptionsReport(c: C, f: Filters) {
  const mode = f.environment === "sandbox" ? "sandbox" : "live"
  const svc = c.resolve(BILLING_MODULE)
  const tenants = await c.resolve(TENANT_MODULE).listTenants({}, { take: 5000, select: ["id", "handle", "name", "settings"] })
  const plans = await c.resolve(BUSINESS_MODULE).listPlans({}, { take: 500 })
  const planOf = (code: string) => plans.filter((p: any) => p.code === code && p.status === "active").sort((a: any, b: any) => b.version - a.version)[0] ?? null
  const accountsAll = await svc.listBillingAccounts({ mode }, { take: 5000 })
  const testIds = new Set(tenants.filter(isTestBusiness).map((t: any) => t.id))
  // A test business's billing is never production revenue, even in live mode.
  const accounts = accountsAll.filter((a: any) => (mode === "sandbox" || !testIds.has(a.tenant_id)) && (!f.tenantId || a.tenant_id === f.tenantId) && (!f.status || a.status === f.status) && (!f.currency || a.currency_code === f.currency))
    .map((a: any) => ({ ...a, plan_code: tenants.find((t: any) => t.id === a.tenant_id)?.settings?.plan_code ?? a.plan_code }))
    .filter((a: any) => !f.plan || a.plan_code === f.plan)
  const countBy = (k: string) => accounts.reduce((m: any, a: any) => ((m[a[k]] = (m[a[k]] ?? 0) + 1), m), {})
  const mrr = new Map<string, any>()
  for (const a of accounts.filter((x: any) => ["active", "past_due"].includes(x.status))) {
    const p = planOf(a.plan_code)
    const monthly = a.cycle === "yearly" ? (priceOf(p, "yearly", a.currency_code) ? MathBN.div(priceOf(p, "yearly", a.currency_code)!, 12) : null) : priceOf(p, "monthly", a.currency_code)
    if (monthly) mrr.set(a.currency_code, add(mrr.get(a.currency_code), monthly))
  }
  const invoices = (await svc.listBillingInvoices({ mode }, { take: 10000 })).filter((i: any) => (!f.tenantId || i.tenant_id === f.tenantId) && (!f.currency || i.currency_code === f.currency) && accounts.some((a: any) => a.tenant_id === i.tenant_id))
  const inPeriod = (d: any) => d && new Date(d) >= f.from && new Date(d) < f.to
  const invFilter = (i: any) => !f.invoice_status || i.status === f.invoice_status
  const money = (rows: any[], pick: (i: any) => any = (i) => i.total) => {
    const m = new Map<string, any>()
    for (const i of rows) m.set(i.currency_code, add(m.get(i.currency_code), pick(i)))
    return [...m.entries()].map(([cur, v]) => ({ currency_code: cur, count: rows.filter((r) => r.currency_code === cur).length, amount: fmtMoney(v, cur) }))
  }
  const recognized = new Map<string, any>()
  for (const i of invoices.filter((x: any) => x.status === "paid")) {
    const line = (i.lines ?? [])[0]
    if (!line?.service_start || !line?.service_end) continue
    const s = new Date(line.service_start), e = new Date(line.service_end)
    const os = Math.max(+s, +f.from), oe = Math.min(+e, +f.to)
    if (oe <= os) continue
    recognized.set(i.currency_code, add(recognized.get(i.currency_code), MathBN.div(MathBN.mult(i.total, oe - os), +e - +s)))
  }
  const { rows: ledger } = await pg(c).raw(
    `select currency_code, kind, sum(amount::numeric)::text as amount from foulad_billing_ledger where deleted_at is null and mode = ? and occurred_at >= ? and occurred_at < ? ${f.tenantId ? "and tenant_id = ?" : ""} group by 1, 2`,
    [mode, f.from.toISOString(), f.to.toISOString(), ...(f.tenantId ? [f.tenantId] : [])])
  const collected = new Map<string, any>()
  for (const l of ledger) collected.set(l.currency_code, add(collected.get(l.currency_code), l.amount))
  const overpaid = new Map<string, any>(ledger.filter((l: any) => l.kind === "overpayment").map((l: any) => [l.currency_code, l.amount]))
  const activeAtStart = accounts.filter((a: any) => a.activated_at && new Date(a.activated_at) < f.from && (!a.cancelled_at || new Date(a.cancelled_at) >= f.from)).length
  const cancelledIn = accounts.filter((a: any) => inPeriod(a.cancelled_at)).length
  const soon = new Date(Date.now() + 30 * 864e5)
  return {
    domain: "sedra_subscriptions", environment: f.environment, billing_mode: mode, live_billing_active: false, period: periodView(f), filters: filtersView(f),
    accounts: {
      total: accounts.length, by_status: countBy("status"), by_plan: countBy("plan_code"),
      active: accounts.filter((a: any) => a.status === "active").length, trialing: accounts.filter((a: any) => a.status === "trialing").length,
      past_due: accounts.filter((a: any) => a.status === "past_due").length, cancelled: accounts.filter((a: any) => a.status === "cancelled").length,
      new_in_period: accounts.filter((a: any) => inPeriod(a.created_at)).length, cancelled_in_period: cancelledIn,
      trials_ending_in_period: accounts.filter((a: any) => a.status === "trialing" && inPeriod(a.trial_ends_at)).length,
      upcoming_renewals_30d: accounts.filter((a: any) => ["active", "past_due"].includes(a.status) && a.current_period_end && new Date(a.current_period_end) >= new Date() && new Date(a.current_period_end) < soon)
        .map((a: any) => ({ tenant_id: a.tenant_id, plan_code: a.plan_code, cycle: a.cycle, renews_at: a.current_period_end })),
      churn_rate: activeAtStart ? MathBN.div(cancelledIn, activeAtStart).toFixed(4) : null,
    },
    mrr: [...mrr.entries()].map(([cur, v]) => ({ currency_code: cur, amount: fmtMoney(v, cur) })),
    arr: [...mrr.entries()].map(([cur, v]) => ({ currency_code: cur, amount: fmtMoney(MathBN.mult(v, 12), cur) })),
    invoices: {
      issued_in_period: money(invoices.filter((i: any) => inPeriod(i.issued_at) && invFilter(i))),
      paid_in_period: money(invoices.filter((i: any) => i.status === "paid" && inPeriod(i.paid_at) && invFilter(i))),
      outstanding_now: money(invoices.filter((i: any) => i.status === "open" && invFilter(i))),
      voided_in_period: money(invoices.filter((i: any) => i.status === "void" && inPeriod(i.voided_at) && invFilter(i))),
    },
    revenue: {
      invoiced: money(invoices.filter((i: any) => inPeriod(i.issued_at) && i.status !== "void")),
      collected: [...collected.entries()].map(([cur, v]) => ({ currency_code: cur, amount: fmtMoney(v, cur) })),
      recognized: [...recognized.entries()].map(([cur, v]) => ({ currency_code: cur, amount: fmtMoney(v, cur) })),
      refunds_and_credits: ledger.filter((l: any) => ["refund", "credit"].includes(l.kind)).map((l: any) => ({ currency_code: l.currency_code, kind: l.kind, amount: fmtMoney(l.kind === "refund" ? add(l.amount, overpaid.get(l.currency_code)) : l.amount, l.currency_code) })),
    },
    definitions: SUBSCRIPTION_DEFINITIONS,
  }
}

/* ================================================================== D. Sedra platform overview */

export async function platformOverview(c: C, f: Filters) {
  const [subs, comm] = await Promise.all([subscriptionsReport(c, { ...f, tenantId: undefined }), commissionsReport(c, { ...f, tenantId: undefined, marketplaceId: undefined })])
  const cur = new Set<string>([...subs.revenue.recognized.map((r: any) => r.currency_code), ...comm.summary.by_currency.map((r: any) => r.currency_code), ...subs.revenue.collected.map((r: any) => r.currency_code)])
  return {
    domain: "sedra_platform", environment: f.environment, period: periodView(f),
    by_currency: [...cur].map((cc) => {
      const sub_ = subs.revenue.recognized.find((r: any) => r.currency_code === cc)?.amount ?? fmtMoney(0, cc)
      const com = comm.summary.by_currency.find((r: any) => r.currency_code === cc)?.commission_earned.sedra ?? fmtMoney(0, cc)
      const refunds = MathBN.mult(subs.revenue.refunds_and_credits.filter((r: any) => r.currency_code === cc).reduce((s: any, r: any) => add(s, r.amount), 0), -1)
      return {
        currency_code: cc,
        subscription_revenue_recognized: sub_, subscription_cash_collected: subs.revenue.collected.find((r: any) => r.currency_code === cc)?.amount ?? fmtMoney(0, cc),
        sedra_marketplace_commission: com, other_platform_fees: fmtMoney(0, cc),
        gross_platform_revenue: fmtMoney(add(sub_, com), cc), refunds_and_credits: fmtMoney(refunds, cc),
        net_platform_revenue: fmtMoney(sub(add(sub_, com), refunds), cc),
        platform_costs: null, profit: null,
      }
    }),
    excluded: ["merchant sales", "vendor payable amounts", "commission earned by merchant-run marketplaces", "sandbox and test data (unless environment=sandbox)"],
    note: "Costs are not tracked in Sedra, so profit is not computed. Amounts are never combined across currencies.",
  }
}

export async function merchantMarketplaceSales(c: C, f: Filters) {
  const rows = await shareRows(c, { ...f, tenantId: f.tenantId })
  const mine = rows.filter((r: any) => r.merchant_tenant_id === f.tenantId)
  const m = new Map<string, any[]>()
  for (const r of mine) m.set(r.marketplace_tenant_id, [...(m.get(r.marketplace_tenant_id) ?? []), r])
  return [...m.values()].map((rs) => ({ marketplace_tenant_id: rs[0].marketplace_tenant_id, marketplace: rs[0].marketplace_name, is_sedra_marketplace: rs[0].recipient === "sedra", by_currency: shareAgg(rs) }))
}
