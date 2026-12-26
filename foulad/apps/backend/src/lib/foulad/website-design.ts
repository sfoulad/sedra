import { z } from "zod"
import { PRESET_IDS, SEDRA_PRESETS, sedraBranding, type PresetId } from "./themes/presets"
import { contrast } from "./themes/contrast"

/**
 * Website design controls for assistants (website.design.get / website.design.update): only approved tokens and fonts,
 * never CSS. Pure. `designIssues` is also run by website.validate_draft, so website.update_draft cannot bypass it.
 */
export const APPROVED_FONTS = {
  latin: ["Figtree", "Inter", "DM Sans", "Playfair Display", "Lora", "Cormorant Garamond", "Montserrat", "Instrument Sans", "Fraunces", "Readex Pro"],
  arabic: ["Tajawal", "IBM Plex Sans Arabic", "Cairo", "Noto Kufi Arabic", "Amiri", "Readex Pro", "Noto Naskh Arabic"],
} as const

export const DESIGN_VALUES = {
  type_scale: ["compact", "comfortable", "large"],
  button_style: ["rounded", "pill", "square"],
  spacing: ["compact", "comfortable", "spacious"],
  radius: ["0px", "4px", "8px", "12px", "16px", "24px"],
  header_style: ["solid", "light", "transparent"],
  motion: ["none", "subtle", "expressive"],
  appearance: ["light", "dark", "system"],
} as const

type Colors = { primary: string; accent: string; background: string; surface: string; text: string; muted: string }

/** Approved palettes: the Sedra neutral base with each industry accent. */
export const PALETTES: Record<string, Colors> = Object.fromEntries(PRESET_IDS.map((id) => [id, sedraBranding(SEDRA_PRESETS[id]).colors]))

/** Controls that were asked for but have no design token; they are not offered and no free-form value replaces them. */
export const UNSUPPORTED_CONTROLS = [
  "footer style (only footer.show_locations can be changed here)",
  "individual font sizes (only type_scale)",
  "per-button colour or size (buttons use the primary colour and button_style)",
  "centred header (header.centered is stored but not drawn by the storefront)",
  "per-element animation timing (motion level and the approved section animations only)",
]

export type DesignInput = {
  industry_preset?: PresetId
  palette?: string
  primary?: string
  secondary?: string
  font_latin?: string
  font_arabic?: string
  heading_font?: string
  type_scale?: string
  button_style?: string
  spacing?: string
  radius?: string
  header_style?: string
  header_sticky?: boolean
  motion?: string
  appearance?: string
  footer_show_locations?: boolean
}

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/)
const oneOf = <T extends readonly string[]>(v: T) => z.enum(v as unknown as [string, ...string[]])

export const designInput = z.object({
  if_revision: z.string().max(32).describe("draft_revision from website.design.get or website.get"),
  industry_preset: z.enum(PRESET_IDS).optional(),
  palette: z.enum(Object.keys(PALETTES) as [string, ...string[]]).optional(),
  primary: hex.optional(),
  secondary: hex.optional(),
  font_latin: oneOf(APPROVED_FONTS.latin).optional(),
  font_arabic: oneOf(APPROVED_FONTS.arabic).optional(),
  heading_font: oneOf([...new Set([...APPROVED_FONTS.latin, ...APPROVED_FONTS.arabic])]).optional(),
  type_scale: oneOf(DESIGN_VALUES.type_scale).optional(),
  button_style: oneOf(DESIGN_VALUES.button_style).optional(),
  spacing: oneOf(DESIGN_VALUES.spacing).optional(),
  radius: oneOf(DESIGN_VALUES.radius).optional(),
  header_style: oneOf(DESIGN_VALUES.header_style).optional(),
  header_sticky: z.boolean().optional(),
  motion: oneOf(DESIGN_VALUES.motion).optional(),
  appearance: oneOf(DESIGN_VALUES.appearance).optional(),
  footer_show_locations: z.boolean().optional(),
}).strict()

/** The patch (whole `branding`, and `footer` when asked) for a design change. A preset or palette is the base; single values win. */
export function designPatch(draft: any, i: DesignInput): Record<string, any> {
  const b: any = structuredClone(draft?.branding ?? {})
  if (i.industry_preset) Object.assign(b, sedraBranding(SEDRA_PRESETS[i.industry_preset]))
  if (i.palette) b.colors = { ...PALETTES[i.palette] }
  if (i.primary || i.secondary) b.colors = { ...b.colors, ...(i.primary ? { primary: i.primary } : {}), ...(i.secondary ? { accent: i.secondary } : {}) }
  for (const k of ["font_latin", "font_arabic", "heading_font", "type_scale", "button_style", "spacing", "radius", "motion", "appearance"] as const) if (i[k] !== undefined) b[k] = i[k]
  if (i.header_style !== undefined || i.header_sticky !== undefined) b.header = { ...(b.header ?? {}), ...(i.header_style !== undefined ? { style: i.header_style } : {}), ...(i.header_sticky !== undefined ? { sticky: i.header_sticky } : {}) }
  const out: Record<string, any> = { branding: b }
  if (i.footer_show_locations !== undefined) out.footer = { ...(draft?.footer ?? {}), show_locations: i.footer_show_locations }
  return out
}

