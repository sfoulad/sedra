/**
 * The "who is asking" line of the consent page (client identity only; the permission presentation lives in pages.ts).
 * Pure. English and Arabic; the page sets dir="rtl" for Arabic, the host is dir="ltr" and the self-declared name is isolated
 * with <bdi>. The verified platform name is a fixed Latin string from the pin list; its markup (<strong>Name</strong>) is
 * asserted by the release acceptance suites (tools/e2e/mcp-acceptance.mjs and others), so keep it unchanged.
 */
import type { ClientIdentity, Locale } from "./security"
import { t } from "./i18n"

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)

/** Shown under a verified client. Verification confirms which platform is asking; it grants nothing. */
export const VERIFIED_NOTE: Record<Locale, string> = {
  en: "Verification only confirms which app is asking. It does not change what the app can access: you choose the access and permissions below.",
  ar: "يؤكد التوثيق هوية التطبيق الطالب فقط، ولا يغيّر ما يمكنه الوصول إليه: أنت من يحدد مستوى الوصول والأذونات أدناه.",
}

/** `hostHtml` is the already escaped redirect host (used by the self-declared line). */
export function identityLine(c: ClientIdentity, locale: Locale, hostHtml: string): string {
  const T = t(locale)
  if (c.verified_domain) {
    return `<p class="id"><span class="badge">${T.verified}</span> <strong>${esc(c.verified_platform ?? c.verified_domain)}</strong> <span class="host" dir="ltr">${esc(c.verified_domain)}</span><span class="sub">${T.verifiedSub}</span><span class="sub">${VERIFIED_NOTE[locale]}</span></p>`
  }
  if (c.metadata_host) return `<p class="id unverified">${T.unverifiedAt} <span class="host" dir="ltr">${esc(c.metadata_host)}</span><span class="sub">${T.cimd}</span></p>`
  return `<p class="id unverified">${T.unverifiedSelf(hostHtml)}</p>`
}
