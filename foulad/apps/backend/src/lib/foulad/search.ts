/**
 * Storefront product search (D16 criterion 1): Arabic-aware matching over a business's own published products.
 *
 * Medusa's stock `q` filter only looks at the English title, description and handle, so an Arabic query found
 * nothing: the Arabic title and description live in product metadata (`title_ar`, `description_ar`). This module is
 * pure (no I/O) so the normalisation and the matching are unit-tested on their own.
 */

/** Arabic-Indic and extended Arabic-Indic digits to ASCII. */
const DIGITS: Record<string, string> = { "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4", "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9", "۰": "0", "۱": "1", "۲": "2", "۳": "3", "۴": "4", "۵": "5", "۶": "6", "۷": "7", "۸": "8", "۹": "9" }

/**
 * Folds text for matching, in both languages: NFKC, lower case, no diacritics (harakat, dagger alef, Quranic marks) or
 * tatweel, alef forms (أ إ آ ٱ) to ا, alef maqsura ى and Persian ی to ي, ta marbuta ة to ه, Persian ک to ك, Arabic-Indic
 * digits to ASCII, punctuation to a space, whitespace collapsed.
 */
export function normalizeSearchText(input: unknown): string {
  if (typeof input !== "string") return ""
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[ً-ٰٟۖ-ۭـ]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/[ىی]/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ک/g, "ك")
    .replace(/[٠-٩۰-۹]/g, (d) => DIGITS[d] ?? d)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ")
}

export type SearchableProduct = {
  id: string
  title?: string | null
  handle?: string | null
  description?: string | null
  metadata?: Record<string, unknown> | null
  created_at?: string | Date | null
  categories?: { id: string }[] | null
  variants?: { sku?: string | null }[] | null
}

const str = (v: unknown) => (typeof v === "string" ? v : "")

/** Every searchable text of a product, folded and joined: titles and descriptions in both languages, handle, SKUs. */
export function searchHaystack(p: SearchableProduct): { title: string; all: string } {
  const title = [str(p.title), str(p.metadata?.title_ar)].map(normalizeSearchText).filter(Boolean).join(" ")
  const rest = [str(p.description), str(p.metadata?.description_ar), str(p.handle).replace(/-/g, " "), ...(p.variants ?? []).map((v) => str(v.sku))].map(normalizeSearchText).filter(Boolean).join(" ")
  return { title, all: `${title} ${rest}`.trim() }
}

const MAX_QUERY_TOKENS = 8

/**
 * Products matching `q` (every word must appear somewhere in the folded text), best first: a title that starts with
 * the query, then a title that contains every word, then description, handle or SKU matches; newest first inside a
 * group. An empty query matches everything, newest first. `categoryId` narrows to one category.
 */
export function searchProducts<T extends SearchableProduct>(products: T[], q: string, opts: { categoryId?: string } = {}): T[] {
  const needle = normalizeSearchText(q)
  const tokens = needle ? needle.split(" ").slice(0, MAX_QUERY_TOKENS) : []
  const time = (p: T) => (p.created_at ? new Date(p.created_at as any).getTime() || 0 : 0)
  const scored: { p: T; rank: number }[] = []
  for (const p of products) {
    if (opts.categoryId && !(p.categories ?? []).some((c) => c.id === opts.categoryId)) continue
    if (!tokens.length) { scored.push({ p, rank: 3 }); continue }
    const h = searchHaystack(p)
    if (!tokens.every((t) => h.all.includes(t))) continue
    const rank = h.title.startsWith(needle) ? 0 : tokens.every((t) => h.title.includes(t)) ? 1 : 2
    scored.push({ p, rank })
  }
  return scored.sort((a, b) => a.rank - b.rank || time(b.p) - time(a.p) || a.p.id.localeCompare(b.p.id)).map((x) => x.p)
}
