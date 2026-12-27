import { FouladError } from "./errors"
import { scanUnsafe, toPointer, type DraftIssue } from "./apple-fm/safety"
import { contrastRatio } from "./apple-fm/shapes"
import { imageUrlIssues, ownLinkTest } from "./apple-fm/resolve"
export { PROFILE_TOKENS } from "./apple-fm/safety"

/**
 * Content safety and protected content of a website configuration. One rule set for every writer and every write path
 * (the app, Website Studio, AI assistants, integrations, templates, media replacement, publishing and scheduling):
 * website.ts calls it, so no client can choose to skip it.
 *
 * `trusted` holds configurations whose content is already accepted (the published site, and on a draft edit the draft
 * being edited): a text, link or image already there stays usable, so existing merchant content keeps working.
 */
type C = any

/* fonts: a closed approved list */

export const FONTS = {
  latin: ["Figtree", "Inter", "DM Sans", "Playfair Display", "Lora", "Cormorant Garamond", "Montserrat", "Instrument Sans", "Fraunces", "Readex Pro"],
  arabic: ["Tajawal", "IBM Plex Sans Arabic", "Cairo", "Noto Kufi Arabic", "Amiri", "Readex Pro", "Noto Naskh Arabic"],
} as const

const FONT_KEYS: Array<[string, readonly string[]]> = [["font_latin", FONTS.latin], ["heading_font", FONTS.latin], ["font_arabic", FONTS.arabic]]

/** A font name is accepted only from the approved list. A value already in a trusted configuration (stored legacy values) is not blamed on an edit. */
export function fontIssues(next: any, trusted: unknown[] = []): DraftIssue[] {
  const out: DraftIssue[] = []
  if (!next || typeof next !== "object") return out
  for (const [k, list] of FONT_KEYS) {
    const v = next[k]
    if (v === undefined || v === null) continue
    if (trusted.some((t: any) => t?.branding?.[k] === v)) continue
    if (typeof v !== "string" || !list.includes(v)) out.push({ pointer: `/branding/${k}`, code: "font_not_approved", message: `"${String(v).slice(0, 40)}" is not an approved font. Use one of: ${list.join(", ")}` })
  }
  return out
}


/**
 * What a write adds or changes: the parts of `patch` that are not byte-identical to something already stored (an object key,
 * or an element of a stored list). Content that is merely sent again is left out, so the size limit and the content scan
 * apply to new and changed content only.
 */
export function changedOnly(patch: unknown, stored: unknown[]): unknown {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  const go = (v: any, from: any[]): any => {
    if (v === undefined || from.some((x) => same(x, v))) return undefined
    if (Array.isArray(v)) {
      const known = from.filter(Array.isArray).flat()
      const kept = v.filter((el) => !known.some((x) => same(x, el)))
      return kept.length ? kept : undefined
    }
    if (v && typeof v === "object") {
      const objs = from.filter((x) => x && typeof x === "object" && !Array.isArray(x))
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(v)) { const d = go(v[k], objs.map((o) => o[k]).filter((x) => x !== undefined)); if (d !== undefined) out[k] = d }
      return Object.keys(out).length ? out : undefined
    }
    return v
  }
  return go(patch, stored.filter((x) => x !== null && x !== undefined)) ?? {}
}

/** `value` without the strings that are already stored (byte-identical): what is left is what a write adds or changes. */
export function withoutAccepted(value: unknown, accepted: Set<string>): unknown {
  if (typeof value === "string") return accepted.has(value) ? undefined : value
  if (Array.isArray(value)) return value.map((x) => withoutAccepted(x, accepted)).filter((x) => x !== undefined)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) { const r = withoutAccepted(v, accepted); if (r !== undefined) out[k] = r }
    return out
  }
  return value
}

/** Whether a write makes the footer longer or adds a link that was not there. A footer left as it is never grows. */
export function footerGrows(before: any, after: any): boolean {
  const was: any[] = before?.navigation?.footer ?? []
  const now: any[] = after?.navigation?.footer ?? []
  if (now.length > was.length) return true
  return now.some((n) => !was.some((w) => w?.href === n?.href))
}

/** Storefront areas the platform renders itself (cart, checkout, sign-in, account). */
const PROTECTED_PATH = /^\/(cart|checkout|account|login|log-in|signin|sign-in|auth)(\/|$)/i
/** Link labels that present a link as sign-in, account, cart or checkout (exact labels only). */
const PROTECTED_LABEL = /^(sign ?in|log ?in|login|my account|account|cart|checkout|تسجيل الدخول|حسابي|السلة|الدفع|إتمام الطلب)$/i

type Link = { href: string; labels: string[]; path: Array<string | number> }
function links(value: unknown): Link[] {
  const out: Link[] = []
  const go = (v: any, path: Array<string | number>) => {
    if (Array.isArray(v)) return v.forEach((x, i) => go(x, [...path, i]))
    if (!v || typeof v !== "object") return
    if (typeof v.href === "string") out.push({ href: v.href, labels: [v.label?.en, v.label?.ar].filter((x): x is string => typeof x === "string"), path: [...path, "href"] })
    for (const k of Object.keys(v)) go(v[k], [...path, k])
  }
  go(value, [])
  return out
}

