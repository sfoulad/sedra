import type { Child, FC } from "hono/jsx"
import { raw } from "hono/html"
import { money, num, loc, fmt, yearText, type Dict, type Locale } from "./i18n"
import { FooterSite, Pic, SellerIdentity, localizedName, studio, tx } from "./site"
import { totalsLines } from "./totals"
import { cardSizes, type ImagePreload } from "./image-sizes"
import { resolveRender, variantClasses, type RenderModel } from "./theme"
import { VARIANT_CSS } from "./theme-css"
import { SEDRA_BODY_CLASS, SEDRA_CSS } from "./theme-sedra"
import { responsiveSrcset } from "./image-sizes"
import { CampaignBar, campaignCss, liveCampaign } from "./campaign"
import { contrast, onColor, parseColor, readableOn, toHex } from "./contrast"
import { alternates, canonicalPath, clip, defaultLocaleOf, variantUrl } from "./seo"
import { appearanceOf, logoPlan } from "./appearance"
import { LogoImg } from "./logo"
import { legalLinks, headerNav, visibleCount, type NavNode } from "./nav"

/**
 * A <link> inside <head>, rendered as an escaped string. Hono's intrinsic <link> registers a callback that, once the
 * page is complete, rewrites the whole document (replaceAll + replace) to hoist the tag into <head>; for tags that are
 * already in <head> that is pure cost, paid once per link on every page. Output is the same markup Hono writes.
 */
const escAttr = (v: string) => v.replace(/[&<>"']/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;"))
export const HeadLink = (props: Record<string, string | undefined>) =>
  raw(`<link${Object.entries(props).map(([k, v]) => (v === undefined || v === null ? "" : ` ${k}="${escAttr(String(v))}"`)).join("")}/>`)

export type Ctx = {
  /** The store's active categories (Core's /store/sedra/categories), for the automatic header menu and the footer's Shop group. */
  navCategories?: any[]
 tenant: any; locale: Locale; t: Dict; path: string; cartCount: number; loggedIn: boolean; origin: string; site?: any; preview?: boolean; hideTabs?: boolean; verification?: any; business?: any; render?: RenderModel; campaignPreview?: boolean
  /** Product cards carry a quick Add-to-cart button (Sedra theme on a store that can take orders). */
  quickAdd?: boolean
  /** Cart and checkout: the fixed terms, privacy and refund links are shown under the page. */
  legalLinks?: boolean
  /** The page was reached right after a quick add (?added=1): a short confirmation shows. */
  added?: boolean
  /** Google Fonts rules inlined by the Worker (font-css.ts); absent means the page links the stylesheet as before. */
  fontFaces?: { css: string; preload: string[] }
  /** Images the page's first screen needs, preloaded in the head (the overlay hero, the first product photo). */
  preload?: ImagePreload[] }

const FONTS: Record<string, string> = {
  Inter: "Inter:wght@400;500;600;700",
  "IBM Plex Sans Arabic": "IBM+Plex+Sans+Arabic:wght@400;500;600;700",
  Lora: "Lora:wght@400;600;700",
  Amiri: "Amiri:wght@400;700",
  Figtree: "Figtree:wght@400;600;700",
  Tajawal: "Tajawal:wght@400;500;700",
  Cairo: "Cairo:wght@400;600;700",
  "Noto Kufi Arabic": "Noto+Kufi+Arabic:wght@400;600;700",
  "DM Sans": "DM+Sans:wght@400;500;700",
  "Playfair Display": "Playfair+Display:wght@500;600;700",
  "Cormorant Garamond": "Cormorant+Garamond:wght@500;600;700",
  Montserrat: "Montserrat:wght@400;600;700",
  "Readex Pro": "Readex+Pro:wght@400;600;700",
  "Noto Naskh Arabic": "Noto+Naskh+Arabic:wght@400;600;700",
  // Theme Store v1 (Essential, Editorial).
  "Instrument Sans": "Instrument+Sans:wght@400;500;600;700",
  Fraunces: "Fraunces:wght@500;600",
}
const SERIF = /Lora|Amiri|Playfair|Cormorant|Naskh|Fraunces/

/** The font families a page uses (Latin, Arabic, heading, Arabic heading) that we know, and the Google Fonts stylesheet URL for them. */
export function fontPlan(theme: any, headingArabic: string | null = null) {
  const latin: string = theme?.font_latin ?? "Inter", arabic: string = theme?.font_arabic ?? "IBM Plex Sans Arabic"
  const names = [...new Set([latin, arabic, theme?.heading_font, headingArabic].filter(Boolean) as string[])].filter((f) => FONTS[f])
  return { latin, arabic, names, url: names.length ? `https://fonts.googleapis.com/css2?${names.map((f) => `family=${FONTS[f]}`).join("&")}&display=swap` : null }
}

/**
 * Theme tokens come from the tenant record; dark mode is derived, not stored. Merchant colours are parsed (never
 * copied into CSS as raw text) and made legible at render time (SFX-06): text on the primary, accent and gradient
 * fills is computed for at least 4.5:1, adjusting the fill when neither white nor near-black text passes; accent and
 * primary used as text, and muted text, are adjusted against the page background. The stored palette is unchanged.
 */
export function themeTokens(theme: any) {
  const d = { primary: "#111827", accent: "#2563eb", background: "#ffffff", surface: "#f9fafb", text: "#111827", muted: "#6b7280" }
  const raw = { ...d, ...(theme?.colors ?? {}) }
  const c = Object.fromEntries(Object.entries(d).map(([k, v]) => [k, toHex(parseColor((raw as any)[k]) ?? parseColor(v)!)])) as typeof d
  const primary = onColor(c.primary, d.primary)
  const accent = onColor(c.accent, d.accent)
  // Body text sits on the page and on panels, cards and chips (--surface): meet both when they are on the same side.
  const t1 = readableOn(c.text, c.background, d.text), t2 = readableOn(t1, c.surface, d.text)
  const text = contrast(parseColor(t2)!, parseColor(c.background)!) >= 4.5 ? t2 : t1
  // Muted text sits on the page and on panels: meet both when they are on the same side, else the page wins.
  const m1 = readableOn(c.muted, c.background, d.muted), m2 = readableOn(m1, c.surface, d.muted)
  const muted = contrast(parseColor(m2)!, parseColor(c.background)!) >= 4.5 ? m2 : m1
  const g = theme?.gradient ?? {}
  const from = toHex(parseColor(g.from) ?? parseColor(primary.fill)!), to = toHex(parseColor(g.to) ?? parseColor(accent.fill)!)
  // One text colour over the whole gradient: the one that reads better on its weaker stop; both stops then meet it.
  const ink = [255, 255, 255] as [number, number, number], dark = [17, 17, 17] as [number, number, number]
  const worst = (t: [number, number, number]) => Math.min(contrast(parseColor(from)!, t), contrast(parseColor(to)!, t))
  const onGrad = worst(ink) >= worst(dark) ? "#ffffff" : "#111111"
  const fit = (stop: string) => (contrast(parseColor(stop)!, parseColor(onGrad)!) >= 4.5 ? stop : readableOn(stop, onGrad, stop))
  // A panel colour that text cannot be read on (with a readable page colour) is not used: panels take the page colour.
  const onPanel = (fg: string) => contrast(parseColor(fg)!, parseColor(c.surface)!) >= 3
  const surface = onPanel(text) && onPanel(muted) ? c.surface : c.background
  return {
    primary: primary.fill, onPrimary: primary.text, accent: accent.fill, onAccent: accent.text,
    background: c.background, surface, text, muted,
    accentInk: readableOn(accent.fill, c.background, d.text), primaryInk: readableOn(primary.fill, c.background, d.text),
    gradFrom: fit(from), gradTo: fit(to), gradAngle: Number.isFinite(Number(g.angle)) ? Number(g.angle) : 135, onGrad,
  }
}

