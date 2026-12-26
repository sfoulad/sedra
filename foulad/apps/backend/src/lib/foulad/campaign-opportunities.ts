import { z } from "zod"
import { ContainerRegistrationKeys, generateEntityId } from "@medusajs/framework/utils"
import { CAMPAIGN_MODULE } from "../../modules/campaign"
import { COMMERCE_CALENDAR_MODULE } from "../../modules/commerce-calendar"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { addDays, localDate, zonedToUtc } from "./booking/time"
import { Recurrence, occurrencesIn, preferencesOf, upcoming, windowOf, type UpcomingItem } from "./calendar"
import { LIMITS, Overlay, createCampaign, onAccent, packOf, type CampaignActor, type PackT } from "./campaigns"
import { TenantScope } from "./scope"
import { isTestBusiness } from "./test-business"
import { tenantInventory } from "./capabilities/inventory"
import { productPerformance, websiteStatus } from "./capabilities/intelligence"
import { getCapability } from "./registry"
import { notifyUsers, recipientsFor } from "./push"
import { resolveNotificationActions } from "./notification-meta"

/**
 * Campaign opportunities (D6): the marketing specialist's deterministic recommendation. For each upcoming calendar
 * occurrence that matches the business's preferences and is inside its lead days, the daily job builds ONE proposal
 * from the business's own data, read through the existing reports (stock, best sellers, preferences, promotions,
 * website status) and a curated campaign pack:
 *
 * - inventory: products in stock (an out-of-stock product is never proposed; untracked stock is reported as such);
 * - sales: best sellers of the last 90 days, plus last year's event window when there were orders;
 * - finance: an offer only up to the merchant's max_discount_pct (unset or 0 = no offer; Sedra has no cost prices,
 *   so the margin is reported as unknown);
 * - manager: priority from the event tier, the days left and readiness (website published, products available);
 * - marketing: pack, accent, at most 8 product ids, en/ar copy from the pack (or a curated template), window, objective.
 *
 * Every line cites evidence ids. Nothing is invented (no availability, margins, statistics, testimonials or
 * forecasts), nothing is published, no discount is created and no customer is messaged. One notification is sent at
 * creation and one reminder the day before at 10:00 business time if the opportunity is still open or its campaign
 * is not scheduled; both are exactly-once across workers (insert ... on conflict do nothing, and a conditional
 * update ... where notified_d1_at is null). No AI runs here, and it works with the Living Office flags off.
 */
type C = any

export const SPECIALIST = "marketing" as const
export const OPPORTUNITY_STATUSES = ["open", "dismissed", "converted", "expired"] as const
export type OpportunityStatus = (typeof OPPORTUNITY_STATUSES)[number]
export const SALES_LOOKBACK_DAYS = 90
export const REMINDER_LOCAL_TIME = "10:00"
const SYSTEM_ACTOR = { type: "system", id: "sedra-campaign-opportunities" }
const iso = (d: any) => (d ? new Date(d).toISOString() : null)
const svcOf = (c: C) => c.resolve(CAMPAIGN_MODULE)
const pgOf = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
type L = { en: string; ar: string }
const cut = (s: string, max: number) => { const cp = Array.from(s); return cp.length <= max ? s : cp.slice(0, max - 1).join("") + "…" }

/* ------------------------------------------------------------------ pure parts (unit-tested) */

export type Availability = "in_stock" | "untracked" | "out_of_stock"
export type ProductStock = { product_id: string; title: string; created_at: string | null; availability: Availability; available_quantity: number | null }
export type Seller = { product_id: string | null; units: number }

/**
 * Stock per published product from the inventory report rows (tenant locations only) and the variants'
 * manage_inventory: in stock when a tracked variant has units available; untracked when a variant does not track
 * stock (and none is in stock); otherwise out of stock.
 */
export function stockOf(products: Array<{ id: string; title: string; status?: string; created_at?: any; variants?: Array<{ id: string; manage_inventory?: boolean | null }> }>, rows: Array<{ product_id: string; variant_id: string; available_quantity: number }>): ProductStock[] {
  const avail = new Map<string, number>()
  for (const r of rows) avail.set(r.variant_id, (avail.get(r.variant_id) ?? 0) + Math.max(0, Number(r.available_quantity) || 0))
  return products.filter((p) => (p.status ?? "published") === "published").map((p) => {
    const vs = p.variants ?? []
    const tracked = vs.filter((v) => v.manage_inventory !== false)
    const qty = tracked.reduce((s, v) => s + (avail.get(v.id) ?? 0), 0)
    const untracked = vs.some((v) => v.manage_inventory === false)
    const availability: Availability = qty > 0 ? "in_stock" : untracked ? "untracked" : "out_of_stock"
    return { product_id: p.id, title: p.title, created_at: p.created_at ? new Date(p.created_at).toISOString() : null, availability, available_quantity: availability === "untracked" ? null : qty }
  })
}

