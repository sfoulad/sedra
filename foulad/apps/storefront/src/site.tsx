/**
 * Renders the website a business publishes from the Sedra app (shared engine, every merchant): sections,
 * pages, navigation, contact, social links. All merchant text is escaped by JSX; no raw HTML, no scripts.
 */
import type { FC } from "hono/jsx"
import { fmt, loc, money, type Locale } from "./i18n"
import { ProductCard, VerifiedBadge, cardLead, type Ctx } from "./views"
import { footerGroups, safeHref } from "./nav"
import { LogoImg } from "./logo"
import { appearanceOf } from "./appearance"
import { HERO_SIZES, imagePreload, responsiveSrcset, type ImagePreload } from "./image-sizes"
import { Art, isArt } from "./art"

/**
 * Website Studio hooks (docs/contracts/website-studio.md, proposed for Apple Build 17): on the Sedra theme every
 * editable region carries `data-sedra-id` (stable, survives reordering and theme switches) and `data-sedra-path` (the
 * JSON pointer of its value in the website configuration; a segment `@<id>` selects the array item with that id).
 * Other themes render without them, byte for byte as before.
 */
export const studio = (ctx: Ctx, id: string, path: string): Record<string, string> => (ctx.render?.design === "sedra" ? { "data-sedra-id": id, "data-sedra-path": path } : {})

export type L = { en?: string; ar?: string } | null | undefined
export const tx = (l: Locale, v: L) => (v ? (l === "ar" ? v.ar || v.en : v.en || v.ar) ?? "" : "")

const SOCIAL: Record<string, { en: string; ar: string }> = {
  instagram: { en: "Instagram", ar: "إنستغرام" }, x: { en: "X", ar: "إكس" }, facebook: { en: "Facebook", ar: "فيسبوك" },
  tiktok: { en: "TikTok", ar: "تيك توك" }, snapchat: { en: "Snapchat", ar: "سناب شات" }, youtube: { en: "YouTube", ar: "يوتيوب" },
  linkedin: { en: "LinkedIn", ar: "لينكدإن" }, whatsapp: { en: "WhatsApp", ar: "واتساب" },
}

/** Product ids/categories each product_collection section needs, so the route can fetch them up front. */
export function collectionsOf(sections: any[]) {
  return sections.map((s, i) => (s.type === "product_collection" ? { i, category_id: s.category_id, product_ids: s.product_ids, limit: s.limit ?? 12, inStockOnly: s.filter === "in_stock" } : null)).filter(Boolean) as { i: number; category_id?: string; product_ids?: string[]; limit: number; inStockOnly: boolean }[]
}

/**
 * The store's public contact: the rendered site configuration (Core already merged the central business profile into
 * it), else the business profile alone (an unpublished store's coming-soon page).
 */
export const contactOf = (ctx: Ctx): any => ctx.site?.contact ?? ctx.business?.contact ?? {}

/** The seller's legal identity from the central business profile (footer): legal name and commercial registration. Nothing when not entered. */
export const SellerIdentity: FC<{ ctx: Ctx }> = ({ ctx }) => {
  const b = ctx.business
  const name = tx(ctx.locale, b?.legal_name)
  if (!name && !b?.cr_number) return null
  const cr = b?.cr_number ? `${ctx.t.cr_short} ${b.cr_number}${b.cr_branch ? `-${b.cr_branch}` : ""}` : null
  return <p class="small seller-identity"><bdi>{[name, cr].filter(Boolean).join(" · ")}</bdi></p>
}

const Paras: FC<{ text: string }> = ({ text }) => <>{text.split(/\n{2,}/).map((p) => <p>{p.split("\n").map((line, j) => (j ? <><br />{line}</> : line))}</p>)}</>

