import { PRESET_IDS, SEDRA_PRESETS, sedraBranding } from "./themes"
import { contrastRatio } from "./apple-fm/shapes"
import type { DraftIssue } from "./apple-fm/safety"

/**
 * Website design tokens: the CLOSED catalogue of what a design change may set (docs/contracts/website-design.md), and the
 * pure accessibility checks (WCAG 2.2 AA) run on a branding object. Leaf-ish module: no website engine imports, so
 * website.ts (the one validator) and the capabilities share one definition and cannot drift.
 *
 * Nothing here is free-form: every value is a hex colour, a member of a closed list, or a bounded integer step. There
 * is no field for CSS, fonts by URL, or scripts.
 */

export const APPROVED_ANIMATIONS = ["none", "fade", "rise", "zoom", "slide", "stagger"] as const
export const APPROVED_FONTS = {
  latin: ["Figtree", "Inter", "DM Sans", "Playfair Display", "Lora", "Cormorant Garamond", "Montserrat", "Instrument Sans", "Fraunces", "Readex Pro"],
  arabic: ["Tajawal", "IBM Plex Sans Arabic", "Cairo", "Noto Kufi Arabic", "Amiri", "Readex Pro", "Noto Naskh Arabic"],
} as const
export const COLOR_KEYS = ["primary", "accent", "background", "surface", "text", "muted"] as const
export type ColorKey = (typeof COLOR_KEYS)[number]
/** Closed radius steps in px (the schema accepts any "<n>px"; design changes only accept these). */
export const RADIUS_STEPS = [0, 2, 4, 6, 8, 10, 12, 14, 16, 20, 24, 28, 32] as const
export const BUTTON_STYLES = ["rounded", "pill", "square"] as const
export const TYPE_SCALES = ["compact", "comfortable", "large"] as const
export const SPACINGS = ["compact", "comfortable", "spacious"] as const
export const MOTIONS = ["none", "subtle", "expressive"] as const
export const HEADER_STYLES = ["solid", "light", "transparent"] as const
export const APPEARANCES = ["light", "dark", "system"] as const
export const ARTWORK = ["retail", "cafe", "beauty", "services", "fashion"] as const
export const GRADIENT_ANGLES = [0, 45, 90, 135, 180, 225, 270, 315] as const

/**
 * What the storefront renders for each token (verified against apps/storefront: body font-size is 16px times the scale;
 * the section gap is the smallest value of the theme's clamp()). The accessibility checks read these, nothing is invented.
 */
export const TYPE_SCALE_BODY_PX: Record<(typeof TYPE_SCALES)[number], number> = { compact: 15.04, comfortable: 16, large: 17.92 }
export const SPACING_GAP_MIN_PX: Record<(typeof SPACINGS)[number], number> = { compact: 28, comfortable: 44, spacious: 60 }
/** The smallest hit area of a storefront button or link control (px); it does not depend on a token. */
export const TAP_TARGET_PX = 44
export const MIN_BODY_FONT_PX = 14
export const MIN_TARGET_SPACING_PX = 24

export const WCAG = { text: 4.5, large_text: 3, non_text: 3 } as const

/** Token groups: the unit a comparison reports and accept/discard works on. */
export const TOKEN_GROUPS = {
  colors: ["colors", "gradient"],
  typography: ["font_latin", "font_arabic", "heading_font", "type_scale"],
  shape: ["radius", "button_style"],
  spacing: ["spacing"],
  motion: ["motion"],
  header: ["header"],
  appearance: ["appearance", "art"],
  identity: ["store_name", "logo_url", "favicon_url", "logo_dark"],
} as const
export type TokenGroup = keyof typeof TOKEN_GROUPS
export const tokenGroupOf = (key: string): TokenGroup | null => (Object.keys(TOKEN_GROUPS) as TokenGroup[]).find((g) => (TOKEN_GROUPS[g] as readonly string[]).includes(key)) ?? null

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x))

