import crypto from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { WEBSITE_MODULE } from "../../modules/website"
import { tenantCategoryIds } from "./scope"
import { rateLimit } from "./rate-limit"
import { clientIpDetails } from "./client-ip"

type C = any

/**
 * Storefront cache version for one business (additive `cache_version` on GET /store/sedra/tenant?stamp=1 and in the live gate's `cache_version`).
 *
 * The storefront Worker puts it into its edge cache keys (public Store API reads and anonymous HTML), so any change
 * below produces new keys at once instead of waiting for TTLs. It changes when any of these change:
 * - the business record (settings, theme, content, checkout policy: `tenant.updated_at`);
 * - the website (published version, publish time, `updated_at`); the public website URL is added by the route;
 * - the PUBLISHED products in the storefront's sales channels: membership, product, variant, price, stocked quantity,
 *   image and option rows, including deletions (`deleted_at`) and hard deletes (counts and link hashes);
 * - the business's categories (the set of ids, their rows) and which products are in which category.
 *
 * Deliberately NOT covered: reserved quantities (orders must not show up as version changes; stock reserved by orders
 * shows within the storefront's normal TTLs), delivery options, payment methods, the verification badge and booking
 * services (all bounded by the storefront's TTLs; see docs/storefront.md).
 *
 * Public endpoint, so the stamp is bounded:
 * - memoised per business and sales channels for STAMP_TTL_MS in this process (LRU, at most STAMP_MEMO_MAX entries),
 *   single flight: concurrent requests share one computation; a business-record change skips the memo (it is in the key);
 * - at most STAMP_MAX_CONCURRENT computations at a time per process: when full, the previous value (even if older than
 *   the memo window) or null is returned;
 * - the query runs with a statement_timeout of STAMP_STATEMENT_TIMEOUT_MS; on timeout or any error it returns null.
 * GET /store/sedra/tenant computes the stamp only when asked (`?stamp=1`, see tenantRateLimit for its limits); otherwise `cache_version` is null.
 * Null also means the Worker does not cache HTML for that business.
 */
export const STAMP_TTL_MS = 10_000
export const STAMP_MEMO_MAX = 1000
export const STAMP_MAX_CONCURRENT = 2
export const STAMP_STATEMENT_TIMEOUT_MS = 1_500

type Entry = { at: number; p: Promise<string | null>; value?: string | null }
const memo = new Map<string, Entry>()
let running = 0

/** Exposed for tests. */
export function resetStampMemo() {
  memo.clear()
  running = 0
}

export function storefrontCacheVersion(c: C, tenant: { id: string; updated_at?: Date | string | null }, salesChannelIds: string[]): Promise<string | null> {
  const key = `${tenant.id}|${[...salesChannelIds].sort().join(",")}|${ts(tenant.updated_at)}`
  const hit = memo.get(key)
  if (hit) {
    // Least-recently-used order: a hit moves the entry to the end.
    memo.delete(key)
    memo.set(key, hit)
    if (Date.now() - hit.at < STAMP_TTL_MS) return hit.p
  }
  if (running >= STAMP_MAX_CONCURRENT) return Promise.resolve(hit?.value ?? null)
  running++
  const entry: Entry = { at: Date.now(), p: Promise.resolve(null), value: hit?.value }
  entry.p = computeStamp(c, tenant, salesChannelIds).then((v) => { entry.value = v; return v }).finally(() => { running-- })
  memo.delete(key)
  memo.set(key, entry)
  while (memo.size > STAMP_MEMO_MAX) memo.delete(memo.keys().next().value as string)
  return entry.p
}

