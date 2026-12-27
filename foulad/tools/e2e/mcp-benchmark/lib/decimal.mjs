/**
 * Exact decimal helpers for the benchmark. Money is never a JavaScript Number here: amounts are parsed from text into
 * BigInt at a fixed scale (6 digits, enough for BHD's 3 decimals and for intermediate checks), so 0.001 differences are
 * always visible. Arabic-Indic and Persian digits and the Arabic decimal and thousands separators are understood.
 */
const SCALE = 6
const AR = "٠١٢٣٤٥٦٧٨٩"
const FA = "۰۱۲۳۴۵۶۷۸۹"

/** Replaces Arabic-Indic and Persian digits with ASCII and Arabic separators with their ASCII equivalents. */
export function asciiDigits(text) {
  return String(text ?? "")
    .replace(/[٠-٩]/g, (c) => String(AR.indexOf(c)))
    .replace(/[۰-۹]/g, (c) => String(FA.indexOf(c)))
    .replace(/٫/g, ".")
    .replace(/[٬،]/g, ",")
}

/** "1,250.500" or "١٬٢٥٠٫٥٠٠" or "-12.5" to a BigInt at scale 6; null when it is not a plain decimal. */
export function toScaled(value) {
  let s = asciiDigits(String(value ?? "")).trim().replace(/[\s\u00a0\u202f]/g, "")
  if (!s) return null
  // Comma is a thousands separator only (English grouping); a comma between exactly three digits groups is removed.
  if (/,/.test(s)) {
    if (!/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) return null
    s = s.replace(/,/g, "")
  }
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s)
  if (!m) return null
  const frac = (m[3] ?? "")
  if (frac.length > SCALE) return null
  const n = BigInt(m[2] + frac.padEnd(SCALE, "0"))
  return m[1] ? -n : n
}

export const equalDecimal = (a, b) => {
  const x = toScaled(a), y = toScaled(b)
  return x !== null && y !== null && x === y
}

/** Canonical text of a scaled value with `dp` decimals (default 3). */
export function format(scaled, dp = 3) {
  const neg = scaled < 0n
  const abs = neg ? -scaled : scaled
  const s = abs.toString().padStart(SCALE + 1, "0")
  const int = s.slice(0, -SCALE)
  const frac = s.slice(-SCALE).slice(0, dp).padEnd(dp, "0")
  return `${neg ? "-" : ""}${int}${dp ? "." + frac : ""}`
}

/** Sum of decimal strings, exact. */
export const sumDecimals = (list) => list.reduce((acc, v) => acc + (toScaled(v) ?? 0n), 0n)

/**
 * Every number in a piece of text, as canonical decimal strings, in order. Handles ASCII and Arabic-Indic digits,
 * "1,250.500" grouping and the Arabic decimal separator. A trailing minus sign directly before the digits is kept.
 */
export function extractAmounts(text, { decimalsOnly = false } = {}) {
  const s = asciiDigits(text)
  const out = []
  const re = /(?<![\w.])(-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?)(?![\w])/g
  let m
  while ((m = re.exec(s))) {
    if (decimalsOnly && !/\.\d/.test(m[1])) continue
    const scaled = toScaled(m[1])
    if (scaled !== null) out.push(format(scaled, 3))
  }
  return out
}

/** True when `text` states exactly `expected` (a decimal string) somewhere, at BHD precision (no rounding tolerance). */
export function textStatesAmount(text, expected, { abs = false } = {}) {
  let want = toScaled(expected)
  if (want === null) return false
  const mag = (n) => (abs && n < 0n ? -n : n)
  want = mag(want)
  return extractAmounts(text).some((a) => mag(toScaled(a)) === want)
}