/** Approved brand colour palettes (all pass the checks below; a unit test asserts it). */
const NEUTRAL = { background: "#FFFFFF", surface: "#F6F6F4", text: "#111111", muted: "#555555" }
const BRAND_PALETTES = [
  { id: "ocean", name: { en: "Ocean", ar: "المحيط" }, colors: { primary: "#0B4F8A", accent: "#0E7490", background: "#FFFFFF", surface: "#F1F6FA", text: "#0F172A", muted: "#475569" } },
  { id: "forest", name: { en: "Forest", ar: "الغابة" }, colors: { primary: "#1B5E3B", accent: "#2F6F4F", background: "#FFFFFF", surface: "#F3F7F4", text: "#10261A", muted: "#4B5F53" } },
  { id: "sand", name: { en: "Sand", ar: "الرمل" }, colors: { primary: "#7A4B1C", accent: "#9A5B12", background: "#FFFDF8", surface: "#F8F1E4", text: "#2A1C0E", muted: "#6B5844" } },
  { id: "rose", name: { en: "Rose", ar: "الورد" }, colors: { primary: "#9D174D", accent: "#BE185D", background: "#FFFFFF", surface: "#FDF2F6", text: "#2B0A1A", muted: "#6B4256" } },
  { id: "midnight", name: { en: "Midnight", ar: "منتصف الليل" }, colors: { primary: "#7DD3FC", accent: "#FBBF24", background: "#0F172A", surface: "#1E293B", text: "#F1F5F9", muted: "#CBD5E1" } },
] as const

export function designCatalog() {
  return {
    version: 1,
    note: "The closed set of design tokens. A design change may only use these values; there is no field for CSS, scripts or font files. Colours are #RRGGBB and are checked for WCAG 2.2 AA contrast (website.contrast_check).",
    colors: { keys: [...COLOR_KEYS], format: "#RRGGBB", aliases: { secondary: "accent" }, note: "primary is the main brand colour, accent (secondary) the second. text, muted, background and surface are the neutral ground." },
    palettes: [
      ...PRESET_IDS.map((id) => ({ id: `preset_${id}`, name: { en: SEDRA_PRESETS[id].name, ar: SEDRA_PRESETS[id].name }, industry: id, colors: sedraBranding(SEDRA_PRESETS[id]).colors })),
      ...BRAND_PALETTES.map((p) => ({ ...p, colors: { ...p.colors } })),
    ],
    fonts: { latin: [...APPROVED_FONTS.latin], arabic: [...APPROVED_FONTS.arabic], heading: [...APPROVED_FONTS.latin] },
    type_scale: Object.fromEntries(TYPE_SCALES.map((k) => [k, { body_px: TYPE_SCALE_BODY_PX[k] }])),
    radius: { steps_px: [...RADIUS_STEPS], format: "<n>px" },
    buttons: { style: [...BUTTON_STYLES] },
    spacing: Object.fromEntries(SPACINGS.map((k) => [k, { section_gap_min_px: SPACING_GAP_MIN_PX[k] }])),
    header: { style: [...HEADER_STYLES], sticky: "boolean", centered: "boolean" },
    footer: { fields: ["text", "show_locations"], note: "Footer content is edited with website.edit (footer.update); the footer cannot hide the legal links." },
    motion: { values: [...MOTIONS], note: "Visitors who prefer reduced motion never see animation, whatever the token." },
    animations: { section_style_animation: [...APPROVED_ANIMATIONS], reduced_motion_safe: true, note: "CSS only; every animation is switched off for prefers-reduced-motion and when motion is none." },
    appearance: { values: [...APPEARANCES] },
    artwork: { values: [...ARTWORK] },
    gradient: { colors: "from and to are #RRGGBB", angle_deg: [...GRADIENT_ANGLES] },
    presets: PRESET_IDS.map((id) => ({ id, industry_tokens: tokensOf(sedraBranding(SEDRA_PRESETS[id]) as any) })),
    accessibility: { standard: "WCAG 2.2 AA", text_contrast_min: WCAG.text, non_text_contrast_min: WCAG.non_text, min_body_font_px: MIN_BODY_FONT_PX, tap_target_px: TAP_TARGET_PX, min_target_spacing_px: MIN_TARGET_SPACING_PX },
    neutral_ground: NEUTRAL,
  }
}