export type PickedProduct = { product_id: string; title: string; availability: Exclude<Availability, "out_of_stock">; available_quantity: number | null; units_90d: number | null; units_last_year: number | null; reasons: string[]; evidence: string[] }

/**
 * At most 8 available products: best sellers of the last 90 days first (by units), then last year's event sellers,
 * then the newest available products. Out-of-stock products are never picked.
 */
export function pickProducts(stock: ProductStock[], top90: Seller[], lastYear: Seller[] | null, max: number = LIMITS.featured_max_products): { picked: PickedProduct[]; top_sellers_out_of_stock: number } {
  const byId = new Map(stock.map((s) => [s.product_id, s]))
  const units = (list: Seller[] | null) => { const m = new Map<string, number>(); for (const s of list ?? []) if (s.product_id) m.set(s.product_id, (m.get(s.product_id) ?? 0) + s.units); return m }
  const u90 = units(top90), uLy = units(lastYear)
  const available = (id: string) => { const s = byId.get(id); return !!s && s.availability !== "out_of_stock" }
  const order: string[] = []
  const push = (id: string) => { if (!order.includes(id) && available(id)) order.push(id) }
  ;[...u90.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).forEach(([id]) => push(id))
  ;[...uLy.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).forEach(([id]) => push(id))
  ;[...stock].sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") || a.product_id.localeCompare(b.product_id)).forEach((s) => push(s.product_id))
  const picked = order.slice(0, max).map((id) => {
    const s = byId.get(id)!
    const reasons: string[] = [], evidence: string[] = ["inventory"]
    if ((u90.get(id) ?? 0) > 0) { reasons.push("top_seller_90d"); evidence.push("sales_90d") }
    if ((uLy.get(id) ?? 0) > 0) { reasons.push("sold_last_year_event"); evidence.push("sales_last_year") }
    if (!reasons.length) reasons.push("newest_available")
    reasons.push(s.availability === "untracked" ? "stock_not_tracked" : "in_stock")
    return { product_id: id, title: s.title, availability: s.availability as PickedProduct["availability"], available_quantity: s.available_quantity, units_90d: u90.get(id) ?? null, units_last_year: lastYear ? (uLy.get(id) ?? null) : null, reasons, evidence }
  })
  const top_sellers_out_of_stock = [...u90.entries()].filter(([id, n]) => n > 0 && byId.has(id) && !available(id)).length
  return { picked, top_sellers_out_of_stock }
}

/**
 * Priority (deterministic): tier 1/2/3 scores 3/2/1; 7 days or fewer left adds 2, 14 or fewer adds 1; a business
 * that is not ready yet (website unpublished, or no product available) adds 1 because it needs to start earlier.
 * high ≥ 4, medium 2-3, low ≤ 1.
 */
export function priorityOf(tier: number, daysLeft: number, ready: boolean): { priority: "high" | "medium" | "low"; score: number } {
  const score = (tier <= 1 ? 3 : tier === 2 ? 2 : 1) + (daysLeft <= 7 ? 2 : daysLeft <= 14 ? 1 : 0) + (ready ? 0 : 1)
  return { priority: score >= 4 ? "high" : score >= 2 ? "medium" : "low", score }
}

/** Which upcoming occurrences get an opportunity: inside the lead days, at least one day ahead, not cancelled, from the
 * business's chosen countries (its own country only while it never set preferences), one per event (home country first). */
export function eligibleOccurrences(items: UpcomingItem[], prefs: { countries: string[]; home_country: string; is_default: boolean }): UpcomingItem[] {
  const countries = prefs.is_default ? [prefs.home_country] : prefs.countries
  const out = new Map<string, UpcomingItem>()
  const rank = (i: UpcomingItem) => (i.country === prefs.home_country ? 0 : 1 + countries.indexOf(i.country))
  for (const i of items) {
    if (!i.occurrence_id || !i.in_lead_window || i.days_until < 1 || i.status === "cancelled" || !countries.includes(i.country)) continue
    const k = `${i.event_key}:${i.starts_on}`
    const cur = out.get(k)
    if (!cur || rank(i) < rank(cur)) out.set(k, i)
  }
  return [...out.values()]
}

/** The pack the calendar suggests for an event (the first one Sedra ships), or null. */
export function packFor(item: Pick<UpcomingItem, "suggested_packs">): PackT | null {
  for (const ref of item.suggested_packs ?? []) {
    const [id, v] = ref.split("@")
    const p = packOf(id, v ? Number(v) : null)
    if (p) return p
  }
  return null
}