export const Contact: FC<{ ctx: Ctx; title?: string }> = ({ ctx, title }) => {
  const c = contactOf(ctx)
  if (!c.email && !c.phone && !c.whatsapp && !c.address && !c.opening_hours) return null
  return (
    <section class="block contact">
      {title ? <h2>{title}</h2> : null}
      <ul class="plain">
        {c.address ? <li>{tx(ctx.locale, c.address)}</li> : null}
        {c.phone ? <li><a href={`tel:${c.phone.replace(/[^\d+]/g, "")}`}><bdi dir="ltr">{c.phone}</bdi></a></li> : null}
        {c.whatsapp ? <li><a href={`https://wa.me/${c.whatsapp.replace(/\D/g, "")}`} rel="noopener">{ctx.t.whatsapp} <bdi dir="ltr">{c.whatsapp}</bdi></a></li> : null}
        {c.email ? <li><a href={`mailto:${c.email}`}>{c.email}</a></li> : null}
        {c.opening_hours ? <li class="hours">{tx(ctx.locale, c.opening_hours)}</li> : null}
      </ul>
    </section>
  )
}

/** The store's contact actions (WhatsApp, call, email) and hours; null when the store published no contact details. */
export const ContactActions: FC<{ ctx: Ctx; about?: string }> = ({ ctx, about }) => {
  const c = contactOf(ctx)
  if (!c.whatsapp && !c.phone && !c.email) return c.opening_hours ? <p class="small muted">{ctx.t.hours}: <bdi>{tx(ctx.locale, c.opening_hours)}</bdi></p> : null
  const wa = c.whatsapp ? `https://wa.me/${c.whatsapp.replace(/\D/g, "")}${about ? `?text=${encodeURIComponent(fmt(ctx.t.whatsapp_order, about))}` : ""}` : null
  return (
    <div class="stack contact-actions">
      {wa ? <a class="btn" href={wa} rel="noopener">{ctx.t.message_whatsapp}</a> : null}
      <div class="row">
        {c.phone ? <a class="btn ghost" href={`tel:${c.phone.replace(/[^\d+]/g, "")}`}>{ctx.t.call} <bdi dir="ltr">{c.phone}</bdi></a> : null}
        {c.email ? <a class="btn ghost" href={`mailto:${c.email}`}>{ctx.t.email_us}</a> : null}
      </div>
      {c.opening_hours ? <p class="small muted">{ctx.t.hours}: <bdi>{tx(ctx.locale, c.opening_hours)}</bdi></p> : null}
    </div>
  )
}

/** A store with nothing to sell yet (SFX-04): its brand, a short promise and how to reach it. Never indexed. */
export const ComingSoon: FC<{ ctx: Ctx }> = ({ ctx }) => {
  const c = contactOf(ctx)
  const logo = ctx.site?.branding?.logo_url ?? ctx.business?.logo_url
  return (
    <section class="coming-soon" aria-labelledby="coming-soon">
      {logo ? <LogoImg appearance={appearanceOf(ctx.site)} logo={logo} logoDark={ctx.site?.branding?.logo_dark} followsBg alt="" cls="cs-logo" /> : null}
      <p class="cs-name"><bdi>{localizedName(ctx)}</bdi></p>
      <h1 id="coming-soon">{ctx.t.coming_soon}</h1>
      <p class="lead">{ctx.t.coming_soon_text}</p>
      {c.whatsapp || c.phone || c.email ? <p>{ctx.t.coming_soon_contact}</p> : null}
      <ContactActions ctx={ctx} />
    </section>
  )
}

/** Shown instead of buy, cart and checkout controls while the store cannot take payment (SFX-01). */
export const OrderingSoon: FC<{ ctx: Ctx; about?: string }> = ({ ctx, about }) => {
  const c = contactOf(ctx)
  const reachable = !!(c.whatsapp || c.phone || c.email)
  return (
    <section class="panel ordering-soon" aria-labelledby="ordering-soon">
      <h2 id="ordering-soon">{ctx.t.ordering_soon}</h2>
      <p>{reachable ? ctx.t.ordering_soon_contact : ctx.t.ordering_soon_later}</p>
      <ContactActions ctx={ctx} about={about} />
    </section>
  )
}

/**
 * Responsive image: optimised library images (<sha>-o.<ext>) get WebP sizes 480/960/1600 via srcset; imported
 * catalog photos too, once CATALOG_IMAGE_SIZES is on (see image-sizes.ts). The original is always the src.
 */