/** #rrggbb mix of `a` into `b` by `p` (0..1); null when either is not a 6-digit hex. */
export function mixHex(a: string, b: string, p: number): string | null {
  const re = /^#([0-9a-f]{6})$/i
  const x = re.exec(String(a)), y = re.exec(String(b))
  if (!x || !y) return null
  const ch = (h: string, i: number) => parseInt(h.slice(i, i + 2), 16)
  return "#" + [0, 2, 4].map((i) => Math.round(ch(x[1], i) * p + ch(y[1], i) * (1 - p)).toString(16).padStart(2, "0")).join("")
}
/**
 * The phone's status-bar colour (meta theme-color). In the Sedra theme the page starts with the announcement bar (a 4% wash of
 * the text colour over the background), so the status bar takes the same colour and the two read as one band; otherwise, and in
 * dark appearance, the theme's primary colour as before.
 */
export function statusBarColor(design: string | null | undefined, appearance: string, theme: any, bar: boolean): string {
  const primary = theme.colors?.primary ?? "#111827"
  if (design !== "sedra" || !bar || appearance === "dark") return primary
  const k = themeTokens(theme)
  return mixHex(k.text, k.background, 0.04) ?? primary
}
/**
 * The theme stylesheet is a pure function of the theme and the Arabic heading font, yet costs parsing and contrast maths for
 * every colour. Isolates serve many requests for few stores, so each result is kept (strings are immutable; bounded).
 */