/** Curated bilingual copy for an event without a pack: the event's own name, no claims, no prices. */
export function templateOverlay(name: { en?: string; ar?: string }) {
  const en = name.en ?? name.ar ?? "", ar = name.ar ?? name.en ?? ""
  return {
    announcement: { en: cut(`${en}: our picks for you`, LIMITS.announcement_max_chars), ar: cut(`${ar}: مختاراتنا لكم`, LIMITS.announcement_max_chars) },
    banner: { title: { en: cut(en, 60), ar: cut(ar, 60) }, cta: { label: { en: "Shop the picks", ar: "تسوّق المختارات" }, href: "/products" } },
    featured: { title: { en: cut(`${en} picks`, 60), ar: cut(`مختارات ${ar}`, 60) }, source: "merchant_pick" as const, product_ids: [] as string[] },
  }
}

/** The draft overlay a conversion creates: the pack's (or template's) copy with the picked products. */
export function overlayFor(pack: PackT | null, name: { en?: string; ar?: string }, productIds: string[]) {
  const base: any = pack ? JSON.parse(JSON.stringify(pack.overlay)) : templateOverlay(name)
  base.featured = productIds.length ? { ...(base.featured ?? { source: "merchant_pick" }), source: "merchant_pick", product_ids: productIds.slice(0, LIMITS.featured_max_products) } : null
  return Overlay.parse(base)
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export type ProposalInput = {
  item: UpcomingItem
  stock: ProductStock[]
  top90: { from: string; to: string; environment: string; orders_considered: number; products: Seller[] }
  lastYear: { from: string; to: string; environment: string; orders_considered: number; products: Seller[] } | null
  maxDiscountPct: number | null
  activePromotions: number | null
  website: { published: boolean; theme_id: string | null }
  asOf: string
}

/** Builds the evidence and the proposal (pure). */
export function buildProposal(i: ProposalInput) {
  const { item } = i
  const name = item.name
  const pack = packFor(item)
  const lastYear = i.lastYear && i.lastYear.orders_considered > 0 ? i.lastYear : null
  const { picked, top_sellers_out_of_stock } = pickProducts(i.stock, i.top90.products, lastYear?.products ?? null)
  const inStock = i.stock.filter((s) => s.availability === "in_stock").length
  const untracked = i.stock.filter((s) => s.availability === "untracked").length
  const outOfStock = i.stock.filter((s) => s.availability === "out_of_stock").length
  const ready = i.website.published && picked.length > 0
  const pr = priorityOf(item.tier, item.days_until, ready)
  const max = i.maxDiscountPct && i.maxDiscountPct > 0 ? i.maxDiscountPct : null
  const overlay = overlayFor(pack, name, picked.map((p) => p.product_id))
  const accent = overlay.accent ?? null

  const evidence: any[] = [
    { id: "calendar", source: "calendar.upcoming", summary: `${name.en ?? name.ar} in ${item.country} on ${item.starts_on}${item.ends_on !== item.starts_on ? ` to ${item.ends_on}` : ""} (${item.status}), ${item.days_until} days away, tier ${item.tier}, lead ${item.lead_days} days`, data: { occurrence_id: item.occurrence_id, event_key: item.event_key, country: item.country, starts_on: item.starts_on, ends_on: item.ends_on, status: item.status, tier: item.tier, days_until: item.days_until, lead_days: item.lead_days }, as_of: i.asOf },
    { id: "inventory", source: "reports.inventory", summary: `${i.stock.length} published products: ${inStock} in stock, ${untracked} with stock not tracked, ${outOfStock} out of stock`, data: { published_products: i.stock.length, in_stock: inStock, untracked, out_of_stock: outOfStock }, as_of: i.asOf },
    { id: "sales_90d", source: "reports.product_performance", summary: i.top90.orders_considered ? `${plural(i.top90.orders_considered, "order", "orders")} in the last ${SALES_LOOKBACK_DAYS} days` : `No orders in the last ${SALES_LOOKBACK_DAYS} days`, data: { from: i.top90.from, to: i.top90.to, environment: i.top90.environment, orders_considered: i.top90.orders_considered, top: i.top90.products.filter((p) => p.product_id).slice(0, 10) }, as_of: i.asOf },
    ...(lastYear ? [{ id: "sales_last_year", source: "reports.product_performance", summary: `${plural(lastYear.orders_considered, "order", "orders")} during ${name.en ?? name.ar} last year`, data: { from: lastYear.from, to: lastYear.to, environment: lastYear.environment, orders_considered: lastYear.orders_considered, top: lastYear.products.filter((p) => p.product_id).slice(0, 10) }, as_of: i.asOf }] : []),
    { id: "preferences", source: "calendar.preferences.get", summary: max ? `Maximum discount set to ${max}%` : "No maximum discount set (0%)", data: { max_discount_pct: i.maxDiscountPct ?? 0 }, as_of: i.asOf },
    ...(max ? [{ id: "promotions", source: "promotions.list", summary: i.activePromotions == null ? "Promotions could not be read" : `${plural(i.activePromotions, "active promotion", "active promotions")}`, data: { active: i.activePromotions }, as_of: i.asOf }] : []),
    { id: "website", source: "website.status", summary: i.website.published ? "Website published" : "Website not published yet", data: { published: i.website.published, theme_id: i.website.theme_id }, as_of: i.asOf },
    pack
      ? { id: "pack", source: "campaigns.packs.list", summary: `Pack ${pack.id}@${pack.version}`, data: { ref: `${pack.id}@${pack.version}`, locale_first: pack.locale_first, accent_options: pack.accent_options }, as_of: i.asOf }
      : { id: "pack", source: "curated_template", summary: "Curated bilingual template (no pack for this event yet)", data: { ref: null }, as_of: i.asOf },
  ]

  const sellers = picked.filter((p) => p.reasons.includes("top_seller_90d")).length
  const lySellers = picked.filter((p) => p.reasons.includes("sold_last_year_event")).length
  const lines: Array<{ key: string; specialist: string; text: L; evidence: string[] }> = [
    {
      key: "inventory", specialist: "inventory", evidence: ["inventory"],
      text: {
        en: `${plural(picked.length, "available product", "available products")} proposed (${inStock} in stock, ${untracked} with stock not tracked).${top_sellers_out_of_stock ? ` ${plural(top_sellers_out_of_stock, "best seller is", "best sellers are")} out of stock and left out.` : ""}${picked.length ? "" : " Nothing is available to feature yet."}`,
        ar: `اقترحنا ${picked.length} من المنتجات المتوفرة (${inStock} متوفر في المخزون، ${untracked} بلا تتبع للمخزون).${top_sellers_out_of_stock ? ` ${top_sellers_out_of_stock} من الأكثر مبيعاً نفد من المخزون فلم نقترحه.` : ""}${picked.length ? "" : " لا يوجد منتج متوفر لعرضه بعد."}`,
      },
    },
    {
      key: "sales", specialist: "sales", evidence: ["sales_90d", ...(lastYear ? ["sales_last_year"] : [])],
      text: sellers || lySellers
        ? { en: `${sellers} of them ${sellers === 1 ? "is a best seller" : "are best sellers"} of the last ${SALES_LOOKBACK_DAYS} days${lastYear ? `; ${lySellers} sold during this event last year` : ""}.`, ar: `${sellers} منها من الأكثر مبيعاً في آخر ${SALES_LOOKBACK_DAYS} يوماً${lastYear ? `، و${lySellers} بيعت في هذه المناسبة العام الماضي` : ""}.` }
        : { en: `No sales to rank by${i.top90.orders_considered ? " among available products" : ` in the last ${SALES_LOOKBACK_DAYS} days`}: the newest available products are proposed.`, ar: `لا توجد مبيعات للترتيب حسبها${i.top90.orders_considered ? " بين المنتجات المتوفرة" : ` في آخر ${SALES_LOOKBACK_DAYS} يوماً`}: اقترحنا أحدث المنتجات المتوفرة.` },
    },
    {
      key: "finance", specialist: "finance", evidence: max ? ["preferences", "promotions"] : ["preferences"],
      text: max
        ? { en: `An offer of up to ${max}% (your maximum) is possible. Sedra has no cost prices, so the margin is unknown. No discount is created.`, ar: `يمكن تقديم عرض حتى ${max}٪ (الحد الأقصى الذي حددته). لا تتوفر أسعار التكلفة في سيدرا، لذا الهامش غير معروف. لن يُنشأ أي خصم.` }
        : { en: "No offer proposed: your maximum discount is not set.", ar: "لا نقترح عرضاً: لم تحدد حداً أقصى للخصم." },
    },
    {
      key: "manager", specialist: "manager", evidence: ["calendar", "website", "inventory"],
      text: { en: `Priority ${pr.priority}: ${item.days_until} days left${i.website.published ? "" : "; publish your website before scheduling"}${picked.length ? "" : "; add stock to feature products"}.`, ar: `الأولوية ${pr.priority === "high" ? "عالية" : pr.priority === "medium" ? "متوسطة" : "منخفضة"}: بقي ${item.days_until} يوماً${i.website.published ? "" : "؛ انشر موقعك قبل الجدولة"}${picked.length ? "" : "؛ أضف مخزوناً لعرض المنتجات"}.` },
    },
    {
      key: "marketing", specialist: SPECIALIST, evidence: ["calendar", "pack"],
      text: { en: `${pack ? `Use the ${pack.name.en ?? pack.id} pack` : "Use a short bilingual announcement"}${accent ? ` with the ${accent} accent` : ""}, a compact banner and ${plural(picked.length, "featured product", "featured products")}; your design stays as it is.`, ar: `${pack ? `استخدم باقة ${pack.name.ar ?? pack.id}` : "استخدم إعلاناً قصيراً بالعربية والإنجليزية"}${accent ? ` مع اللون ${accent}` : ""} وشريطاً مختصراً و${picked.length} من المنتجات المختارة؛ يبقى تصميمك كما هو.` },
    },
  ]

  const proposal = {
    version: 1,
    event: { key: item.event_key, name, country: item.country, starts_on: item.starts_on, ends_on: item.ends_on, status: item.status, tier: item.tier },
    window: { starts_at: item.starts_at, ends_at: item.ends_at, timezone: item.timezone },
    objective: { en: `Make your available products easy to find for ${name.en ?? name.ar}`, ar: `اجعل منتجاتك المتوفرة سهلة الوصول في ${name.ar ?? name.en}` },
    priority: { level: pr.priority, score: pr.score, rule: "tier 1/2/3 = 3/2/1; ≤7 days +2, ≤14 days +1; not ready +1; high ≥4, medium 2-3, low ≤1", evidence: ["calendar", "website", "inventory"] },
    lines,
    products: picked,
    offer: max ? { type: "percentage", up_to_pct: max, margin: "unknown", created: false, evidence: ["preferences", "promotions"] } : null,
    pack: pack ? { id: pack.id, version: pack.version } : null,
    theme: { current_theme_id: i.website.theme_id, keep_design: true, accent, on_accent: accent ? onAccent(accent) : null, evidence: ["website", "pack"] },
    overlay,
  }
  return { evidence, proposal, priority: pr.priority }
}

/* ------------------------------------------------------------------ reading the business's data */

const ctxOf = (c: C, tenantId: string) => ({ container: c, tenantId, vendorId: null, actor: SYSTEM_ACTOR, channel: "test", requestId: `opp-${tenantId}` }) as any

async function stockFor(c: C, tenantId: string, only?: string[]): Promise<ProductStock[]> {
  const ctx = ctxOf(c, tenantId)
  const ids = (await TenantScope.productIds(c, tenantId)).filter((id) => !only || only.includes(id))
  if (!ids.length) return []
  const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["id", "title", "status", "created_at", "variants.id", "variants.manage_inventory"], filters: { id: ids } })
  const rows = await tenantInventory(ctx)
  return stockOf(data as any[], rows)
}