export const Pic: FC<{ src: string; alt?: string; sizes?: string; eager?: boolean; above?: boolean; low?: boolean; cls?: string }> = ({ src, alt, sizes, eager, above, low, cls }) => {
  const srcset = responsiveSrcset(src)
  // eager: the page's largest image (loaded at once, high priority). above: also on the first screen (loaded at once).
  return (
    <img src={src} alt={alt ?? ""} class={cls} loading={eager || above ? "eager" : "lazy"} decoding="async" {...(eager ? { fetchpriority: "high" } : low ? { fetchpriority: "low" } : {})}
      {...(srcset ? { srcset, sizes: sizes ?? "(max-width: 760px) 100vw, 1120px" } : {})} />
  )
}

/**
 * A photograph with separate crops: the wide desktop image and, when the section has one, the portrait mobile image
 * (art direction with <picture>). Both are replaceable media references in the website configuration; the browser picks
 * the width from the srcset. Decorative unless the merchant gives an alt text.
 */
export const Photo: FC<{ src: string; mobile?: string | null; alt?: string; eager?: boolean; sizes?: string }> = ({ src, mobile, alt, eager, sizes }) => {
  const ms = mobile ? responsiveSrcset(mobile) : null
  const ds = responsiveSrcset(src)
  return (
    <picture class="photo">
      {mobile ? <source media="(max-width: 760px)" srcset={ms ?? mobile} sizes="100vw" /> : null}
      <img src={src} alt={alt ?? ""} loading={eager ? "eager" : "lazy"} decoding="async" {...(eager ? { fetchpriority: "high" } : {})} {...(ds ? { srcset: ds, sizes: sizes ?? "(max-width: 760px) 100vw, 1120px" } : {})} />
    </picture>
  )
}

/** The feature icons: one line-icon set (24 px grid, 1.8 stroke) so they look the same on every device and match the header icons. */
const ICONS: Record<string, any> = {
  delivery: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7h11v9H3z" /><path d="M14 10h4l3 3v3h-7" /><circle cx="7" cy="17.5" r="1.7" /><circle cx="17" cy="17.5" r="1.7" /></svg>,
  pickup: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 9 1.5-5h13L20 9" /><path d="M4 9v11h16V9" /><path d="M4 9a3 3 0 0 0 5.3 1.9A3 3 0 0 0 14.7 10.9 3 3 0 0 0 20 9" /><path d="M10 20v-5h4v5" /></svg>,
  payment: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="2" /><path d="M3 10h18M7 15h4" /></svg>,
  quality: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="m8 12.5 3 3 5-6" /></svg>,
  gift: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="9" /><rect x="3" y="7" width="18" height="4" /><path d="M12 7v13" /><path d="M12 7c-2-3-5-3-5-1s3 1 5 1Zm0 0c2-3 5-3 5-1s-3 1-5 1Z" /></svg>,
  leaf: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 19c0-9 5-14 15-14 0 10-5 15-14 15" /><path d="M5 19c3-5 6-8 10-10" /></svg>,
  star: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3.5 2.7 5.5 6 .8-4.4 4.2 1.1 6-5.4-2.9-5.4 2.9 1.1-6-4.4-4.2 6-.8Z" /></svg>,
  heart: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20s-7-4.35-7-10a4 4 0 0 1 7-2.65A4 4 0 0 1 19 10c0 5.65-7 10-7 10Z" /></svg>,
  clock: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>,
  shield: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 20 6v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6Z" /><path d="m9 12 2 2 4-4" /></svg>,
  chat: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16v11H9l-5 4Z" /></svg>,
  location: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s-7-6-7-11a7 7 0 0 1 14 0c0 5-7 11-7 11Z" /><circle cx="12" cy="10" r="2.5" /></svg>,
  coffee: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 9h11v6a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4Z" /><path d="M16 10h2a2 2 0 0 1 0 4h-2M8 3v2M12 3v2" /></svg>,
  sparkle: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z" /></svg>,
}

