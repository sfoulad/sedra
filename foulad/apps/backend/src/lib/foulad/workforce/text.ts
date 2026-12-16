import type { L10n } from "./types"

/** Fills {name} placeholders in both languages. Values are plain facts (numbers, order numbers, product names). */
export function fill(t: L10n, v: Record<string, string | number | L10n>): L10n {
  const f = (s: string, lang: "en" | "ar") => s.replace(/\{(\w+)\}/g, (_, k) => {
    const x = v[k]
    return x === undefined ? `{${k}}` : typeof x === "object" ? x[lang] : String(x)
  })
  return { en: f(t.en, "en"), ar: f(t.ar, "ar") }
}

/** A short list of names, at most `max`, with "and N more" in each language. */
export function listOf(names: string[], max = 3): L10n {
  const shown = names.slice(0, max)
  const more = names.length - shown.length
  return { en: shown.join(", ") + (more > 0 ? ` and ${more} more` : ""), ar: shown.join("، ") + (more > 0 ? ` و${more} غيرها` : "") }
}

/** Money as Core reports it: a decimal string or number with the currency code; never summed across currencies. */
export const money = (amount: string | number, currency: string) => `${typeof amount === "number" ? amount.toString() : amount} ${String(currency ?? "").toUpperCase()}`

export const HOURS = (h: number): L10n => ({ en: h === 1 ? "1 hour" : `${h} hours`, ar: h === 1 ? "ساعة واحدة" : h === 2 ? "ساعتين" : h <= 10 ? `${h} ساعات` : `${h} ساعة` })

export const join = (parts: L10n[], sep: L10n = { en: " ", ar: " " }): L10n => ({ en: parts.map((p) => p.en).filter(Boolean).join(sep.en), ar: parts.map((p) => p.ar).filter(Boolean).join(sep.ar) })
