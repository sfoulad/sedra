import { limitsFor, siteLimitIssues, translationWarnings } from "./apple-fm/limits"
import { brandingContrastIssues } from "./apple-fm/contract"
import { contrastRatio } from "./apple-fm/shapes"
import type { DraftIssue } from "./apple-fm/safety"

/**
 * Website Studio preview: devices, the one preview origin, and the automated checks (pure, no I/O).
 *
 * Rendering is NOT done here. The canonical renderer is the storefront; a preview is the storefront page for the
 * business's sedra.one address (published, or the draft with a short-lived preview token from website.preview_link).
 * This module only (a) builds that URL on the Sedra origin and nowhere else and (b) analyses the website
 * CONFIGURATION for problems a device or language would expose. It does not measure pixels: no layout engine runs on
 * the server, so overflow, clipping and broken layouts are heuristics from the configuration and are labelled so.
 */

/** The only origin a preview frame may point at (the shared Sedra website host, website-address.ts ROOT_URL). */
export const PREVIEW_ORIGIN = "https://sedra.one"
const ADDRESS = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/
const TOKEN = /^[A-Za-z0-9_-]{10,200}$/
const SLUG = /^[a-z0-9-]{1,60}$/
const ANCHOR = /^[a-z0-9-]{1,40}$/

export const PREVIEW_DEVICES = {
  mobile: { label: "Mobile (iPhone)", width: 390, height: 844 },
  tablet: { label: "Tablet (iPad)", width: 820, height: 1180 },
  desktop: { label: "Desktop", width: 1440, height: 900 },
} as const
export type PreviewDevice = keyof typeof PREVIEW_DEVICES
export type Orientation = "portrait" | "landscape"

/** Real viewport of a device. Portrait is width x height as listed; landscape swaps them (desktop is landscape by nature). */
export function viewportOf(device: PreviewDevice, orientation: Orientation) {
  const d = PREVIEW_DEVICES[device]
  const landscape = device === "desktop" ? orientation !== "portrait" : orientation === "landscape"
  return landscape ? { width: Math.max(d.width, d.height), height: Math.min(d.width, d.height) } : { width: Math.min(d.width, d.height), height: Math.max(d.width, d.height) }
}

/**
 * The frame URL for a page, on the Sedra preview origin only. Null when the address, page or token is not valid, so a
 * caller can never be handed a URL on another host. `path`: "/" (home) or "/pages/<slug>".
 */
export function previewFrameUrl(address: string | null | undefined, o: { token?: string | null; page?: string | null; lang?: "en" | "ar"; anchor?: string | null } = {}): string | null {
  if (!address || !ADDRESS.test(address)) return null
  if (o.token != null && !TOKEN.test(o.token)) return null
  if (o.page != null && !SLUG.test(o.page)) return null
  if (o.anchor != null && !ANCHOR.test(o.anchor)) return null
  const q = new URLSearchParams()
  if (o.lang) q.set("lang", o.lang)
  if (o.token) q.set("preview", o.token)
  const qs = q.toString()
  return `${PREVIEW_ORIGIN}/${address}${o.page ? `/pages/${o.page}` : "/"}${qs ? `?${qs}` : ""}${o.anchor ? `#${o.anchor}` : ""}`
}

export const CHECK_CATEGORIES = ["horizontal_overflow", "clipped_content", "unreadable_text", "insufficient_contrast", "missing_images", "inaccessible_controls", "broken_layout", "right_to_left"] as const
export type CheckCategory = (typeof CHECK_CATEGORIES)[number]
export type Finding = { category: CheckCategory; severity: "error" | "warning"; device: PreviewDevice | "all"; locale: "en" | "ar" | "all"; pointer: string; code: string; message: string; basis: "configuration" | "heuristic" }

/** What each category can and cannot tell. `measured` is always false: nothing here lays a page out. */
const COVERAGE: Record<CheckCategory, { basis: string; not_measured: string | null }> = {
  horizontal_overflow: { basis: "heuristic: words longer than the device width can hold", not_measured: "actual page width needs a browser render" },
  clipped_content: { basis: "the mobile-first text and item limits of the theme", not_measured: "actual clipping needs a browser render" },
  unreadable_text: { basis: "colour contrast below 3:1 for text pairs", not_measured: "actual font sizes and overlaps need a browser render" },
  insufficient_contrast: { basis: "WCAG 2.2 AA 4.5:1 for text pairs and button colours (the website validator)", not_measured: "text on images and in dark appearance is not evaluated" },
  missing_images: { basis: "image slots that are empty in the configuration", not_measured: "whether an image URL loads is not fetched" },
  inaccessible_controls: { basis: "links and buttons without a label in a language, images without alt text", not_measured: "focus order and keyboard behaviour need a browser run" },
  broken_layout: { basis: "none", not_measured: "needs a browser render" },
  right_to_left: { basis: "missing Arabic text (the storefront falls back to English text in a right-to-left page)", not_measured: "mirrored layout is the renderer's; not measured" },
}