async function salesFor(c: C, tenantId: string, env: "production" | "sandbox", from: Date, to: Date) {
  const r = await productPerformance(ctxOf(c, tenantId), from, to, 100, "units", env)
  // Incomplete sales figures are never read as "nothing sold": this business is skipped this run.
  if (r.completeness === "incomplete") throw new FouladError("unavailable", "Sales figures are incomplete")
  return { from: from.toISOString(), to: to.toISOString(), environment: env, orders_considered: r.orders_considered, products: r.products.map((p: any) => ({ product_id: p.product_id, units: p.units })) }
}

async function lastYearWindow(c: C, tenantId: string, item: UpcomingItem) {
  const [ev] = await c.resolve(COMMERCE_CALENDAR_MODULE).listCalendarEvents({ key: item.event_key, tenant_id: item.source === "merchant" ? tenantId : null }, { take: 1 })
  if (!ev) return null
  const r = Recurrence.safeParse(ev.recurrence)
  if (!r.success) return null
  const [d] = occurrencesIn(r.data, Number(item.starts_on.slice(0, 4)) - 1)
  return d ? windowOf({ ...d, timezone: item.timezone }) : null
}

async function activePromotions(c: C, tenantId: string): Promise<number | null> {
  try {
    const cap = getCapability("promotions.list")
    if (!cap) return null
    const rows = (await cap.handler(ctxOf(c, tenantId), {})) as any[]
    return rows.filter((p) => p.status === "active").length
  } catch { return null }
}

