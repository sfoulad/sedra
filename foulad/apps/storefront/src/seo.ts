/**
 * Canonical URLs, language alternates and meta fallbacks (D16 criterion 2), pure and unit-tested. The page language
 * is part of the URL: the store's default language lives at the clean URL and the other language at `?lang=<code>`,
 * so every variant has its own address, declares itself canonical and lists every variant (and x-default).
 */
import type { Locale } from "./i18n"

/** Query parameters that grant access or carry a person's state: never echoed into any public URL or link. */
const PRIVATE_PARAMS = ["preview", "campaign_preview", "token", "cart_id", "customer_id", "added"]
/** The only parameters that change what a page is (the rest is presentation: sort, filter, variant, search text). */
const CANONICAL_PARAMS: Record<string, string[]> = { "/products": ["category", "page"] }

/** Path and query of a request without private parameters (the language parameter stays, it is part of the address). */
export function publicPath(url: URL): string {
  const p = new URLSearchParams(url.search)
  for (const k of PRIVATE_PARAMS) p.delete(k)
  const q = p.toString()
  return url.pathname + (q ? `?${q}` : "")
}

/** The language-neutral canonical path: the whitelisted parameters only, `page=1` dropped, no language, no duplicates. */
export function canonicalPath(path: string): string {
  const [pathname, search = ""] = path.split("?")
  const keep = CANONICAL_PARAMS[pathname] ?? []
  const src = new URLSearchParams(search)
  const out = new URLSearchParams()
  for (const k of keep) {
    const v = src.get(k)
    if (v && !(k === "page" && v === "1")) out.set(k, v)
  }
  const q = out.toString()
  return pathname + (q ? `?${q}` : "")
}

/** The address of one language variant of a canonical path. */
export function variantUrl(origin: string, canon: string, locale: Locale, defaultLocale: Locale): string {
  const base = origin + (canon === "/" ? "/" : canon)
  return locale === defaultLocale ? base : `${base}${canon.includes("?") ? "&" : "?"}lang=${locale}`
}

export type Alternate = { hreflang: string; href: string }
/** Every language variant plus x-default (the default-language address), identical on every variant of the page. */
export function alternates(origin: string, canon: string, defaultLocale: Locale): Alternate[] {
  const v = (l: Locale) => ({ hreflang: l, href: variantUrl(origin, canon, l, defaultLocale) })
  return [v("en"), v("ar"), { hreflang: "x-default", href: variantUrl(origin, canon, defaultLocale, defaultLocale) }]
}

/** The locale a store serves when the visitor states none; anything unexpected is English. */
export const defaultLocaleOf = (tenant: { default_locale?: unknown } | null | undefined): Locale => (tenant?.default_locale === "ar" ? "ar" : "en")

/** A description of at most `max` characters cut at a word, whitespace collapsed; "" for non-text. */
export function clip(text: unknown, max = 155): string {
  const s = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : ""
  if (s.length <= max) return s
  const cut = s.slice(0, max - 1)
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), Math.floor(max * 0.6))).replace(/[\s,.;:–-]+$/, "") + "…"
}
