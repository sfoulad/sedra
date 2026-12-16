import { scanUnsafe, type DraftIssue } from "./apple-fm/safety"

/**
 * Validation target for product text (marketing.product_description_draft@1, D12). The Sedra app's on-device model
 * (or an assistant, or a person) drafts a title or description; this checks it without saving anything, the way
 * website.validate_draft does for the website. Mandatory checks are `issues` (the text is refused); advisory checks
 * are `warnings` (the person decides). `normalized_patch` is exactly what to send to catalog.products.update.
 * Pure and deterministic: no model call, no network, no cost.
 */
export const PRODUCT_TEXT_LIMITS = { title_max: 200, title_ar_max: 200, description_max: 5000, description_ar_max: 5000, description_min_advised: 30, description_mobile_advised: 1200 } as const

export type ProductTextInput = { title?: string; title_ar?: string; description?: string; description_ar?: string }
export type CurrentProductText = { title?: string | null; description?: string | null; title_ar?: string | null; description_ar?: string | null }
const FIELDS = ["title", "title_ar", "description", "description_ar"] as const
type Field = (typeof FIELDS)[number]

const MAX: Record<Field, number> = { title: PRODUCT_TEXT_LIMITS.title_max, title_ar: PRODUCT_TEXT_LIMITS.title_ar_max, description: PRODUCT_TEXT_LIMITS.description_max, description_ar: PRODUCT_TEXT_LIMITS.description_ar_max }
const ARABIC = /[؀-ۿݐ-ݿ]/g
const LATIN = /[A-Za-z]/g
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length

/** Trim, NFC, normalise line breaks; never changes the words. */
export function normalizeText(s: string) {
  return s.normalize("NFC").replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
}

export function validateProductText(input: ProductTextInput, current: CurrentProductText | null = null) {
  const issues: DraftIssue[] = []
  const warnings: DraftIssue[] = []
  const issue = (f: Field, code: string, message: string) => issues.push({ pointer: `/${f}`, code, message })
  const warn = (f: Field, code: string, message: string) => warnings.push({ pointer: `/${f}`, code, message })
  const given = FIELDS.filter((f) => input[f] !== undefined)
  if (!given.length) issues.push({ pointer: "", code: "nothing_to_validate", message: "Give at least one of title, title_ar, description, description_ar" })

  // Mandatory: content safety (plain text only), then limits. The safety scan runs on the raw text, before normalising.
  for (const f of given) issues.push(...scanUnsafe({ [f]: input[f] }))
  const out: Record<string, string> = {}
  for (const f of given) {
    const raw = String(input[f])
    if (raw.length > MAX[f] * 2) { issue(f, "too_long", `At most ${MAX[f]} characters`); continue }
    const t = normalizeText(raw)
    out[f] = t
    if (t.length > MAX[f]) issue(f, "too_long", `At most ${MAX[f]} characters`)
    if (f === "title" && !t) issue(f, "required", "The title cannot be empty")
  }

  // Advisory.
  for (const f of given) {
    const t = out[f]
    if (t === undefined || !t) continue
    const arabic = count(t, ARABIC), latin = count(t, LATIN), letters = arabic + latin
    if (f.endsWith("_ar") && letters > 0 && arabic === 0) warn(f, "not_arabic", "This is the Arabic text but it contains no Arabic letters")
    if (!f.endsWith("_ar") && letters > 0 && arabic > latin) warn(f, "not_english", "This is the English text but it is mostly Arabic; use the Arabic field for Arabic")
    if (latin >= 12 && t === t.toUpperCase() && /[A-Z]/.test(t)) warn(f, "all_caps", "All capital letters read as shouting; use normal capitalisation")
    if (/([!?.،؟])\1{2,}/.test(t)) warn(f, "repeated_punctuation", "Repeated punctuation looks untidy; use one mark")
    if (f.startsWith("description")) {
      if (/\bhttps?:\/\/|\bwww\.\S/i.test(t)) warn(f, "contains_link", "Links are not shown as links; contact and web addresses belong to the business profile")
      if (/[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(t) || /(?:\+|00)\d[\d\s-]{7,}/.test(t)) warn(f, "contains_contact_details", "Contact details belong to the business profile, not the product text")
      if (t.length > PRODUCT_TEXT_LIMITS.description_mobile_advised) warn(f, "long_for_mobile", `Longer than ${PRODUCT_TEXT_LIMITS.description_mobile_advised} characters is hard to read on a phone`)
    }
  }
  if (out.description !== undefined && out.description.length > 0 && out.description.length < PRODUCT_TEXT_LIMITS.description_min_advised) warn("description", "short_description", `Fewer than ${PRODUCT_TEXT_LIMITS.description_min_advised} characters tells shoppers little`)
  if (out.description === "") warn("description", "empty_description", "An empty description clears the current one")
  if (out.title && out.description && out.title.toLowerCase() === out.description.toLowerCase()) warn("description", "same_as_title", "The description repeats the title")

  // What actually changes against the product's current text (when a product was given).
  const changes: Record<string, boolean> | null = current ? Object.fromEntries(given.map((f) => [f, (out[f] ?? "") !== normalizeText(String(current[f] ?? ""))])) : null
  if (changes && given.length && Object.values(changes).every((v) => !v)) warnings.push({ pointer: "", code: "no_change", message: "The text is the same as the product's current text" })

  const valid = issues.length === 0
  return { valid, issues: issues.slice(0, 50), warnings: warnings.slice(0, 50), limits: PRODUCT_TEXT_LIMITS, changes, normalized_patch: valid ? out : null }
}