/* ------------------------------------------------------------------ the job */

async function notifyOpportunity(c: C, row: any, kind: "open" | "reminder", campaignId: string | null = null) {
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(row.tenant_id)
  const p = row.proposal ?? {}
  const name = p.event?.name?.en ?? p.event?.name?.ar ?? row.event_key
  const when = p.event?.starts_on ?? localDate(new Date(row.starts_at), row.timezone)
  const title = kind === "open" ? `${t.name}: ${name} is coming` : `${t.name}: ${name} starts tomorrow`
  const body = kind === "open"
    ? `A campaign proposal for ${name} (${when}) is ready, built from your stock and sales. Review it, then turn it into a draft campaign or dismiss it.`
    : campaignId ? `Your ${name} campaign is not scheduled yet. Review and schedule it, or cancel it.` : `The ${name} campaign proposal is still open. Turn it into a draft campaign or dismiss it.`
  return notifyUsers(c, await recipientsFor(c, row.tenant_id), {
    title, body, severity: kind === "reminder" ? "warning" : "info",
    data: { type: "campaign_opportunity", opportunity_id: row.id, tenant_id: row.tenant_id, event_key: row.event_key, status: kind, specialist: SPECIALIST, ...(campaignId ? { campaign_id: campaignId } : {}) },
  })
}