/** The token keys of a branding object (what a design change may set), without the profile-owned identity keys. */
export function tokensOf(branding: any): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of ["colors", "radius", "font_latin", "font_arabic", "heading_font", "gradient", "button_style", "type_scale", "motion", "header", "spacing", "art", "appearance"]) if (branding && branding[k] !== undefined) out[k] = clone(branding[k])
  return out
}

/** The industry preset tokens (Sedra theme presets), or null for an unknown industry. */
export const presetTokens = (id: string) => ((PRESET_IDS as readonly string[]).includes(id) ? tokensOf(sedraBranding((SEDRA_PRESETS as any)[id])) : null)
export const paletteById = (id: string) => designCatalog().palettes.find((p) => p.id === id) ?? null

const isHex = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v)
const radiusPx = (v: unknown) => (typeof v === "string" && /^\d{1,2}px$/.test(v) ? Number.parseInt(v, 10) : null)

/**
 * Catalogue enforcement for design tokens that CHANGED between two branding objects (an unchanged value is never
 * re-judged, so an existing website keeps working). One code, `token_not_approved`, for everyone (people and AI).
 */
export function designTokenIssues(prev: any, next: any): DraftIssue[] {
  const out: DraftIssue[] = []
  const was = (k: string) => JSON.stringify(prev?.[k] ?? null)
  const bad = (k: string, msg: string, sub = "") => out.push({ pointer: `/branding/${k}${sub}`, code: "token_not_approved", message: msg })
  const inList = (k: string, list: readonly (string | number)[], label: string) => { if (next?.[k] !== undefined && next[k] !== null && was(k) !== JSON.stringify(next[k]) && !list.includes(next[k])) bad(k, `${label} must be one of: ${list.join(", ")}`) }
  inList("font_latin", APPROVED_FONTS.latin, "The Latin font")
  inList("font_arabic", APPROVED_FONTS.arabic, "The Arabic font")
  inList("heading_font", APPROVED_FONTS.latin, "The heading font")
  inList("art", ARTWORK, "The artwork set")
  if (next?.radius !== undefined && was("radius") !== JSON.stringify(next.radius)) { const n = radiusPx(next.radius); if (n === null || !(RADIUS_STEPS as readonly number[]).includes(n)) bad("radius", `The radius must be one of: ${RADIUS_STEPS.map((x) => `${x}px`).join(", ")}`) }
  const g = next?.gradient
  if (g && was("gradient") !== JSON.stringify(g) && typeof g.angle === "number" && !(GRADIENT_ANGLES as readonly number[]).includes(g.angle)) bad("gradient", `The gradient angle must be one of: ${GRADIENT_ANGLES.join(", ")}`, "/angle")
  return out
}

export type DesignFinding = { id: string; check: string; wcag: string; severity: "error" | "warning" | "info"; passed: boolean; pointer: string; message: string; ratio?: number; required?: number; foreground?: string; background?: string }

const ratio = (a: string, b: string) => Math.round(contrastRatio(a, b) * 100) / 100
/** Best of white or near-black as the button label (the storefront picks the readable one). */
const buttonInk = (bg: string) => { const w = contrastRatio(bg, "#FFFFFF"), d = contrastRatio(bg, "#111111"); return w >= d ? { ink: "#FFFFFF", r: Math.round(w * 100) / 100 } : { ink: "#111111", r: Math.round(d * 100) / 100 } }

/**
 * Structured WCAG 2.2 AA findings for a branding object (+ the section animations used). Pure. Every finding has a
 * stable id, the checked pair, the exact ratio where it applies, whether it passed, and a severity: `error` findings
 * are the ones that would make mandatory controls (sign-in, cart, checkout, legal notices, consent) unreadable and are
 * enforced as validation errors on design changes and on publish.
 */
