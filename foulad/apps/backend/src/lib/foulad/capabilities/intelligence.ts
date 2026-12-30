import { z } from "zod"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { TENANT_MODULE } from "../../../modules/tenant"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { buildDashboard } from "../dashboard"
import { commissionsReport, merchantMarketplaceSales, parseFilters, periodView, reportMaxOrders, salesReport, salesTransactions } from "../reporting"
import { rankProducts } from "../currency-reports"
import { findOrderIds } from "../order-queries"
import { vendorOrderShares } from "../scope"
import { reconcile } from "../reconciliation"
import { offsetFrom } from "../paging"
import { getSite, publicSite, servingContext } from "../website"
import { domainSummary } from "../domain-status"
import { availabilityView } from "../website-availability"
import { WEBSITE_MODULE } from "../../../modules/website"
import { websiteUrl } from "../website-address"
import { pendingExternalRefunds } from "../external-refunds"
import { withExpenses } from "../expenses"
import { Sum, fixedMoney, pctChange, sameCurrency } from "../currency-totals"
import { withReportSlot } from "../sales-aggregates"
import { compareByCurrency, withAov } from "../currency-reports"

/**
 * Business intelligence and finance for merchants and their AI assistants. Every number comes from the same
 * reporting functions as the Sedra app (merchant money only, never Sedra revenue); amounts stay per currency and
 * are never added across currencies. Missing data is reported as null, never estimated.
 */
const iso = z.string().datetime({ offset: true })
const Period = z.enum(["today", "this_week", "this_month", "last_7_days", "last_30_days", "last_month", "this_year"])
const tenantOf = (ctx: any) => ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)

function zonedStart(tz: string, d: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d)
  const offsetMs = new Date(d.toLocaleString("en-US", { timeZone: tz })).getTime() - new Date(d.toLocaleString("en-US", { timeZone: "UTC" })).getTime()
  return new Date(new Date(`${parts}T00:00:00Z`).getTime() - offsetMs)
}
/** Resolves a named period in the business timezone (weeks start on Saturday in Bahrain retail). */
export function periodRange(p: z.infer<typeof Period> | undefined, tz: string, from?: string, to?: string) {
  if (from || to) {
    const t = to ? new Date(to) : new Date(), f = from ? new Date(from) : new Date(t.getTime() - 30 * 864e5)
    if (isNaN(+f) || isNaN(+t) || f >= t) throw new FouladError("invalid_input", "from must be before to")
    if (t.getTime() - f.getTime() > 400 * 864e5) throw new FouladError("invalid_input", "A period can be at most 400 days")
    return { from: f, to: t, label: "custom" }
  }
  const now = new Date(), today = zonedStart(tz, now)
  const day = 864e5
  const wd = new Date(now.toLocaleString("en-US", { timeZone: tz })).getDay() // 0 = Sunday
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit" }).format(now)
  const monthStart = zonedStart(tz, new Date(`${ymd}-01T12:00:00Z`))
  switch (p ?? "this_month") {
    case "today": return { from: today, to: now, label: "today" }
    case "this_week": return { from: new Date(today.getTime() - ((wd + 1) % 7) * day), to: now, label: "this_week" }
    case "last_7_days": return { from: new Date(now.getTime() - 7 * day), to: now, label: "last_7_days" }
    case "last_30_days": return { from: new Date(now.getTime() - 30 * day), to: now, label: "last_30_days" }
    case "last_month": {
      const prev = new Date(monthStart.getTime() - day)
      const pm = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit" }).format(prev)
      return { from: zonedStart(tz, new Date(`${pm}-01T12:00:00Z`)), to: monthStart, label: "last_month" }
    }
    case "this_year": return { from: zonedStart(tz, new Date(`${ymd.slice(0, 4)}-01-01T12:00:00Z`)), to: now, label: "this_year" }
    default: return { from: monthStart, to: now, label: "this_month" }
  }
}