/**
 * Builds the business's opportunities for today. Idempotent and safe across workers: a row is inserted only once per
 * (business, occurrence), and only the worker whose insert succeeded sends the notification.
 */
export async function buildOpportunitiesFor(c: C, tenantId: string, now = new Date()) {
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  if (t.status !== "active") return { created: 0, skipped: "business_suspended" }
  const prefs = await preferencesOf(c, tenantId)
  const up = await upcoming(c, tenantId, {}, now)
  const items = eligibleOccurrences(up.items, prefs)
  if (!items.length) return { created: 0 }
  const existing = await svcOf(c).listCampaignOpportunities({ tenant_id: tenantId, occurrence_id: items.map((i) => i.occurrence_id!) }, { take: 200, select: ["occurrence_id"] })
  const have = new Set(existing.map((e: any) => e.occurrence_id))
  const todo = items.filter((i) => !have.has(i.occurrence_id))
  if (!todo.length) return { created: 0 }

  const env = isTestBusiness(t) ? "sandbox" : "production"
  const [stock, top90, site] = await Promise.all([
    stockFor(c, tenantId),
    salesFor(c, tenantId, env, new Date(+now - SALES_LOOKBACK_DAYS * 86400_000), now),
    websiteStatus(c, tenantId).catch(() => ({ published: false, theme_id: null }) as any),
  ])
  const max = prefs.max_discount_pct ?? null
  const promos = max && max > 0 ? await activePromotions(c, tenantId) : null
  let created = 0
  for (const item of todo) {
    const ly = await lastYearWindow(c, tenantId, item)
    const lastYear = ly && +ly.ends_at <= +now ? await salesFor(c, tenantId, env, ly.starts_at, ly.ends_at) : null
    const { evidence, proposal, priority } = buildProposal({ item, stock, top90, lastYear, maxDiscountPct: max, activePromotions: promos, website: { published: !!site.published, theme_id: site.theme_id ?? null }, asOf: now.toISOString() })
    const r = await pgOf(c).raw(
      `insert into "foulad_campaign_opportunity" ("id", "tenant_id", "occurrence_id", "event_key", "country", "specialist", "status", "priority", "starts_at", "ends_at", "timezone", "evidence", "proposal", "created_at", "updated_at")
       values (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?::jsonb, ?::jsonb, now(), now()) on conflict do nothing returning *`,
      [generateEntityId(undefined, "campopp"), tenantId, item.occurrence_id, item.event_key, item.country, SPECIALIST, priority, new Date(item.starts_at), new Date(item.ends_at), item.timezone, JSON.stringify(evidence), JSON.stringify(proposal)])
    const row = r.rows?.[0]
    if (!row) continue // another worker created it (and notifies)
    created++
    await notifyOpportunity(c, row, "open")
    await pgOf(c).raw(`update "foulad_campaign_opportunity" set "notified_open_at" = now() where "id" = ? and "notified_open_at" is null`, [row.id])
  }
  return { created }
}

const UNSCHEDULED = ["draft", "pending_approval", "failed"]

/**
 * The day-before reminder at 10:00 business time (or the first run after it, before the event starts): only for an
 * opportunity still open, or converted to a campaign that is not scheduled. Exactly once: the conditional update
 * claims it, and only the worker whose update matched sends it.
 */
export async function sendDayBeforeReminders(c: C, now = new Date()) {
  const rows = await svcOf(c).listCampaignOpportunities({ status: ["open", "converted"], notified_d1_at: null, starts_at: { $gt: now, $lte: new Date(+now + 2 * 86400_000) } }, { take: 500 })
  let sent = 0
  for (const o of rows) {
    const startsOn = o.proposal?.event?.starts_on ?? localDate(new Date(o.starts_at), o.timezone)
    if (+now < +zonedToUtc(addDays(startsOn, -1), REMINDER_LOCAL_TIME, o.timezone)) continue
    let campaignId: string | null = null
    if (o.status === "converted") {
      const [cp] = o.campaign_id ? await svcOf(c).listCampaigns({ id: o.campaign_id, tenant_id: o.tenant_id }, { take: 1, select: ["id", "state"] }) : []
      if (!cp || !UNSCHEDULED.includes(cp.state)) continue
      campaignId = cp.id
    }
    const claim = await pgOf(c).raw(`update "foulad_campaign_opportunity" set "notified_d1_at" = now(), "updated_at" = now() where "id" = ? and "notified_d1_at" is null and "status" = ? and "deleted_at" is null returning "id"`, [o.id, o.status])
    if (!claim.rows?.length) continue
    await notifyOpportunity(c, o, "reminder", campaignId)
    sent++
  }
  return sent
}