async function computeStamp(c: C, tenant: { id: string; updated_at?: Date | string | null }, salesChannelIds: string[]): Promise<string | null> {
  try {
    const [catIds, sites] = await Promise.all([
      tenantCategoryIds(c, tenant.id),
      c.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: tenant.id }, { take: 1 }),
    ])
    const site = sites?.[0]
    const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const rows = await pg.transaction(async (trx: any) => {
      await trx.raw(`set local statement_timeout = ${STAMP_STATEMENT_TIMEOUT_MS}`)
      return (await trx.raw(STAMP_SQL, [salesChannelIds, catIds, catIds])).rows
    })
    const r = rows?.[0] ?? {}
    const parts = [
      ts(tenant.updated_at),
      site ? `${site.published_version ?? ""}|${ts(site.published_at)}|${ts(site.updated_at)}` : "-",
      [...catIds].sort().join(","),
      ...STAMP_COLUMNS.map((k) => (r[k] instanceof Date ? ts(r[k]) : String(r[k] ?? ""))),
    ]
    return crypto.createHash("sha256").update(parts.join(";")).digest("hex").slice(0, 16)
  } catch {
    return null
  }
}

/** Combines the stamp with values the route computes anyway (the public website URL, which follows the primary domain). */
export function withExtras(stamp: string | null, extras: Array<string | null | undefined>) {
  if (!stamp) return null
  return crypto.createHash("sha256").update([stamp, ...extras.map((x) => x ?? "")].join(";")).digest("hex").slice(0, 16)
}

/**
 * Limits for GET /store/sedra/tenant.
 *
 * - A read WITHOUT the stamp (every read the storefront Worker makes: page, cart, checkout, account, order, preview, and
 *   the reads after a POST) is cheap (point lookups) and is NEVER limited per shopper IP. Many shoppers share one address
 *   behind a carrier NAT or an office network; a per-IP count would 429 them at checkout (owner decision c, PR 365). It
 *   only has a high per-publishable-key ceiling (TENANT_KEY_LIMIT a minute, per process), which no normal store reaches
 *   and which bounds abuse of the key. The ceiling counts UNSIGNED reads only: a signed Worker read is exempt, so a flood
 *   by anyone holding the public key cannot 429 the store's own live reads.
 * - A read WITH `?stamp=1` computes the catalog stamp (expensive, bounded by the memo, the concurrency cap and the
 *   statement timeout) and keeps the per-IP limit (TENANT_RATE_LIMIT a minute), counted ONLY for requests that carry a
 *   valid storefront signature of the shopper's IP (SEDRA_STOREFRONT_IP_SECRET, at least 32 characters; clientIpDetails
 *   source "storefront_signed"). Unsigned stamp reads are never counted per IP (they all arrive from one egress address);
 *   the stamp's own bounds still apply to them. The Worker never asks for the stamp on this route.
 * Returns null when allowed.
 */
export const TENANT_RATE_LIMIT = 60
export const TENANT_KEY_LIMIT = 3000
type LimitedReq = { headers: Record<string, string | string[] | undefined>; ip?: string; socket?: { remoteAddress?: string } }
export function tenantRateLimit(req: LimitedReq, env: Record<string, string | undefined> = process.env, limiter = rateLimit, opts: { stamp?: boolean } = {}) {
  if (!req?.headers) return null
  const deny = (rl: { allowed: boolean; retryAfterMs?: number }) => (rl.allowed ? null : { retryAfterS: Math.ceil((rl.retryAfterMs ?? 60_000) / 1000) })
  const pk = String([req.headers["x-publishable-api-key"]].flat()[0] ?? "")
  // Signed Worker reads (valid HMAC of the shopper IP, which only holders of SEDRA_STOREFRONT_IP_SECRET can produce) never
  // count against the per-key ceiling: the key is public, so counting them would let anyone holding it push the store's
  // live tenant reads into 429. Verification is unchanged (clientIpDetails); only unsigned reads are counted.
  const signed = (env.SEDRA_STOREFRONT_IP_SECRET ?? "").length >= 32 ? clientIpDetails(req, env) : null
  const isSigned = signed?.source === "storefront_signed"
  if (pk && !isSigned) {
    const byKey = deny(limiter(`store-tenant-key:${pk}`, TENANT_KEY_LIMIT))
    if (byKey) return byKey
  }
  if (!opts.stamp || !isSigned) return null
  return deny(limiter(`store-tenant:${signed!.ip}`, TENANT_RATE_LIMIT))
}