/** CSS classes for a section's shared style options (background, alignment, spacing, width, animation). */
const cls = (s: any, base: string) => {
  const st = s.style ?? {}
  return [base, "sec", st.background && st.background !== "default" ? `bg-${st.background}` : "", st.align ? `al-${st.align}` : "", st.spacing ? `sp-${st.spacing}` : "", st.width === "full" ? "w-full" : "", st.animation && st.animation !== "none" ? `anim anim-${st.animation}` : ""].filter(Boolean).join(" ")
}
const Btn: FC<{ cta: any; l: Locale; ghost?: boolean }> = ({ cta, l, ghost }) => (cta ? <a class={`btn${ghost ? " ghost" : ""}`} href={safeHref(cta.href)}>{tx(l, cta.label)}</a> : null)

/** How to book while the web has no booking flow (SFX-20): WhatsApp (prefilled), else a call; nothing when neither exists. */
export const BookingAction: FC<{ ctx: Ctx; about?: string }> = ({ ctx, about }) => {
  const c = contactOf(ctx)
  if (c.whatsapp) return <a class="btn" href={`https://wa.me/${c.whatsapp.replace(/\D/g, "")}?text=${encodeURIComponent(fmt(ctx.t.whatsapp_book, about ?? localizedName(ctx)))}`} rel="noopener">{ctx.t.book_whatsapp}</a>
  if (c.phone) return <a class="btn" href={`tel:${c.phone.replace(/[^\d+]/g, "")}`}>{ctx.t.book_call} <bdi dir="ltr">{c.phone}</bdi></a>
  return null
}

/** A hero image drawn behind its text (every hero with an image except the split layout) and not hidden by a section background. */
const overlayHero = (s: any) => !!s.image_url && !s.image_mobile_url && (s.layout ?? "overlay") !== "split" && (!s.style?.background || s.style.background === "default")

/**
 * The section whose image is the page's likely largest contentful paint: the first of the first three sections that
 * shows an image on the first screen (a hero with an image, an image banner, a split, or products). That image loads at
 * once and at high priority instead of lazily. -1 when none.
 */
export function leadSectionIndex(sections: any[], products: Record<number, any[]>): number {
  for (let i = 0; i < Math.min(3, sections.length); i++) {
    const s = sections[i]
    if ((s.type === "hero" || s.type === "image_banner" || s.type === "split") && s.image_url) return i
    if (s.type === "product_collection" && (products[i] ?? []).some((p) => p.thumbnail)) return i
  }
  return -1
}

/** The head preload for the overlay hero image (the first such hero in the first three sections), or none. */
export function heroPreload(sections: any[]): ImagePreload[] {
  const s = sections.slice(0, 3).find((x) => x.type === "hero" && overlayHero(x))
  return s ? [imagePreload(s.image_url, HERO_SIZES)] : []
}

