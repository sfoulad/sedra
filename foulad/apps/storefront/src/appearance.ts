/**
 * Storefront appearance and logo choice (pure, unit-tested).
 *
 * `branding.appearance` ("light" | "dark" | "system") is optional in the website configuration. Absent or unknown means
 * light: the storefront no longer turns dark by itself on a phone in dark mode (owner decision 2026-12-02). "system"
 * keeps the earlier behaviour (follow `prefers-color-scheme`), "dark" is always dark. There is no shopper-facing toggle.
 * The mode is set once on the root (`data-theme`), on the hook views.tsx already had: `:root:not([data-theme=light])`.
 *
 * `branding.logo_dark` is an optional logo for dark surfaces. In a dark appearance it is used when set; otherwise the
 * regular logo stays visible on a light plate whenever the header takes the page background (so it turns dark with it).
 */
import { contrast, luminance, parseColor, toHex } from "./contrast"

export type Appearance = "light" | "dark" | "system"
export const appearanceOf = (site: any): Appearance => {
  const a = site?.branding?.appearance
  return a === "dark" || a === "system" ? a : "light"
}

/** The page background in the dark palette (views.tsx: color-mix(in srgb, primary 22%, #0a0a0a)), as a hex colour. */
export function darkBackground(primary: string): string {
  const p = parseColor(primary) ?? [17, 24, 39]
  return toHex(p.map((x, i) => x * 0.22 + 10 * 0.78) as [number, number, number])
}

/** The plate behind a regular logo shown on a dark surface; its contrast against the dark page is at least 3:1 (non-text, WCAG 1.4.11). */
export const LOGO_PLATE = "#f4f1ea"
export const plateContrast = (primary: string) => contrast(parseColor(LOGO_PLATE)!, parseColor(darkBackground(primary))!)
export const isDark = (hex: string) => luminance(parseColor(hex) ?? [255, 255, 255]) < 0.18

export type LogoPlan =
  | { kind: "none" }
  | { kind: "single"; src: string; plate: boolean }
  /** system: the dark logo only where the device is dark (a <picture> source). */
  | { kind: "picture"; src: string; dark: string }

/**
 * Which logo image to draw. `followsBg`: the header surface takes the page background (the Sedra theme, light and
 * transparent headers), so it changes with the appearance. A solid header keeps the merchant's primary colour in every
 * appearance, so nothing about its logo changes (no plate).
 */
export function logoPlan(opts: { appearance: Appearance; logo?: string | null; logoDark?: string | null; followsBg: boolean }): LogoPlan {
  const { appearance, followsBg } = opts
  const regular = opts.logo || null, dark = opts.logoDark || null
  if (appearance === "light") return regular ? { kind: "single", src: regular, plate: false } : { kind: "none" }
  if (appearance === "dark") {
    if (dark) return { kind: "single", src: dark, plate: false }
    return regular ? { kind: "single", src: regular, plate: followsBg } : { kind: "none" }
  }
  // system
  if (dark && regular) return { kind: "picture", src: regular, dark }
  if (dark) return { kind: "single", src: dark, plate: false }
  return regular ? { kind: "single", src: regular, plate: followsBg } : { kind: "none" }
}