const strings = (value: unknown, into: Set<string>) => {
  if (typeof value === "string") into.add(value)
  else if (value && typeof value === "object") for (const x of Object.values(value)) strings(x, into)
  return into
}
export const acceptedStrings = (trusted: unknown[]): Set<string> => trusted.reduce<Set<string>>((s, x) => strings(x, s), new Set())
export const at = (value: any, pointer: string) => pointer.split("/").slice(1).reduce((v, k) => v?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], value)

async function linkIssues(c: C, tenantId: string, cfg: unknown, trusted: unknown[]): Promise<DraftIssue[]> {
  const key = (l: Link) => JSON.stringify([l.href, l.labels])
  const known = new Set(trusted.flatMap((x) => links(x).map(key)))
  const issues: DraftIssue[] = []
  let own: ((h: string) => boolean) | null = null
  for (const l of links(cfg)) {
    const issue = (code: string, message: string) => issues.push({ pointer: toPointer(l.path), code, message })
    // A browser reads "//host" and "/\host" as another website, so the shape is checked before parsing, and for every link:
    // a link that is already stored (even live) is not grandfathered, because it sends shoppers to another site.
    if (/^\/[\/\\]|\\/.test(l.href)) { issue("link_not_allowed", "Use a path that starts with a single /, or a full https address"); continue }
    if (known.has(key(l))) continue
    let url: URL
    try { url = new URL(l.href, "https://store.invalid") } catch { issue("link_not_allowed", "This link is not a valid address"); continue }
    if (url.username || url.password) { issue("link_not_allowed", "Links with a user name or password are not allowed"); continue }
    if (l.href.startsWith("/")) continue
    const claims = l.labels.some((x) => PROTECTED_LABEL.test(x.trim())) || (url.protocol === "https:" && PROTECTED_PATH.test(url.pathname))
    if (claims && !(own ??= await ownLinkTest(c, tenantId))(l.href)) issue("protected_link", "Sign-in, account, cart and checkout links must point to this store (for example /account or /checkout)")
  }
  return issues
}

/**
 * Text that carries the footer, legal links and checkout must stay readable on the page and on panels. This floor is for
 * every writer (AI changes are also held to 4.5:1). A palette that is already published is left as it is; the storefront
 * renders it readably.
 */