type Loc = { en?: string; ar?: string }
const isLoc = (v: unknown): v is Loc => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length > 0 && Object.keys(v as object).every((k) => k === "en" || k === "ar")
const text = (v: unknown, l: "en" | "ar") => (isLoc(v) ? (v[l] ?? "").trim() : "")
const ptr = (p: Array<string | number>) => "/" + p.join("/")

/** Visits every section of the home page and pages with its pointer path. */
function* sections(cfg: any): Generator<{ s: any; path: Array<string | number>; page: string | null }> {
  const home = Array.isArray(cfg?.home?.sections) ? cfg.home.sections : []
  for (let i = 0; i < home.length; i++) yield { s: home[i], path: ["home", "sections", i], page: null }
  const pages = Array.isArray(cfg?.pages) ? cfg.pages : []
  for (let p = 0; p < pages.length; p++) for (let i = 0; i < (pages[p]?.sections?.length ?? 0); i++) yield { s: pages[p].sections[i], path: ["pages", p, "sections", i], page: pages[p].slug }
}

/** Localized strings of a section (and nested items) as [pointer, language, value]. */
function* strings(v: unknown, path: Array<string | number>): Generator<[Array<string | number>, "en" | "ar", string]> {
  if (isLoc(v)) { for (const l of ["en", "ar"] as const) if (typeof v[l] === "string" && v[l]) yield [path, l, v[l]!]; return }
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) yield* strings(v[i], [...path, i]); return }
  if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) yield* strings(x, [...path, k])
}

const PX_PER_CHAR = 10
/** Longest run of characters without a break opportunity that fits the device (32 px of page padding assumed). */
export const maxUnbrokenRun = (width: number) => Math.max(12, Math.floor((width - 32) / PX_PER_CHAR))

const longestRun = (s: string) => s.split(/[\s\u200b-]+/).reduce((m, w) => Math.max(m, [...w].length), 0)

/**
 * Findings for one configuration. `devices`/`locales` select what is evaluated. Appearance is read, not simulated: the
 * merchant sets it (branding.appearance) and there is no shopper toggle; text-on-colour checks use the configured palette.
 */