/** Open opportunities whose event ended expire; their pending notification actions are cleared. */
export async function expireOpportunities(c: C, now = new Date()) {
  const r = await pgOf(c).raw(`update "foulad_campaign_opportunity" set "status" = 'expired', "updated_at" = now() where "status" = 'open' and "ends_at" <= ? and "deleted_at" is null returning "id"`, [now])
  const ended = await pgOf(c).raw(`select "id", "campaign_id" from "foulad_campaign_opportunity" where "status" = 'converted' and "ends_at" <= ? and "ends_at" > ? and "deleted_at" is null`, [now, new Date(+now - 7 * 86400_000)])
  const refs = [...(r.rows ?? []).map((x: any) => `campaign_opportunity:${x.id}`), ...(ended.rows ?? []).filter((x: any) => x.campaign_id).map((x: any) => `campaign_schedule:${x.campaign_id}`)]
  await resolveNotificationActions(c, refs)
  return r.rows?.length ?? 0
}

/**
 * One run: once a day (per process; idempotent across processes) every active business's opportunities are built;
 * every run expires ended ones and sends due day-before reminders. One business's failure never stops the others.
 */
export async function runOpportunityTick(c: C, now = new Date(), opts: { build?: boolean } = {}) {
  const out = { businesses: 0, created: 0, reminders: 0, expired: 0, errors: 0 }
  const warn = (e: any) => { out.errors++; try { c.resolve("logger")?.warn?.(`[sedra-campaign-opportunities] ${e?.message ?? e}`) } catch {} }
  if (opts.build !== false) {
    const tenants = await c.resolve(TENANT_MODULE).listTenants({ status: "active" }, { take: 5000, select: ["id"] })
    for (const t of tenants) {
      try { out.created += (await buildOpportunitiesFor(c, t.id, now)).created; out.businesses++ } catch (e) { warn(e) }
    }
  }
  try { out.expired = await expireOpportunities(c, now) } catch (e) { warn(e) }
  try { out.reminders = await sendDayBeforeReminders(c, now) } catch (e) { warn(e) }
  return out
}

/* ------------------------------------------------------------------ app and assistant operations */

