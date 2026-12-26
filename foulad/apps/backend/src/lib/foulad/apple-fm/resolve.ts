import { WEBSITE_MODULE } from "../../../modules/website"
import { BOOKING_MODULE } from "../../../modules/booking"
import { PLATFORM_MEDIA_BASE } from "../themes/presets"
import type { DraftIssue } from "./safety"
import { toPointer } from "./safety"

/**
 * Tenant-aware checks of an AI draft (docs/contracts/apple-fm.md): images come only from the business's media
 * library, and every referenced product, category or service belongs to the business (and to the caller's vendor
 * seat). Unknown and foreign ids get the same issue, so another business's ids are never confirmed. Read only.
 */
type C = any
type Walk = (v: any, path: Array<string | number>, parentKey: string | null) => void
const walk = (root: unknown, fn: Walk) => {
  const go = (v: any, path: Array<string | number>, parentKey: string | null) => {
    fn(v, path, parentKey)
    if (Array.isArray(v)) v.forEach((x, i) => go(x, [...path, i], parentKey))
    else if (v && typeof v === "object") for (const k of Object.keys(v)) go(v[k], [...path, k], k)
  }
  go(root, [], null)
}

/**
 * Replaces media ids by the asset's URL: `image_media_id` -> `image_url`, and `media_id` -> `url` (gallery images).
 * Works on a deep copy. Unknown ids (or another business's) are issues.
 */
export async function resolveMediaIds(c: C, tenantId: string, value: unknown, base: Array<string | number> = []) {
  const copy = value == null ? value : JSON.parse(JSON.stringify(value))
  const refs: Array<{ obj: any; from: string; to: string; id: string; path: Array<string | number> }> = []
  walk(copy, (v, path) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return
    for (const [from, to] of [["image_media_id", "image_url"], ["media_id", "url"]] as const) if (typeof v[from] === "string") refs.push({ obj: v, from, to, id: v[from], path: [...path, from] })
  })
  const issues: DraftIssue[] = []
  if (!refs.length) return { value: copy, issues }
  const ids = [...new Set(refs.map((r) => r.id))]
  const assets: any[] = await c.resolve(WEBSITE_MODULE).listMediaAssets({ id: ids, tenant_id: tenantId }, { take: ids.length, select: ["id", "url"] })
  const byId = new Map(assets.map((a) => [a.id, a.url as string]))
  for (const r of refs) {
    const url = byId.get(r.id)
    if (!url) { issues.push({ pointer: toPointer([...base, ...r.path]), code: "unknown_media", message: "This image is not in the business's media library" }); continue }
    delete r.obj[r.from]
    r.obj[r.to] = url
  }
  return { value: copy, issues }
}

const IMAGE_KEYS = new Set(["image_url", "image_mobile_url", "logo_url", "logo_dark", "favicon_url"])
/** Image URLs in a value (image fields, and `url` of gallery images), with their paths. */
export function imageUrls(value: unknown) {
  const found: Array<{ url: string; path: Array<string | number> }> = []
  walk(value, (v, path) => {
    const key = path[path.length - 1]
    if (typeof v !== "string") return
    if (IMAGE_KEYS.has(String(key)) || (key === "url" && typeof path[path.length - 2] === "number" && path[path.length - 3] === "images")) found.push({ url: v, path })
  })
  return found
}

/** The original's URL candidates for a media URL (a size <base>-w<width>.webp belongs to <base>-o.<ext>). */
const mediaCandidates = (u: string) => { const m = /^(.*)-w\d{2,4}\.webp$/.exec(u); return m ? [u, `${m[1]}-o.jpg`, `${m[1]}-o.png`, `${m[1]}-o.webp`] : [u] }

/**
 * Image URLs must be the business's media library assets (or their sizes), or already be an image of its current
 * website (draft or published image fields), so existing content keeps working. Anything else is refused. Each URL
 * is looked up in the library by value (no listing).
 */
export async function imageUrlIssues(c: C, tenantId: string, value: unknown, existing: unknown[], base: Array<string | number> = []) {
  const known = new Set(existing.flatMap((x) => imageUrls(x).map((f) => f.url)))
  // The Sedra theme's own default photographs (platform-owned) are always allowed, so a Studio can restore a default.
  const unknown = imageUrls(value).filter((f) => !known.has(f.url) && !f.url.startsWith(PLATFORM_MEDIA_BASE))
  if (!unknown.length) return []
  const candidates = [...new Set(unknown.flatMap((f) => mediaCandidates(f.url)))]
  const assets: any[] = await c.resolve(WEBSITE_MODULE).listMediaAssets({ tenant_id: tenantId, url: candidates }, { take: candidates.length, select: ["url"] })
  const lib = new Set(assets.map((a) => a.url as string))
  // Images of the platform's licensed library (media.library.search) may be used by any business.
  const rest = candidates.filter((u) => !lib.has(u))
  if (rest.length) {
    const platform: any[] = (await c.resolve(WEBSITE_MODULE).listPlatformMedias?.({ url: rest, status: "active" }, { take: rest.length, select: ["url"] })) ?? []
    for (const a of platform) lib.add(a.url as string)
  }
  return unknown.filter((f) => !mediaCandidates(f.url).some((u) => lib.has(u))).map((f) => ({ pointer: toPointer([...base, ...f.path]), code: "url_not_in_media_library", message: "Images must come from the business's media library (use a media id)" }))
}