const windowTooLarge = () => new FouladError("report_window_too_large", "This period is too large to total; choose a shorter period.", { reason: "report_window_too_large", max_orders: reportMaxOrders() })

/** Every matching order id, or 422 report_window_too_large: product and discount figures never cover only part of a period. */
export async function allOrderIds(ctx: any, filters: Parameters<typeof findOrderIds>[1]): Promise<string[]> {
  // A vendor seat's share list is itself bounded: if it was cut, older orders would be missing from the ids.
  if (ctx.vendorId && (await vendorOrderShares(ctx))?.truncated) throw windowTooLarge()
  const { ids, count } = await findOrderIds(ctx, filters, reportMaxOrders(), 0)
  if (count > ids.length) throw windowTooLarge()
  return ids
}

/** A cheap fingerprint of what an order report reads (edits bump `version`, cancels change `status`). */
async function orderStamp(ctx: any, ids: string[]): Promise<string> {
  if (!ids.length) return ""
  const { rows } = await ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select md5(coalesce(string_agg(id || ':' || version || ':' || status, ',' order by id), '')) as stamp from "order" where id = any(?)`, [ids])
  return String(rows[0]?.stamp ?? "")
}

/**
 * Order reports that hydrate every order of a period (product and promotion figures): one per-instance report slot, and one
 * state of the data. The reads cannot share a database transaction, so the orders are fingerprinted before and after; if they
 * changed the read is repeated once, and then refused. Figures that mix two states are never returned.
 */
export async function readOrdersConsistently<T>(ctx: any, filters: Parameters<typeof findOrderIds>[1], read: (ids: string[]) => Promise<T>): Promise<{ ids: string[]; data: T }> {
  return withReportSlot(ctx.tenantId, async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ids = await allOrderIds(ctx, filters)
      const before = await orderStamp(ctx, ids)
      const data = await read(ids)
      if ((await orderStamp(ctx, ids)) === before) return { ids, data }
    }
    throw new FouladError("unavailable", "Orders changed while the report was being built; try again shortly.", { reason: "report_data_changed" })
  })
}

/**
 * Best sellers from real orders (reports.product_performance). `environment` is "production" for every report; the
 * campaign-opportunity job (D6) passes "sandbox" only for test businesses, whose orders are all sandbox orders.
 */
export async function productPerformance(ctx: any, from: Date, to: Date, limit: number, sort: "revenue" | "units", environment: "production" | "sandbox" = "production") {
  const { ids, data: by } = await readOrdersConsistently(ctx, { from: from.toISOString(), to: to.toISOString(), environment }, async (ids) => {
    const by = new Map<string, any>()
    const q = ctx.container.resolve(ContainerRegistrationKeys.QUERY)
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await q.graph({ entity: "order", fields: ["id", "status", "currency_code", "items.product_id", "items.product_title", "items.title", "items.quantity", "items.total"], filters: { id: ids.slice(i, i + 200) } })
      for (const o of data as any[]) {
        if (o.status === "canceled") continue
        for (const it of o.items ?? []) {
          const key = `${it.product_id ?? it.title}:${o.currency_code}`
          const r = by.get(key) ?? { product_id: it.product_id ?? null, title: it.product_title ?? it.title, currency_code: o.currency_code, units: 0, revenue: new Sum(), orders: new Set<string>() }
          r.units += Number(it.quantity ?? 0); r.revenue.add(it.total); r.orders.add(o.id)
          by.set(key, r)
        }
      }
    }
    return by
  })
  const rows = [...by.values()].map((r) => ({ ...r, revenue: Number(r.revenue.format(r.currency_code)), orders: r.orders.size, ...(r.revenue.invalid ? { invalid_amounts: r.revenue.invalid } : {}) }))
  // Ranked within each currency (amounts of different currencies are never compared); the limit is shared between currencies.
  const ranked = rankProducts(rows, sort, limit)
  // An amount that could not be read: no ranking and no figures are given as final (never "complete" with values left out).
  if (rows.some((r: any) => r.invalid_amounts)) {
    return { orders_considered: ids.length, products: [] as any[], partial_products: ranked.map(({ revenue, ...r }: any) => ({ ...r, partial_revenue: revenue })), completeness: "incomplete", completeness_reason: "invalid_amounts", truncated: true }
  }
  return { orders_considered: ids.length, products: ranked, completeness: "complete", truncated: false }
}

/** website.status (also read by the campaign-opportunity job for readiness). */
export async function websiteStatus(c: any, tenantId: string) {
  const site = await getSite(c, tenantId)
  const pub = await publicSite(c, tenantId).catch(() => null)
  // The theme customers see is the published version's, not the draft's (site.theme_id is the draft's selection).
  const [live] = site.published_version ? await c.resolve(WEBSITE_MODULE).listWebsiteVersions({ tenant_id: tenantId, version: site.published_version }, { take: 1 }) : []
  const publishedTheme: string | null = live?.theme_id ?? null
  const themeChanged = !!publishedTheme && publishedTheme !== site.theme_id
  const drafted = themeChanged || JSON.stringify(site.draft ?? null) !== JSON.stringify(site.published ?? null)
  return {
    // published: customers see the website now (false while it is taken offline; published_version is kept).
    published: !!site.published && !site.unpublished_at, published_version: site.published_version ?? null, published_at: site.published_at ?? null,
    // theme_id is the DRAFT's theme (kept for existing clients). Additive: published_theme_id is what customers see;
    // draft_theme_id equals theme_id; theme_change_unpublished is true while the selected theme is not live yet.
    draft_has_unpublished_changes: drafted, theme_id: site.theme_id, draft_theme_id: site.theme_id, published_theme_id: publishedTheme, theme_change_unpublished: themeChanged,
    url: await websiteUrl(c, tenantId).catch(() => null), mode: pub?.mode ?? null,
    // Additive (website.unpublish): live | unpublished (taken offline; the version is kept) | never_published.
    ...availabilityView(site),
    // Additive: custom domain status for Website Studio. serving means the website is really served through the domain
    // (a verified domain on an unpublished or offline website is ready_not_serving). Never throws: a failed read is null.
    custom_domains: await customDomainStatus(c, tenantId, site),
  }
}

async function customDomainStatus(c: any, tenantId: string, site: any) {
  try {
    const rows = await c.resolve(WEBSITE_MODULE).listDomains({ tenant_id: tenantId, kind: "custom", status: { $ne: "removed" } }, { take: 50 })
    const ctx = await servingContext(c, tenantId)
    return domainSummary(rows, { ...ctx, published: !!site.published, offline: !!site.unpublished_at })
  } catch { return null }
}

defineCapability({
  name: "reports.business_overview",
  returnsUntrustedContent: true,
  title: "Business overview",
  description: "How the business is doing: sales per currency (gross, net, paid, outstanding, average order value) for a period with the change against the previous period of the same length, what needs attention today (unfulfilled orders, pending and offline payments, low and out-of-stock products, upcoming bookings, marketplace applications, domain or subscription issues), top products, sales channels and website status. Production data only; currencies are never added together.",
  action: "read", scope: "reports:read", minRole: "viewer", tenantScoped: true, vendorAware: true,
  input: z.object({ period: Period.optional(), from: iso.optional(), to: iso.optional(), compare: z.boolean().default(true), timezone: z.string().max(60).optional() }).strict(),
  handler: async (ctx, i) => {
    const t = await tenantOf(ctx)
    const tz = i.timezone ?? t.timezone ?? "Asia/Bahrain"
    const r = periodRange(i.period, tz, i.from, i.to)
    const dash = await buildDashboard(ctx.container, ctx.actor, t, { from: r.from.toISOString(), to: r.to.toISOString(), timezone: tz })
    if (ctx.vendorId) return { period: { ...r, timezone: tz }, attention: dash.attention, counts: dash.counts, note: "Marketplace vendor seats see their own items only." }
    const f = await parseFilters(ctx.container, { from: r.from.toISOString(), to: r.to.toISOString(), timezone: tz }, t.id)
    const cur = await withExpenses(ctx.container, ctx.actor, t, f, await salesReport(ctx.container, f))
    let previous: any = null
    if (i.compare) {
      const len = r.to.getTime() - r.from.getTime()
      const pf = await parseFilters(ctx.container, { from: new Date(r.from.getTime() - len).toISOString(), to: r.from.toISOString(), timezone: tz }, t.id)
      previous = { from: pf.from, to: pf.to, comparison: compareByCurrency(withAov(cur.summary.by_currency), withAov((await salesReport(ctx.container, pf, { breakdowns: false })).summary.by_currency)) }
    }
    const best = await productPerformance(ctx, r.from, r.to, 5, "revenue")
    return {
      business: { handle: t.handle, name: t.name, currency_code: t.default_currency_code, timezone: tz },
      period: { label: r.label, from: r.from, to: r.to },
      sales: withAov(cur.summary.by_currency), previous_period: previous,
      by_channel: cur.breakdowns?.by_channel ?? [], by_payment_method: cur.breakdowns?.by_payment_method ?? [], by_category: cur.breakdowns?.by_category ?? [],
      expenses: cur.expenses,
      // Empty and declared incomplete when an amount could not be read (never a partial ranking).
      top_products: best.products,
      top_products_completeness: best.completeness,
      today: dash.today, counts: dash.counts, attention: dash.attention,
      website: await websiteStatus(ctx.container, t.id),
      is_sedra_revenue: false, definitions: cur.definitions,
    }
  },
})

defineCapability({
  name: "reports.product_performance",
  title: "Product performance",
  description: "Best-selling products for a period by revenue or units, per currency, from real orders (cancelled and sandbox orders excluded). A revenue ranking is made within each currency (limit bounds the whole list, shared between currencies); amounts in different currencies are never compared.",
  action: "read", scope: "reports:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ period: Period.optional(), from: iso.optional(), to: iso.optional(), sort: z.enum(["revenue", "units"]).default("revenue"), limit: z.number().int().min(1).max(100).default(20) }).strict(),
  handler: async (ctx, i) => {
    const t = await tenantOf(ctx)
    const r = periodRange(i.period, t.timezone ?? "Asia/Bahrain", i.from, i.to)
    return { period: { label: r.label, from: r.from, to: r.to }, sort: i.sort, ...(await productPerformance(ctx, r.from, r.to, i.limit, i.sort)) }
  },
})

const FinanceFilters = {
  period: Period.optional(), from: iso.optional(), to: iso.optional(), currency: z.string().length(3).optional(),
  channel: z.enum(["website", "marketplace", "vending"]).optional(), payment_method: z.string().max(40).optional(),
  payment_status: z.enum(["not_paid", "partially_paid", "paid", "partially_refunded", "refunded"]).optional(),
  category: z.enum(["product", "reservation"]).optional(), environment: z.enum(["production", "sandbox"]).default("production"),
  interval: z.enum(["day", "week", "month"]).optional(), timezone: z.string().max(60).optional(),
}
async function filtersOf(ctx: any, i: any) {
  const t = await tenantOf(ctx)
  const tz = i.timezone ?? t.timezone ?? "Asia/Bahrain"
  const r = periodRange(i.period, tz, i.from, i.to)
  return parseFilters(ctx.container, { from: r.from.toISOString(), to: r.to.toISOString(), timezone: tz, currency: i.currency, channel: i.channel, payment_provider: i.payment_method, payment_status: i.payment_status, category: i.category, environment: i.environment, interval: i.interval, limit: i.limit, sort: i.sort, cursor: i.cursor }, t.id)
}

defineCapability({
  name: "finance.sales_report",
  returnsUntrustedContent: true,
  title: "Sales report",
  description: "Merchant sales for a period: gross, discounts, refunds, net, shipping, taxes, total, paid and outstanding per currency, a time series (interval), and breakdowns by category, channel, payment method (cash_on_delivery, bank_transfer, tap, …) and payment status. Filters: currency, channel, payment_method, payment_status, category, environment. Same definitions as the Sedra app; merchant money, not Sedra revenue.",
  action: "read", scope: "reports:read", minRole: "viewer", tenantScoped: true,
  input: z.object(FinanceFilters).strict(),
  handler: async (ctx, i) => {
    const f = await filtersOf(ctx, i)
    // Additive: expenses_total and net_before_tax (managers and above; see expenses.ts withExpenses).
    return withExpenses(ctx.container, ctx.actor, await tenantOf(ctx), f, await salesReport(ctx.container, f))
  },
})

defineCapability({
  name: "finance.transactions",
  returnsUntrustedContent: true,
  title: "Sales transactions",
  description: "The orders and reservations behind the sales report (same filters), newest first, each with totals, paid amount, payment method and payment status. Use it to list unpaid orders (payment_status=not_paid) or to check a figure. Canceled orders and reservations are left out of unpaid filters (not_paid, partially_paid) unless include_canceled is true.",
  action: "read", scope: "reports:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ ...FinanceFilters, limit: z.number().int().min(1).max(200).default(50), sort: z.enum(["created_at", "-created_at", "total", "-total"]).default("-created_at"), cursor: z.string().max(40).optional(), include_canceled: z.boolean().optional() }).strict(),
  handler: async (ctx, i) => salesTransactions(ctx.container, await filtersOf(ctx, i), { includeCanceled: i.include_canceled }),
})

defineCapability({
  name: "finance.offline_summary",
  returnsUntrustedContent: true,
  title: "Offline payments summary",
  description: "Money recorded offline in a period (by received date), per method and currency: payments, refunds and reversals, net received, how many records are not yet confirmed, and how many orders still wait for an offline payment. Answers questions like 'how much cash did we receive this week' or 'compare cash with bank transfers'.",
  action: "read", scope: "reports:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ period: Period.optional(), from: iso.optional(), to: iso.optional() }).strict(),
  handler: async (ctx, i) => {
    const t = await tenantOf(ctx)
    const r = periodRange(i.period, t.timezone ?? "Asia/Bahrain", i.from, i.to)
    // Summed by the database over every record of the period. External (provider-portal) refunds are gateway money, not
    // offline cash (isExternalRefund; see finance.reconciliation).
    const { rows } = await ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
      `select method, currency_code, kind, count(*)::int as n,
              count(*) filter (where confirmed_at is null and reversed_by_id is null)::int as unconfirmed,
              sum(coalesce((raw_amount->>'value')::numeric, amount))::text as amount
         from foulad_payment_record
        where tenant_id = ? and deleted_at is null and received_at >= ? and received_at < ? and coalesce(source, '') not like 'external!_%' escape '!'
        group by method, currency_code, kind order by method, currency_code, kind`, [ctx.tenantId, r.from.toISOString(), r.to.toISOString()])
    const by = new Map<string, any>()
    for (const x of rows) {
      const k = `${x.method}:${x.currency_code}`
      const a = by.get(k) ?? { method: x.method, currency_code: x.currency_code, payments: 0, refunds: 0, reversals: 0, net_received: 0, records: 0, unconfirmed: 0, _p: new Sum(), _r: new Sum(), _v: new Sum() }
      if (x.kind === "payment") { a._p.add(x.amount); a.unconfirmed += x.unconfirmed }
      else if (x.kind === "refund") a._r.add(x.amount)
      else a._v.add(x.amount)
      a.records += x.n
      by.set(k, a)
    }
    const incomplete = [...by.values()].some((a) => a._p.invalid + a._r.invalid + a._v.invalid > 0)
    const methods = [...by.values()].map((a) => {
      const { _p, _r, _v, ...rest } = a
      const bad = _p.invalid + _r.invalid + _v.invalid
      const figures = { payments: _p.format(a.currency_code), refunds: _r.format(a.currency_code), reversals: _v.format(a.currency_code), net_received: fixedMoney(_p.value().minus(_r.value()).minus(_v.value()), a.currency_code) }
      // An unreadable amount makes the report incomplete: no money field is given as a total.
      return { ...rest, ...(bad ? { invalid_amounts: bad } : {}), ...(incomplete ? { payments: null, refunds: null, reversals: null, net_received: null, partial_payments: figures.payments, partial_refunds: figures.refunds, partial_reversals: figures.reversals, partial_net_received: figures.net_received } : figures) }
    })
    const dash = await buildDashboard(ctx.container, ctx.actor, t, {})
    return { period: { label: r.label, from: r.from, to: r.to }, by_method: methods, completeness: incomplete ? "incomplete" : "complete", awaiting_offline_payment: dash.attention.find((a: any) => a.kind === "awaiting_offline_payment")?.count ?? 0, note: "Manually recorded by the business, not verified by a payment provider. Amounts per currency." }
  },
})

defineCapability({
  name: "finance.reconciliation",
  returnsUntrustedContent: true,
  title: "Gateway reconciliation",
  description: "Compares online gateway payments with the provider's own records for a period and lists differences that need attention, newest first. Paged: count is every gateway payment in the period; pass next_cursor back as cursor for the next page (null on the last page). Offline payments are not part of this check (use finance.offline_summary and payments.records.list).",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true,
  input: z.object({ from: iso.optional(), to: iso.optional(), limit: z.number().int().min(1).max(100).default(50), cursor: z.string().max(40).optional().describe("next_cursor from the previous page") }).strict(),
  handler: async (ctx, i) => {
    const to = i.to ? new Date(i.to) : new Date(), from = i.from ? new Date(i.from) : new Date(to.getTime() - 30 * 864e5)
    const out = await reconcile(ctx.container, ctx.tenantId!, { from, to, limit: i.limit, offset: offsetFrom(i) })
    // Refunds recorded from the provider portal and not yet confirmed: no effect on the order until a person confirms them.
    return { ...out, pending_external_refunds: await pendingExternalRefunds(ctx.container, ctx.tenantId!) }
  },
})

defineCapability({
  name: "finance.marketplace",
  returnsUntrustedContent: true,
  title: "Marketplace earnings and commissions",
  description: "Marketplace figures for a period: as a participating merchant (sales through marketplaces, commission charged, net earnings) and, for marketplace operators, commissions and vendor payables by settlement status. Payouts are not enabled; nothing here moves money.",
  action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true,
  input: z.object({ period: Period.optional(), from: iso.optional(), to: iso.optional(), environment: z.enum(["production", "sandbox"]).default("production") }).strict(),
  handler: async (ctx, i) => {
    const t = await tenantOf(ctx)
    const f = await filtersOf(ctx, i)
    return { period: periodView(f), environment: f.environment, as_participant: await merchantMarketplaceSales(ctx.container, f), as_operator: t.mode === "marketplace" ? await commissionsReport(ctx.container, { ...f, tenantId: undefined, marketplaceId: t.id } as any) : null }
  },
})

defineCapability({
  name: "website.status",
  title: "Website status",
  description: "Whether the website is published, its address, the theme customers see (published_theme_id) and the draft's theme (theme_id, draft_theme_id; theme_change_unpublished when they differ), last publication, whether the draft has unpublished changes (a theme switch counts), and published_state (live, unpublished = taken offline, never_published).",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => websiteStatus(ctx.container, ctx.tenantId!),
})