export function opportunityView(o: any, now = new Date(), campaignState: string | null = null) {
  const p = o.proposal ?? {}
  const today = localDate(now, o.timezone)
  return {
    id: o.id, status: o.status, priority: o.priority, specialist: o.specialist,
    occurrence_id: o.occurrence_id, event: p.event ?? { key: o.event_key, country: o.country },
    starts_at: iso(o.starts_at), ends_at: iso(o.ends_at), timezone: o.timezone,
    days_until: p.event?.starts_on ? Math.round((Date.parse(`${p.event.starts_on}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400_000) : null,
    objective: p.objective ?? null, lines: p.lines ?? [], products: p.products ?? [], offer: p.offer ?? null, pack: p.pack ?? null, theme: p.theme ?? null,
    overlay: p.overlay ?? null, priority_rule: p.priority ?? null, evidence: o.evidence ?? [],
    campaign_id: o.campaign_id ?? null, campaign_state: o.campaign_id ? campaignState : null,
    decided_by: o.decided_by ?? null, decided_at: iso(o.decided_at), dismiss_reason: o.dismiss_reason ?? null,
    notified_open_at: iso(o.notified_open_at), notified_d1_at: iso(o.notified_d1_at), created_at: iso(o.created_at), updated_at: iso(o.updated_at),
  }
}

async function campaignStates(c: C, tenantId: string, rows: any[]) {
  const ids = [...new Set(rows.map((r) => r.campaign_id).filter(Boolean))]
  if (!ids.length) return new Map<string, string>()
  const cps = await svcOf(c).listCampaigns({ id: ids, tenant_id: tenantId }, { take: ids.length, select: ["id", "state"] })
  return new Map<string, string>(cps.map((x: any) => [x.id, x.state]))
}

/** One opportunity of this business; another business's id reads as not found. */
export async function opportunityOf(c: C, tenantId: string, id: string) {
  const [o] = await svcOf(c).listCampaignOpportunities({ id, tenant_id: tenantId }, { take: 1 })
  if (!o) throw new FouladError("not_found", "Campaign opportunity not found")
  return o
}

export const ListInput = z.object({ status: z.array(z.enum(OPPORTUNITY_STATUSES)).max(4).optional(), limit: z.number().int().min(1).max(100).default(50) }).strict()
export async function listOpportunities(c: C, tenantId: string, q: z.infer<typeof ListInput>) {
  const rows = await svcOf(c).listCampaignOpportunities({ tenant_id: tenantId, status: q.status?.length ? q.status : ["open"] }, { take: q.limit ?? 50, order: { starts_at: "ASC" } })
  const states = await campaignStates(c, tenantId, rows)
  return rows.map((r: any) => opportunityView(r, new Date(), states.get(r.campaign_id) ?? null))
}
export async function opportunityViewOf(c: C, tenantId: string, id: string) {
  const o = await opportunityOf(c, tenantId, id)
  return opportunityView(o, new Date(), (await campaignStates(c, tenantId, [o])).get(o.campaign_id) ?? null)
}

export const DismissInput = z.object({ id: z.string().max(60), reason: z.string().trim().max(300).optional() }).strict()
/** The merchant does not want this proposal. Repeating it is harmless; a converted or expired one cannot be dismissed. */
export async function dismissOpportunity(c: C, tenantId: string, input: z.infer<typeof DismissInput>, by: string) {
  const o = await opportunityOf(c, tenantId, input.id)
  if (o.status === "dismissed") return opportunityViewOf(c, tenantId, o.id)
  if (o.status !== "open") throw new FouladError("conflict", `A ${o.status} opportunity cannot be dismissed`, { reason: "invalid_state", status: o.status })
  const r = await pgOf(c).raw(`update "foulad_campaign_opportunity" set "status" = 'dismissed', "decided_by" = ?, "decided_at" = now(), "dismiss_reason" = ?, "updated_at" = now() where "id" = ? and "tenant_id" = ? and "status" = 'open' and "deleted_at" is null returning "id"`, [by, input.reason ?? null, o.id, tenantId])
  if (!r.rows?.length) throw new FouladError("conflict", "The opportunity changed since you read it. Read it again.", { reason: "state_changed" })
  await resolveNotificationActions(c, [`campaign_opportunity:${o.id}`])
  return opportunityViewOf(c, tenantId, o.id)
}

export const ConvertInput = z.object({ id: z.string().max(60), title: z.string().trim().min(1).max(120).optional() }).strict()
/**
 * Turns the proposal into a DRAFT campaign through the campaigns' own create path (same checks, same audit). Stock is
 * checked again first: a product that sold out since the proposal is left out. Nothing is scheduled or published.
 * Serialised per opportunity, so two conversions never create two campaigns; repeating it returns the same campaign.
 */
export async function convertOpportunity(c: C, tenantId: string, input: z.infer<typeof ConvertInput>, actor: CampaignActor) {
  return pgOf(c).transaction(async (trx: any) => {
    await trx.raw("select pg_advisory_xact_lock(hashtext(?))", [`sedra-campaign-opportunity:${input.id}`])
    const [o] = (await trx.raw(`select * from "foulad_campaign_opportunity" where "id" = ? and "tenant_id" = ? and "deleted_at" is null`, [input.id, tenantId])).rows
    if (!o) throw new FouladError("not_found", "Campaign opportunity not found")
    if (o.status === "converted" && o.campaign_id) return { opportunity: opportunityView(o, new Date(), (await campaignStates(c, tenantId, [o])).get(o.campaign_id) ?? null), campaign_id: o.campaign_id, dropped_out_of_stock: [], replayed: true }
    if (o.status !== "open") throw new FouladError("conflict", `A ${o.status} opportunity cannot be converted`, { reason: "invalid_state", status: o.status })
    const p = o.proposal ?? {}
    const proposed: string[] = (p.products ?? []).map((x: any) => x.product_id)
    const now = await stockFor(c, tenantId, proposed)
    const ok = new Set(now.filter((s) => s.availability !== "out_of_stock").map((s) => s.product_id))
    const keep = proposed.filter((id) => ok.has(id))
    const dropped = proposed.filter((id) => !ok.has(id))
    const pack = p.pack ? packOf(p.pack.id, p.pack.version) : null
    const overlay = overlayFor(pack, p.event?.name ?? {}, keep)
    const cp = await createCampaign(c, tenantId, { title: input.title ?? (p.event?.name?.en ? `${p.event.name.en} ${String(p.event.starts_on ?? "").slice(0, 4)}`.trim() : undefined), ...(pack ? { pack_id: pack.id, pack_version: pack.version } : {}), occurrence_id: o.occurrence_id, overlay }, actor)
    await trx.raw(`update "foulad_campaign_opportunity" set "status" = 'converted', "campaign_id" = ?, "decided_by" = ?, "decided_at" = now(), "updated_at" = now() where "id" = ?`, [cp.id, `${actor.type}:${actor.id}`, o.id])
    await resolveNotificationActions(c, [`campaign_opportunity:${o.id}`])
    const row = { ...o, status: "converted", campaign_id: cp.id, decided_by: `${actor.type}:${actor.id}`, decided_at: new Date() }
    return { opportunity: opportunityView(row, new Date(), cp.state), campaign_id: cp.id, dropped_out_of_stock: dropped }
  })
}
