import { FouladError } from "./errors"
import { capacityOf, customHostnameLimit, type Capacity } from "./custom-domain-policy"

/**
 * Cloudflare edge provisioning for merchant custom domains (Cloudflare for SaaS on the platform zone).
 * Configured only when CLOUDFLARE_SAAS_ZONE_ID and CLOUDFLARE_SAAS_API_TOKEN are set. The token needs, on that zone
 * only: SSL and Certificates (edit) and Workers Routes (edit). It does NOT need DNS (edit): Sedra no longer creates
 * name.sedra.one merchant subdomains (owner decision: paths for merchants, custom domains on top). Each hostname gets
 * its own route to the sites worker, so nothing else on the zone is affected.
 *
 * Capacity: the free allowance is 100 custom hostnames. Before a hostname is created, Cloudflare's own count
 * (result_info.total_count of GET /custom_hostnames) and Sedra's database count are both read and the larger decides.
 * At 80 a warning is logged and shown on the platform status read; at 100 (SEDRA_CUSTOM_HOSTNAME_LIMIT, never above
 * 100) creation is refused. Going over costs money and needs the owner's approval.
 */
const API = "https://api.cloudflare.com/client/v4"
export const edgeConfigured = () => !!(process.env.CLOUDFLARE_SAAS_ZONE_ID && process.env.CLOUDFLARE_SAAS_API_TOKEN)
export const SITES_WORKER = process.env.SEDRA_SITES_WORKER || "sedra-sites"
export const CUSTOM_HOSTNAME_LIMIT = customHostnameLimit()

/** What the platform reads back about a custom hostname. Nothing secret: validation records are public DNS values. */
export type EdgeHostname = {
  provider_ref: string
  /** Cloudflare's hostname status: pending, active, moved, deleted, blocked, ... */
  hostname_status: string
  /** Cloudflare's certificate status: initializing, pending_validation, pending_issuance, pending_deployment, active, ... */
  ssl_status: string | null
  verification_errors: string[]
  ssl_errors: string[]
  ownership_verification: { type: string; name: string; value: string } | null
  validation_records: Array<{ txt_name?: string; txt_value?: string; http_url?: string; http_body?: string; cname?: string; cname_target?: string }>
}

type Reply = { result: any; result_info: any }