export function previewFindings(cfg: any, opts: { devices?: PreviewDevice[]; locales?: Array<"en" | "ar">; theme?: { limits?: any } | null; orientation?: Orientation } = {}): Finding[] {
  const devices = opts.devices ?? (Object.keys(PREVIEW_DEVICES) as PreviewDevice[])
  const locales = opts.locales ?? ["en", "ar"]
  const out: Finding[] = []
  const push = (f: Finding) => { if (out.length < 200) out.push(f) }
  const fromIssue = (i: DraftIssue, category: CheckCategory, device: PreviewDevice | "all", locale: "en" | "ar" | "all", severity: "error" | "warning", basis: Finding["basis"]) =>
    push({ category, severity, device, locale, pointer: i.pointer, code: i.code, message: i.message, basis })

  // Contrast (validator, reused) and unreadable text (below 3:1) from the same palette pairs.
  for (const i of brandingContrastIssues(cfg?.branding)) fromIssue(i, "insufficient_contrast", "all", "all", "warning", "configuration")
  const c = cfg?.branding?.colors
  if (c) for (const [fg, bg] of [["text", "background"], ["text", "surface"], ["muted", "background"]] as const) {
    if (typeof c[fg] === "string" && typeof c[bg] === "string" && /^#[0-9a-fA-F]{6}$/.test(c[fg]) && /^#[0-9a-fA-F]{6}$/.test(c[bg]) && contrastRatio(c[fg], c[bg]) < 3) push({ category: "unreadable_text", severity: "error", device: "all", locale: "all", pointer: ptr(["branding", "colors", fg]), code: "text_unreadable", message: `${fg} on ${bg} is below 3:1 and will be hard to read`, basis: "configuration" })
  }

  // Mobile-first limits (reused): text too long and too many items clip or push content on narrow screens.
  const limits = limitsFor(opts.theme as any)
  if (devices.includes("mobile")) for (const i of siteLimitIssues(limits, { announcement: cfg?.announcement, home: cfg?.home, pages: cfg?.pages, seo: undefined }).filter((x) => x.code === "text_too_long" || x.code === "too_many_items")) fromIssue(i, "clipped_content", "mobile", /\/ar$/.test(i.pointer) ? "ar" : /\/en$/.test(i.pointer) ? "en" : "all", "warning", "configuration")

  // Right-to-left: Arabic text missing where English exists.
  if (locales.includes("ar")) for (const i of translationWarnings({ announcement: cfg?.announcement, home: cfg?.home, pages: cfg?.pages, navigation: cfg?.navigation })) if (i.pointer.endsWith("/ar")) fromIssue(i, "right_to_left", "all", "ar", "warning", "configuration")

  // Long unbroken words per device (heuristic) and empty controls / images.
  const all = [...sections(cfg)]
  for (const { s, path } of all) {
    for (const [p, l, v] of strings(s, path)) {
      if (!locales.includes(l)) continue
      for (const d of devices) {
        const max = maxUnbrokenRun(viewportOf(d, opts.orientation ?? "portrait").width)
        if (longestRun(v) > max) { push({ category: "horizontal_overflow", severity: "warning", device: d, locale: l, pointer: ptr(p), code: "unbroken_text_too_wide", message: `A word of ${longestRun(v)} characters may not fit a ${viewportOf(d, opts.orientation ?? "portrait").width}px screen (about ${max} fit)`, basis: "heuristic" }); break }
      }
    }
    const hasImg = !!s.image_url
    if (s.type === "hero" && (s.layout === "split" || s.layout === "overlay") && !hasImg) push({ category: "missing_images", severity: "warning", device: "all", locale: "all", pointer: ptr([...path, "image_url"]), code: "hero_image_missing", message: `Hero layout "${s.layout}" has no image`, basis: "configuration" })
    if ((s.type === "hero" || s.type === "image_banner") && hasImg && !s.image_mobile_url && devices.includes("mobile")) push({ category: "missing_images", severity: "warning", device: "mobile", locale: "all", pointer: ptr([...path, "image_mobile_url"]), code: "mobile_crop_missing", message: "No portrait crop: the wide image is cropped on phones", basis: "configuration" })
    for (const l of locales) {
      for (const k of ["cta", "cta_secondary"] as const) if (s[k] && !text(s[k].label, l)) push({ category: "inaccessible_controls", severity: "warning", device: "all", locale: l, pointer: ptr([...path, k, "label"]), code: "control_without_label", message: `Button has no ${l === "ar" ? "Arabic" : "English"} label`, basis: "configuration" })
      if (s.type === "image_banner" && s.href && !text(s.alt, l) && !text(s.title, l)) push({ category: "inaccessible_controls", severity: "warning", device: "all", locale: l, pointer: ptr([...path, "alt"]), code: "link_without_name", message: `Linked banner has no ${l === "ar" ? "Arabic" : "English"} alt text or title`, basis: "configuration" })
    }
    if ((s.type === "split" || s.type === "image_banner") && s.image_url && !locales.some((l) => text(s.alt ?? s.image_alt, l))) push({ category: "inaccessible_controls", severity: "warning", device: "all", locale: "all", pointer: ptr([...path, s.type === "split" ? "image_alt" : "alt"]), code: "image_without_alt", message: "Image has no alt text", basis: "configuration" })
  }
  for (const l of locales) for (const part of ["header", "footer"] as const) (cfg?.navigation?.[part] ?? []).forEach((n: any, i: number) => { if (!text(n?.label, l)) push({ category: "inaccessible_controls", severity: "warning", device: "all", locale: l, pointer: ptr(["navigation", part, i, "label"]), code: "link_without_label", message: `Navigation link has no ${l === "ar" ? "Arabic" : "English"} label`, basis: "configuration" }) })
  return out
}

/** The pages and sections a preview can show: stable ids and anchors for the page and section selectors. */
export function previewTargets(cfg: any) {
  const row = (s: any, i: number) => ({ index: i, id: typeof s?.id === "string" ? s.id : null, type: String(s?.type ?? ""), anchor: typeof s?.anchor === "string" && ANCHOR.test(s.anchor) ? s.anchor : null, hidden: s?.hidden === true })
  return [
    { slug: null as string | null, title: { en: "Home", ar: "الرئيسية" }, sections: (cfg?.home?.sections ?? []).map(row) },
    ...(cfg?.pages ?? []).filter((p: any) => SLUG.test(String(p?.slug))).map((p: any) => ({ slug: p.slug as string, title: { en: text(p.title, "en"), ar: text(p.title, "ar") }, sections: (p.sections ?? []).map(row) })),
  ]
}

/** A readable summary of the findings for clients that cannot show the widget. */
export function previewSummaryText(r: { target: string; findings: Finding[]; frame_url: string | null }): string {
  const by = new Map<string, number>()
  for (const f of r.findings) by.set(f.category, (by.get(f.category) ?? 0) + 1)
  const head = r.findings.length ? `${r.findings.length} finding(s) on the ${r.target} website: ${[...by].map(([k, n]) => `${k} ${n}`).join(", ")}.` : `No findings on the ${r.target} website from the configuration checks (layout was not measured in a browser).`
  const top = r.findings.slice(0, 5).map((f) => `- ${f.category} (${f.device}, ${f.locale}) ${f.pointer}: ${f.message}`).join("\n")
  return [head, top, r.frame_url ? `Open the ${r.target} website: ${r.frame_url}` : "No Sedra preview address is available for this business."].filter(Boolean).join("\n")
}

export function previewCoverage(findings: Finding[]) {
  return CHECK_CATEGORIES.map((category) => ({ category, findings: findings.filter((f) => f.category === category).length, measured: false, basis: COVERAGE[category].basis, not_measured: COVERAGE[category].not_measured }))
}
