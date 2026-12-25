import { scanUnsafe, type DraftIssue } from "./apple-fm/safety"
import { imageUrlIssues } from "./apple-fm/resolve"
import { toPointer } from "./apple-fm/safety"

/**
 * Website Studio security guards shared by EVERY write and publish path (security review WS-01..WS-09, 2026-12-25):
 * one place for the closed font list, the link rule, the mandatory legal footer links, and the publish-time safeguards.
 * Leaf module: no import of the website engine (website.ts imports this file).
 */
type C = any

/* ------------------------------------------------------------------ fonts (closed approved list) */

export const FONTS = {
  latin: ["Figtree", "Inter", "DM Sans", "Playfair Display", "Lora", "Cormorant Garamond", "Montserrat", "Instrument Sans", "Fraunces", "Readex Pro"],
  arabic: ["Tajawal", "IBM Plex Sans Arabic", "Cairo", "Noto Kufi Arabic", "Amiri", "Readex Pro", "Noto Naskh Arabic"],
} as const

const FONT_KEYS: Array<[string, readonly string[]]> = [["font_latin", FONTS.latin], ["heading_font", FONTS.latin], ["font_arabic", FONTS.arabic]]

/** A font name is accepted only from the approved list. Checked for values that CHANGE (stored legacy values are not blamed on an edit). */
export function fontIssues(next: any, prev?: any): DraftIssue[] {
  const out: DraftIssue[] = []
  if (!next || typeof next !== "object") return out
  for (const [k, list] of FONT_KEYS) {
    const v = next[k]
    if (v === undefined || v === null) continue
    if (prev && prev[k] === v) continue
    if (typeof v !== "string" || !list.includes(v)) out.push({ pointer: `/branding/${k}`, code: "font_not_approved", message: `"${String(v).slice(0, 40)}" is not an approved font. Use one of: ${list.join(", ")}` })
  }
  return out
}

/* ------------------------------------------------------------------ links and tokens */

const walk = (v: unknown, fn: (v: unknown, path: Array<string | number>) => void, path: Array<string | number> = []) => {
  fn(v, path)
  if (Array.isArray(v)) v.forEach((x, i) => walk(x, fn, [...path, i]))
  else if (v && typeof v === "object") for (const k of Object.keys(v as any)) walk((v as any)[k], fn, [...path, k])
}

/** A link may never be protocol-relative (//host) or carry a backslash (/\host): both leave the site on some browsers. Applies to everyone. */
export function hrefIssues(value: unknown, base: Array<string | number> = []): DraftIssue[] {
  const out: DraftIssue[] = []
  walk(value, (v, path) => {
    if (typeof v === "string" && path[path.length - 1] === "href" && (/^[\/\\]{2}/.test(v) || v.includes("\\") || /^\/\s*[\/\\]/.test(v))) out.push({ pointer: toPointer([...base, ...path]), code: "unsafe_link", message: "Links must be a store path (for example /products), an https URL, mailto: or tel:; // and backslashes are not allowed" })
  })
  return out.slice(0, 50)
}

/** The business-profile tokens the storefront resolves ({{trading_name}} ...). A closed list: the only {{ }} a person may type. */
export const PROFILE_TOKENS = ["trading_name", "legal_name", "legal_entity_type", "cr_number", "cr_branch", "registered_address", "contact_email", "contact_phone", "contact_whatsapp", "contact_address", "opening_hours"]
const TOKEN_RE = new RegExp(`\\{\\{\\s*(?:${PROFILE_TOKENS.join("|")})\\s*\\}\\}`, "g")
/** Copy of `value` with the approved profile tokens replaced by a neutral word, so the content scan can refuse every other template syntax. */
export function stripProfileTokens<T>(value: T): T {
  if (typeof value === "string") return value.replace(TOKEN_RE, "x") as any
  if (Array.isArray(value)) return value.map(stripProfileTokens) as any
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as any).map(([k, v]) => [k, stripProfileTokens(v)])) as any
  return value
}

/**
 * Content scan of a WHOLE stored configuration (publish, rollback, schedule): scanUnsafe is bounded to 64 KB per call,
 * so each top-level key (and each section, page or item of an array) is scanned on its own. Profile tokens are allowed.
 */
export function scanWholeConfig(cfg: any): DraftIssue[] {
  const out: DraftIssue[] = []
  const LIMIT = 60_000
  const size = (v: unknown) => { try { return JSON.stringify(v ?? null).length } catch { return Infinity } }
  const go = (v: unknown, path: Array<string | number>) => {
    if (out.length >= 50) return
    if (size(v) <= LIMIT || v === null || typeof v !== "object") {
      for (const x of scanUnsafe(stripProfileTokens(v))) out.push({ ...x, pointer: toPointer(path) + (x.pointer === "" ? "" : x.pointer) })
      return
    }
    // Too big for one scan: look at every element or key on its own (the pieces keep their pointer).
    if (Array.isArray(v)) v.forEach((x, i) => go(x, [...path, i]))
    else for (const [k, x] of Object.entries(v as any)) go(x, [...path, k])
  }
  go(cfg ?? {}, [])
  return out.slice(0, 50)
}