export const READABLE_MIN = 3
export function readabilityIssues(colors: any, trusted: unknown[] = []): DraftIssue[] {
  if (!colors || typeof colors !== "object") return []
  // Compared key by key: the database (jsonb) does not keep the order of keys.
  const same = (other: any) => !!other && [...new Set([...Object.keys(colors), ...Object.keys(other)])].every((k) => colors[k] === other[k])
  if (trusted.some((t: any) => same(t?.branding?.colors))) return []
  const out: DraftIssue[] = []
  for (const fg of ["text", "muted"]) for (const bg of ["background", "surface"]) {
    if (!/^#[0-9a-fA-F]{6}$/.test(colors[fg]) || !/^#[0-9a-fA-F]{6}$/.test(colors[bg])) continue
    const ratio = contrastRatio(colors[fg], colors[bg])
    if (ratio < READABLE_MIN) out.push({ pointer: toPointer(["branding", "colors", fg]), code: "contrast_insufficient", message: `The ${fg} colour cannot be read on the ${bg} colour (${ratio.toFixed(1)}:1, at least ${READABLE_MIN}:1)` })
  }
  return out
}

/**
 * `automated`: the change comes from an AI client or an AI-assisted app write. A person may type the closed list of business
 * profile tokens ({{trading_name}} ...); automated writers may not, and nobody may type any other template syntax.
 */
export async function contentIssues(c: C, tenantId: string, cfg: unknown, trusted: unknown[], o: { automated?: boolean; rescanText?: boolean } = {}): Promise<DraftIssue[]> {
  // `rescanText`: no stored text is accepted as it is (a stored version being restored may have been written before these rules).
  const accepted = o.rescanText ? new Set<string>() : trusted.reduce<Set<string>>((s, x) => strings(x, s), new Set())
  const unsafe = scanUnsafe(cfg, { maxBytes: Infinity, profileTokens: !o.automated }).filter((x) => { const v = at(cfg, x.pointer); return !(typeof v === "string" && accepted.has(v)) })
  if (unsafe.length) return unsafe
  return [...fontIssues((cfg as any)?.branding, trusted), ...readabilityIssues((cfg as any)?.branding?.colors, trusted), ...(await imageUrlIssues(c, tenantId, cfg, trusted)), ...(await linkIssues(c, tenantId, cfg, trusted))]
}

/** The legal notices a website may carry (the same categories apps/storefront/src/nav.ts links at checkout). */
const LEGAL = {
  terms: /terms|الشروط/i,
  privacy: /privacy|الخصوصية/i,
  refund: /refund|return|exchange|الاسترجاع|الإرجاع|الاستبدال/i,
  shipping: /shipping|deliver(y|ies)-?polic|الشحن/i,
  policy: /cookie|warranty|\blegal\b|الضمان/i,
}
const footerLinks = (cfg: any): any[] => cfg?.navigation?.footer ?? []
const written = (v: any): boolean => (typeof v === "string" ? !!v.trim() : !!v && typeof v === "object" && Object.values(v).some(written))
/** A page a shopper can read: at least one section that is not hidden and carries text (a heading alone is not a notice). */
const readable = (s: any) => !s.hidden && [s.body, s.text, s.subtitle, ...(s.items ?? []).map((i: any) => [i.a, i.text, i.quote])].some(written)
const legalPages = (cfg: any): any[] => (cfg?.pages ?? []).filter((p: any) => p.sections?.some(readable))
const covers = (re: RegExp, x: any) => [x.href, x.slug, x.label?.en, x.label?.ar, x.title?.en, x.title?.ar].some((v) => typeof v === "string" && re.test(v))

/**
 * Published legal notices are never stripped: a terms, privacy or refund page or footer link that is live may be renamed
 * or replaced, not removed, hidden or emptied. An AI-assisted change must also keep the published addresses (a person may move them).
 * With `current` (a draft edit) only what this edit removes is reported, so an older draft stays editable.
 */
const isPlatformLink = (n: any) => LEGAL_LINKS.some((l) => hrefKey(l.href) === hrefKey(n?.href))
/** Categories a person may deliberately remove (with an explicit confirmation); terms, privacy and refund stay protected. */
export const REMOVABLE_LEGAL = ["shipping", "policy"] as const

function legalFindings(next: any, published: any, o: { automated?: boolean; current?: any } = {}): Array<{ name: string; issue: DraftIssue }> {
  if (!published) return []
  const out: Array<{ name: string; issue: DraftIssue }> = []
  for (const [name, re] of Object.entries(LEGAL)) {
    for (const [pointer, list, what] of [["/navigation/footer", footerLinks, "footer link"], ["/pages", legalPages, "page"]] as const) {
      // The platform's own terms and privacy links are re-added to every draft and publish, so they are never the merchant's to keep.
      const live = list(published).filter((x) => covers(re, x) && !(pointer === "/navigation/footer" && isPlatformLink(x)))
      if (!live.length || (o.current && !list(o.current).some((x) => covers(re, x)))) continue
      const kept = list(next)
      const address = (x: any) => x.href ?? x.slug
      const refuse = (message: string) => out.push({ name, issue: { pointer, code: "protected_content", message } })
      if (!kept.some((x) => covers(re, x))) refuse(`The published ${name} ${what} cannot be removed`)
      else if (o.automated && live.some((x) => !kept.some((y) => address(y) === address(x)))) refuse(`The published ${name} ${what} keeps its address; a person can change it in the website editor`)
    }
  }
  return out
}

/** The legal notice categories a draft has removed from what is live. */
export const removedLegalCategories = (next: any, published: any): string[] => [...new Set(legalFindings(next, published).map((f) => f.name))]


/**
 * Published legal notices are never stripped: a terms, privacy or refund page or footer link that is live may be renamed
 * or replaced, not removed, hidden or emptied. An AI-assisted change must also keep the published addresses (a person may move them).
 * With `current` (a draft edit) only what this edit removes is reported, so an older draft stays editable.
 * `confirmed`: categories (REMOVABLE_LEGAL only) a person deliberately removed; the caller passes them for a person only.
 */
export function legalIssues(next: any, published: any, o: { automated?: boolean; current?: any; confirmed?: readonly string[] } = {}): DraftIssue[] {
  const ok = new Set((o.confirmed ?? []).filter((x) => (REMOVABLE_LEGAL as readonly string[]).includes(x)))
  return legalFindings(next, published, o).filter((f) => !ok.has(f.name)).map((f) => f.issue)
}

/** The refusal, in the shape the app already reads: details.reason and details.issues (JSON pointers). */
export function contentError(issues: DraftIssue[], code: "invalid_input" | "conflict" = "invalid_input") {
  const first = issues[0]
  const where = first.pointer ? ` (${first.pointer})` : ""
  const details = { reason: "draft_validation_failed", issues: issues.slice(0, 50), ...(code === "conflict" ? { problems: issues.slice(0, 50).map((x) => `${x.message} (${x.pointer})`) } : {}) }
  return new FouladError(code, `The website content is not allowed: ${first.message}${where}`, details, { en: `Some website content is not allowed: ${first.message}${where}`, ar: `بعض محتوى الموقع غير مسموح به${where}` })
}

/* ------------------------------------------------------------------ mandatory platform legal links (terms, privacy) */

/**
 * The platform's legal pages that apply to every storefront (customers sign in and check out under them, see sign-in and
 * account views). They are ALWAYS linked in the footer: Core adds them to a draft on every write and on publish, rollback
 * and scheduled publish, and the storefront renders them even when a stored configuration lacks them. Refund and return
 * policies are the merchant's own words and have no platform page yet (product gap): a policy link the live website
 * already shows cannot be removed by a redesign (legalIssues).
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