export const Sections: FC<{ ctx: Ctx; sections: any[]; products: Record<number, any[]>; categories?: any[]; services?: any[]; lead?: number; base?: string; offset?: number }> = ({ ctx, sections, products, categories, services, lead, base = "/home/sections", offset = 0 }) => {
  const leadAt = lead ?? leadSectionIndex(sections, products)
  return (
  <>
    {sections.map((s, i) => {
      const l = ctx.locale
      // A section the merchant hid in the Studio stays in the draft and the published configuration but is not rendered.
      if (s.hidden === true) return null
      const id = s.anchor ? { id: s.anchor } : {}
      const sid = s.id ? String(s.id) : `${base.startsWith("/pages") ? "page" : "home"}-${i + offset}`
      const sp = `${base}/${s.id ? `@${s.id}` : i + offset}`
      const at = studio(ctx, sid, sp)
      const el = (name: string) => studio(ctx, `${sid}:${name}`, `${sp}/${name}`)
      switch (s.type) {
        case "hero": {
          const art = ctx.render?.design === "sedra" && !s.image_url && s.layout !== "center" && isArt(ctx.site?.branding?.art) ? (ctx.site.branding.art as any) : null
          const layout = s.layout ?? (s.image_url ? "overlay" : "center")
          const text = (
            <div class="hero-text">
              {s.eyebrow ? <p class="eyebrow" {...el("eyebrow")}>{tx(l, s.eyebrow)}</p> : null}
              <h1 {...el("title")}>{tx(l, s.title) || ctx.tenant.name}</h1>
              {s.subtitle ? <p class="lead" {...el("subtitle")}>{tx(l, s.subtitle)}</p> : null}
              {s.cta || s.cta_secondary ? <div class="row ctas" {...el("cta")}><Btn cta={s.cta} l={l} /><Btn cta={s.cta_secondary} l={l} ghost /></div> : null}
            </div>
          )
          if (ctx.render?.design === "sedra" && s.image_url && !s.layout) return <section {...id} {...at} class={cls(s, "hero hero-photo")}>{text}<div class="photo-frame" {...studio(ctx, `${sid}:image`, `${sp}/image_url`)}><Photo src={s.image_url} mobile={s.image_mobile_url} alt={tx(l, s.image_alt)} eager /></div></section>
          if (art) return <section {...id} {...at} class={cls(s, "hero hero-art")}>{text}<Art kind={art} /></section>
          if (layout === "split" && s.image_url) return <section {...id} {...at} class={cls(s, "hero hero-split")}>{text}<Pic src={s.image_url} alt={tx(l, s.image_alt)} eager sizes="(max-width: 760px) 100vw, 560px" /></section>
          // An overlay image is a real <img> (responsive sources, high priority, preloaded in the head), not a CSS background.
          const img = overlayHero(s)
          const srcset = img ? responsiveSrcset(s.image_url) : null
          return (
            <section {...id} {...at} class={cls(s, `hero${s.image_url ? " with-image" : ""}${img ? " has-img" : ""}${layout === "center" ? " al-center" : ""}`)} style={s.image_url && !img ? `--hero:url("${encodeURI(s.image_url)}")` : undefined}>
              {img ? <img class="hero-bg" src={s.image_url} alt="" loading="eager" decoding="async" fetchpriority="high" {...(srcset ? { srcset, sizes: HERO_SIZES } : {})} /> : null}
              {text}
            </section>
          )
        }
        case "announcement":
          return <div {...id} {...at} class={cls(s, "alert info")}>{tx(l, s.text)}</div>
        case "product_collection": {
          const list = products[i] ?? []
          if (!list.length) return null
          return (
            <section {...id} {...at} class={cls(s, "block")}>
              <div class="sec-head"><h2 {...el("title")}>{tx(l, s.title) || ctx.t.featured}</h2>{s.cta ? <a class="more" href={safeHref(s.cta.href)}>{tx(l, s.cta.label)}</a> : null}</div>
              {s.subtitle ? <p class="muted">{tx(l, s.subtitle)}</p> : null}
              <div class={s.layout === "carousel" ? "rail" : "grid"}>{list.map((p, n) => <ProductCard p={p} ctx={ctx} rail={s.layout === "carousel"} lead={i === leadAt ? cardLead(n) : undefined} />)}</div>
            </section>
          )
        }
        case "category_grid": {
          const cats = (categories ?? []).filter((c: any) => !s.category_ids?.length || s.category_ids.includes(c.id)).slice(0, s.limit ?? 8)
          if (!cats.length) return null
          return (
            <section {...id} {...at} class={cls(s, "block")}>
              {s.title ? <h2 {...el("title")}>{tx(l, s.title)}</h2> : null}
              <div class="cats">{cats.map((c: any) => <a class="cat" href={`/products?category=${c.id}`}><bdi>{loc(l, c.name, c.name_ar)}</bdi></a>)}</div>
            </section>
          )
        }
        case "text":
          return <section {...id} {...at} class={cls(s, "block text")}>{s.title ? <h2 {...el("title")}>{tx(l, s.title)}</h2> : null}<Paras text={tx(l, s.body)} /></section>
        case "image_banner": {
          const img = s.image_mobile_url ? <div class="photo-frame" {...studio(ctx, `${sid}:image`, `${sp}/image_url`)}><Photo src={s.image_url} mobile={s.image_mobile_url} alt={tx(l, s.alt)} eager={i === leadAt} /></div> : <Pic src={s.image_url} alt={tx(l, s.alt)} eager={i === leadAt} />
          return (
            <section {...id} {...at} class={cls(s, "block banner")}>
              {s.href ? <a href={safeHref(s.href)} {...(s.image_mobile_url ? { "aria-label": tx(l, s.title) || tx(l, s.alt) || ctx.t.shop } : {})}>{img}</a> : img}
              {s.title ? <div class="banner-text"><h2>{tx(l, s.title)}</h2>{s.subtitle ? <p>{tx(l, s.subtitle)}</p> : null}</div> : null}
            </section>
          )
        }
        case "gallery":
          return (
            <section {...id} {...at} class={cls(s, "block")}>
              {s.title ? <h2 {...el("title")}>{tx(l, s.title)}</h2> : null}
              <div class={`gallery g-${s.layout ?? "grid"}`}>{(s.images ?? []).map((im: any) => <Pic src={im.url} alt={tx(l, im.alt)} sizes="(max-width: 760px) 50vw, 360px" />)}</div>
            </section>
          )
        case "features":
          return (
            <section {...id} {...at} class={cls(s, "block")}>
              {s.title ? <h2 {...el("title")}>{tx(l, s.title)}</h2> : null}
              <div class="features">{(s.items ?? []).map((it: any, j: number) => <div class="feature" {...studio(ctx, `${sid}:item-${j}`, `${sp}/items/${j}`)}>{it.icon ? <span class="ico" aria-hidden="true">{ICONS[it.icon] ?? ICONS.sparkle}</span> : null}<h2>{tx(l, it.title)}</h2>{it.text ? <p class="muted">{tx(l, it.text)}</p> : null}</div>)}</div>
            </section>
          )
        case "split":
          return (
            <section {...id} {...at} class={cls(s, `block split${s.image_side === "start" ? " img-start" : ""}`)}>
              <div class="split-text"><h2>{tx(l, s.title)}</h2>{s.text ? <Paras text={tx(l, s.text)} /> : null}<Btn cta={s.cta} l={l} /></div>
              <Pic src={s.image_url} alt={tx(l, s.image_alt)} sizes="(max-width: 760px) 100vw, 560px" eager={i === leadAt} />
            </section>
          )
        case "testimonials":
          return (
            <section {...id} {...at} class={cls(s, "block")}>
              {s.title ? <h2 {...el("title")}>{tx(l, s.title)}</h2> : null}
              <div class="quotes">{(s.items ?? []).map((q: any) => <figure class="quote"><blockquote>{tx(l, q.quote)}</blockquote><figcaption>{tx(l, q.author)}</figcaption></figure>)}</div>
            </section>
          )
        case "cta_band":
          return <section {...id} {...at} class={cls({ ...s, style: { background: "gradient", align: "center", ...(s.style ?? {}) } }, "block band")}><h2>{tx(l, s.title)}</h2>{s.text ? <p>{tx(l, s.text)}</p> : null}<Btn cta={s.cta} l={l} /></section>
        case "faq":
          return (
            <section {...id} {...at} class={cls(s, "block faq")}>
              <h2>{tx(l, s.title) || ctx.t.faq}</h2>
              {(s.items ?? []).map((it: any) => <details><summary>{tx(l, it.q)}</summary><Paras text={tx(l, it.a)} /></details>)}
            </section>
          )
        case "contact":
        case "locations":
          return <div {...id} {...at} class={cls(s, "")}><Contact ctx={ctx} title={tx(l, s.title) || ctx.t.contact_us} /></div>
        case "service_list": {
          const list = (services ?? []).filter((x: any) => !s.service_ids?.length || s.service_ids.includes(x.id)).slice(0, s.limit ?? 12)
          if (!list.length) return null
          return (
            <section {...id} {...at} class={cls(s, "block")}>
              <h2>{tx(l, s.title) || ctx.t.services}</h2>
              <ul class="services plain">
                {list.map((x: any) => (
                  <li class="service">
                    <span class="grow"><strong><bdi>{loc(l, x.name, x.name_ar)}</bdi></strong>{x.description || x.description_ar ? <span class="small muted" style="display:block"><bdi>{loc(l, x.description, x.description_ar)}</bdi></span> : null}</span>
                    {x.duration_min ? <span class="small muted">{fmt(ctx.t.minutes, Number(x.duration_min), ctx.locale)}</span> : null}
                    {x.price != null ? <span class="price">{money(Number(x.price), x.currency_code ?? ctx.tenant.currency_code ?? "bhd", l)}</span> : null}
                  </li>
                ))}
              </ul>
              <BookingAction ctx={ctx} />
            </section>
          )
        }
        case "booking_cta": {
          const svc = (services ?? []).find((x: any) => x.id === s.service_id)
          return <section {...id} {...at} class={cls(s, "block cta")}><h2>{tx(l, s.title)}</h2>{s.text ? <p>{tx(l, s.text)}</p> : null}<BookingAction ctx={ctx} about={svc ? loc(l, svc.name, svc.name_ar) : undefined} /></section>
        }
        default:
          return null
      }
    })}
  </>
  )
}

