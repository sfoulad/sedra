/**
 * Header navigation and footer link groups (pure, unit-tested).
 *
 * - A merchant's own header menu (website `navigation.header`) is always kept as it is. The one item the Sedra starter
 *   draft adds by itself ("Contact", /#contact) is not a merchant choice: with nothing else in the menu, the store's active
 *   categories from the real catalogue are shown, nested as the catalogue nests them, and that starter item stays last.
 * - No duplicate links: the same address is listed once, and "Shop" (/products) is never repeated.
 * - Footer links the merchant configured are grouped under Help or Policies by what they point at.
 */
import { loc, type Locale } from "./i18n"

/**
 * Render-time link rule for configuration-driven links (defence in depth, WS-01): a store path, #anchor, https, mailto or tel.
 * Anything else (javascript:, data:, //host, /\host) is rendered as "#", whatever a stored configuration says.
 */
export const safeHref = (h: unknown): string => {
  const v = String(h ?? "").trim()
  if (/^\/(?![\/\\])[^\\\s]*$/.test(v) || /^#/.test(v) || /^https:\/\//i.test(v) || /^(mailto|tel):/i.test(v)) return v
  return "#"
}
export type NavNode = { label: string; href: string; children: NavNode[] }
export const STARTER_HREF = "/#contact"
/**
 * How many top-level items fit the inline header menu (from 1180 px, where the header is at most 1088 px wide): an estimate of each
 * item's width (name capped at 12 characters, then an ellipsis) against the room left beside the logo, search, language, Account
 * and cart. The rest go under "More"; the phone menu lists them all. Worst case (every name 12+ characters): three items.
 */
export const NAV_BUDGET = 540
const itemWidth = (label: string) => Math.min([...label].length, 12) * 8.5 + 28
export function visibleCount(labels: string[], shop: string, more: string): number {
  let used = itemWidth(shop)
  for (let i = 0; i < labels.length; i++) {
    used += itemWidth(labels[i])
    const rest = labels.length - i - 1
    if (used + (rest ? itemWidth(more) + 14 : 0) > NAV_BUDGET) return i
  }
  return labels.length
}
const MAX_DEPTH = 3

const tx = (l: Locale, v: { en?: string; ar?: string } | null | undefined) => (v ? (l === "ar" ? v.ar || v.en : v.en || v.ar) ?? "" : "")

/** Active categories as a tree (parents first, the catalogue's order kept). A category whose parent is not in the list is top level. Cycle-safe. */
export function categoryTree(cats: any[] | null | undefined, locale: Locale): NavNode[] {
  const list = (cats ?? []).filter((c) => c && typeof c.id === "string" && (c.name || c.name_ar))
  const ids = new Set(list.map((c) => c.id))
  const kids = new Map<string, any[]>()
  const top: any[] = []
  for (const c of list) {
    if (c.parent_category_id && ids.has(c.parent_category_id) && c.parent_category_id !== c.id) kids.set(c.parent_category_id, [...(kids.get(c.parent_category_id) ?? []), c])
    else top.push(c)
  }
  const build = (c: any, depth: number, seen: Set<string>): NavNode => ({
    label: loc(locale, c.name, c.name_ar),
    href: `/products?category=${c.id}`,
    children: depth >= MAX_DEPTH ? [] : (kids.get(c.id) ?? []).filter((k) => !seen.has(k.id)).map((k) => build(k, depth + 1, new Set([...seen, k.id]))),
  })
  return top.map((c) => build(c, 1, new Set([c.id])))
}

/** Every category id at or below `id` (a category page lists its sub-categories' products too). */
export function descendantIds(cats: any[] | null | undefined, id: string): string[] {
  const out = [id]
  for (let i = 0; i < out.length && out.length < 200; i++) for (const c of cats ?? []) if (c?.parent_category_id === out[i] && !out.includes(c.id)) out.push(c.id)
  return out
}

const dedupe = (nodes: NavNode[]): NavNode[] => {
  const seen = new Set<string>(["/products"])
  const out: NavNode[] = []
  for (const n of nodes) {
    if (!n.href || seen.has(n.href)) continue
    seen.add(n.href)
    out.push({ ...n, children: dedupe(n.children) })
  }
  return out
}

/** The header menu: the merchant's links when there are any of their own, else the catalogue's categories (then the starter item). */
export function headerNav(site: any, categories: any[] | null | undefined, locale: Locale): { items: NavNode[]; auto: boolean } {
  const configured: NavNode[] = (site?.navigation?.header ?? []).map((n: any) => ({ label: tx(locale, n.label), href: safeHref(n.href), children: [] })).filter((n: NavNode) => n.label && n.href)
  const own = configured.filter((n) => n.href !== STARTER_HREF)
  if (own.length) return { items: dedupe(configured), auto: false }
  const tree = categoryTree(categories, locale)
  return tree.length ? { items: dedupe([...tree, ...configured]), auto: true } : { items: dedupe(configured), auto: false }
}

const POLICY = /(terms|privacy|refund|return|shipping|deliver(y|ies)-?polic|polic(y|ies)|cookie|legal|warranty|exchange)/i
const POLICY_AR = /(الشروط|الخصوصية|الاسترجاع|الإرجاع|الاستبدال|سياسة|السياسات|الشحن|الضمان)/
/** The platform legal pages every storefront links (kept equal to LEGAL_LINKS in the backend's website-content.ts). */
export const MANDATORY_LEGAL = [
  { href: "https://sedra.one/terms", label: { en: "Terms of service", ar: "شروط الخدمة" } },
  { href: "https://sedra.one/privacy", label: { en: "Privacy policy", ar: "سياسة الخصوصية" } },
]
const legalKey = (h: string) => String(h).trim().toLowerCase().replace(/\/+$/, "").replace(/^https:\/\/www\.sedra\.one/, "https://sedra.one")

/**
 * The terms, privacy and refund links shown with the cart and checkout, whatever the website design holds. Only pages
 * that exist are linked: the merchant's own footer link or page, else Sedra's platform terms and privacy (there is no
 * platform refund page, so a store without one of its own gets no refund link).
 */
const LEGAL: Array<{ test: RegExp; platform?: { href: string; en: string; ar: string } }> = [
  { test: /terms|الشروط/i, platform: { href: "https://sedra.one/terms", en: "Sedra terms", ar: "شروط سيدرا" } },
  { test: /privacy|الخصوصية/i, platform: { href: "https://sedra.one/privacy", en: "Sedra privacy", ar: "خصوصية سيدرا" } },
  { test: /refund|return|exchange|الاسترجاع|الإرجاع|الاستبدال/i },
]
export function legalLinks(site: any, locale: Locale): NavNode[] {
  const out: NavNode[] = []
  for (const { test, platform } of LEGAL) {
    const link = (site?.navigation?.footer ?? []).find((n: any) => n.href && tx(locale, n.label) && (test.test(n.href) || test.test(n.label?.en ?? "") || test.test(n.label?.ar ?? "")))
    const page = link ? null : (site?.pages ?? []).find((p: any) => p.sections?.some((s: any) => !s.hidden) && (test.test(p.slug) || test.test(p.title?.en ?? "") || test.test(p.title?.ar ?? "")))
    if (link) out.push({ label: tx(locale, link.label), href: String(link.href), children: [] })
    else if (page) out.push({ label: tx(locale, page.title) || page.slug, href: `/pages/${page.slug}`, children: [] })
    else if (platform) out.push({ label: platform[locale === "ar" ? "ar" : "en"], href: platform.href, children: [] })
  }
  return dedupe(out)
}

export type FooterLinks = { shop: NavNode[]; help: NavNode[]; policies: NavNode[] }

/** Footer link groups. `shop` is the store's top-level categories (at most `shopMax`); the merchant's footer links go to Help or Policies. */
export function footerGroups(site: any, categories: any[] | null | undefined, locale: Locale, shopMax = 5): FooterLinks {
  const links: NavNode[] = (site?.navigation?.footer ?? []).map((n: any) => ({ label: tx(locale, n.label), href: safeHref(n.href), children: [] })).filter((n: NavNode) => n.label && n.href)
  // Defence in depth (WS-05): the platform's terms and privacy pages are always linked, even from a stored configuration that lacks them.
  for (const m of MANDATORY_LEGAL) if (!links.some((n) => legalKey(n.href) === legalKey(m.href))) links.push({ label: m.label[locale === "ar" ? "ar" : "en"], href: m.href, children: [] })
  const isPolicy = (n: NavNode) => POLICY.test(n.href) || POLICY.test(n.label) || POLICY_AR.test(n.label)
  const tops = categoryTree(categories, locale).slice(0, shopMax).map((n) => ({ ...n, children: [] }))
  return { shop: dedupe(tops), help: dedupe(links.filter((n) => !isPolicy(n))), policies: dedupe(links.filter(isPolicy)) }
}
