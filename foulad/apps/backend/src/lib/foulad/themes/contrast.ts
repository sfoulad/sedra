/**
 * WCAG 2.2 contrast helpers (pure). The storefront has its own copy (apps/storefront/src/contrast.ts) because the two
 * apps share no code; both are unit-tested against the same reference values.
 */
const ch = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }

/** Relative luminance of a #RRGGBB colour (0 black … 1 white). */
export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16)
  return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255)
}

/** Contrast ratio between two #RRGGBB colours (1 … 21). */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

/** AA for normal text. */
export const AA_TEXT = 4.5

/** The better of white and near-black text on a background colour, with its ratio. */
export function textOn(bg: string, light = "#ffffff", dark = "#111111"): { color: string; ratio: number } {
  const l = contrast(bg, light), d = contrast(bg, dark)
  return l >= d ? { color: light, ratio: l } : { color: dark, ratio: d }
}

/** True when some text colour (white or near-black) reaches AA on this colour used as a background. */
export const usableAsBackground = (hex: string) => /^#[0-9a-fA-F]{6}$/.test(hex) && textOn(hex).ratio >= AA_TEXT