const FooterGroup: FC<{ title: string; links: { label: string; href: string }[] }> = ({ title, links }) => (links.length ? (
  <nav class="foot-col" aria-label={title}>
    <h2>{title}</h2>
    <ul>{links.map((n) => <li><a href={n.href}>{n.label}</a></li>)}</ul>
  </nav>
) : null)

/**
 * The compact footer: link groups under headings (Shop, Help, Policies, Business details). A group with nothing to show
 * is left out. Business details keep the legal identity (the seller's legal name and commercial registration, from the
 * approved central business profile: `ctx.business`), the verification badge, and the store's contact details and social
 * links (the profile's values win over the website's, Core merges them into `ctx.site`).
 */
const ICON = (d: string) => <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={d} /></svg>
const FOOT_ICONS = {
  phone: ICON("M5 4h3l2 5-2.5 1.5a11 11 0 0 0 6 6L15 14l5 2v3a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2Z"),
  whatsapp: ICON("M4 20l1.3-3.9A8 8 0 1 1 8 19L4 20Z"),
  email: ICON("M4 6h16v12H4zM4 7l8 6 8-6"),
}

/**
 * The Sedra theme's footer: the link groups fold away on phones (a native <details> per group, open on wide screens),
 * the contact details become one row of named icon buttons, and the legal identity (seller's legal name, CR, address)
 * stays in one small line, as on most modern stores. The same links and details as FooterSite, less height.
 */
