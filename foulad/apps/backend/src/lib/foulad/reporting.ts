import { returnedAddBack, returnedValue } from "./currency-reports"
import { setImmediate as yieldToEventLoop, setTimeout as sleep } from "node:timers/promises"
import { BigNumber, ContainerRegistrationKeys, MathBN, decorateCartTotals, isDefined, transformPropertiesToBigNumber, trimZeros } from "@medusajs/framework/utils"
import { isTestBusiness } from "./test-business"
import { DEVICE_MODULE } from "../../modules/device"
import { BILLING_MODULE } from "../../modules/billing"
import { BUSINESS_MODULE } from "../../modules/business"
import { TENANT_MODULE } from "../../modules/tenant"
import { reversalsByOrder } from "./offline-payments"
import { FouladError } from "./errors"
import { fmtMoney } from "./booking/engine"
import { normalizeCurrency as cc_ } from "./currency-totals"
import { priceOf } from "./billing"
import { isSedraMarketplace } from "./architecture"
import { resolveTenant } from "./pipeline"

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
  /**
   * Optional per-request memo. When several reports are built for one request (GET /sedra/app/admin/finance), they
   * share the same database reads instead of repeating them. Never shared across requests: nothing is cached
   * between calls, so every request reads current data. Not part of the filters (filtersView ignores it).
   */
  memo?: Map<string, Promise<any>>
}