/* ------------------------------------------------------------------ mandatory legal notices */

/**
 * The platform's legal pages that apply to every storefront (customers sign in and check out under them, see sign-in and
 * account views). They are ALWAYS linked in the footer: Core adds them to a draft on every write and on publish, rollback
 * and scheduled publish, and the storefront renders them even when a stored configuration lacks them. Refund and return
 * policies are the merchant's own words and have no platform page yet (product gap): a policy link the live website
 * already shows cannot be removed by a redesign (legalContinuityIssues).
 */
export const LEGAL_LINKS = [
  { id: "legal_terms", kind: "terms", href: "https://sedra.one/terms", label: { en: "Terms of service", ar: "شروط الخدمة" } },
  { id: "legal_privacy", kind: "privacy", href: "https://sedra.one/privacy", label: { en: "Privacy policy", ar: "سياسة الخصوصية" } },
] as const

const FOOTER_MAX = 20
const hrefKey = (h: unknown) => String(h ?? "").trim().toLowerCase().replace(/\/+$/, "").replace(/^https:\/\/www\.sedra\.one/, "https://sedra.one")

/** Adds the missing platform legal links to the footer (in place). Returns the ones added, or `full` when the footer has no room. */
export function ensureLegalLinks(cfg: any): { added: string[]; full: boolean } {
  const footer: any[] = cfg?.navigation?.footer
  if (!Array.isArray(footer)) return { added: [], full: false }
  const missing = LEGAL_LINKS.filter((l) => !footer.some((n) => hrefKey(n?.href) === hrefKey(l.href)))
  if (!missing.length) return { added: [], full: false }
  if (footer.length + missing.length > FOOTER_MAX) return { added: [], full: true }
  for (const l of missing) footer.push({ id: l.id, label: { ...l.label }, href: l.href })
  return { added: missing.map((l) => l.id), full: false }
}
export const legalFooterFullIssue = (): DraftIssue => ({ pointer: "/navigation/footer", code: "mandatory_footer_full", message: `The footer has no room for the mandatory legal links (terms, privacy); keep at most ${FOOTER_MAX - LEGAL_LINKS.length} other footer links` })

const KINDS: Array<[string, RegExp]> = [
  ["refund_returns", /(refund|return|exchange|الاسترجاع|الإرجاع|الاستبدال)/i],
  ["terms", /(terms|الشروط)/i],
  ["privacy", /(privacy|الخصوصية)/i],
  ["shipping", /(shipping|deliver(y|ies)-?polic|الشحن)/i],
]
const kindsOf = (n: any) => KINDS.filter(([, re]) => re.test(String(n?.href ?? "")) || re.test(`${n?.label?.en ?? ""} ${n?.label?.ar ?? ""}`)).map(([k]) => k)
const LEGAL_SLUG = /(^|-)(terms|privacy|refunds?|returns?|polic(y|ies)|cookies?|legal|shipping|warranty)(-|$)/

/**
 * What the live website already shows as legal notice (a footer link of a kind, a legal page) must still be there in the
 * configuration about to replace it. Pure. Code mandatory_component_removed.
 */
export function legalContinuityIssues(published: any, next: any): DraftIssue[] {
  const out: DraftIssue[] = []
  if (!published) return out
  const nextFooter: any[] = next?.navigation?.footer ?? []
  const have = new Set(nextFooter.flatMap(kindsOf))
  const reported = new Set<string>()
  ;(published.navigation?.footer ?? []).forEach((n: any, i: number) => {
    for (const k of kindsOf(n)) if (!have.has(k) && !reported.has(k)) { reported.add(k); out.push({ pointer: `/navigation/footer/${i}`, code: "mandatory_component_removed", message: `The ${k.replace("_", "/")} link is a legal notice the live website shows; keep a footer link of that kind` }) }
  })
  const slugs = new Set((next?.pages ?? []).map((p: any) => p.slug))
  ;(published.pages ?? []).forEach((p: any, i: number) => { if (LEGAL_SLUG.test(String(p.slug)) && !slugs.has(p.slug)) out.push({ pointer: `/pages/${i}`, code: "mandatory_component_removed", message: `The legal page "${p.slug}" cannot be removed` }) })
  return out
}

/* ------------------------------------------------------------------ publish-time safeguards */

/**
 * Content checks of a stored configuration that is about to go live or become the draft (publish, rollback, schedule, template):
 * content safety scan, link rule, fonts and library-only images. Images already on the PUBLISHED website are grandfathered;
 * images that only exist in the draft are not (a draft written before the validators existed cannot go live unchecked).
 */
export async function contentIssues(c: C, tenantId: string, cfg: any, published: any): Promise<DraftIssue[]> {
  const out: DraftIssue[] = [...scanWholeConfig(cfg), ...hrefIssues(cfg), ...fontIssues(cfg?.branding, published?.branding)]
  out.push(...(await imageUrlIssues(c, tenantId, cfg, [published ?? null])))
  return out.slice(0, 50)
}
