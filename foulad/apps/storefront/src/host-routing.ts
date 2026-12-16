/**
 * Which business a hostname may serve (sites worker, HOST_ROUTING=1).
 *
 * Core resolves a hostname to a business only while the domain is active (Cloudflare confirmed the hostname and its
 * certificate). The Worker checks the answer again before using it: the answer must be for the host that was asked, and a
 * custom domain must say it is active. A missing, mismatched or non-active answer is never served, so a cached or buggy
 * answer for another host or an unverified domain cannot open a business's website on the wrong hostname.
 */
export type HostAnswer = { host?: string; publishable_key?: string; domain_kind?: string | null; domain_status?: string | null } | null | undefined

/** The publishable key to serve `host` with, or null when it must not be served. */
export function keyForHost(host: string, j: HostAnswer): string | null {
  if (!j?.publishable_key) return null
  if (String(j.host ?? "").toLowerCase() !== host.toLowerCase()) return null
  // An older Core that does not send domain_kind has already filtered by status itself (deploy order: either side first).
  if (j.domain_kind === undefined) return j.publishable_key
  // Core answers 404 for anything else; this is the second lock. Legacy sedra.one subdomain rows keep their own statuses.
  if (j.domain_kind === "custom" && j.domain_status !== "active") return null
  if (j.domain_kind !== "custom" && j.domain_kind !== "sedra_subdomain") return null
  return j.publishable_key
}
