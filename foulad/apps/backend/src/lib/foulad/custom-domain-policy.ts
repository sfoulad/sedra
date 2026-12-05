/**
 * Pure rules for merchant custom domains (no I/O, so they are unit-tested directly).
 *
 * - Which hostnames a business may claim (never a platform host).
 * - Which stored rows may be SERVED (a custom domain only when status is active; legacy sedra.one subdomain rows keep
 *   working as before).
 * - Apex detection and the www default.
 * - The custom hostname capacity rule (Cloudflare for SaaS includes 100 hostnames; the next costs money).
 */

export const PLATFORM_DOMAIN = "sedra.one"
export const SITES_TARGET = process.env.SEDRA_SITES_TARGET || "sites.sedra.one"

/** The hostname regex used for every claim (lowercase, at least one dot, alphabetic TLD). */
export const HOST = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** Roots that belong to the platform or its infrastructure. A merchant can never claim them or anything under them. */
const PLATFORM_ROOTS = ["sedra.one", "workers.dev", "pages.dev", "railway.app", "up.railway.app", "cloudflare.com", "r2.dev"]

/** Extra platform roots from the environment (comma separated), for example a future regional root. */
function extraRoots(env: Record<string, string | undefined> = process.env) {
  return String(env.SEDRA_PLATFORM_ROOTS ?? "").split(",").map((s) => s.trim().toLowerCase().replace(/^\.+|\.+$/g, "")).filter(Boolean)
}

export function normalizeHostname(raw: string) {
  return String(raw ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "")
}

/** True for sedra.one, any subdomain of it and every other platform or infrastructure host (including the sites target). */
export function isPlatformHost(hostname: string, env: Record<string, string | undefined> = process.env) {
  const h = normalizeHostname(hostname)
  const target = normalizeHostname(env.SEDRA_SITES_TARGET || SITES_TARGET)
  if (h === target) return true
  return [...PLATFORM_ROOTS, ...extraRoots(env)].some((r) => h === r || h.endsWith(`.${r}`))
}

/** Second-level labels used under country codes (example.co.uk, example.com.bh): the registrable domain has three labels there. */
const SLD = new Set(["co", "com", "net", "org", "gov", "edu", "ac", "or", "ne", "go", "mil"])

/** The registrable domain of a hostname (heuristic; no public suffix list). example.com, example.co.uk, example.com.bh. */
export function registrableDomain(hostname: string) {
  const parts = normalizeHostname(hostname).split(".")
  if (parts.length <= 2) return parts.join(".")
  const tld = parts[parts.length - 1], sld = parts[parts.length - 2]
  const three = tld.length === 2 && SLD.has(sld)
  return parts.slice(-(three ? 3 : 2)).join(".")
}

/** True when the hostname is the registrable domain itself (a root or apex domain, for example example.com). */
export const isApex = (hostname: string) => registrableDomain(hostname) === normalizeHostname(hostname)

/** www.<registrable domain>: the default hostname a merchant connects. */
export const wwwOf = (hostname: string) => `www.${registrableDomain(hostname)}`

/** A custom domain row is served only when active. Legacy Sedra subdomain rows keep their earlier statuses. */
export const SERVING_FILTER = {
  $or: [
    { kind: "custom", status: "active" },
    { kind: "sedra_subdomain", status: ["verified", "provisioning", "active"] },
  ],
}
export function isServable(d: { kind?: string; status?: string } | null | undefined) {
  if (!d) return false
  if (d.kind === "custom") return d.status === "active"
  if (d.kind === "sedra_subdomain") return ["verified", "provisioning", "active"].includes(String(d.status))
  return false
}

/* ------------------------------------------------------------------ capacity */

/** Cloudflare for SaaS includes this many custom hostnames. Going over costs money and needs the owner's approval. This is a hard cap: the environment can only lower it. */
export const INCLUDED_HOSTNAMES = 100
export const CAPACITY_WARN_AT = 80
export const customHostnameLimit = (env: Record<string, string | undefined> = process.env) => {
  const n = Number(env.SEDRA_CUSTOM_HOSTNAME_LIMIT)
  return Number.isFinite(n) && n > 0 ? Math.min(INCLUDED_HOSTNAMES, Math.floor(n)) : INCLUDED_HOSTNAMES
}

export type CapacityState = "ok" | "warning" | "full"
export type Capacity = {
  limit: number; warn_at: number
  /** Hostnames Sedra's database counts (custom domains already connected at the edge). */
  database_count: number
  /** Cloudflare's own count (result_info.total_count); null when it could not be read. */
  cloudflare_count: number | null
  /** The larger of the two: the number that decides. */
  in_use: number
  state: CapacityState
  checked_at: string
}
export function capacityOf(database: number, cloudflare: number | null, env: Record<string, string | undefined> = process.env): Capacity {
  const limit = customHostnameLimit(env), warn_at = Math.min(CAPACITY_WARN_AT, limit)
  const in_use = Math.max(database, cloudflare ?? 0)
  return { limit, warn_at, database_count: database, cloudflare_count: cloudflare, in_use, state: in_use >= limit ? "full" : in_use >= warn_at ? "warning" : "ok", checked_at: new Date().toISOString() }
}