const themeCssMemo = new Map<string, string>()
function themeCss(theme: any, headingArabic: string | null = null) {
  const key = JSON.stringify([theme ?? null, headingArabic])
  const hit = themeCssMemo.get(key)
  if (hit !== undefined) return hit
  const css = themeCssUncached(theme, headingArabic)
  if (themeCssMemo.size >= 64) themeCssMemo.delete(themeCssMemo.keys().next().value!)
  themeCssMemo.set(key, css)
  return css
}
function themeCssUncached(theme: any, headingArabic: string | null) {
  const k = themeTokens(theme)
  const latin = theme?.font_latin ?? "Inter"
  const arabic = theme?.font_arabic ?? "IBM Plex Sans Arabic"
  const serif = SERIF.test(latin + arabic)
  const head = theme?.heading_font ?? latin
  const btn = theme?.button_style === "pill" ? "999px" : theme?.button_style === "square" ? "0px" : "var(--radius)"
  const scale = theme?.type_scale === "large" ? 1.12 : theme?.type_scale === "compact" ? 0.94 : 1
  const font = (f: string) => String(f).replace(/["\\<>;{}\u0000-\u001f\u007f\u2028\u2029]/g, "")
  const radius = /^\d{1,2}px$/.test(String(theme?.radius ?? "")) ? theme.radius : "8px"
  return `:root{--primary:${k.primary};--accent:${k.accent};--bg:${k.background};--surface:${k.surface};--text:${k.text};--muted:${k.muted};--line:color-mix(in srgb,var(--text) 12%,transparent);--radius:${radius};--font:"${font(latin)}","${font(arabic)}",${serif ? "Georgia,serif" : "system-ui,sans-serif"};--head:"${font(head)}","${font(headingArabic ?? arabic)}",${SERIF.test(head) ? "Georgia,serif" : "system-ui,sans-serif"};--grad:linear-gradient(${k.gradAngle}deg,${k.gradFrom},${k.gradTo});--on-grad:${k.onGrad};--btn-radius:${btn};--scale:${scale};--on-primary:${k.onPrimary};--on-accent:${k.onAccent};--accent-ink:${k.accentInk};--primary-ink:${k.primaryInk}}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:color-mix(in srgb,${k.primary} 22%,#0a0a0a);--surface:color-mix(in srgb,${k.primary} 30%,#141414);--text:#ece8e1;--muted:#a8a29a;--accent-ink:#ece8e1;--primary-ink:#ece8e1}}
:root[data-theme=dark]{--bg:color-mix(in srgb,${k.primary} 22%,#0a0a0a);--surface:color-mix(in srgb,${k.primary} 30%,#141414);--text:#ece8e1;--muted:#a8a29a;--accent-ink:#ece8e1;--primary-ink:#ece8e1}`
}

const BASE_CSS = `*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.6 var(--font)}
a{color:inherit}img{max-width:100%;display:block}.wrap{max-width:1120px;margin:0 auto;padding:0 16px}
.bar{background:var(--accent);color:var(--on-accent);text-align:center;font-size:13px;padding:6px 16px}
header.site{background:var(--primary);color:var(--on-primary)}header.site .wrap{display:flex;align-items:center;gap:16px;min-height:64px;flex-wrap:wrap}
.logo{font-weight:700;font-size:22px;letter-spacing:.06em;text-decoration:none}.grow{flex:1}
.nav a{text-decoration:none;margin-inline-start:16px;font-size:15px}.nav a:hover{text-decoration:underline}
form.search{display:flex;gap:8px;flex:1;min-width:200px;max-width:420px}
input,select,button,textarea{font:inherit}input,select{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:var(--radius);background:var(--bg);color:var(--text)}
header input{border-color:transparent}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:10px 18px;border:0;border-radius:var(--radius);background:var(--primary);color:var(--on-primary);font-weight:600;cursor:pointer;text-decoration:none;white-space:nowrap}
.btn.accent{background:var(--accent);color:var(--on-accent)}.btn.ghost{background:transparent;color:var(--text);border:1px solid var(--line)}.btn:disabled{opacity:.5;cursor:not-allowed}
.hero{padding:48px 0 32px}.hero h1{font-size:clamp(28px,5vw,44px);line-height:1.2;margin:0 0 8px}.hero p{color:var(--muted);font-size:18px;margin:0}
.chips{display:flex;gap:8px;flex-wrap:wrap;margin:24px 0}.chip{padding:6px 14px;border:1px solid var(--line);border-radius:999px;text-decoration:none;font-size:14px}.chip.on{background:var(--primary);color:var(--on-primary);border-color:var(--primary)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:20px;margin:16px 0 48px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden;text-decoration:none;display:flex;flex-direction:column}
.card .img{aspect-ratio:1;background:var(--bg)}.card .img img{width:100%;height:100%;object-fit:cover}.card .body{padding:12px 14px 16px}
.card h3{font-size:16px;margin:0 0 4px;line-height:1.35}.price{font-weight:700;font-variant-numeric:tabular-nums}.muted{color:var(--muted)}.small{font-size:13px}
.pdp{display:grid;grid-template-columns:1fr 1fr;gap:32px;padding:32px 0 48px}.pdp .img{background:var(--surface);border-radius:var(--radius);overflow:hidden;aspect-ratio:1}
.pdp h1{margin:0 0 8px;font-size:clamp(24px,4vw,34px);line-height:1.25}.pdp .price{font-size:24px;margin:8px 0 16px}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}.qty{width:84px}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:20px;margin:16px 0}
table.lines{width:100%;border-collapse:collapse}table.lines td{padding:12px 6px;border-bottom:1px solid var(--line);vertical-align:middle}
table.lines img{width:56px;height:56px;object-fit:cover;border-radius:6px}.totals div{display:flex;justify-content:space-between;padding:4px 0}.totals .grand{font-weight:700;font-size:18px;border-top:1px solid var(--line);padding-top:10px;margin-top:6px}
.coming-soon{text-align:center;padding:clamp(40px,10vw,96px) 0;max-width:560px;margin:0 auto}.coming-soon .cs-logo{max-height:72px;width:auto;margin:0 auto 16px}.coming-soon .cs-name{font-weight:600;color:var(--muted);margin:0}.coming-soon h1{font-size:clamp(30px,6vw,48px);margin:4px 0 8px}.coming-soon .lead{font-size:18px}.coming-soon .contact-actions{justify-items:center}.coming-soon .row{justify-content:center}.empty{padding:24px 0 48px}.card .img{position:relative}.card.sold .img img{opacity:.55;filter:grayscale(.6)}.sold-badge{position:absolute;top:10px;inset-inline-start:10px;padding:3px 10px;border-radius:999px;background:var(--text);color:var(--bg);font-size:13px;font-weight:700}.sold-out{border-top:1px solid var(--line);padding-top:12px;margin:12px 0}.sold-out strong{display:block;font-size:17px}.timeline{display:flex;gap:6px;list-style:none;padding:0;margin:20px auto 0;max-width:640px}.timeline li{flex:1;padding:8px 6px;border-radius:999px;background:var(--surface);border:1px solid var(--line);font-size:13px;color:var(--muted)}.timeline li.done{background:var(--text);color:var(--bg);border-color:var(--text);font-weight:600}.confirm-grid{grid-template-columns:1fr 1fr}.confirm-grid h2{font-size:18px;margin:0 0 8px}
@media print{header.site,footer.site,.tabbar,.bar,.no-print,.btn{display:none!important}body{background:#fff;color:#000}.panel{border:1px solid #999;break-inside:avoid}.confirm-grid{display:block}}.opts .opt-label{width:100%;margin:0;font-size:14px}.opt-chip{min-height:44px;display:inline-flex;align-items:center;padding:0 16px}.opt-chip.on{border-color:var(--text);box-shadow:inset 0 0 0 1px var(--text);font-weight:600}.opt-chip.off{color:var(--muted);text-decoration:line-through}.error-page{max-width:560px;margin:0 auto;padding:clamp(32px,8vw,80px) 0;display:grid;gap:16px}.error-page h1{margin:0;font-size:clamp(28px,5vw,40px)}.error-page .lead{margin:0;font-size:18px}.field-error{color:#b42318;margin:8px 0 0;font-weight:600}.step-max{display:inline-block;width:44px}.services{display:grid;gap:8px;margin:12px 0 16px}.service{display:flex;gap:12px;align-items:center;padding:12px 14px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface)}.verified-badge{margin:0 0 10px;font-size:14px}.verified-badge a{text-decoration:none}.vb-mark{display:inline-flex;width:20px;height:20px;border-radius:999px;background:var(--text);color:var(--bg);align-items:center;justify-content:center;font-size:12px}.chip{min-height:44px;display:inline-flex;align-items:center}.co-head a{display:inline-flex;align-items:center;min-height:44px;min-width:44px;justify-content:center}.crumb{display:inline-flex;align-items:center;min-height:44px}.heart svg{display:block}.heart.on svg{fill:currentColor}.stepper output{min-width:24px;text-align:center;font-weight:600}.ordering-soon h2{margin:0 0 6px;font-size:19px}.ordering-soon p{margin:0 0 12px}.contact-actions .btn{min-height:44px}
.two{display:grid;grid-template-columns:2fr 1fr;gap:24px;margin:24px 0 48px}.form-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.form-grid .full{grid-column:1/-1}
label{display:block;font-size:14px;font-weight:600;margin-bottom:4px}.opt{display:flex;gap:10px;align-items:center;padding:12px;border:1px solid var(--line);border-radius:var(--radius);margin:8px 0}.opt input{width:auto}
.alert{padding:12px 16px;border-radius:var(--radius);margin:16px 0;background:color-mix(in srgb,#d92d20 12%,transparent);border:1px solid color-mix(in srgb,#d92d20 40%,transparent)}.ok{background:color-mix(in srgb,#12b76a 12%,transparent);border-color:color-mix(in srgb,#12b76a 40%,transparent)}
footer.site{border-top:1px solid var(--line);padding:18px 0 24px;color:var(--muted);font-size:14px}
.layout-editorial .hero{text-align:center;padding:64px 0 40px}.layout-editorial .grid{grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:28px}.layout-editorial .card{border:0;background:transparent}.layout-editorial .card .img{border-radius:var(--radius)}.layout-editorial .card .body{padding:12px 4px;text-align:center}.layout-editorial .chips{justify-content:center}
@media (max-width:760px){.pdp,.two{grid-template-columns:1fr}.form-grid{grid-template-columns:1fr}.nav a{margin-inline-start:10px}.grid{grid-template-columns:repeat(2,1fr);gap:12px}.hero{padding:28px 0 16px}}
.hero.with-image{background:linear-gradient(rgba(0,0,0,.45),rgba(0,0,0,.45)),var(--hero) center/cover;color:#fff;border-radius:var(--radius);padding:72px 24px}.hero.with-image p{color:#f1f1f1}
.hero.with-image.has-img{position:relative;overflow:hidden;isolation:isolate;background:#111}.hero.has-img::before{content:"";position:absolute;inset:0;z-index:-1;background:rgba(0,0,0,.45)}.hero-bg{position:absolute;inset:0;z-index:-2;width:100%;height:100%;max-width:none;object-fit:cover}
.block{margin:32px 0}.block.text p{max-width:72ch}.banner img{width:100%;height:auto;border-radius:var(--radius);display:block}
.faq details{border-bottom:1px solid var(--line);padding:12px 0}.faq summary{cursor:pointer;font-weight:600}
.plain{list-style:none;padding:0;margin:0}.plain li{padding:2px 0}.footer-site{display:grid;gap:10px;margin-bottom:16px}.bar.preview{background:#7a5b00;color:#fff}
.logo img{display:block;max-height:36px;width:auto}.alert.info{background:var(--surface)}
.variants{display:flex;flex-wrap:wrap;gap:8px;border:0;padding:0;margin:12px 0}.variants label{border:1px solid var(--line);border-radius:var(--radius);padding:8px 12px;cursor:pointer}.variants input{margin-inline-end:6px}
.thumbs{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}.thumbs img{width:72px;height:72px;object-fit:cover;border-radius:6px}
:focus-visible{outline:3px solid #111;outline-offset:2px;box-shadow:0 0 0 2px #fff}.sr,.skip{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}.skip:focus{position:fixed;top:8px;inset-inline-start:8px;z-index:100;width:auto;height:auto;clip:auto;overflow:visible;padding:12px 18px;border-radius:8px;background:#fff;color:#111;font-weight:600;text-decoration:none}
header.site .wrap.hdr{display:flex;align-items:center;gap:6px;min-height:60px;flex-wrap:nowrap}.hdr .logo{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.logo-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hdr .nav a{margin-inline-start:18px}.hdr .search{max-width:300px}.icon{position:relative;display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:44px;text-decoration:none;color:inherit}.icon .lang{font-weight:700;font-size:14px}
.badge{position:absolute;top:4px;inset-inline-end:2px;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--accent);color:var(--on-accent);font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center}
.tabbar{display:none}
@media (max-width:760px){.desk{display:none!important}.tabbar{display:grid;grid-template-columns:repeat(4,1fr);position:fixed;inset-inline:0;bottom:0;z-index:20;background:color-mix(in srgb,var(--bg) 94%,transparent);backdrop-filter:saturate(1.6) blur(14px);border-top:1px solid var(--line);padding-bottom:env(safe-area-inset-bottom)}
.tabbar a{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;min-height:56px;font-size:11px;text-decoration:none;color:var(--muted)}.tabbar a.on{color:var(--text);font-weight:600}.tabbar .badge{top:4px;inset-inline-end:calc(50% - 22px)}
body:has(.tabbar){padding-bottom:calc(64px + env(safe-area-inset-bottom))}header.site .logo{font-size:18px}
.chips{flex-wrap:nowrap;overflow-x:auto;margin:14px -16px;padding:0 16px;scrollbar-width:none}.chips .chip{white-space:nowrap;min-height:44px;display:inline-flex;align-items:center}.hero{padding:20px 0 8px}.hero h1{font-size:26px}}
@media (min-width:761px){.mob{display:none!important}}
.stack{display:grid;gap:10px}.linkish{background:none;border:0;padding:6px 0;color:var(--muted);cursor:pointer;font:inherit;text-decoration:underline}
.search-page input{font-size:18px;padding:14px 16px;border-radius:999px;margin:16px 0}h2.sub{font-size:15px;color:var(--muted);font-weight:600;margin:20px 0 8px}
.list-nav{display:flex;flex-direction:column;border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}.list-nav a{display:flex;justify-content:space-between;align-items:center;min-height:52px;padding:0 16px;text-decoration:none;border-bottom:1px solid var(--line)}.list-nav a:last-child{border-bottom:0}
.pdp{grid-template-columns:1.1fr 1fr;align-items:start}.pgallery{display:grid;grid-auto-flow:column;grid-auto-columns:100%;overflow-x:auto;scroll-snap-type:x mandatory;border-radius:var(--radius);background:var(--surface)}.pgallery figure{margin:0;position:relative;scroll-snap-align:center;aspect-ratio:1}.pgallery img{width:100%;height:100%;object-fit:cover}@media (min-width:761px){.pgallery{grid-auto-flow:row;grid-auto-columns:auto;overflow:visible;gap:12px;background:none}.pgallery figure{border-radius:var(--radius);overflow:hidden;background:var(--surface)}.pgallery figcaption,.thumbs{display:none}}.pgallery figcaption{position:absolute;bottom:10px;inset-inline-end:10px;padding:2px 10px;border-radius:999px;background:rgba(0,0,0,.55);color:#fff;font-size:12px}.pgallery .noimg{background:var(--surface)}
@media (max-width:760px){.pgallery figure{aspect-ratio:4/3}.pgallery img{object-fit:cover}}
.pinfo h1{font-size:clamp(22px,3.4vw,30px);margin:6px 0}.price.big{font-size:22px;margin:4px 0}.heart{font-size:24px;border:0;background:none;cursor:pointer;color:var(--text)}
.opts{border:0;padding:0;margin:14px 0;display:flex;flex-wrap:wrap;gap:8px}.opts legend{font-weight:600;font-size:14px;margin-bottom:6px}.opts label{position:relative}.opts input{position:absolute;opacity:0}.opts span{display:inline-flex;min-height:44px;align-items:center;padding:0 16px;border:1px solid var(--line);border-radius:999px;cursor:pointer}.opts input:checked+span{border-color:var(--text);box-shadow:inset 0 0 0 1px var(--text);font-weight:600}.opts input:focus-visible+span{outline:3px solid #111;outline-offset:2px;box-shadow:0 0 0 2px #fff}.opts .off span{opacity:.45;text-decoration:line-through}
.buybar{display:grid;grid-template-columns:1fr;gap:10px;margin:14px 0 8px}.buybar .btn{min-height:48px}.buy-now{width:100%;min-height:48px}.thumbs a{display:block;border-radius:6px;min-width:44px;min-height:44px}.desc{margin:18px 0;color:var(--text)}.ship{border-top:1px solid var(--line);padding:14px 0}.ship summary{cursor:pointer;font-weight:600}
.stepper{display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:999px}.stepper button{width:44px;height:44px;border:0;background:none;font-size:18px;cursor:pointer;color:var(--text)}.stepper span{min-width:24px;text-align:center;font-weight:600}
.co-title{margin:20px 0 8px}.co-sec{border:1px solid var(--line);border-radius:var(--radius);padding:16px 18px;margin:12px 0;background:var(--bg)}.co-sec.open{border-color:var(--text)}.co-head{display:flex;justify-content:space-between;align-items:center}.co-head h2{font-size:17px;margin:0;display:flex;align-items:center;gap:10px}.co-n{display:inline-flex;width:26px;height:26px;border-radius:999px;align-items:center;justify-content:center;background:var(--surface);font-size:13px}.co-sec.open .co-n,.co-sec.done .co-n{background:var(--text);color:var(--bg)}.co-sec form{margin-top:12px}
.seg{border:0;padding:0;margin:4px 0;display:grid;grid-template-columns:1fr 1fr;gap:8px}.seg legend{font-weight:600;font-size:14px;margin-bottom:6px}.seg label{display:flex;gap:8px;align-items:center;min-height:48px;padding:0 14px;border:1px solid var(--line);border-radius:var(--radius);cursor:pointer}.seg input{width:auto}.seg label:has(input:checked){border-color:var(--text);font-weight:600}
.big-cta{width:100%;min-height:52px;font-size:17px;margin-top:14px}.co-sum{position:sticky;top:76px}
.confirm{text-align:center;padding:28px 0}.confirm .ok-mark{width:56px;height:56px;border-radius:999px;background:var(--text);color:var(--bg);display:inline-flex;align-items:center;justify-content:center;font-size:28px}
@media (max-width:760px){.pdp{grid-template-columns:1fr;gap:16px;padding-top:8px}.buybar{position:fixed;inset-inline:0;bottom:0;z-index:15;margin:0;padding:10px 16px calc(10px + env(safe-area-inset-bottom));background:color-mix(in srgb,var(--bg) 96%,transparent);backdrop-filter:blur(12px);border-top:1px solid var(--line);grid-template-columns:auto 1fr;align-items:center}.buybar .price{font-size:18px}.pinfo{padding-bottom:84px}html:has(.buybar){scroll-padding-bottom:96px}.co-sum{position:static;order:-1}.co{display:flex;flex-direction:column}}
body{font-size:calc(16px*var(--scale))}h1,h2,h3{font-family:var(--head);letter-spacing:-.01em}.btn{border-radius:var(--btn-radius);transition:background .2s,filter .2s}.btn:hover{filter:brightness(.94)}
.sec{position:relative}.sec.sp-compact{margin:16px 0}.sec.sp-spacious{margin:64px 0}.sec.al-center{text-align:center}.sec.al-center .row,.sec.al-center .sec-head{justify-content:center}
.sec.bg-surface,.sec.bg-primary,.sec.bg-accent,.sec.bg-gradient,.sec.bg-dark{padding:40px 24px;border-radius:var(--radius)}.sec.bg-surface{background:var(--surface)}.sec.bg-primary{background:var(--primary);color:var(--on-primary)}.sec.bg-accent{background:var(--accent);color:var(--on-accent)}.sec.bg-gradient{background:var(--grad);color:var(--on-grad)}.sec.bg-dark{background:#0d0d0f;color:#f4f1ea}
.sec.bg-primary .muted,.sec.bg-gradient .muted,.sec.bg-dark .muted,.sec.bg-gradient p,.hero.bg-gradient .lead{color:color-mix(in srgb,currentColor 82%,transparent)}.sec.bg-primary .btn{background:var(--on-primary);color:var(--primary)}.sec.bg-gradient .btn{background:var(--on-grad);color:var(--text)}.sec.bg-gradient .btn.ghost{background:transparent;color:var(--on-grad);border-color:currentColor}
.sec.w-full{margin-inline:calc(50% - 50vw);border-radius:0;padding-inline:max(16px,calc(50vw - 560px))}
.hero .eyebrow{text-transform:uppercase;letter-spacing:.14em;font-size:13px;font-weight:600;margin:0 0 10px;color:var(--accent-ink)}.hero .lead{font-size:clamp(16px,2.2vw,20px);max-width:60ch}.hero.al-center .lead{margin-inline:auto}.hero .ctas{margin-top:20px}
.hero.bg-gradient{padding:clamp(48px,9vw,112px) 24px}.hero.bg-gradient h1{font-size:clamp(32px,6vw,58px)}
.hero-split{display:grid;grid-template-columns:1.1fr 1fr;gap:32px;align-items:center}.hero-split img{width:100%;border-radius:var(--radius);aspect-ratio:4/3;object-fit:cover}
.sec-head{display:flex;align-items:baseline;justify-content:space-between;gap:16px}.sec-head .more{font-weight:600;text-decoration:none;color:var(--primary-ink)}
.rail{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(220px,260px);gap:16px;overflow-x:auto;scroll-snap-type:x mandatory;padding:8px 2px 20px;margin:16px 0 32px}.rail>*{scroll-snap-align:start}
.cats{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:14px;margin:16px 0}.cat{display:flex;align-items:flex-end;min-height:110px;padding:16px;border-radius:var(--radius);background:var(--grad);color:var(--on-grad);text-decoration:none;font-weight:700;font-size:17px}.cat:hover{text-decoration:underline}
.features{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:20px;margin:16px 0}.feature{padding:20px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface)}.feature .ico{display:block;margin-bottom:8px;color:var(--text)}.feature .ico svg{display:block;width:28px;height:28px}.feature h2{margin:0 0 4px;font-size:17px}.feature p{margin:0}
.split{display:grid;grid-template-columns:1fr 1fr;gap:40px;align-items:center}.split.img-start img{order:-1}.split img{width:100%;border-radius:var(--radius);aspect-ratio:4/3;object-fit:cover}
.gallery{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));margin:16px 0}.gallery img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:var(--radius)}.g-masonry{display:block;columns:3 220px;column-gap:12px}.g-masonry img{aspect-ratio:auto;margin-bottom:12px}.g-carousel{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(260px,80%);overflow-x:auto;scroll-snap-type:x mandatory}.g-carousel img{scroll-snap-align:center}
.quotes{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:18px;margin:16px 0}.quote{margin:0;padding:22px;border-radius:var(--radius);background:var(--surface);border:1px solid var(--line)}.quote blockquote{margin:0 0 10px;font-size:17px}.quote figcaption{color:var(--muted);font-weight:600}
.band{text-align:center}.band h2{font-size:clamp(24px,4vw,36px);margin:0 0 8px}.banner{position:relative}.banner-text{padding:16px 0}
header.site.hdr-light{background:var(--bg);color:var(--text);border-bottom:1px solid var(--line)}header.site.hdr-transparent{background:transparent;color:var(--text)}header.site.sticky{position:sticky;top:0;z-index:10;backdrop-filter:saturate(1.6) blur(12px);background:color-mix(in srgb,var(--primary) 92%,transparent)}header.site.hdr-light.sticky{background:color-mix(in srgb,var(--bg) 88%,transparent)}
.card{transition:border-color .2s ease}.card:hover{border-color:color-mix(in srgb,var(--text) 30%,transparent)}.card:hover h3{text-decoration:underline}
@media (max-width:760px){.hero-split,.split{grid-template-columns:1fr}.split.img-start img{order:0}.sec.bg-surface,.sec.bg-primary,.sec.bg-accent,.sec.bg-gradient,.sec.bg-dark{padding:28px 16px}}
@keyframes sd-fade{from{opacity:0}to{opacity:1}}@keyframes sd-rise{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}@keyframes sd-zoom{from{opacity:0;transform:scale(.98)}to{opacity:1;transform:none}}@keyframes sd-slide{from{opacity:0;transform:translateX(-16px)}to{opacity:1;transform:none}}@keyframes sd-slide-rtl{from{opacity:0;transform:translateX(16px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:no-preference){body:not(.motion-none) .anim-fade{animation:sd-fade .5s ease-out both}body:not(.motion-none) .anim-rise{animation:sd-rise .5s cubic-bezier(.2,.7,.2,1) both}body:not(.motion-none) .anim-zoom{animation:sd-zoom .5s ease-out both}body:not(.motion-none) .anim-slide{animation:sd-slide .5s ease-out both}[dir=rtl] body:not(.motion-none) .anim-slide{animation-name:sd-slide-rtl}
body:not(.motion-none) .anim-stagger>*>*{animation:sd-rise .45s cubic-bezier(.2,.7,.2,1) both}body:not(.motion-none) .anim-stagger>*>*:nth-child(2){animation-delay:.05s}body:not(.motion-none) .anim-stagger>*>*:nth-child(3){animation-delay:.1s}body:not(.motion-none) .anim-stagger>*>*:nth-child(n+4){animation-delay:.15s}
body.motion-expressive .anim,body.motion-expressive .anim-stagger>*>*{animation-duration:.8s!important}
@supports (animation-timeline:view()){body:not(.motion-none) .anim:not(.hero){animation-timeline:view();animation-range:entry 0% entry 60%}body:not(.motion-none) .anim-stagger>*>*{animation-timeline:view();animation-range:entry 0% entry 60%}}}
@media print{.anim,.anim-stagger>*>*{animation:none!important}}
/* D16: no-JS phone menu, 44 px targets, named states */
header.site:not(.sticky){position:relative}.menu>summary{list-style:none;cursor:pointer}.menu>summary::-webkit-details-marker{display:none}.menu>summary .x,.menu-title{display:none}.menu-panel{position:absolute;inset-inline:0;top:100%;z-index:30;display:flex;flex-direction:column;padding:4px 16px 12px;background:var(--bg);color:var(--text);border-bottom:1px solid var(--line);box-shadow:0 12px 24px rgba(0,0,0,.12)}.menu-panel a{display:flex;align-items:center;min-height:48px;text-decoration:none;border-bottom:1px solid var(--line);font-size:16px}.menu-panel a:last-child{border-bottom:0}
header.site .logo{display:inline-flex;align-items:center;min-height:44px}footer.site a{display:inline-flex;align-items:center;min-height:44px}.faq summary,.ship summary{padding-block:10px;line-height:24px;box-sizing:border-box}.linkish{min-height:44px;min-width:44px;padding-block:10px}
input:not([type=checkbox]):not([type=radio]):not([type=hidden]),select{min-height:44px;box-sizing:border-box}
.pager{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:28px 0}.check{display:inline-flex;align-items:center;gap:8px;min-height:44px;margin:0;font-weight:400}.check input{width:auto;min-height:0}
.related{margin:36px 0 104px}.related h2{margin:0 0 14px;font-size:clamp(20px,3.5vw,26px)}
.state{max-width:560px;margin:0 auto;padding:clamp(28px,7vw,72px) 0;display:grid;gap:14px;justify-items:start}.state h1,.state h2{margin:0;font-size:clamp(24px,4.5vw,34px);line-height:1.25}.state p{margin:0;color:var(--muted);font-size:17px}.state .row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.state .sug{margin:6px 0 0}.state-note{padding:12px 14px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface)}
/* Appearance (branding.appearance): the mode is set on the root; a regular logo on a dark surface gets a light plate */
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}:root[data-theme=system]{color-scheme:light dark}
:root[data-theme=dark] .logo-plate{background:#f4f1ea;padding:4px 10px;border-radius:8px;box-sizing:content-box}
@media (prefers-color-scheme:dark){:root[data-theme=system] .logo-plate{background:#f4f1ea;padding:4px 10px;border-radius:8px;box-sizing:content-box}}
/* Header navigation: inline menu (with dropdowns for nested categories) from 1180 px; below it the menu button opens the panel. No horizontal overflow: items shrink with an ellipsis. */
@media (max-width:1179px){.wide{display:none!important}}@media (min-width:1180px){.narrow{display:none!important}}
.hdr .nav{display:flex;align-items:center;min-width:0;flex:0 1 auto}.hdr .nav>a,.hdr .nav>details{flex:none}.hdr form.search{min-width:140px}.nm{display:block;max-width:12ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hdr .nav>a{display:inline-flex;align-items:center;min-height:44px}.hdr .nav>a:hover .nm{text-decoration:underline}
details.dd{position:relative}details.dd>summary{list-style:none;cursor:pointer;display:inline-flex;align-items:center;gap:6px;min-height:44px;margin-inline-start:18px;font-size:15px}details.dd>summary::-webkit-details-marker{display:none}
details.dd>summary::after{content:"";flex:none;width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(45deg);margin-top:-3px}
.dd-panel{position:absolute;inset-inline-start:0;top:100%;z-index:30;min-width:200px;max-width:280px;display:flex;flex-direction:column;padding:6px;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:var(--radius);box-shadow:0 12px 24px rgba(0,0,0,.12)}
.hdr .dd-panel a{display:flex;align-items:center;min-height:40px;padding:0 12px;margin:0;text-decoration:none;color:var(--text);font-size:15px;overflow-wrap:anywhere}.hdr .dd-panel a:hover{background:var(--surface)}.hdr .dd-panel a.d1{padding-inline-start:28px;font-size:14px;color:var(--muted)}
.menu-panel{max-height:calc(100vh - 72px);max-height:calc(100dvh - 72px);overflow-y:auto}.menu-panel a.d1{padding-inline-start:20px;font-size:15px;color:var(--muted)}.menu-panel a.d2{padding-inline-start:36px;font-size:15px;color:var(--muted)}.menu-panel a.acct-link{gap:10px;font-weight:600}
.acct-entry{gap:6px;padding-inline:10px}.acct-entry .lbl{font-size:14px;font-weight:500;white-space:nowrap}
/* Footer: compact, link groups under headings */
.foot-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px 24px;margin:0 0 10px}.foot-col h2{margin:0 0 2px;font-size:13px;font-weight:600;color:var(--text);font-family:var(--font);letter-spacing:0}.foot-col ul{list-style:none;margin:0;padding:0}.foot-col li{padding:0;overflow-wrap:anywhere}
footer.site .foot-col a{min-height:40px;min-width:44px}.foot-col .hours{padding:4px 0}.foot-text{margin:0 0 10px}.foot-base{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 16px;border-top:1px solid var(--line);padding-top:10px;font-size:13px}.foot-base>*{margin:0}.foot-base a.powered{color:inherit;text-decoration:underline;text-underline-offset:2px}
@media (max-width:760px){.foot-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 16px}.foot-col.biz{grid-column:1/-1}footer.site .foot-col a{min-height:44px;min-width:44px}}
`


const I = {
  menu: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg>,
  close: <svg class="x" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>,
  search: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>,
  user: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="8" r="4" /><path d="M4 21c0-4 4-6 8-6s8 2 8 6" /></svg>,
  bag: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M5 8h14l-1 12H6L5 8Z" /><path d="M9 8V6a3 3 0 0 1 6 0v2" /></svg>,
  home: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m3 11 9-7 9 7" /><path d="M5 10v10h14V10" /></svg>,
  grid: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" /></svg>,
}

/** A menu item and its sub-categories as one flat list with their depth (the phone menu indents by depth). */
const flatNav = (n: NavNode, d = 0): [NavNode, number][] => [[n, d], ...n.children.flatMap((c) => flatNav(c, Math.min(d + 1, 2)))]

/**
 * The inline header menu (from 1180 px): Shop, then the first items, then "More". An item with sub-categories opens a
 * dropdown (a native <details>, no script): "All <name>" first, then its sub-categories.
 */
const DeskNav: FC<{ ctx: Ctx; items: NavNode[] }> = ({ ctx, items }) => {
  const n = visibleCount(items.map((i) => i.label), ctx.t.shop, ctx.t.nav_more)
  const vis = items.slice(0, n), rest = items.slice(n)
  const link = (n: NavNode, cls?: string) => <a href={n.href} class={cls}>{cls ? n.label : <span class="nm">{n.label}</span>}</a>
  return (
    <nav class="nav wide" aria-label={ctx.t.main_nav}>
      <a href="/products"><span class="nm">{ctx.t.shop}</span></a>
      {vis.map((n) => n.children.length ? (
        <details class="dd"><summary><span class="nm">{n.label}</span></summary>
          <div class="dd-panel">{link({ label: fmt(ctx.t.all_in, n.label), href: n.href, children: [] }, "d0")}{n.children.flatMap((c) => flatNav(c, 1)).map(([c, d]) => link(c, `d${d}`))}</div>
        </details>
      ) : link(n))}
      {rest.length ? <details class="dd"><summary><span class="nm">{ctx.t.nav_more}</span></summary><div class="dd-panel">{rest.flatMap((n) => flatNav(n)).map(([c, d]) => link(c, `d${d}`))}</div></details> : null}
    </nav>
  )
}

export const Layout: FC<{ ctx: Ctx; title: string; description?: string; jsonLd?: object | object[]; children?: Child; canonical?: string; noindex?: boolean; ogImage?: string | null; ogType?: string }> = ({ ctx, title, description, jsonLd, children, canonical, noindex, ogImage: pageImage, ogType }) => {
  const tn = ctx.tenant
  // Design tokens and variants come from the site resolver (theme manifest, then the website configuration being
  // shown: published, or the draft in a preview).
  const r = ctx.render ?? resolveRender(tn, ctx.site ? { mode: "published", config: ctx.site } : null)
  const theme = r.theme
  const fonts = fontPlan(theme, r.headingArabic)
  // Theme Store variants (none for legacy themes, which render exactly as before).
  const hasVariants = Object.keys(r.variants).length > 0
  const other: Locale = ctx.locale === "ar" ? "en" : "ar"
  const site = ctx.site
  const logo = site ? localizedName(ctx) : tx(ctx.locale, ctx.business?.trading_name) || (theme.logo_text?.[ctx.locale] ?? tn.name)
  const logoUrl = site?.branding?.logo_url ?? ctx.business?.logo_url ?? null
  const logoDarkUrl: string | null = site?.branding?.logo_dark ?? null
  // Light unless the merchant chose otherwise (branding.appearance). The header takes the page background in the Sedra theme and
  // in the light and transparent header styles; a solid header keeps the primary colour in every appearance.
  const appearance = appearanceOf(site)
  const headerFollowsBg = r.design === "sedra" || theme.header?.style === "light" || theme.header?.style === "transparent"
  const nav = headerNav(site, ctx.navCategories, ctx.locale)
  const accountHref = ctx.loggedIn ? "/account" : "/account/login"
  const announce = site ? tx(ctx.locale, site.announcement) : tn.content?.announcement?.[ctx.locale]
  // Sharing image: the page's own (a product photo), else the site's sharing image, else the logo.
  const absolute = (u: string | null | undefined) => (u ? (/^https?:\/\//.test(u) ? u : u.startsWith("//") ? `https:${u}` : ctx.origin + (u.startsWith("/") ? u : `/${u}`)) : null)
  const ogImage = absolute(pageImage) ?? absolute(site?.seo?.image_url) ?? absolute(logoUrl)
  // Language variants: the default language at the clean address, the other at ?lang=; each declares itself canonical.
  const defLocale = defaultLocaleOf(tn)
  const canon = canonicalPath(ctx.path)
  const canonicalHref = canonical ?? variantUrl(ctx.origin, canon, ctx.locale, defLocale)
  // Every title names the store (once): pages that already carry the store name are left as they are.
  const storeNames = [tn.name, tn.name_ar, localizedName(ctx)].filter(Boolean) as string[]
  const fullTitle = storeNames.some((n) => title.includes(n)) ? title : `${title} · ${localizedName(ctx)}`
  // A page without a merchant-written description gets a generated one from its own title and the store name.
  const generated = ctx.t.seo_fallback.replace("{t}", title.split(" · ")[0]).replace("{s}", localizedName(ctx))
  const given = clip(description)
  const metaDescription = given.length >= 25 ? given : clip(given ? `${given.replace(/[.\s]+$/, "")}. ${generated}` : generated)
  const iconHref = site?.branding?.favicon_url || ctx.business?.favicon_url || `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${theme.colors?.primary ?? "#111827"}"/><text x="16" y="22.5" font-size="19" font-family="sans-serif" font-weight="700" text-anchor="middle" fill="#fff">${[...localizedName(ctx).trim()][0]?.toUpperCase().replace(/[<>&"']/g, "") || "S"}</text></svg>`)}`
  // The Sedra home hero photo is the LCP image: preload the crop the browser will use (desktop and mobile are separate files).
  const hero0 = r.design === "sedra" && ctx.path === "/" ? site?.home?.sections?.[0] : null
  const heroPre = hero0?.type === "hero" && hero0.image_url && !hero0.layout
    ? [[hero0.image_url, hero0.image_mobile_url ? "(min-width: 761px)" : undefined, "(max-width: 760px) 100vw, 1120px"], ...(hero0.image_mobile_url ? [[hero0.image_mobile_url, "(max-width: 760px)", "100vw"]] : [])] as [string, string | undefined, string][]
    : []
  // The campaign overlay slot (D5): rendered only while a campaign is live; otherwise nothing changes.
  const cmp = liveCampaign(r.campaign, Date.now(), ctx.campaignPreview)
  return (
    <>
    {raw("<!doctype html>")}
    <html lang={ctx.locale} dir={ctx.locale === "ar" ? "rtl" : "ltr"} data-theme={appearance}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content={r.design === "sedra" ? "width=device-width, initial-scale=1, viewport-fit=cover" : "width=device-width, initial-scale=1"} />
        <title>{fullTitle}</title>
        <meta name="description" content={metaDescription} />
        <meta property="og:title" content={fullTitle} />
        <meta property="og:site_name" content={tn.name} />
        <meta property="og:description" content={metaDescription} />
        <meta property="og:type" content={ogType ?? "website"} />
        <meta property="og:url" content={canonicalHref} />
        <meta property="og:locale" content={ctx.locale === "ar" ? "ar_BH" : "en_BH"} />
        {ogImage ? <meta property="og:image" content={ogImage} /> : null}
        <meta name="twitter:card" content={ogImage ? "summary_large_image" : "summary"} />
        <meta name="twitter:title" content={fullTitle} />
        <meta name="twitter:description" content={metaDescription} />
        {ogImage ? <meta name="twitter:image" content={ogImage} /> : null}
        <HeadLink rel="canonical" href={canonicalHref} />
        {alternates(ctx.origin, canon, defLocale).map((a) => <HeadLink rel="alternate" hreflang={a.hreflang} href={a.href} />)}
        <HeadLink rel="icon" href={iconHref} />
        {ctx.preview || noindex ? <meta name="robots" content="noindex" /> : null}
        {heroPre.map(([u, media, sizes]) => <HeadLink rel="preload" as="image" href={u} {...(responsiveSrcset(u) ? { imagesrcset: responsiveSrcset(u)!, imagesizes: sizes } : {})} {...(media ? { media } : {})} fetchpriority="high" />)}
        <meta name="theme-color" content={statusBarColor(r.design, appearance, theme, !!announce && !cmp && !ctx.preview)} />
        {ctx.fontFaces ? (
          <>
            <HeadLink rel="preconnect" href="https://fonts.gstatic.com" crossorigin="" />
            {ctx.fontFaces.preload.map((href) => <HeadLink rel="preload" as="font" type="font/woff2" href={href} crossorigin="" />)}
          </>
        ) : (
          <>
            <HeadLink rel="preconnect" href="https://fonts.googleapis.com" />
            <HeadLink rel="preconnect" href="https://fonts.gstatic.com" crossorigin="" />
            {fonts.url ? <HeadLink rel="stylesheet" href={fonts.url} /> : null}
          </>
        )}
        {(ctx.preload ?? []).map((p, i) => <HeadLink rel="preload" as="image" href={p.href} imagesrcset={p.srcset} imagesizes={p.sizes} fetchpriority={i === 0 ? "high" : undefined} />)}
        {ctx.fontFaces?.css ? <style>{raw(ctx.fontFaces.css)}</style> : null}
        <style>{raw(themeCss(theme, r.headingArabic) + BASE_CSS + (hasVariants ? "\n" + VARIANT_CSS : "") + (r.design === "sedra" ? "\n" + SEDRA_CSS : ""))}</style>
        {cmp ? <style>{raw(campaignCss(cmp, theme.colors?.accent))}</style> : null}
        {(Array.isArray(jsonLd) ? jsonLd : jsonLd ? [jsonLd] : []).map((j) => <script type="application/ld+json">{raw(JSON.stringify(j).replace(/</g, "\\u003c"))}</script>)}
      </head>
      <body class={`layout-${theme.layout ?? "grid"} motion-${theme.motion ?? "subtle"}${variantClasses(r.variants)}${r.design === "sedra" ? SEDRA_BODY_CLASS(theme.spacing, theme.art) : ""}`}>
        <a class="skip" href="#main">{ctx.t.skip}</a>
        {ctx.preview ? <div class="bar preview">{ctx.t.preview}</div> : null}
        {cmp ? <CampaignBar c={cmp} l={ctx.locale} /> : announce ? <div class="bar" {...(r.design === "sedra" ? { role: "region", "aria-label": ctx.t.announcement } : {})} {...studio(ctx, "announcement", "/announcement")}>{announce}</div> : null}
        <header {...studio(ctx, "header", "/navigation/header")} class={`site${theme.header?.style && theme.header.style !== "solid" ? ` hdr-${theme.header.style}` : ""}${theme.header?.sticky !== false ? " sticky" : ""}`}>
          <div class="wrap hdr">
            <details class="menu narrow">
              <summary class="icon" aria-label={ctx.t.menu}>{I.menu}{I.close}</summary>
              <nav class="menu-panel" aria-label={ctx.t.main_nav}>
                <span class="menu-title" aria-hidden="true">{ctx.t.menu}</span>
                <a href="/products">{ctx.t.shop}</a>
                {nav.items.flatMap((n) => flatNav(n)).map(([n, d]) => <a href={n.href} class={d ? `d${d}` : undefined}>{n.label}</a>)}
                <a class="acct-link" href={accountHref}>{I.user}<span>{ctx.t.account}</span></a>
              </nav>
            </details>
            <a class="logo" href="/" {...studio(ctx, "header.logo", "/branding/logo_url")}>{logoPlan({ appearance, logo: logoUrl, logoDark: logoDarkUrl, followsBg: headerFollowsBg }).kind !== "none" ? <LogoImg appearance={appearance} logo={logoUrl} logoDark={logoDarkUrl} followsBg={headerFollowsBg} alt={logo} height="36" /> : <bdi class="logo-name">{logo}</bdi>}</a>
            <DeskNav ctx={ctx} items={nav.items} />
            <span class="grow" />
            <form class="search desk" action="/products" method="get" role="search">
              <label class="sr" for="q">{ctx.t.search}</label>
              <input id="q" name="q" type="search" placeholder={ctx.t.search} />
            </form>
            <a class="icon mob" href="/search" aria-label={ctx.t.search}>{I.search}</a>
            <a class="icon" href={`/lang/${other}?next=${encodeURIComponent(ctx.path)}`} lang={other} hreflang={other} aria-label={ctx.t.switch_lang}><span class="lang" aria-hidden="true">{ctx.t.lang_short}</span></a>
            <a class="icon desk acct-entry" href={accountHref}>{I.user}<span class="lbl">{ctx.t.account}</span></a>
            <a class="icon desk" href="/cart" aria-label={`${ctx.t.cart} (${num(ctx.cartCount, ctx.locale)})`}>{I.bag}{ctx.cartCount ? <span class="badge">{num(ctx.cartCount, ctx.locale)}</span> : null}</a>
          </div>
        </header>
        <main id="main" class="wrap" tabindex={-1}>{children}</main>
        {ctx.legalLinks ? <nav class="wrap legal-links small" aria-label={ctx.t.footer_policies}>{legalLinks(ctx.site, ctx.locale).map((n) => <a href={n.href} style="display:inline-flex;align-items:center;min-height:44px;margin-inline-end:16px">{n.label}</a>)}</nav> : null}
        <footer class="site" {...studio(ctx, "footer", "/footer")}>
          <div class="wrap">
            <FooterSite ctx={ctx} />
            <div class="foot-base">
              <div>© {yearText(new Date().getFullYear(), ctx.locale)} {tx(ctx.locale, ctx.business?.trading_name) || (ctx.locale === "ar" && tn.name_ar) || tn.name}{tn.demo_data !== false ? ` · ${ctx.t.demo}` : ""}</div>
              <div class="small"><a class="powered" href="https://sedra.one" rel="noopener">{ctx.t.powered}</a></div>
            </div>
          </div>
        </footer>
        {ctx.added ? <div class="added-toast" role="status"><span>{ctx.t.added_to_cart}</span><a href="/cart">{ctx.t.view_cart}</a></div> : null}
        {!ctx.hideTabs ? (
          <nav class="tabbar" aria-label={ctx.t.tab_nav}>
            {[["/", I.home, ctx.t.home], ["/products", I.grid, ctx.t.browse], ["/cart", I.bag, ctx.t.cart], [ctx.loggedIn ? "/account" : "/account/login", I.user, ctx.t.account]].map(([href, icon, label]: any) => {
              const on = href === "/" ? ctx.path === "/" || ctx.path.startsWith("/?") : ctx.path.startsWith(href)
              return <a href={href} class={on ? "on" : ""} aria-current={on ? "page" : undefined}>{icon}<span>{label}</span>{href === "/cart" && ctx.cartCount ? <span class="badge">{num(ctx.cartCount, ctx.locale)}</span> : null}</a>
            })}
          </nav>
        ) : null}
      </body>
    </html>
    </>
  )
}

/**
 * A named state (D16 criterion 5): one heading, one sentence on what happened, one primary recovery action and an
 * optional second. `level` is 1 on a page of its own and 2 inside a page that already has its h1 (account lists).
 */
export const EmptyState: FC<{ id: string; heading: string; text?: string; action?: { href: string; label: string }; secondary?: { href: string; label: string }; level?: 1 | 2; children?: Child }> = ({ id, heading, text, action, secondary, level = 1, children }) => {
  const H = level === 2 ? "h2" : "h1"
  return (
    <section class="state" aria-labelledby={id}>
      <H id={id}>{heading}</H>
      {text ? <p>{text}</p> : null}
      {children}
      {action ? <div class="row"><a class="btn" href={action.href}>{action.label}</a>{secondary ? <a class="btn ghost" href={secondary.href}>{secondary.label}</a> : null}</div> : null}
    </section>
  )
}

/**
 * The Sedra Verified Business badge (SFX-21), shown only when Core reports the business verified right now. The text
 * and registry link come from Core; themes cannot change it.
 */
export const VerifiedBadge: FC<{ ctx: Ctx }> = ({ ctx }) => {
  const v = ctx.verification
  if (!v?.verified) return null
  const label = v.badge?.label?.[ctx.locale] ?? v.badge?.label?.en ?? ctx.t.verified
  const legal = v.legal_name?.[ctx.locale] || v.legal_name?.en
  const href = typeof v.official_registry_url === "string" && /^https:\/\//.test(v.official_registry_url) ? v.official_registry_url : null
  const body = <><span class="vb-mark" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg></span> <strong>{label}</strong>{legal ? <> · <bdi>{legal}</bdi></> : null}{v.licence?.reference ? <> · <bdi dir="ltr">{v.licence.reference}</bdi></> : null}</>
  return <p class="verified-badge">{href ? <a href={href} rel="noopener">{body}</a> : body}</p>
}

export function variantPrice(p: any) {
  const v = p.variants?.[0]
  return { amount: v?.calculated_price?.calculated_amount ?? null, currency: v?.calculated_price?.currency_code ?? "bhd", variant: v }
}

/** Units a variant can sell now; variants without inventory management are always available. */
export const variantStock = (v: any) => (v?.manage_inventory ? Math.max(0, Number(v.inventory_quantity ?? 0)) : Infinity)
/** Units the product can sell across its variants (Infinity when any variant is unmanaged). */
export const productStock = (p: any) => (p.variants ?? []).reduce((s: number, v: any) => s + variantStock(v), 0)
export const isSoldOut = (p: any) => productStock(p) <= 0
/** In-stock products first, keeping the given order inside each group (SFX-05). */
export const inStockFirst = <T,>(list: T[]) => [...list.filter((p) => !isSoldOut(p)), ...list.filter((p) => isSoldOut(p))]

/**
 * lead: 1 = the page's likely largest image (eager, high fetch priority), 2 = also on the first screen, two phone rows (eager); the
 * rest stay lazy. rail: the card sits in a carousel (different width than a grid cell, see cardSizes).
 */
/** `sizes` of a product card in this page's layout (theme layout and Theme Store collection variant). */
export const productCardSizes = (ctx: Ctx, rail?: boolean) => cardSizes({ layout: ctx.render?.theme?.layout ?? ctx.tenant?.theme?.layout, collection: ctx.render?.variants?.product_collection?.replace(/_/g, "-"), rail })

/** Lead level of the n-th card of a product list: the first is the likely LCP image, the next three fill the first two phone rows. */
export const cardLead = (n: number): 1 | 2 | undefined => (n === 0 ? 1 : n < 4 ? 2 : undefined)

export const ProductCard: FC<{ p: any; ctx: Ctx; lead?: 1 | 2; rail?: boolean }> = ({ p, ctx, lead, rail }) => {
  const { amount, currency } = variantPrice(p)
  const title = loc(ctx.locale, p.title, p.metadata?.title_ar)
  const stock = productStock(p)
  const sold = stock <= 0
  const card = (
    <a class={`card${sold ? " sold" : ""}`} href={`/products/${p.handle}`}>
      <div class="img">{p.thumbnail ? <Pic src={p.thumbnail} alt={title} sizes={productCardSizes(ctx, rail)} eager={lead === 1} above={lead === 2} /> : null}{sold ? <span class="sold-badge">{ctx.t.sold_out}</span> : null}</div>
      <div class="body">
        <h3><bdi>{title}</bdi></h3>
        <div class="price">{money(amount, currency, ctx.locale)}</div>
        {!sold && stock <= 5 ? <div class="small muted">{fmt(ctx.t.only_left, Number(stock), ctx.locale)}</div> : null}
      </div>
    </a>
  )
  if (!ctx.quickAdd || sold) return card
  return <div class="card-qa" id={`p-${p.handle}`}>{card}<QuickAdd p={p} ctx={ctx} title={title} /></div>
}

const BAG_PLUS = <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 8h14l-1 12H6L5 8Z" /><path d="M9 8V6a3 3 0 0 1 6 0v2" /><path d="M12 11.5v5M9.5 14h5" /></svg>

/**
 * The quick Add-to-cart button on a product card (no script): a one-option product posts to /cart/add and comes back
 * to this card with a confirmation; a product with options opens its page to choose one.
 */
const QuickAdd: FC<{ p: any; ctx: Ctx; title: string }> = ({ p, ctx, title }) => {
  const options = (p.variants ?? []).filter((v: any) => variantStock(v) > 0)
  if ((p.variants ?? []).length !== 1 || !options.length) {
    return <div class="qa"><a class="qa-btn" href={`/products/${p.handle}`} aria-label={`${ctx.t.choose_option}: ${title}`}>{BAG_PLUS}<span class="qa-lbl">{ctx.t.add_to_cart}</span></a></div>
  }
  return (
    <form class="qa" method="post" action="/cart/add">
      <input type="hidden" name="variant_id" value={options[0].id} />
      <input type="hidden" name="quantity" value="1" />
      <input type="hidden" name="back" value={`${ctx.path.split("#")[0]}#p-${p.handle}`} />
      <button class="qa-btn" type="submit" aria-label={`${ctx.t.add_to_cart}: ${title}`}>{BAG_PLUS}<span class="qa-lbl">{ctx.t.add_to_cart}</span></button>
    </form>
  )
}

/** `shippingPending`: no delivery option is chosen yet, so the shipping row says so instead of showing a price (D16). */
export const Totals: FC<{ o: any; ctx: Ctx; shippingPending?: boolean }> = ({ o, ctx, shippingPending }) => (
  <div class="totals">
    {totalsLines(o).map((l) => (
      <div class={l.key === "total" ? "grand" : undefined}>
        <span>{ctx.t[l.key]}</span>
        {l.key === "shipping" && shippingPending ? <span class="muted">{ctx.t.shipping_next}</span> : <span class="price">{l.amount < 0 ? "-" : ""}{money(Math.abs(l.amount), o.currency_code, ctx.locale)}</span>}
      </div>
    ))}
  </div>
)