/** Runs `load` once per key within one request's memo (or every time without a memo). */
function once<T>(f: Filters, key: string, load: () => Promise<T>): Promise<T> {
  if (!f.memo) return load()
  let p = f.memo.get(key)
  if (!p) { p = load(); f.memo.set(key, p); p.catch(() => f.memo?.delete(key)) }
  return p
}
const filterKey = (f: Filters) => JSON.stringify({ ...f, memo: undefined, from: f.from.toISOString(), to: f.to.toISOString() })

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
const bucketFormats = new Map<string, Intl.DateTimeFormat>()
const bucketFormat = (tz: string) => {
  let fmt = bucketFormats.get(tz)
  if (!fmt) { fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" }); bucketFormats.set(tz, fmt) }
  return fmt
}
export function bucketOf(d: Date, interval: Interval, tz: string) {
  // One formatter per timezone (validated by parseFilters): creating one per row was a large share of report CPU.
  const p = Object.fromEntries(bucketFormat(tz).formatToParts(d).map((x) => [x.type, x.value]))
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

/** Orders per database round (the computation itself is time-sliced, see SLICE_MS). */
const ORDER_CHUNK = 200
/**
 * Longest stretch of report computation between two event-loop yields. Store API requests in the same process get the
 * loop between slices, so a request waits at most about this long per step instead of a whole chunk.
 */
const SLICE_MS = 8
/**
 * Pause after each slice. Reports run at low priority: on 0.5 vCPU the store API alone uses most of the CPU, so a
 * report that only yields (setImmediate) still takes CPU time from every store request. Pausing as long as it worked
 * caps a report at about half of the process's CPU time and leaves the rest to the store API; the report takes
 * longer instead. Set SEDRA_REPORT_PAUSE_MS=0 to only yield.
 */
const reportPauseMs = () => { const v = Number(process.env.SEDRA_REPORT_PAUSE_MS ?? SLICE_MS); return Number.isFinite(v) && v >= 0 ? v : SLICE_MS }

/**
 * Largest number of orders one report may cover (one period, after the tenant and currency filters). Above it the
 * request is refused with 422 report_window_too_large before anything is loaded, so a long period can never exhaust
 * the backend's memory (it shares one process with the store API). Override with SEDRA_REPORT_MAX_ORDERS.
 */
export const REPORT_MAX_ORDERS_DEFAULT = 20000
export const reportMaxOrders = () => {
  const v = Number(process.env.SEDRA_REPORT_MAX_ORDERS)
  return Number.isInteger(v) && v > 0 ? v : REPORT_MAX_ORDERS_DEFAULT
}

/** Returns a function that yields to the event loop once SLICE_MS of work has run since the last yield. */
const ticker = () => {
  let since = performance.now()
  const pause = reportPauseMs()
  return async () => {
    if (performance.now() - since < SLICE_MS) return
    await (pause > 0 ? sleep(pause) : yieldToEventLoop())
    since = performance.now()
  }
}

/** byKey with event-loop yields (the key function may be costly, e.g. calendar buckets). */
async function groupRows<T>(rows: T[], key: (r: T) => string) {
  const tick = ticker()
  const m = new Map<string, T[]>()
  for (const r of rows) { const k = key(r); const list = m.get(k); list ? list.push(r) : m.set(k, [r]); await tick() }
  return m
}
const byKey = <T>(rows: T[], key: (r: T) => string) => {
  const m = new Map<string, T[]>()
  for (const r of rows) { const k = key(r); const list = m.get(k); list ? list.push(r) : m.set(k, [r]) }
  return m
}

/**
 * Order money for a set of orders, read with plain SQL instead of query.graph (which hydrated every item, tax line,
 * adjustment and shipping method through the ORM and the remote joiner, 200 orders at a time).
 * Exactness: the rows are the ones the order module loads for its totals (the order's current version, not
 * soft-deleted), shaped the way the module's formatOrder shapes them, and the totals are computed by the same engine
 * function it uses (decorateCartTotals; the raw values are then read exactly as createRawPropertiesFromBigNumber
 * would write them, see decoratedRaw). Tax-inclusive prices are divided by
 * (1 + rate) with the engine's decimal arithmetic, so the item, discount, shipping and tax totals are identical; doing
 * that division in SQL would round differently. Summary totals (original total, paid, refunded) are the stored
 * order_summary of the order's version, as before. The event loop is released between chunks.
 * The decorated objects are internal and dropped per chunk: only moneyOf's figures are kept, which are item_subtotal,
 * discount_total, shipping_total, tax_total and total, and the summary's original_order_total, paid_total and
 * refunded_total. Nothing else on these objects is valid or read (see the detail note below).
 */
type OrderMoney = { total: any; paid0: any; ref0: any; gross: any; discounts: any; shipping: any; tax: any; back?: { value: any; gross: any; discounts: any; tax: any } }

/**
 * rawOf(createRawPropertiesFromBigNumber(o), k) for one field, without walking and copying the whole order: the
 * engine stores a BigNumber field as raw_<k> = { ...raw, value: trimZeros(raw.value) } and leaves other fields as they
 * are. Same duck-typing as the engine (an object with raw_ and numeric_).
 */
function decoratedRaw(o: any, k: string) {
  const v = o?.[k]
  if (v != null && typeof v === "object" && v.raw_ != null && v.numeric_ != null) return trimZeros(v.raw_.value)
  return rawOf(o, k)
}

/**
 * item_subtotal, discount_total, shipping_total and tax_total of an order, computed with the same decimal operations,
 * in the same order, as the engine's decorateCartTotals / getLineItemTotals / getShippingMethodTotals /
 * calculateAdjustmentTotal / calculateTaxTotal (@medusajs/utils totals), but without the totals the reports never read
 * (original, refundable, per-unit, credit-line and lifecycle totals) and without wrapping every intermediate value.
 * The engine runs on bignumber.js values at full precision and only rounds when it stores a field
 * (new BigNumber(x): 20 significant digits), so the result is the same: each figure is returned as a BigNumber of the
 * full-precision sum, as decorateCartTotals would set it. The equality suite (integration-tests/http/
 * finance-report-equality.spec.ts) checks this against the engine on tax-inclusive and exclusive lines, discounts,
 * returns, repeating decimals and every currency precision. Input: an order shaped as in orderMoney (raw_* values).
 */
function engineFigures(order: any) {
  const conv = (raw: any) => (raw == null ? undefined : MathBN.convert(raw))
  let itemsSubtotal = MathBN.convert(0), itemsTax = MathBN.convert(0), discountTotal = MathBN.convert(0)
  for (const it of order.items) {
    const isTaxInclusive = !!it.is_tax_inclusive
    const rates = it.tax_lines.map((t: any) => conv(t.raw_rate))
    const sumTaxRate = MathBN.div(MathBN.sum(...rates), 100)
    const unitPrice = conv(it.raw_unit_price), quantity = conv(it.raw_quantity)
    // calculateAdjustmentTotal (only the per-item subtotal is needed here)
    let adjustmentsSubtotal = MathBN.convert(0)
    for (const adj of it.adjustments) {
      const amount = conv(adj.raw_amount)
      if (!isDefined(amount)) continue
      const adjustmentSubtotal = adj.is_tax_inclusive ? MathBN.div(amount!, MathBN.add(1, sumTaxRate)) : amount!
      adjustmentsSubtotal = MathBN.add(adjustmentsSubtotal, adjustmentSubtotal)
    }
    const adjQuantity = quantity ?? MathBN.convert(1)
    const adjustmentSubtotalPerItem = MathBN.eq(adjQuantity, 0) ? MathBN.convert(0) : MathBN.div(adjustmentsSubtotal, adjQuantity)
    // getLineItemTotals: current quantity excludes received and dismissed returns
    const returned = MathBN.sum(conv(it.detail.raw_return_received_quantity) ?? 0, conv(it.detail.raw_return_dismissed_quantity) ?? 0)
    const currentQuantity = MathBN.sub(quantity as any, returned)
    const currentTotalItemPrice = MathBN.mult(unitPrice as any, currentQuantity)
    const currentSubtotal = isTaxInclusive ? MathBN.div(currentTotalItemPrice, MathBN.add(1, sumTaxRate)) : currentTotalItemPrice
    const currentDiscountsSubtotal = MathBN.mult(adjustmentSubtotalPerItem ?? 0, currentQuantity)
    const taxableAmount = MathBN.sub(currentSubtotal, currentDiscountsSubtotal)
    let taxTotal = MathBN.convert(0), originalTaxTotal = MathBN.convert(0)
    for (const r of rates) taxTotal = MathBN.add(taxTotal, MathBN.mult(taxableAmount, MathBN.div(r as any, 100)))
    for (const r of rates) originalTaxTotal = MathBN.add(originalTaxTotal, MathBN.mult(currentSubtotal, MathBN.div(r as any, 100)))
    itemsSubtotal = MathBN.add(itemsSubtotal, currentSubtotal)
    itemsTax = MathBN.add(itemsTax, taxTotal)
    discountTotal = MathBN.add(discountTotal, MathBN.add(currentDiscountsSubtotal, MathBN.sub(originalTaxTotal, taxTotal)))
  }
  let shippingTotal = MathBN.convert(0), shippingTax = MathBN.convert(0)
  for (const sm of order.shipping_methods) {
    const isTaxInclusive = !!sm.is_tax_inclusive
    const amount = MathBN.convert(conv(sm.raw_amount) as any)
    const rates = sm.tax_lines.map((t: any) => conv(t.raw_rate))
    const sumTaxRate = MathBN.div(MathBN.sum(...rates), 100)
    const subtotal = isTaxInclusive ? MathBN.div(amount, MathBN.add(1, sumTaxRate)) : amount
    let discountsSubtotal = MathBN.convert(0), discountsTotal = MathBN.convert(0)
    for (const adj of sm.adjustments) {
      const a = conv(adj.raw_amount)
      if (!isDefined(a)) continue
      const adjustmentTaxTotal = MathBN.mult(a!, sumTaxRate)
      discountsSubtotal = MathBN.add(discountsSubtotal, a!)
      discountsTotal = MathBN.add(discountsTotal, MathBN.add(a!, adjustmentTaxTotal))
    }
    const taxableAmount = MathBN.sub(subtotal, discountsSubtotal)
    let taxTotal = MathBN.convert(0)
    for (const r of rates) taxTotal = MathBN.add(taxTotal, MathBN.mult(taxableAmount, MathBN.div(r as any, 100)))
    shippingTotal = MathBN.add(shippingTotal, MathBN.sum(taxableAmount, taxTotal))
    shippingTax = MathBN.add(shippingTax, taxTotal)
    discountTotal = MathBN.add(discountTotal, discountsTotal)
  }
  return {
    item_subtotal: new BigNumber(itemsSubtotal), discount_total: new BigNumber(discountTotal),
    shipping_total: new BigNumber(shippingTotal), tax_total: new BigNumber(MathBN.add(itemsTax, shippingTax)),
  }
}

/**
 * For an order with returned units: their value, and what they add to gross, discounts and tax (the engine's figures
 * without the returned quantities). Reports count them as sold up to the amount refunded (returnedAddBack).
 */
function returnedFigures(order: any) {
  const value = returnedValue({ items: order.items.map((i: any) => ({
    is_tax_inclusive: i.is_tax_inclusive, quantity: MathBN.convert(i.raw_quantity), unit_price: MathBN.convert(i.raw_unit_price),
    tax_lines: i.tax_lines.map((t: any) => ({ rate: MathBN.convert(t.raw_rate) })),
    adjustments: i.adjustments.map((a: any) => ({ amount: MathBN.convert(a.raw_amount), is_tax_inclusive: a.is_tax_inclusive })),
    detail: { return_received_quantity: i.detail.raw_return_received_quantity?.value ?? i.detail.raw_return_received_quantity ?? 0, return_dismissed_quantity: i.detail.raw_return_dismissed_quantity?.value ?? i.detail.raw_return_dismissed_quantity ?? 0 },
  })) })
  if (!gt(value, 0)) return undefined
  const sold = engineFigures(order)
  const all = engineFigures({ ...order, items: order.items.map((i: any) => ({ ...i, detail: {} })) })
  return { value, gross: sub(all.item_subtotal, sold.item_subtotal), discounts: sub(all.discount_total, sold.discount_total), tax: sub(all.tax_total, sold.tax_total) }
}

/** The figures the reports take from a decorated order (or from {} when the order was not found). */
function moneyOf(t: any): OrderMoney {
  // Order money comes from Medusa's order summary (captures and refunds). Refunds lower Medusa's current
  // total (credit lines), so sales use the original order total and refunds are reported separately.
  const sm = t.summary ?? {}
  return {
    total: sm.original_order_total !== undefined ? decoratedRaw(sm, "original_order_total") : decoratedRaw(t, "total"),
    paid0: sm.paid_total !== undefined ? decoratedRaw(sm, "paid_total") : decoratedRaw(t, "paid_total"),
    ref0: sm.refunded_total !== undefined ? decoratedRaw(sm, "refunded_total") : decoratedRaw(t, "refunded_total"),
    gross: decoratedRaw(t, "item_subtotal"), discounts: decoratedRaw(t, "discount_total"), shipping: decoratedRaw(t, "shipping_total"), tax: decoratedRaw(t, "tax_total"),
  }
}

/**
 * One chunk of orders (at most ORDER_CHUNK). Returns only the money figures per order; the decorated order objects
 * (items, tax lines, BigNumbers) are dropped as soon as the chunk is done, so memory does not grow with the period.
 */
async function sequential(steps: Array<() => Promise<any>>) {
  const out: any[] = []
  for (const step of steps) out.push(await step())
  return out
}

async function orderMoney(c: C, chunk: string[]): Promise<Map<string, OrderMoney>> {
  const out = new Map<string, OrderMoney>()
  {
    const k = pg(c)
    // One query at a time: the pool is small (DB_POOL_MAX 5) and shared with the store API.
    const [orders, summaries, items, shipping, credit] = await sequential([
      () => k.raw(`select id from "order" where id = any(?)`, [chunk]),
      () => k.raw(`select s.order_id, s.totals from order_summary s join "order" o on o.id = s.order_id and s.version = o.version
              where s.order_id = any(?) and s.deleted_at is null order by s.order_id, s.id`, [chunk]),
      () => k.raw(`select oi.order_id, oi.version, oi.item_id, oi.raw_quantity, oi.raw_unit_price as detail_raw_unit_price,
                    oi.raw_return_received_quantity, oi.raw_return_dismissed_quantity, li.raw_unit_price, li.is_tax_inclusive
               from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
               join order_line_item li on li.id = oi.item_id and li.deleted_at is null
              where oi.order_id = any(?) and oi.deleted_at is null`, [chunk]),
      () => k.raw(`select os.order_id, os.version, sm.id, sm.raw_amount, sm.is_tax_inclusive
               from order_shipping os join "order" o on o.id = os.order_id and os.version = o.version
               join order_shipping_method sm on sm.id = os.shipping_method_id and sm.deleted_at is null
              where os.order_id = any(?) and os.deleted_at is null`, [chunk]),
      () => k.raw(`select cl.order_id, cl.raw_amount from order_credit_line cl join "order" o on o.id = cl.order_id and cl.version = o.version
              where cl.order_id = any(?) and cl.deleted_at is null`, [chunk]),
    ])
    const itemIds = items.rows.map((r: any) => r.item_id)
    const smIds = shipping.rows.map((r: any) => r.id)
    const [itemTax, itemAdj, smTax, smAdj] = await sequential([
      () => k.raw(`select item_id, raw_rate from order_line_item_tax_line where item_id = any(?) and deleted_at is null`, [itemIds]),
      () => k.raw(`select item_id, version, raw_amount, is_tax_inclusive from order_line_item_adjustment where item_id = any(?) and deleted_at is null`, [itemIds]),
      () => k.raw(`select shipping_method_id, raw_rate from order_shipping_method_tax_line where shipping_method_id = any(?) and deleted_at is null`, [smIds]),
      () => k.raw(`select shipping_method_id, version, raw_amount from order_shipping_method_adjustment where shipping_method_id = any(?) and deleted_at is null`, [smIds]),
    ])
    const sumBy = byKey(summaries.rows, (r: any) => r.order_id)
    const itemsBy = byKey(items.rows, (r: any) => r.order_id)
    const shipBy = byKey(shipping.rows, (r: any) => r.order_id)
    const creditBy = byKey(credit.rows, (r: any) => r.order_id)
    const itemTaxBy = byKey(itemTax.rows, (r: any) => r.item_id)
    const itemAdjBy = byKey(itemAdj.rows, (r: any) => `${r.item_id}:${r.version}`)
    const smTaxBy = byKey(smTax.rows, (r: any) => r.shipping_method_id)
    const smAdjBy = byKey(smAdj.rows, (r: any) => `${r.shipping_method_id}:${r.version}`)
    const tick = ticker()
    for (const o of orders.rows) {
      await tick()
      // No currency_code on purpose: the previous reports loaded orders without it, so the engine's fallback
      // (decorateCartTotals) ignored credit lines up to its fixed 0.01 threshold. With a currency it would use the
      // currency's smallest unit instead (1 for JPY, 0.001 for BHD, KWD, OMR) and historical totals would change.
      const order: any = {
        id: o.id,
        credit_lines: (creditBy.get(o.id) ?? []).map((cl: any) => ({ raw_amount: cl.raw_amount })),
        // Same shape as the order module's formatOrder: quantity and (when set) unit price come from the order item.
        items: (itemsBy.get(o.id) ?? []).map((r: any) => ({
          id: r.item_id, is_tax_inclusive: r.is_tax_inclusive,
          raw_unit_price: r.detail_raw_unit_price ?? r.raw_unit_price, raw_quantity: r.raw_quantity,
          tax_lines: (itemTaxBy.get(r.item_id) ?? []).map((t: any) => ({ raw_rate: t.raw_rate })),
          adjustments: (itemAdjBy.get(`${r.item_id}:${r.version}`) ?? []).map((a: any) => ({ raw_amount: a.raw_amount, is_tax_inclusive: a.is_tax_inclusive })),
          // Only the quantities that change the figures the reports read (the current quantity excludes received and
          // dismissed returns). The engine's other derived totals (refundable, fulfilled, shipped, return-requested,
          // write-off totals and the summary's pending_difference) are therefore NOT valid on these objects and must
          // not be read: loading every quantity made them complete but cost about a quarter of the report's CPU on
          // 0.5 vCPU (six more decimal products per item, and the garbage they create).
          detail: { raw_quantity: r.raw_quantity, raw_return_received_quantity: r.raw_return_received_quantity, raw_return_dismissed_quantity: r.raw_return_dismissed_quantity },
        })),
        shipping_methods: (shipBy.get(o.id) ?? []).map((r: any) => ({
          id: r.id, raw_amount: r.raw_amount, is_tax_inclusive: r.is_tax_inclusive,
          tax_lines: (smTaxBy.get(r.id) ?? []).map((t: any) => ({ raw_rate: t.raw_rate })),
          adjustments: (smAdjBy.get(`${r.id}:${r.version}`) ?? []).map((a: any) => ({ raw_amount: a.raw_amount })),
        })),
      }
      const back = returnedFigures(order)
      const sm = sumBy.get(o.id)?.[0]?.totals
      if (sm && sm.original_order_total !== undefined && sm.paid_total !== undefined && sm.refunded_total !== undefined) {
        // Usual case: the summary gives total, paid and refunded, so only four figures need computing.
        transformPropertiesToBigNumber(sm)
        out.set(o.id, { ...moneyOf({ summary: sm, ...engineFigures(order) }), back })
      } else {
        // No (complete) summary: the reports fall back to computed order totals, so run the whole engine.
        if (sm) order.summary = sm
        decorateCartTotals(order)
        out.set(o.id, { ...moneyOf(order), back })
      }
    }
  }
  return out
}

const ORDERS_SQL = `select o.id, o.display_id, o.created_at, o.currency_code, o.status, o.sales_channel_id, l.foulad_tenant_id as tenant_id,
              coalesce((select array_agg(distinct p.provider_id) from order_payment_collection opc join payment p on p.payment_collection_id = opc.payment_collection_id and p.deleted_at is null
                         where opc.order_id = o.id and opc.deleted_at is null), '{}') as providers,
              coalesce((select array_agg(distinct ps.provider_id) from order_payment_collection opc join payment_session ps on ps.payment_collection_id = opc.payment_collection_id and ps.deleted_at is null
                         where opc.order_id = o.id and opc.deleted_at is null), '{}') as session_providers,
              (select coalesce(p.data->>'method', ps.data->>'method') from order_payment_collection opc
                 left join payment p on p.payment_collection_id = opc.payment_collection_id and p.deleted_at is null and p.provider_id = 'pp_offline_sedra'
                 left join payment_session ps on ps.payment_collection_id = opc.payment_collection_id and ps.deleted_at is null and ps.provider_id = 'pp_offline_sedra'
                where opc.order_id = o.id and opc.deleted_at is null and coalesce(p.id, ps.id) is not null order by opc.created_at limit 1) as offline_method
         from "order" o join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null join foulad_tenant t on t.id = l.foulad_tenant_id
        where o.deleted_at is null and o.is_draft_order = false and o.created_at >= ? and o.created_at < ?`
const ORDERS_COUNT_SQL = `select count(*)::int as n
         from "order" o join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null join foulad_tenant t on t.id = l.foulad_tenant_id
        where o.deleted_at is null and o.is_draft_order = false and o.created_at >= ? and o.created_at < ?`

type Scope = { from: Date; to: Date; tenantId?: string; currency?: string }
const scopeKey = (s: Scope) => `${s.from.toISOString()}|${s.to.toISOString()}|${s.tenantId ?? ""}|${s.currency ?? ""}`

/** Order rows of a period (before the environment, channel and payment filters), one database pass per request. */
function orderSaleRows(c: C, f: Filters): Promise<SaleRow[]> {
  return once(f, `orders:${scopeKey(f)}`, async () => {
    const binds: any[] = [f.from.toISOString(), f.to.toISOString()]
    const tf = f.tenantId ? (binds.push(f.tenantId), "and l.foulad_tenant_id = ?") : ""
    const cf = f.currency ? (binds.push(f.currency), "and o.currency_code = ?") : ""
    // Safety net: count first and refuse a period that is too large, before loading anything.
    const { rows: [{ n }] } = await pg(c).raw(`${ORDERS_COUNT_SQL} ${tf} ${cf}`, binds)
    const max = reportMaxOrders()
    if (n > max) {
      throw new FouladError("report_window_too_large", `This period has ${n} orders; a report can cover at most ${max}. Choose a shorter period or add a business or currency filter.`, { reason: "report_window_too_large", orders: n, max_orders: max })
    }
    const { rows: orders } = await pg(c).raw(`${ORDERS_SQL} ${tf} ${cf}
        order by o.created_at`, binds)
    const tenantIds = [...new Set<string>(orders.map((o: any) => o.tenant_id))]
    const [devices, reversals, tenantRows] = await Promise.all([
      once(f, "devices", () => deviceChannels(c)), reversalsByOrder(c, orders.map((o: any) => o.id)),
      tenantIds.length ? pg(c).raw(`select id, handle, name, mode, settings from foulad_tenant where id = any(?)`, [tenantIds]).then((r: any) => r.rows) : [],
    ])
    const tenantOf = new Map<string, any>(tenantRows.map((t: any) => [t.id, t]))
    // Reversals of manually recorded payments are corrections, not refunds: excluded from paid and refunds.
    const rows: SaleRow[] = []
    const tick = ticker()
    for (let i = 0; i < orders.length; i += ORDER_CHUNK) {
      const chunk = orders.slice(i, i + ORDER_CHUNK)
      const money = await orderMoney(c, chunk.map((o: any) => o.id))
      for (const o of chunk) {
        await tick()
        const t = tenantOf.get(o.tenant_id) ?? {}
        const { total, paid0, ref0, gross, discounts, shipping, tax, back } = money.get(o.id) ?? moneyOf({})
        const provider = (o.providers[0] ?? o.session_providers[0]) as string | undefined
        const sandbox = [...o.providers, ...o.session_providers].some(isSandboxProvider) || isTestBusiness({ handle: t.handle, settings: t.settings })
        const rev = reversals.get(o.id)
        const hasRev = rev !== undefined && !MathBN.eq(rev, 0)
        const paid = hasRev ? MathBN.sub(paid0, rev!) : paid0, refunded = hasRev ? MathBN.sub(ref0, rev!) : ref0
        // Returned goods count as sold up to the amount refunded; what is still owed stays the current total.
        const added = back ? returnedAddBack(back.value, refunded) : 0
        const share = (x: any) => (back ? MathBN.div(MathBN.mult(x, added), back.value) : 0)
        rows.push({
          kind: "order", id: o.id, reference: `#${o.display_id}`, created_at: new Date(o.created_at), tenant_id: o.tenant_id, handle: t.handle, business: t.name,
          channel: devices.has(o.sales_channel_id) ? "vending" : t.mode === "marketplace" ? "marketplace" : "website",
          currency_code: o.currency_code, environment: sandbox ? "sandbox" : "production", payment_method: o.offline_method ?? methodOf(provider),
          payment_status: gt(refunded, 0) ? (MathBN.gte(refunded, paid) ? "refunded" : "partially_refunded") : !gt(paid, 0) ? "not_paid" : MathBN.gte(paid, total) ? "paid" : "partially_paid",
          canceled: o.status === "canceled",
          gross: add(gross, share(back?.gross)), discounts: add(discounts, share(back?.discounts)), refunds: refunded, shipping, tax: add(tax, share(back?.tax)), total, paid,
        })
      }
    }
    return rows
  })
}

/** Reservation rows of a period (before the environment, channel and payment filters). */
function reservationSaleRows(c: C, f: Filters): Promise<SaleRow[]> {
  return once(f, `bookings:${scopeKey(f)}`, async () => {
    const b2: any[] = [f.from.toISOString(), f.to.toISOString()]
    const tf2 = f.tenantId ? (b2.push(f.tenantId), "and b.tenant_id = ?") : ""
    const cf2 = f.currency ? (b2.push(f.currency), "and b.currency_code = ?") : ""
    const { rows: bookings } = await pg(c).raw(
      `select b.id, b.reference, b.created_at, b.currency_code, b.status, b.channel, b.payment_status, b.payment_mode, b.price::text as price, b.paid_amount::text as paid, b.tenant_id, t.handle, t.name, t.settings,
              coalesce((select array_agg(distinct p.provider_id) from payment p where p.payment_collection_id = b.payment_collection_id and p.deleted_at is null), '{}') as providers
         from foulad_booking b join foulad_tenant t on t.id = b.tenant_id
        where b.deleted_at is null and b.status not in ('hold','expired','rescheduled') and b.created_at >= ? and b.created_at < ? ${tf2} ${cf2}
        order by b.created_at`, b2)
    return bookings.map((b: any): SaleRow => {
      const sandbox = b.providers.some(isSandboxProvider) || isTestBusiness({ handle: b.handle, settings: b.settings })
      const refunded = b.payment_status === "refunded"
      return {
        kind: "reservation", id: b.id, reference: b.reference, created_at: new Date(b.created_at), tenant_id: b.tenant_id, handle: b.handle, business: b.name,
        channel: b.channel === "marketplace" ? "marketplace" : "website", currency_code: b.currency_code, environment: sandbox ? "sandbox" : "production",
        payment_method: b.payment_mode === "pay_at_location" ? "pay_at_location" : methodOf(b.providers[0]),
        payment_status: refunded ? "refunded" : b.payment_status === "partially_refunded" ? "partially_refunded" : ["paid"].includes(b.payment_status) ? "paid" : b.payment_status === "deposit_paid" ? "partially_paid" : "not_paid",
        canceled: b.status === "cancelled",
        // Reservations: gross = service price; refunds are recorded on the payment, not itemised here (0).
        gross: b.price, discounts: 0, refunds: 0, shipping: 0, tax: 0, total: b.price, paid: b.paid,
      }
    })
  })
}

export async function salesRows(c: C, f: Filters): Promise<SaleRow[]> {
  const [orders, reservations] = await Promise.all([
    f.category !== "reservation" ? orderSaleRows(c, f) : [],
    f.category !== "product" ? reservationSaleRows(c, f) : [],
  ])
  return [...orders, ...reservations].filter((r) =>
    r.environment === f.environment && (!f.channel || r.channel === f.channel) && (!f.payment_status || r.payment_status === f.payment_status) &&
    (!f.payment_provider || r.payment_method === f.payment_provider || r.payment_method === f.payment_provider.replace(/^pp_/, "")))
}

type Agg = { currency_code: string; orders: number; reservations: number; canceled: number; gross: any; discounts: any; refunds: any; net: any; shipping: any; tax: any; total: any; paid: any; outstanding: any }
async function aggregate(rows: SaleRow[]) {
  const tick = ticker()
  const by = new Map<string, Agg>()
  for (const r of rows) {
    await tick()
    const ck = cc_(r.currency_code)
    const a = by.get(ck) ?? { currency_code: ck, orders: 0, reservations: 0, canceled: 0, gross: 0, discounts: 0, refunds: 0, net: 0, shipping: 0, tax: 0, total: 0, paid: 0, outstanding: 0 }
    if (r.canceled) { a.canceled++; by.set(ck, a); continue }
    r.kind === "order" ? a.orders++ : a.reservations++
    a.gross = add(a.gross, r.gross); a.discounts = add(a.discounts, r.discounts); a.refunds = add(a.refunds, r.refunds)
    a.shipping = add(a.shipping, r.shipping); a.tax = add(a.tax, r.tax); a.total = add(a.total, r.total); a.paid = add(a.paid, r.paid)
    const due = sub(r.total, r.paid)
    if (gt(due, 0)) a.outstanding = add(a.outstanding, due)
    by.set(ck, a)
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
const groupAgg = async (rows: SaleRow[], key: (r: SaleRow) => string, extra?: (r: SaleRow) => Record<string, any>) => {
  const g = await groupRows(rows, key)
  const out: Array<{ key: string; by_currency: Awaited<ReturnType<typeof aggregate>> } & Record<string, any>> = []
  for (const [k, rs] of g.entries()) out.push({ key: k, ...(extra ? extra(rs[0]) : {}), by_currency: await aggregate(rs) })
  return out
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
  // Each aggregation is synchronous; the event loop is released between them so other requests keep flowing.
  const step = async <T>(fn: () => T) => { await yieldToEventLoop(); return fn() }
  const series = (await step(() => groupAgg(rows, (r) => bucketOf(r.created_at, f.interval, f.timezone)))).map(({ key, by_currency }) => ({ bucket: key, by_currency })).sort((a, b) => a.bucket.localeCompare(b.bucket))
  const out: any = {
    domain: "merchant_sales", is_sedra_revenue: false, period: periodView(f), filters: filtersView(f),
    summary: { by_currency: await step(() => aggregate(rows)) }, series,
    definitions: SALES_DEFINITIONS,
  }
  if (opts.breakdowns !== false) {
    out.breakdowns = {
      by_category: await step(() => groupAgg(rows, (r) => (r.kind === "order" ? "product" : "reservation"))),
      by_channel: await step(() => groupAgg(rows, (r) => r.channel)),
      by_payment_method: await step(() => groupAgg(rows, (r) => r.payment_method)),
      by_payment_status: await step(() => groupAgg(live, (r) => r.payment_status)),
      by_business: await step(() => groupAgg(rows, (r) => r.tenant_id, (r) => ({ tenant_id: r.tenant_id, handle: r.handle, name: r.business }))),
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

/** Row order of the transaction list. Totals of different currencies are not comparable: `total` orders within each currency (currencies in code order). */
export function transactionOrder(key: string, dir: number) {
  return (a: Pick<SaleRow, "currency_code" | "total" | "created_at">, b: Pick<SaleRow, "currency_code" | "total" | "created_at">) => {
    if (key !== "total") return (+a.created_at - +b.created_at) * dir
    const c = String(a.currency_code).toLowerCase().localeCompare(String(b.currency_code).toLowerCase())
    return c || (MathBN.gt(a.total, b.total) ? 1 : MathBN.lt(a.total, b.total) ? -1 : 0) * dir
  }
}

/** Transactions behind the same report (same filters), newest first by default. sort: created_at | -created_at | total | -total (total: within each currency). */
export async function salesTransactions(c: C, f: Filters, opts: { includeCanceled?: boolean } = {}) {
  const rows = transactionRows(await salesRows(c, f), f.payment_status, opts.includeCanceled)
  const dir = f.sort?.startsWith("-") ? -1 : 1
  const key = (f.sort ?? "-created_at").replace(/^-/, "")
  if (!["created_at", "total"].includes(key)) throw new FouladError("invalid_input", "sort must be created_at or total (prefix - for descending)")
  rows.sort(transactionOrder(key, f.sort ? dir : -1))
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
  const rows = await once(f, `shares:${scopeKey(f)}|${f.marketplaceId ?? ""}|${f.vendor ?? ""}`, () => shareSqlRows(c, f))
  return rows.map((r: any) => {
    const sedra = r.commission_recipient ? r.commission_recipient === "sedra" : isSedraMarketplace({ handle: r.marketplace_handle, mode: r.marketplace_mode, settings: r.marketplace_settings })
    const settlement = r.settlement_status ?? (r.status === "canceled" ? "reversed" : r.status === "fulfilled" ? "payable" : "pending")
    const env = r.providers.some(isSandboxProvider) || isTestBusiness({ handle: r.marketplace_handle, settings: r.marketplace_settings }) || isTestBusiness({ handle: r.merchant_handle, settings: r.merchant_settings }) ? "sandbox" : "production"
    return { ...r, recipient: sedra ? "sedra" : "operator", settlement, environment: env, created_at: new Date(r.created_at) }
  }).filter((r: any) => r.environment === f.environment && (!f.settlement_status || r.settlement === f.settlement_status))
}

async function shareSqlRows(c: C, f: Filters) {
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
  return rows
}

async function shareAgg(rows: any[]) {
  const tick = ticker()
  const by = new Map<string, any>()
  for (const r of rows) {
    await tick()
    const ck = cc_(r.currency_code)
    const a = by.get(ck) ?? { currency_code: ck, shares: 0, reversed_shares: 0, base: 0, sedra: 0, operator: 0, reversed: 0, vendor_gross: 0, vendor_net: 0, pending: 0, payable: 0, settled: 0, rates: new Set<number>() }
    if (r.settlement === "reversed") { a.reversed_shares++; a.reversed = add(a.reversed, r.commission) }
    else {
      a.shares++; a.base = add(a.base, r.subtotal); a.vendor_gross = add(a.vendor_gross, r.subtotal); a.vendor_net = add(a.vendor_net, r.payout)
      r.recipient === "sedra" ? (a.sedra = add(a.sedra, r.commission)) : (a.operator = add(a.operator, r.commission))
      a[r.settlement] = add(a[r.settlement], r.payout)
    }
    if (r.commission_rate !== null && r.commission_rate !== undefined) a.rates.add(Number(r.commission_rate))
    by.set(ck, a)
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

export function commissionsReport(c: C, f: Filters) {
  return once(f, `commissions:${filterKey(f)}`, () => buildCommissionsReport(c, f))
}

async function buildCommissionsReport(c: C, f: Filters) {
  const rows = await shareRows(c, f)
  const sales = await salesRows(c, { ...f, category: "product", channel: "marketplace", tenantId: f.marketplaceId ?? f.tenantId })
  const gtv = (await aggregate(sales.filter((s) => !f.marketplaceId || s.tenant_id === f.marketplaceId))).map((a) => ({ currency_code: a.currency_code, orders_count: a.orders_count, total_sales: a.total_sales }))
  const g = async (k: (r: any) => string, meta: (r: any) => any) => {
    const m = await groupRows(rows, k)
    const out: any[] = []
    for (const rs of m.values()) out.push({ ...meta(rs[0]), by_currency: await shareAgg(rs) })
    return out
  }
  return {
    domain: "marketplace_commissions", period: periodView(f), filters: filtersView(f),
    marketplace_gross_transaction_volume: gtv,
    summary: { by_currency: await shareAgg(rows) },
    series: (await g((r) => bucketOf(r.created_at, f.interval, f.timezone), (r) => ({ bucket: bucketOf(r.created_at, f.interval, f.timezone) }))).sort((a, b) => a.bucket.localeCompare(b.bucket)),
    by_marketplace: await g((r) => r.marketplace_tenant_id, (r) => ({ tenant_id: r.marketplace_tenant_id, handle: r.marketplace_handle, name: r.marketplace_name, commission_recipient: r.recipient })),
    by_vendor: await g((r) => r.vendor_id, (r) => ({ vendor_id: r.vendor_id, handle: r.vendor_handle, name: r.vendor_name, merchant_tenant_id: r.merchant_tenant_id ?? null })),
    payouts: { enabled: process.env.SEDRA_PAYOUTS_ENABLED === "1", confirmed: rows.filter((r) => r.settlement === "settled").length, note: "Payouts are not enabled yet; payable amounts accrue and nothing is paid out. Only shares marked settled with a payout reference count as paid out. Nothing here moves money." },
    definitions: COMMISSION_DEFINITIONS,
  }
}

async function vendorSales(c: C, f: Filters) {
  if (f.category === "reservation") return []
  const rows = await shareRows(c, { ...f, marketplaceId: undefined })
  const m = await groupRows(rows, (r: any) => r.vendor_id)
  const out: any[] = []
  for (const rs of m.values()) out.push({
    vendor_id: rs[0].vendor_id, handle: rs[0].vendor_handle, name: rs[0].vendor_name, marketplace_tenant_id: rs[0].marketplace_tenant_id,
    note: "Allocation inside marketplace orders (already included once in the marketplace's sales; not additive).",
    by_currency: (await shareAgg(rs)).map((a) => ({ currency_code: a.currency_code, shares_count: a.shares_count, vendor_gross_sales: a.vendor_gross_earnings, commission: fmtMoney(MathBN.add(a.commission_earned.sedra, a.commission_earned.operators), a.currency_code), vendor_net: a.vendor_net_earnings })),
  })
  return out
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

export const BILLING_ACCOUNTS_MAX = 5000
export const BILLING_INVOICES_MAX = 10000
const billingTooLarge = () => new FouladError("report_window_too_large", "There are too many billing records to report completely.", { reason: "report_window_too_large" })

export function subscriptionsReport(c: C, f: Filters) {
  return once(f, `subscriptions:${filterKey(f)}`, () => buildSubscriptionsReport(c, f))
}

async function buildSubscriptionsReport(c: C, f: Filters) {
  const mode = f.environment === "sandbox" ? "sandbox" : "live"
  const svc = c.resolve(BILLING_MODULE)
  const [plans, accountsAll] = await Promise.all([c.resolve(BUSINESS_MODULE).listPlans({}, { take: 500 }), svc.listBillingAccounts({ mode }, { take: BILLING_ACCOUNTS_MAX + 1 })])
  // Never revenue computed from part of the accounts or invoices.
  if (accountsAll.length > BILLING_ACCOUNTS_MAX) throw billingTooLarge()
  // Only the businesses that have a billing account matter here (test flag, plan code): load those, not every business.
  const accountTenantIds = [...new Set<string>(accountsAll.map((a: any) => a.tenant_id))]
  const tenants = accountTenantIds.length ? await c.resolve(TENANT_MODULE).listTenants({ id: accountTenantIds }, { take: accountTenantIds.length, select: ["id", "handle", "name", "settings"] }) : []
  const tenantById = new Map<string, any>(tenants.map((t: any) => [t.id, t]))
  const planOf = (code: string) => plans.filter((p: any) => p.code === code && p.status === "active").sort((a: any, b: any) => b.version - a.version)[0] ?? null
  const testIds = new Set(tenants.filter(isTestBusiness).map((t: any) => t.id))
  // A test business's billing is never production revenue, even in live mode.
  const accounts = accountsAll.filter((a: any) => (mode === "sandbox" || !testIds.has(a.tenant_id)) && (!f.tenantId || a.tenant_id === f.tenantId) && (!f.status || a.status === f.status) && (!f.currency || a.currency_code === f.currency))
    .map((a: any) => ({ ...a, plan_code: tenantById.get(a.tenant_id)?.settings?.plan_code ?? a.plan_code }))
    .filter((a: any) => !f.plan || a.plan_code === f.plan)
  const countBy = (k: string) => accounts.reduce((m: any, a: any) => ((m[a[k]] = (m[a[k]] ?? 0) + 1), m), {})
  const mrr = new Map<string, any>()
  for (const a of accounts.filter((x: any) => ["active", "past_due"].includes(x.status))) {
    const p = planOf(a.plan_code)
    const monthly = a.cycle === "yearly" ? (priceOf(p, "yearly", a.currency_code) ? MathBN.div(priceOf(p, "yearly", a.currency_code)!, 12) : null) : priceOf(p, "monthly", a.currency_code)
    if (monthly) mrr.set(cc_(a.currency_code), add(mrr.get(cc_(a.currency_code)), monthly))
  }
  // Only the invoices of the selected accounts are read (filtered in the database, not after loading every invoice).
  const accountIds = new Set<string>(accounts.map((a: any) => a.tenant_id))
  const invoices = (accountIds.size ? await svc.listBillingInvoices({ mode, tenant_id: [...accountIds], ...(f.currency ? { currency_code: f.currency } : {}) }, { take: BILLING_INVOICES_MAX + 1 }) : [])
    .filter((i: any) => (!f.tenantId || i.tenant_id === f.tenantId) && (!f.currency || i.currency_code === f.currency) && accountIds.has(i.tenant_id))
  if (invoices.length > BILLING_INVOICES_MAX) throw billingTooLarge()
  const inPeriod = (d: any) => d && new Date(d) >= f.from && new Date(d) < f.to
  const invFilter = (i: any) => !f.invoice_status || i.status === f.invoice_status
  const money = (rows: any[], pick: (i: any) => any = (i) => i.total) => {
    const m = new Map<string, any>()
    for (const i of rows) m.set(cc_(i.currency_code), add(m.get(cc_(i.currency_code)), pick(i)))
    return [...m.entries()].map(([cur, v]) => ({ currency_code: cur, count: rows.filter((r) => cc_(r.currency_code) === cur).length, amount: fmtMoney(v, cur) }))
  }
  const recognized = new Map<string, any>()
  for (const i of invoices.filter((x: any) => x.status === "paid")) {
    const line = (i.lines ?? [])[0]
    if (!line?.service_start || !line?.service_end) continue
    const s = new Date(line.service_start), e = new Date(line.service_end)
    const os = Math.max(+s, +f.from), oe = Math.min(+e, +f.to)
    if (oe <= os) continue
    recognized.set(cc_(i.currency_code), add(recognized.get(cc_(i.currency_code)), MathBN.div(MathBN.mult(i.total, oe - os), +e - +s)))
  }
  const { rows: stored } = await pg(c).raw(
    `select currency_code, kind, sum(amount::numeric)::text as amount from foulad_billing_ledger where deleted_at is null and mode = ? and occurred_at >= ? and occurred_at < ? ${f.tenantId ? "and tenant_id = ?" : ""} group by 1, 2`,
    [mode, f.from.toISOString(), f.to.toISOString(), ...(f.tenantId ? [f.tenantId] : [])])
  // One row per currency and kind: the same code stored in two cases must not add an overpayment to two refund rows.
  const merged = new Map<string, any>()
  for (const l of stored) {
    const k = `${cc_(l.currency_code)}|${l.kind}`
    merged.set(k, { currency_code: cc_(l.currency_code), kind: l.kind, amount: add(merged.get(k)?.amount, l.amount) })
  }
  const ledger = [...merged.values()]
  const collected = new Map<string, any>()
  // Ledger amounts are signed (refunds are stored negative, an overpayment receipt positive and reversed by its refund), so cash collected is their sum.
  for (const l of ledger) collected.set(cc_(l.currency_code), add(collected.get(cc_(l.currency_code)), l.amount))
  const overpaid = new Map<string, any>()
  for (const l of ledger.filter((x: any) => x.kind === "overpayment")) overpaid.set(cc_(l.currency_code), add(overpaid.get(cc_(l.currency_code)), l.amount))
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
      // An overpayment (a duplicate or void-invoice charge) is received and returned in full: its receipt cancels its refund here, so a returned overpayment is not a revenue refund.
      refunds_and_credits: ledger.filter((l: any) => ["refund", "credit"].includes(l.kind)).map((l: any) => ({ currency_code: cc_(l.currency_code), kind: l.kind, amount: fmtMoney(l.kind === "refund" ? add(l.amount, overpaid.get(cc_(l.currency_code))) : l.amount, cc_(l.currency_code)) })),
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
      // Ledger refunds are stored negative: the amount given back is their magnitude.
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
  const m = await groupRows(mine, (r: any) => r.marketplace_tenant_id)
  const out: any[] = []
  for (const rs of m.values()) out.push({ marketplace_tenant_id: rs[0].marketplace_tenant_id, marketplace: rs[0].marketplace_name, is_sedra_marketplace: rs[0].recipient === "sedra", by_currency: await shareAgg(rs) })
  return out
}

/**
 * The four reports of GET /sedra/app/admin/finance, built from one set of database reads: the platform overview reuses
 * the subscriptions and commissions reports (same filters), and the commissions report reuses the sales report's
 * order rows. The memo lives for this call only.
 */
export async function adminFinanceReports(c: C, filters: Filters) {
  const f: Filters = { ...filters, memo: filters.memo ?? new Map() }
  const [merchant_sales, subscriptions, marketplace_commissions, sedra_platform] = await Promise.all([
    salesReport(c, f), subscriptionsReport(c, f), commissionsReport(c, f), platformOverview(c, f),
  ])
  return { merchant_sales, subscriptions, marketplace_commissions, sedra_platform }
}