async function cfRaw(method: string, path: string, body?: unknown, opts: { allow404?: boolean } = {}): Promise<Reply | null> {
  const r = await fetch(`${API}/zones/${process.env.CLOUDFLARE_SAAS_ZONE_ID}${path}`, {
    method, headers: { authorization: `Bearer ${process.env.CLOUDFLARE_SAAS_API_TOKEN}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000),
  })
  const j: any = await r.json().catch(() => ({}))
  if (!j.success) {
    if (opts.allow404 && (r.status === 404 || (j.errors ?? []).some((e: any) => e.code === 1551 || /not found/i.test(String(e.message))))) return null
    const msg = (j.errors ?? []).map((e: any) => `${e.code}: ${e.message}`).join("; ") || `HTTP ${r.status}`
    throw new FouladError("conflict", `Edge provisioning failed (${msg})`, { reason: "edge_error", codes: (j.errors ?? []).map((e: any) => e.code) })
  }
  return { result: j.result, result_info: j.result_info }
}
async function cf(method: string, path: string, body?: unknown) {
  return (await cfRaw(method, path, body))!.result
}

async function ensureRoute(hostname: string) {
  const routes: any[] = await cf("GET", "/workers/routes")
  if (routes.some((r) => r.pattern === `${hostname}/*`)) return
  await cf("POST", "/workers/routes", { pattern: `${hostname}/*`, script: SITES_WORKER })
}
async function dropRoute(hostname: string) {
  const routes: any[] = await cf("GET", "/workers/routes")
  // Only the route Core created for this hostname (pointing at the sites Worker); never a platform route.
  for (const r of routes.filter((x) => x.pattern === `${hostname}/*` && x.script === SITES_WORKER)) await cf("DELETE", `/workers/routes/${r.id}`)
}

const view = (ch: any): EdgeHostname => ({
  provider_ref: String(ch.id),
  hostname_status: String(ch.status ?? "pending"),
  ssl_status: (ch.ssl?.status as string) ?? null,
  verification_errors: (Array.isArray(ch.verification_errors) ? ch.verification_errors : []).map((x: any) => String(x?.message ?? x)).slice(0, 10),
  ssl_errors: (Array.isArray(ch.ssl?.validation_errors) ? ch.ssl.validation_errors : []).map((x: any) => String(x?.message ?? x)).slice(0, 10),
  ownership_verification: ch.ownership_verification?.name ? { type: String(ch.ownership_verification.type ?? "txt"), name: String(ch.ownership_verification.name), value: String(ch.ownership_verification.value ?? "") } : null,
  validation_records: (Array.isArray(ch.ssl?.validation_records) ? ch.ssl.validation_records : []).slice(0, 6).map((v: any) => ({ txt_name: v.txt_name, txt_value: v.txt_value, http_url: v.http_url, http_body: v.http_body, cname: v.cname, cname_target: v.cname_target })),
})

/* ------------------------------------------------------------------ capacity (G6) */

const warned = { at: 0 }
/** Test hook: the warning is logged at most every 10 minutes. */
export const resetCapacityWarning = () => { warned.at = 0 }
/** Cloudflare's own count of custom hostnames on the zone (result_info.total_count). */
export async function cloudflareHostnameCount(): Promise<number> {
  const r = await cfRaw("GET", "/custom_hostnames?per_page=5&page=1")
  const n = Number(r?.result_info?.total_count)
  if (!Number.isFinite(n)) throw new FouladError("conflict", "Cloudflare did not report its custom hostname count", { reason: "capacity_unknown" })
  return n
}

/**
 * The source of truth for capacity: Cloudflare's count and Sedra's database count, the larger decides. Logs a warning
 * (at most every 10 minutes) from 80. When Cloudflare cannot be read the cloudflare_count is null and `read_error` says so.
 */
export async function readCapacity(databaseCount: number, log?: { warn?: (m: string) => void }): Promise<Capacity & { read_error?: string }> {
  let cloudflare: number | null = null, read_error: string | undefined
  if (edgeConfigured()) {
    try { cloudflare = await cloudflareHostnameCount() } catch (e: any) { read_error = String(e?.details?.reason ?? e?.message ?? e).slice(0, 120) }
  }
  const cap = capacityOf(databaseCount, cloudflare)
  if (cap.state !== "ok" && Date.now() - warned.at > 10 * 60_000) {
    warned.at = Date.now()
    ;(log?.warn ?? console.warn)(`[sedra] custom hostname capacity ${cap.state}: ${cap.in_use} of ${cap.limit} included hostnames in use (warning from ${cap.warn_at}). Going over costs money and needs owner approval; the limit is not raised automatically.`)
  }
  return read_error ? { ...cap, read_error } : cap
}

/** Refuses when creating one more hostname would pass the limit, or when the count cannot be confirmed (never guess when money is involved). */
export function assertCapacity(cap: Capacity & { read_error?: string }) {
  if (cap.read_error) throw new FouladError("unavailable", "Sedra could not confirm its custom domain capacity right now. Try again shortly.", { reason: "capacity_unknown" })
  if (cap.in_use >= cap.limit) throw new FouladError("conflict", `Sedra has reached its included custom domain capacity (${cap.limit}). Adding more costs money and needs the owner's approval, so no new domain can be connected until the owner approves.`, { reason: "custom_domain_capacity", limit: cap.limit, in_use: cap.in_use })
}

/* ------------------------------------------------------------------ hostnames */

/**
 * Custom domain: create (or read) the custom hostname and its route. Creation is refused at the capacity limit
 * (counted from Cloudflare and the database, the larger decides). The certificate uses HTTP validation, which completes
 * on its own once the merchant's CNAME points to the Sedra sites target.
 */
export async function provisionCustomHostname(hostname: string, existingRef: string | null, databaseCount: number, log?: { warn?: (m: string) => void }): Promise<EdgeHostname> {
  let ch: any
  if (existingRef) ch = await cf("GET", `/custom_hostnames/${existingRef}`)
  else {
    const found: any[] = await cf("GET", `/custom_hostnames?hostname=${encodeURIComponent(hostname)}`)
    if (found[0]) ch = found[0]
    else {
      assertCapacity(await readCapacity(databaseCount, log))
      ch = await cf("POST", "/custom_hostnames", { hostname, ssl: { method: "http", type: "dv", settings: { min_tls_version: "1.2" } } })
    }
  }
  await ensureRoute(hostname)
  return view(ch)
}

/** Reads one custom hostname. null when Cloudflare no longer has it (deleted by hand). */
export async function readCustomHostname(ref: string): Promise<EdgeHostname | null> {
  const r = await cfRaw("GET", `/custom_hostnames/${encodeURIComponent(ref)}`, undefined, { allow404: true })
  return r ? view(r.result) : null
}

/** Asks Cloudflare to start certificate validation again (after a *_timed_out status). */
export async function retryValidation(ref: string): Promise<EdgeHostname> {
  return view(await cf("PATCH", `/custom_hostnames/${encodeURIComponent(ref)}`, { ssl: { method: "http", type: "dv", settings: { min_tls_version: "1.2" } } }))
}

/** Releases a domain: removes its route and deletes the Cloudflare custom hostname (a hostname already gone counts as released). */
export async function deprovision(hostname: string, ref: string | null) {
  await dropRoute(hostname)
  // Legacy merchant subdomain rows (dns:<host>) are no longer created and their DNS record needs a DNS permission the
  // token does not have: those rows are only marked removed.
  if (ref && !ref.startsWith("dns:")) await cfRaw("DELETE", `/custom_hostnames/${encodeURIComponent(ref)}`, undefined, { allow404: true })
}
