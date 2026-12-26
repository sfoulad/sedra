import type { DraftIssue } from "./apple-fm/safety"
import { blockingFindings, designFindings } from "./website-design"

/**
 * The mandatory storefront set, in ONE exported constant (docs/contracts/website-design.md). Sign-in and registration,
 * the cart, checkout and the customer consent shown at checkout and sign-in are rendered by storefront code, not by the
 * website configuration: no section, token or navigation value can remove, hide or replace them, and the design checks
 * below keep their text readable. Legal notices are the one part the configuration influences (the merchant's policy
 * pages and footer policy links), so they are guarded for continuity on every draft write and on publish.
 */
export const MANDATORY_STOREFRONT = {
  intrinsic: [
    { id: "authentication", routes: ["/account/login", "/account/register"], configurable: false },
    { id: "cart", routes: ["/cart"], configurable: false },
    { id: "checkout", routes: ["/checkout"], configurable: false },
    { id: "customer_consent", routes: ["/checkout", "/account/register"], configurable: false },
  ],
  /** Pages (by slug) and footer links (by href or slug) that are legal notices. Same classes the storefront groups under Policies. */
  legal_pattern: /(^|[\/-])(terms|privacy|refunds?|returns?|shipping|deliver(y|ies)-?polic\w*|polic(y|ies)|cookies?|legal|warranty|exchange)([\/-]|$)/i,
} as const

export const isLegalSlug = (slug: unknown) => typeof slug === "string" && MANDATORY_STOREFRONT.legal_pattern.test(slug)
const isLegalHref = (href: unknown) => typeof href === "string" && (MANDATORY_STOREFRONT.legal_pattern.test(href.replace(/^https?:\/\/[^/]+/, "")) )
const visibleCount = (sections: any[]) => (sections ?? []).filter((s) => s && s.hidden !== true).length

/**
 * Continuity of the legal notices between two configurations (the draft before a write, or the published website before
 * a publish): a legal page and a footer policy link that existed must still exist, and a legal page must keep a visible
 * section. Pure. Codes: mandatory_component_removed, mandatory_component_hidden.
 */
export function mandatoryContinuityIssues(prev: any, next: any): DraftIssue[] {
  const out: DraftIssue[] = []
  if (!prev) return out
  const nextPages = new Map<string, any>((next?.pages ?? []).map((p: any) => [p.slug, p]))
  ;(prev.pages ?? []).forEach((p: any, i: number) => {
    if (!isLegalSlug(p.slug)) return
    const n = nextPages.get(p.slug)
    if (!n) { out.push({ pointer: `/pages/${i}`, code: "mandatory_component_removed", message: `The legal page "${p.slug}" cannot be removed` }); return }
    if (visibleCount(p.sections) > 0 && visibleCount(n.sections) === 0) out.push({ pointer: `/pages/${i}/sections`, code: "mandatory_component_hidden", message: `The legal page "${p.slug}" must keep a visible section` })
  })
  const nextFooter: any[] = next?.navigation?.footer ?? []
  ;(prev.navigation?.footer ?? []).forEach((it: any, i: number) => {
    if (!(isLegalHref(it?.href))) return
    if (!nextFooter.some((n) => (it.id && n.id === it.id) || n.href === it.href)) out.push({ pointer: `/navigation/footer/${i}`, code: "mandatory_component_removed", message: `The footer link to "${it.href}" is a legal notice and cannot be removed` })
  })
  return out
}

/** What a reader (and the publish check) can verify: the intrinsic set and the state of the legal pages and links. */
export function mandatoryReport(cfg: any) {
  const pages = (cfg?.pages ?? []).filter((p: any) => isLegalSlug(p.slug)).map((p: any) => ({ slug: p.slug, visible: visibleCount(p.sections) > 0 }))
  const footer = (cfg?.navigation?.footer ?? []).filter((n: any) => isLegalHref(n.href)).map((n: any) => ({ href: n.href }))
  return { intrinsic: MANDATORY_STOREFRONT.intrinsic.map((x) => ({ id: x.id, routes: [...x.routes], controlled_by_website_configuration: false })), legal_pages: pages, legal_footer_links: footer, ok: pages.every((p: any) => p.visible) }
}

/**
 * Publish safeguards (also run for rollback, scheduled publication and republish because they all call publish()):
 * the legal notices of the published website survive, and the change introduces no accessibility failure that would
 * make mandatory text unreadable (a failure the published website already had is not blamed on this publish).
 */
export function publishSafeguardIssues(published: any, draft: any): DraftIssue[] {
  const out = mandatoryContinuityIssues(published, draft)
  const was = new Set(blockingFindings(designFindings(published?.branding)).map((f) => f.id))
  for (const f of blockingFindings(designFindings(draft?.branding))) if (!was.has(f.id)) out.push({ pointer: f.pointer, code: f.check === "font_size" || f.check === "tap_target" ? "accessibility_failed" : "contrast_insufficient", message: f.message })
  return out
}
