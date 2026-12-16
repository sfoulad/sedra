/**
 * Campaign overlay rendering (D5): the resolver's campaign slot (site.campaign) as a light, mobile-first layer.
 * - slot "top": the campaign announcement replaces the site announcement bar while the campaign is live;
 * - slot "after_hero": a compact banner (at most 140 px tall on a 375 px screen) and then up to 8 featured products;
 * - accent: overrides --accent only when white or near-black text reaches 4.5:1 on it, with that text colour.
 * Nothing is rendered, and no CSS is added, without a live campaign: sites without one are byte-identical.
 * No client JavaScript, no animation, no images outside the Sedra media library.
 */
import type { Child, FC } from "hono/jsx"
import type { Locale } from "./i18n"
import { ProductCard, type Ctx } from "./views"
import { Pic, Sections, tx } from "./site"

export type Campaign = { id: string; overlay: any; starts_at: string; ends_at: string; on_accent?: string | null }

/* WCAG 2.2 contrast (the storefront shares no code with Core; same formula as lib/foulad/themes/contrast.ts). */
const ch = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
const lum = (hex: string) => { const n = parseInt(hex.slice(1), 16); return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255) }
export const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
const HEX = /^#[0-9a-fA-F]{6}$/
/** White or near-black text for a background, or null when neither reaches 4.5:1. */
export function textOn(bg: string): string | null {
  if (!HEX.test(bg)) return null
  const w = contrast(bg, "#ffffff"), d = contrast(bg, "#111111")
  return Math.max(w, d) < 4.5 ? null : w >= d ? "#ffffff" : "#111111"
}

/**
 * The campaign to show now: the slot's record while now is inside [starts_at, ends_at) (Core checks too; this guards
 * a cached site response), or any record in a campaign preview.
 */
export function liveCampaign(c: Campaign | null | undefined, now = Date.now(), preview = false): Campaign | null {
  if (!c || !c.overlay) return null
  if (preview) return c
  const s = Date.parse(c.starts_at), e = Date.parse(c.ends_at)
  return Number.isFinite(s) && Number.isFinite(e) && s <= now && now < e ? c : null
}

/** CSS for a live campaign only (accent override, on-accent text, the two slots). */
export function campaignCss(c: Campaign, themeAccent: string | undefined) {
  const accent = c.overlay?.accent && textOn(c.overlay.accent) ? c.overlay.accent : null
  const on = textOn(accent ?? themeAccent ?? "#2563eb") ?? "#111111"
  // With an override, the theme's derived accent tokens follow it: text on the accent, and accent-as-text falls back
  // to the body text colour (always readable).
  return `:root{${accent ? `--accent:${accent};--on-accent:${on};--accent-ink:var(--text);` : ""}--cmp-on:${on}}
.bar.cmp-bar{background:var(--accent);color:var(--cmp-on);font-weight:600;font-size:14px;line-height:1.4;padding:8px 16px}
.badge,.btn.accent,.sec.bg-accent{color:var(--cmp-on)}
.cmp-slot{margin:12px 0 8px}
.cmp-banner{display:flex;align-items:center;gap:12px;max-height:140px;overflow:hidden;padding:12px 14px;border-radius:var(--radius);background:color-mix(in srgb,var(--accent) 9%,var(--bg));border-inline-start:4px solid var(--accent);color:var(--text)}
.cmp-banner img{width:72px;height:72px;object-fit:cover;border-radius:calc(var(--radius) / 2);flex:none}
.cmp-banner .cmp-text{min-width:0;flex:1}
.cmp-banner h2{font-size:17px;line-height:1.3;margin:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.cmp-banner p{margin:2px 0 0;font-size:14px;line-height:1.35;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden}
.cmp-banner .btn{flex:none;min-height:44px;padding:10px 14px;background:var(--accent);color:var(--cmp-on)}
.cmp-featured{margin-top:12px}.cmp-featured h2{font-size:18px;margin:0 0 8px}
@media (min-width:761px){.cmp-banner{padding:14px 20px}.cmp-banner h2{font-size:20px}}`
}