const FooterCompact: FC<{ ctx: Ctx; shop: any[]; help: any[]; policies: any[] }> = ({ ctx, shop, help, policies }) => {
  const s = ctx.site
  const l = ctx.locale
  const c = contactOf(ctx)
  const showContact = s?.footer?.show_locations !== false
  const social = (s?.social ?? []).filter((x: any) => x?.url)
  const groups = [[ctx.t.footer_shop, shop], [ctx.t.footer_help, help], [ctx.t.footer_policies, policies]] as [string, any[]][]
  const contacts = showContact ? [
    c.phone ? { k: "phone", href: `tel:${c.phone.replace(/[^\d+]/g, "")}`, label: `${ctx.t.call} ${c.phone}` } : null,
    c.whatsapp ? { k: "whatsapp", href: `https://wa.me/${c.whatsapp.replace(/\D/g, "")}`, label: `${ctx.t.whatsapp} ${c.whatsapp}` } : null,
    c.email ? { k: "email", href: `mailto:${c.email}`, label: c.email } : null,
  ].filter(Boolean) as { k: keyof typeof FOOT_ICONS; href: string; label: string }[] : []
  const address = showContact && c.address ? tx(l, c.address) : ""
  return (
    <div class="footer-site fc">
      <div class="fc-groups">
        {groups.filter(([, links]) => links.length).map(([title, links]) => (
          <details class="fc-acc">
            <summary>{title}</summary>
            <nav aria-label={title}><ul>{links.map((n) => <li><a href={n.href}>{n.label}</a></li>)}</ul></nav>
          </details>
        ))}
      </div>
      {contacts.length || social.length ? (
        <div class="fc-row">
          {contacts.length ? <ul class="plain fc-contact" aria-label={ctx.t.contact_us}>{contacts.map((x) => <li><a href={x.href} aria-label={x.label} title={x.label} rel={x.k === "whatsapp" ? "noopener" : undefined}>{FOOT_ICONS[x.k]}</a></li>)}</ul> : null}
          {social.length ? <ul class="plain fc-social" aria-label={ctx.t.social}>{social.map((x: any) => <li><a href={x.url} rel="noopener me">{SOCIAL[x.network]?.[l] ?? x.network}</a></li>)}</ul> : null}
        </div>
      ) : null}
      <div class="fc-legal">
        <SellerIdentity ctx={ctx} />
        {address ? <p class="small"><bdi>{address}</bdi></p> : null}
        <VerifiedBadge ctx={ctx} />
      </div>
      {s?.footer?.text ? <p class="small foot-text">{tx(l, s.footer.text)}</p> : null}
    </div>
  )
}