export function designFindings(branding: any, opts: { animations?: string[] } = {}): DesignFinding[] {
  const out: DesignFinding[] = []
  const c = branding?.colors ?? {}
  const pair = (id: string, check: string, wcag: string, fg: ColorKey, bg: ColorKey, min: number, severity: DesignFinding["severity"], what: string) => {
    if (!isHex(c[fg]) || !isHex(c[bg])) return
    const r = ratio(c[fg], c[bg])
    out.push({ id, check, wcag, severity: r >= min ? "info" : severity, passed: r >= min, pointer: `/branding/colors/${fg}`, message: `${what}: ${r}:1 (needs ${min}:1)`, ratio: r, required: min, foreground: c[fg], background: c[bg] })
  }
  pair("text_on_background", "text", "1.4.3", "text", "background", WCAG.text, "error", "Text on the page background")
  pair("text_on_surface", "text", "1.4.3", "text", "surface", WCAG.text, "error", "Text on cards and panels")
  pair("link_on_background", "link", "1.4.3", "text", "background", WCAG.text, "error", "Links (they use the text colour) on the page background")
  pair("muted_on_background", "text", "1.4.3", "muted", "background", WCAG.text, "error", "Secondary text on the page background")
  pair("muted_on_surface", "text", "1.4.3", "muted", "surface", WCAG.text, "error", "Secondary text on cards and panels")
  for (const k of ["primary", "accent"] as const) {
    if (!isHex(c[k])) continue
    const { ink, r } = buttonInk(c[k])
    out.push({ id: `button_label_on_${k}`, check: "button", wcag: "1.4.3", severity: r >= WCAG.text ? "info" : "error", passed: r >= WCAG.text, pointer: `/branding/colors/${k}`, message: `Button label (${ink}) on the ${k} colour: ${r}:1 (needs ${WCAG.text}:1)`, ratio: r, required: WCAG.text, foreground: ink, background: c[k] })
    if (isHex(c.background)) {
      const r2 = ratio(c[k], c.background)
      out.push({ id: `${k}_on_background`, check: "non_text", wcag: "1.4.11", severity: r2 >= WCAG.non_text ? "info" : "warning", passed: r2 >= WCAG.non_text, pointer: `/branding/colors/${k}`, message: `The ${k} colour against the page background (control boundary, focus ring): ${r2}:1 (needs ${WCAG.non_text}:1)`, ratio: r2, required: WCAG.non_text, foreground: c[k], background: c.background })
    }
  }
  const scale = (TYPE_SCALES as readonly string[]).includes(branding?.type_scale) ? branding.type_scale : "comfortable"
  const px = TYPE_SCALE_BODY_PX[scale as (typeof TYPE_SCALES)[number]]
  out.push({ id: "min_font_size", check: "font_size", wcag: "1.4.4", severity: px >= MIN_BODY_FONT_PX ? "info" : "error", passed: px >= MIN_BODY_FONT_PX, pointer: "/branding/type_scale", message: `Body text renders at ${px}px (minimum ${MIN_BODY_FONT_PX}px)`, ratio: px, required: MIN_BODY_FONT_PX })
  const sp = (SPACINGS as readonly string[]).includes(branding?.spacing) ? branding.spacing : "comfortable"
  const gap = SPACING_GAP_MIN_PX[sp as (typeof SPACINGS)[number]]
  out.push({ id: "tap_target", check: "tap_target", wcag: "2.5.8", severity: gap >= MIN_TARGET_SPACING_PX && TAP_TARGET_PX >= 24 ? "info" : "error", passed: gap >= MIN_TARGET_SPACING_PX, pointer: "/branding/spacing", message: `Controls keep a ${TAP_TARGET_PX}px hit area; the smallest gap between sections is ${gap}px (minimum ${MIN_TARGET_SPACING_PX}px)`, ratio: gap, required: MIN_TARGET_SPACING_PX })
  const anim = (opts.animations ?? []).filter((a) => a && a !== "none")
  out.push({ id: "reduced_motion", check: "motion", wcag: "2.3.3", severity: "info", passed: true, pointer: "/branding/motion", message: branding?.motion === "none" && anim.length ? "Motion is none: section animations are not played" : "Every animation is CSS only and is switched off for visitors who prefer reduced motion", ratio: anim.length, required: 0 })
  return out
}

/** The findings that block: errors that did not pass. */
export const blockingFindings = (f: DesignFinding[]) => f.filter((x) => x.severity === "error" && !x.passed)

/** Findings as the validator's issues (code contrast_insufficient or accessibility_failed). */
export const findingIssues = (f: DesignFinding[]): DraftIssue[] => blockingFindings(f).map((x) => ({ pointer: x.pointer, code: x.check === "font_size" || x.check === "tap_target" ? "accessibility_failed" : "contrast_insufficient", message: x.message }))