/** Whether an absolute URL is on the business's own website: its verified domains or its sedra.one address. */
export async function ownLinkTest(c: C, tenantId: string) {
  const domains: any[] = await c.resolve(WEBSITE_MODULE).listDomains({ tenant_id: tenantId, status: ["verified", "active"] }, { take: 50, select: ["hostname"] })
  const hosts = new Set(domains.map((d) => String(d.hostname).toLowerCase()))
  let own: string | null = null
  try { own = await (require("../website-address") as typeof import("../website-address")).websiteUrl(c, tenantId) } catch { /* no address */ }
  return (h: string) => {
    let u: URL
    try { u = new URL(h) } catch { return false }
    if (u.protocol !== "https:" || u.username || u.password || u.port) return false
    if (hosts.has(u.hostname.toLowerCase())) return true
    return !!own && (h === own || h.startsWith(`${own.replace(/\/$/, "")}/`) || h.startsWith(`${own.replace(/\/$/, "")}?`))
  }
}

/**
 * Links written by AI may point only to store paths ("/products", never "//host") or to the business's own website
 * (its verified domains and its sedra.one address). No mailto:, tel:, http: or other sites.
 */
export async function aiLinkIssues(c: C, tenantId: string, value: unknown, base: Array<string | number> = []) {
  const links: Array<{ href: string; path: Array<string | number> }> = []
  walk(value, (v, path) => { if (typeof v === "string" && path[path.length - 1] === "href") links.push({ href: v, path }) })
  const external = links.filter((l) => !(/^\/(?![\/\\])/.test(l.href) && !l.href.includes("\\")))
  if (!external.length) return []
  const ok = await ownLinkTest(c, tenantId)
  return external.filter((l) => !ok(l.href)).map((l) => ({ pointer: toPointer([...base, ...l.path]), code: "link_not_allowed", message: "AI links may point only to store pages (for example /products) or the business's own website" }))
}

/** Product, category and service references that are not the business's (or not the vendor seat's). */
export async function referenceIssues(ctx: { container: C; tenantId: string; vendorId?: string | null }, value: unknown, base: Array<string | number> = []) {
  const want = { product: [] as Array<{ id: string; path: Array<string | number> }>, category: [] as Array<{ id: string; path: Array<string | number> }>, service: [] as Array<{ id: string; path: Array<string | number> }> }
  walk(value, (v, path, parentKey) => {
    const key = String(path[path.length - 1])
    if (typeof v !== "string") return
    if (key === "category_id" || parentKey === "category_ids") want.category.push({ id: v, path })
    else if (parentKey === "product_ids") want.product.push({ id: v, path })
    else if (key === "service_id" || parentKey === "service_ids") want.service.push({ id: v, path })
  })
  const issues: DraftIssue[] = []
  if (!want.product.length && !want.category.length && !want.service.length) return issues
  // Loaded on use: scope.ts defines module links, which website.ts (and its many importers) must not load eagerly.
  const { scopedProductIds, tenantCategoryIds } = require("../scope") as typeof import("../scope")
  const flag = (list: typeof want.product, ok: Set<string>, what: string) => {
    for (const r of list) if (!ok.has(r.id)) issues.push({ pointer: toPointer([...base, ...r.path]), code: "unknown_reference", message: `Unknown ${what} in this business` })
  }
  if (want.product.length) flag(want.product, new Set(await scopedProductIds({ container: ctx.container, tenantId: ctx.tenantId, vendorId: ctx.vendorId ?? null })), "product")
  if (want.category.length) flag(want.category, new Set(await tenantCategoryIds(ctx.container, ctx.tenantId)), "category")
  if (want.service.length) {
    let ids: string[] = []
    try { ids = (await ctx.container.resolve(BOOKING_MODULE).listBookingServices({ tenant_id: ctx.tenantId, id: want.service.map((s) => s.id) }, { take: 500, select: ["id"] })).map((s: any) => s.id) } catch { /* bookings unavailable: every service id is unknown */ }
    flag(want.service, new Set(ids), "service")
  }
  return issues
}