export const FooterSite: FC<{ ctx: Ctx }> = ({ ctx }) => {
  const s = ctx.site
  const l = ctx.locale
  const g = footerGroups(s, ctx.navCategories, l)
  const help = [...g.help, { label: ctx.t.account, href: ctx.loggedIn ? "/account" : "/account/login", children: [] }]
  const shop = [{ label: ctx.t.all_products, href: "/products", children: [] }, ...g.shop]
  if (ctx.render?.design === "sedra") return <FooterCompact ctx={ctx} shop={shop} help={help} policies={g.policies} />
  const c = contactOf(ctx)
  const showContact = s?.footer?.show_locations !== false && !!(c.email || c.phone || c.whatsapp || c.address || c.opening_hours)
  const legal = !!(tx(l, ctx.business?.legal_name) || ctx.business?.cr_number)
  const social = (s?.social ?? []).filter((x: any) => x?.url)
  const business = legal || !!ctx.verification?.verified || showContact || social.length > 0
  return (
    <div class="footer-site">
      <div class="foot-grid">
        <FooterGroup title={ctx.t.footer_shop} links={shop} />
        <FooterGroup title={ctx.t.footer_help} links={help} />
        <FooterGroup title={ctx.t.footer_policies} links={g.policies} />
        {business ? (
          <div class="foot-col biz">
            <h2>{ctx.t.footer_business}</h2>
            <SellerIdentity ctx={ctx} />
            <VerifiedBadge ctx={ctx} />
            {showContact ? (
              <ul class="plain contact" aria-label={ctx.t.contact_us}>
                {c.address ? <li>{tx(l, c.address)}</li> : null}
                {c.phone ? <li><a href={`tel:${c.phone.replace(/[^\d+]/g, "")}`}><bdi dir="ltr">{c.phone}</bdi></a></li> : null}
                {c.whatsapp ? <li><a href={`https://wa.me/${c.whatsapp.replace(/\D/g, "")}`} rel="noopener">{ctx.t.whatsapp} <bdi dir="ltr">{c.whatsapp}</bdi></a></li> : null}
                {c.email ? <li><a href={`mailto:${c.email}`}>{c.email}</a></li> : null}
                {c.opening_hours ? <li class="hours">{tx(l, c.opening_hours)}</li> : null}
              </ul>
            ) : null}
            {social.length ? <ul class="plain social" aria-label={ctx.t.social}>{social.map((x: any) => <li><a href={x.url} rel="noopener me">{SOCIAL[x.network]?.[l] ?? x.network}</a></li>)}</ul> : null}
          </div>
        ) : null}
      </div>
      {s?.footer?.text ? <p class="small foot-text">{tx(l, s.footer.text)}</p> : null}
    </div>
  )
}

export const localizedName = (ctx: Ctx) => tx(ctx.locale, ctx.site?.branding?.store_name) || tx(ctx.locale, ctx.business?.trading_name) || loc(ctx.locale, ctx.tenant.name, ctx.tenant.name_ar)
