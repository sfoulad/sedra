/**
 * Colour contrast for merchant palettes (WCAG 2.2 relative luminance). Merchant colours are stored as given; the
 * engine computes the text colour that goes on them and, when neither black nor white text reaches the target,
 * darkens or lightens the colour at render time until it does. Nothing is written back.
 */

const NAMED: Record<string, string> = { white: "#ffffff", black: "#000000" }

/** Parses #rgb, #rrggbb (and #rrggbbaa, alpha ignored) or rgb()/named white/black. Null when unknown. */
export function parseColor(input: unknown): [number, number, number] | null {
  if (typeof input !== "string") return null
  const v = (NAMED[input.trim().toLowerCase()] ?? input).trim().toLowerCase()
  let m = /^#([0-9a-f]{3})$/.exec(v)
  if (m) return [0, 1, 2].map((i) => parseInt(m![1][i] + m![1][i], 16)) as [number, number, number]
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(v)
  if (m) return [0, 2, 4].map((i) => parseInt(m![1].slice(i, i + 2), 16)) as [number, number, number]
  m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(v)
  if (m) return [1, 2, 3].map((i) => Math.min(255, Number(m![i]))) as [number, number, number]
  return null
}

export const toHex = (c: [number, number, number]) => "#" + c.map((x) => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, "0")).join("")

export function luminance([r, g, b]: [number, number, number]) {
  const ch = (x: number) => {
    const s = x / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)
}

export function contrast(a: [number, number, number], b: [number, number, number]) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

const WHITE: [number, number, number] = [255, 255, 255]
const INK: [number, number, number] = [17, 17, 17]

/** Mixes a colour towards a target by t (0..1). */
const mix = (c: [number, number, number], to: [number, number, number], t: number) => c.map((x, i) => x + (to[i] - x) * t) as [number, number, number]

/**
 * A fill colour and the text colour for it with at least `min` contrast. Keeps the merchant's colour when white or
 * near-black text already passes; otherwise moves the fill towards black (or white, whichever needs the smaller step)
 * until the better text colour passes.
 */
export function onColor(fill: unknown, fallback: string, min = 4.5): { fill: string; text: string } {
  const base = parseColor(fill) ?? parseColor(fallback)!
  const pick = (c: [number, number, number]) => (contrast(c, WHITE) >= contrast(c, INK) ? WHITE : INK)
  if (contrast(base, pick(base)) >= min) return { fill: toHex(base), text: toHex(pick(base)) }
  for (const dir of luminance(base) > 0.18 ? [[0, 0, 0], [255, 255, 255]] : [[255, 255, 255], [0, 0, 0]]) {
    for (let t = 0.05; t <= 1.0001; t += 0.05) {
      const c = mix(base, dir as [number, number, number], t)
      if (contrast(c, pick(c)) >= min) return { fill: toHex(c), text: toHex(pick(c)) }
    }
  }
  return { fill: "#111111", text: "#ffffff" }
}

/**
 * A foreground colour (text or icon) with at least `min` contrast on the given background: the merchant's colour
 * when it passes, otherwise the closest darker (or lighter) version that does.
 */
export function readableOn(fg: unknown, bg: unknown, fallbackFg: string, min = 4.5): string {
  const f = parseColor(fg) ?? parseColor(fallbackFg)!
  const b = parseColor(bg) ?? WHITE
  if (contrast(f, b) >= min) return toHex(f)
  const dir: [number, number, number] = luminance(b) > 0.18 ? [0, 0, 0] : [255, 255, 255]
  for (let t = 0.05; t <= 1.0001; t += 0.05) {
    const c = mix(f, dir, t)
    if (contrast(c, b) >= min) return toHex(c)
  }
  return toHex(dir)
}