/** WCAG 1.4.11: a button must stand out from what is behind it. */
export const CONTROL_CONTRAST_MIN = 3
export const TEXT_CONTRAST_MIN = 4.5
const HEX = /^#[0-9a-fA-F]{6}$/
/** The storefront's derived dark page and panel colours (apps/storefront/src/views.tsx themeCss). */
const darkMix = (primary: string, share: number, base: number) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(primary.slice(i, i + 2), 16) * share + base * (1 - share)).toString(16).padStart(2, "0")).join("")

export type DesignIssue = { pointer: string; code: "unapproved_font" | "control_not_visible" | "contrast_insufficient"; message: string }

/**
 * Findings for a design change (`before` branding to `after` branding). Only what the change touches is judged, so a
 * stored design that a person chose earlier never blocks an unrelated edit.
 */
export function designIssues(before: any, after: any): DesignIssue[] {
  const out: DesignIssue[] = []
  const fonts: [string, readonly string[]][] = [["font_latin", APPROVED_FONTS.latin], ["font_arabic", APPROVED_FONTS.arabic], ["heading_font", [...APPROVED_FONTS.latin, ...APPROVED_FONTS.arabic]]]
  for (const [k, allowed] of fonts) {
    const v = after?.[k]
    if (v !== undefined && v !== before?.[k] && !allowed.includes(v)) out.push({ pointer: `/branding/${k}`, code: "unapproved_font", message: `Choose an approved font: ${allowed.join(", ")}` })
  }
  const c = after?.colors ?? {}
  const mode = after?.appearance ?? "light"
  const modeChanged = mode !== (before?.appearance ?? "light")
  const changed = (k: string) => String(c[k]).toLowerCase() !== String(before?.colors?.[k]).toLowerCase()
  // Text must stay readable on the page AND on cards and panels, including the storefront's fixed dark-mode text colours.
  const dc = darkMix(HEX.test(c.primary ?? "") ? c.primary : "#111827", 0.22, 10), dp = darkMix(HEX.test(c.primary ?? "") ? c.primary : "#111827", 0.3, 20)
  for (const fg of ["text", "muted"]) {
    const pairs: [string, string, string, boolean][] = []
    if (mode !== "dark" && HEX.test(c[fg] ?? "")) for (const bg of ["background", "surface"]) if (HEX.test(c[bg] ?? "")) pairs.push([c[fg], c[bg], bg === "surface" ? "cards and panels" : "page background", changed(fg) || changed(bg) || modeChanged])
    if (mode !== "light") {
      const ink = fg === "text" ? "#ece8e1" : "#a8a29a"
      pairs.push([ink, dc, "dark background", changed("primary") || modeChanged], [ink, dp, "dark cards and panels", changed("primary") || modeChanged])
    }
    const bad = pairs.find(([f, b, , touched]) => touched && contrast(f, b) < TEXT_CONTRAST_MIN)
    if (bad) out.push({ pointer: `/branding/colors/${fg}`, code: "contrast_insufficient", message: `${fg === "text" ? "Text" : "Secondary text"} would be hard to read on the ${bad[2]}: ${contrast(bad[0], bad[1]).toFixed(1)}:1 (needs ${TEXT_CONTRAST_MIN}:1)` })
  }
  for (const key of ["primary", "accent"]) {
    const fill = c[key]
    if (!HEX.test(fill ?? "")) continue
    const against: [string, string, boolean][] = []
    if (mode !== "dark") for (const bg of ["background", "surface"]) if (HEX.test(c[bg] ?? "")) against.push([bg, c[bg], changed(key) || changed(bg) || modeChanged])
    if (mode !== "light" && HEX.test(c.primary ?? "")) {
      const touched = changed(key) || changed("primary") || modeChanged
      against.push(["dark background", darkMix(c.primary, 0.22, 10), touched], ["dark panel", darkMix(c.primary, 0.3, 20), touched])
    }
    const bad = against.find(([, bg, touched]) => touched && contrast(fill, bg) < CONTROL_CONTRAST_MIN)
    if (bad) out.push({ pointer: `/branding/colors/${key}`, code: "control_not_visible", message: `Buttons in the ${key === "accent" ? "secondary" : key} colour would not stand out on the ${bad[0]}: ${contrast(fill, bad[1]).toFixed(1)}:1 (needs ${CONTROL_CONTRAST_MIN}:1)${mode === "light" ? "" : ". Choose a lighter colour or the light appearance"}` })
  }
  return out
}

/**
 * A template keeps the merchant's appearance while replacing colours, so its whole result is judged when that appearance
 * can be dark. Light results are the built-in designs or colours the draft already had.
 */
export function templateIssues(after: any): DesignIssue[] {
  if ((after?.appearance ?? "light") === "light") return []
  return designIssues(undefined, after).filter((x) => x.code !== "unapproved_font")
}

/** Everything a client may offer. */
export function designCatalogue() {
  return {
    fonts: APPROVED_FONTS,
    values: DESIGN_VALUES,
    palettes: Object.entries(PALETTES).map(([id, colors]) => ({ id, name: SEDRA_PRESETS[id as PresetId].name, colors })),
    industry_presets: PRESET_IDS.map((id) => ({ id, name: SEDRA_PRESETS[id].name, tokens: sedraBranding(SEDRA_PRESETS[id]) })),
    unsupported_controls: UNSUPPORTED_CONTROLS,
    notes: ["primary is the button colour; secondary is the accent colour.", "spacing applies to the Sedra theme only."],
  }
}
