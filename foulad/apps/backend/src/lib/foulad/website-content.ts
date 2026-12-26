import { FouladError } from "./errors"
import { scanUnsafe, toPointer, type DraftIssue } from "./apple-fm/safety"
import { contrastRatio } from "./apple-fm/shapes"
import { imageUrlIssues, ownLinkTest } from "./apple-fm/resolve"

/**
 * Content safety and protected content of a website configuration. One rule set for every writer and every write path
 * (the app, Website Studio, AI assistants, integrations, templates, media replacement, publishing and scheduling):
 * website.ts calls it, so no client can choose to skip it.
 *
 * `trusted` holds configurations whose content is already accepted (the published site, and on a draft edit the draft
 * being edited): a text, link or image already there stays usable, so existing merchant content keeps working.
 */
type C = any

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
const at = (value: any, pointer: string) => pointer.split("/").slice(1).reduce((v, k) => v?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], value)

async function linkIssues(c: C, tenantId: string, cfg: unknown, trusted: unknown[]): Promise<DraftIssue[]> {
  const key = (l: Link) => JSON.stringify([l.href, l.labels])
  const known = new Set(trusted.flatMap((x) => links(x).map(key)))
  const issues: DraftIssue[] = []
  let own: ((h: string) => boolean) | null = null
  for (const l of links(cfg)) {
    if (known.has(key(l))) continue
    const issue = (code: string, message: string) => issues.push({ pointer: toPointer(l.path), code, message })
    // A browser reads "//host" and "/\host" as another website, so the shape is checked before parsing.
    if (/^\/[\/\\]|\\/.test(l.href)) { issue("link_not_allowed", "Use a path that starts with a single /, or a full https address"); continue }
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

export async function contentIssues(c: C, tenantId: string, cfg: unknown, trusted: unknown[]): Promise<DraftIssue[]> {
  const accepted = trusted.reduce<Set<string>>((s, x) => strings(x, s), new Set())
  const unsafe = scanUnsafe(cfg, { maxBytes: Infinity }).filter((x) => { const v = at(cfg, x.pointer); return !(typeof v === "string" && accepted.has(v)) })
  if (unsafe.length) return unsafe
  return [...readabilityIssues((cfg as any)?.branding?.colors, trusted), ...(await imageUrlIssues(c, tenantId, cfg, trusted)), ...(await linkIssues(c, tenantId, cfg, trusted))]
}

/** The legal notices a website may carry (the same categories apps/storefront/src/nav.ts links at checkout). */
const LEGAL = {
  terms: /terms|الشروط/i,
  privacy: /privacy|الخصوصية/i,
  refund: /refund|return|exchange|الاسترجاع|الإرجاع|الاستبدال/i,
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
export function legalIssues(next: any, published: any, o: { automated?: boolean; current?: any } = {}): DraftIssue[] {
  if (!published) return []
  const issues: DraftIssue[] = []
  const refuse = (pointer: string, message: string) => issues.push({ pointer, code: "protected_content", message })
  for (const [name, re] of Object.entries(LEGAL)) {
    for (const [pointer, list, what] of [["/navigation/footer", footerLinks, "footer link"], ["/pages", legalPages, "page"]] as const) {
      const live = list(published).filter((x) => covers(re, x))
      if (!live.length || (o.current && !list(o.current).some((x) => covers(re, x)))) continue
      const kept = list(next)
      const address = (x: any) => x.href ?? x.slug
      if (!kept.some((x) => covers(re, x))) refuse(pointer, `The published ${name} ${what} cannot be removed`)
      else if (o.automated && live.some((x) => !kept.some((y) => address(y) === address(x)))) refuse(pointer, `The published ${name} ${what} keeps its address; a person can change it in the website editor`)
    }
  }
  return issues
}

/** The refusal, in the shape the app already reads: details.reason and details.issues (JSON pointers). */
export function contentError(issues: DraftIssue[], code: "invalid_input" | "conflict" = "invalid_input") {
  const first = issues[0]
  const where = first.pointer ? ` (${first.pointer})` : ""
  const details = { reason: "draft_validation_failed", issues: issues.slice(0, 50), ...(code === "conflict" ? { problems: issues.slice(0, 50).map((x) => `${x.message} (${x.pointer})`) } : {}) }
  return new FouladError(code, `The website content is not allowed: ${first.message}${where}`, details, { en: `Some website content is not allowed: ${first.message}${where}`, ar: `بعض محتوى الموقع غير مسموح به${where}` })
}