const ts = (v: unknown) => (v ? String(new Date(v as any).getTime()) : "")

/** Order-independent hash of a set of rows (no sort needed). */
const setHash = (expr: string) => `coalesce(sum(hashtext(${expr})::bigint), 0)`

/**
 * Every subquery reads live rows only (`deleted_at is null`): Medusa's foreign-key indexes are partial on that
 * condition, so without it each subquery scans the whole platform. A deletion is still detected, through the row
 * counts and set hashes (a deleted row leaves the set).
 */
export const STAMP_COLUMNS = [
  "ch_t", "n_products", "p_h", "p_t", "v_t", "n_variants", "price_t", "n_prices", "stock_h", "n_levels",
  "img_t", "n_images", "vimg_h", "opt_t", "n_opt_links", "n_opt_values", "vo_h", "cat_h", "cat_t", "n_cats",
]

export const STAMP_SQL = `
with ch as (
  select psc.product_id, psc.updated_at as t
    from product_sales_channel psc where psc.sales_channel_id = any(?) and psc.deleted_at is null
), pr as (
  select distinct p.id, p.updated_at as t from product p join ch on ch.product_id = p.id
   where p.status = 'published' and p.deleted_at is null
), v as (
  select pv.id, pv.updated_at as t from product_variant pv where pv.product_id in (select id from pr) and pv.deleted_at is null
), prices as (
  select max(greatest(pvps.updated_at, x.updated_at)) as t, count(*) as n
    from product_variant_price_set pvps join price x on x.price_set_id = pvps.price_set_id and x.deleted_at is null
   where pvps.variant_id in (select id from v) and pvps.deleted_at is null
), stock as (
  select ${setHash("il.inventory_item_id || ':' || il.location_id || ':' || il.stocked_quantity")} as h, count(*) as n
    from product_variant_inventory_item pvii join inventory_level il on il.inventory_item_id = pvii.inventory_item_id and il.deleted_at is null
   where pvii.variant_id in (select id from v) and pvii.deleted_at is null
), images as (
  select max(i.updated_at) as t, count(*) as n from image i where i.product_id in (select id from pr) and i.deleted_at is null
), opt_links as (
  select ppo.product_option_id, ppo.updated_at as t
    from product_product_option ppo where ppo.product_id in (select id from pr) and ppo.deleted_at is null
), opt_values as (
  select pov.updated_at as t from product_option_value pov
   where pov.option_id in (select product_option_id from opt_links) and pov.deleted_at is null
)
select
  (select max(t) from ch) as ch_t,
  (select count(*) from pr) as n_products,
  (select ${setHash("id")} from pr) as p_h,
  (select max(t) from pr) as p_t,
  (select max(t) from v) as v_t,
  (select count(*) from v) as n_variants,
  (select t from prices) as price_t,
  (select n from prices) as n_prices,
  (select h from stock) as stock_h,
  (select n from stock) as n_levels,
  (select t from images) as img_t,
  (select n from images) as n_images,
  (select ${setHash("pvpi.variant_id || ':' || pvpi.image_id")} from product_variant_product_image pvpi
     where pvpi.variant_id in (select id from v) and pvpi.deleted_at is null) as vimg_h,
  (select greatest(
     (select max(t) from opt_links),
     (select max(po.updated_at) from product_option po where po.id in (select product_option_id from opt_links)),
     (select max(t) from opt_values))) as opt_t,
  (select count(*) from opt_links) as n_opt_links,
  (select count(*) from opt_values) as n_opt_values,
  (select ${setHash("pvo.variant_id || ':' || pvo.option_value_id")} from product_variant_option pvo where pvo.variant_id in (select id from v)) as vo_h,
  (select ${setHash("pcp.product_id || ':' || pcp.product_category_id")} from product_category_product pcp where pcp.product_id in (select id from pr)) as cat_h,
  (select max(pc.updated_at) from product_category pc where pc.id = any(?) and pc.deleted_at is null) as cat_t,
  (select count(*) from product_category pc where pc.id = any(?) and pc.deleted_at is null) as n_cats
`