/** Slot "top": the campaign announcement (replaces the site's announcement bar while live). */
export const CampaignBar: FC<{ c: Campaign; l: Locale }> = ({ c, l }) => {
  const text = tx(l, c.overlay?.announcement)
  return text ? <div class="bar cmp-bar" role="note">{text}</div> : null
}

/** Slot "after_hero": the compact banner and the featured products (none when there are no products to show). */
export const CampaignSlot: FC<{ ctx: Ctx; c: Campaign; products: any[] }> = ({ ctx, c, products }) => {
  const l = ctx.locale
  const b = c.overlay?.banner
  const f = c.overlay?.featured
  const img = typeof b?.image_url === "string" && b.image_url.startsWith("https://media.sedra.one/") ? b.image_url : null
  const href = typeof b?.cta?.href === "string" && /^\/(products|categories)\b/.test(b.cta.href) ? b.cta.href : null
  if (!b && !(f && products.length)) return null
  return (
    <div class="cmp-slot" data-campaign={c.id}>
      {b ? (
        <section class="cmp-banner" aria-label={tx(l, b.title)}>
          {img ? <Pic src={img} alt="" sizes="72px" /> : null}
          <div class="cmp-text">
            <h2>{tx(l, b.title)}</h2>
            {b.subtitle ? <p>{tx(l, b.subtitle)}</p> : null}
          </div>
          {href && b.cta ? <a class="btn" href={href}>{tx(l, b.cta.label)}</a> : null}
        </section>
      ) : null}
      {f && products.length ? (
        <section class="block cmp-featured">
          <h2>{tx(l, f.title) || ctx.t.featured}</h2>
          <div class="rail">{products.slice(0, 8).map((p) => <ProductCard p={p} ctx={ctx} rail />)}</div>
        </section>
      ) : null}
    </div>
  )
}

/** The product query for the featured products: the merchant's pick, a category, or the newest in stock (up to 8). */
export function featuredQuery(c: Campaign): { ids?: string[]; category_id?: string; limit: number; order?: string } | null {
  const f = c.overlay?.featured
  if (!f) return null
  const ids = Array.isArray(f.product_ids) ? f.product_ids.filter((x: unknown) => typeof x === "string").slice(0, 8) : []
  if (ids.length) return { ids, limit: 8 }
  if (f.source === "category" && typeof f.category_id === "string") return { category_id: f.category_id, limit: 8, order: "-created_at" }
  // newest_in_stock (and any other source without a pick): the newest products, filtered to available ones.
  return { limit: 16, order: "-created_at" }
}
/** Products shown in the featured rail: available ones only (sold-out items are never featured). */
export const inStock = (ps: any[]) => ps.filter((p) => { const v = p.variants?.[0]; return !(v?.manage_inventory && Number(v.inventory_quantity ?? 0) <= 0) }).slice(0, 8)

/**
 * Home sections with the after_hero slot: right after the first section when it is the hero, otherwise first.
 * `products` is keyed by the index in `sections` (as Sections expects).
 */
export const SectionsWithCampaign: FC<{ ctx: Ctx; sections: any[]; products: Record<number, any[]>; categories?: any[]; services?: any[]; slot: Child }> = ({ ctx, sections, products, categories, services, slot }) => {
  const at = sections[0]?.type === "hero" ? 1 : 0
  const rest: Record<number, any[]> = {}
  for (const [k, v] of Object.entries(products)) if (Number(k) >= at) rest[Number(k) - at] = v
  return (
    <>
      {at ? <Sections ctx={ctx} sections={sections.slice(0, at)} products={products} categories={categories} services={services} /> : null}
      {slot}
      <Sections ctx={ctx} sections={sections.slice(at)} products={rest} categories={categories} services={services} lead={-1} />
    </>
  )
}

/** True when a campaign preview token was sent but no campaign came back: the storefront then clears its cookie. */
export const campaignPreviewCookieStale = (token: string | undefined | null, site: { campaign?: unknown } | null | undefined) => !!token && !site?.campaign
