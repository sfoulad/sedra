import { TENANT_MODULE } from "../../modules/tenant"
import { WEBSITE_MODULE } from "../../modules/website"

/**
 * Read-only status of business website hostnames for the platform Overview. Two sources:
 *  - website domains (foulad_domain): the authoritative lifecycle (pending verification -> active),
 *  - legacy tenant hostname hints (tenant.domains.hosts): kept for compatibility, never routed by Sedra.
 * Live checks are DNS (Cloudflare DNS-over-HTTPS) and HTTPS reachability. Hostnames that cannot exist on the
 * public internet (development names such as *.demo.foulad-os, *.localhost, *.test) are classified
 * environment=development, stale=true, alert=false and are never probed, so they never appear as merchant failures.
 */
export type DomainState = "active" | "preview" | "unconfigured" | "pending_verification" | "dns_failure" | "https_failure" | "internal_test"
type Status = {
  host: string; tenant_id: string; handle: string
  dns: "resolves" | "no_records" | "error" | "not_checked"; records: string[]; https: "ok" | "error" | "not_checked"; http_status?: number; detail?: string; checked_at: string
  // Additive (2026-11-28):
  source: "website_domain" | "legacy_hint"
  domain_id: string | null
  kind: "sedra_subdomain" | "custom" | "legacy"
  environment: "production" | "preview" | "development" | "internal_test"
  stale: boolean
  state: DomainState
  alert: boolean
  severity: "none" | "info" | "warning" | "critical"
  message: { en: string; ar: string }
  action: string | null
}
let cache: { at: number; rows: Status[] } | null = null

const PUBLIC_TLD = /\.(?:[a-z]{2,24}|xn--[a-z0-9-]{1,59})$/
const DEV_SUFFIX = /(?:\.localhost|\.local|\.test|\.example|\.invalid|\.internal|\.foulad-os|\.demo\.[a-z0-9-]+)$/
/** True when a hostname can never resolve publicly (development or seed data). */
export const isDevelopmentHost = (h: string) => DEV_SUFFIX.test(h) || !PUBLIC_TLD.test(h) || !h.includes(".")

async function dns(host: string) {
  const out: string[] = []
  for (const type of ["CNAME", "A", "AAAA"]) {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) })
    const j: any = await r.json()
    for (const a of j.Answer ?? []) out.push(`${type} ${a.data}`)
  }
  return out
}

const MSG: Record<DomainState, { en: string; ar: string; severity: Status["severity"]; action: string | null }> = {
  active: { en: "Website domain is live", ar: "نطاق الموقع يعمل", severity: "none", action: null },
  preview: { en: "Preview address (not a public domain)", ar: "عنوان معاينة", severity: "none", action: null },
  unconfigured: { en: "Domain added but not set up yet", ar: "تمت إضافة النطاق ولم يُضبط بعد", severity: "info", action: "Follow the DNS instructions, then run a check" },
  pending_verification: { en: "Waiting for DNS verification", ar: "بانتظار التحقق من DNS", severity: "info", action: "Add the TXT and CNAME records shown in the domain instructions, then run a check" },
  dns_failure: { en: "Domain does not point to Sedra", ar: "النطاق لا يشير إلى سيدرا", severity: "warning", action: "Check the DNS records at the domain registrar" },
  https_failure: { en: "Domain resolves but HTTPS fails", ar: "النطاق يعمل لكن HTTPS لا يعمل", severity: "critical", action: "Check the certificate status; if it persists, contact Sedra support" },
  internal_test: { en: "Development or test hostname (ignored)", ar: "اسم نطاق للتطوير أو الاختبار (متجاهل)", severity: "none", action: null },
}

function finish(base: any, state: DomainState, environment: Status["environment"], stale = false): Status {
  const m = MSG[state]
  return { ...base, state, environment, stale, alert: m.severity === "warning" || m.severity === "critical", severity: m.severity, message: { en: m.en, ar: m.ar }, action: m.action }
}

async function probe(host: string, base: any) {
  let records: string[] = []
  try { records = await dns(host); base.dns = records.length ? "resolves" : "no_records" } catch { base.dns = "error" }
  base.records = records
  try {
    const r = await fetch(`https://${host}/`, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(5000) })
    base.https = "ok"; base.http_status = r.status
  } catch (e: any) { base.https = "error"; base.detail = String(e?.cause?.code ?? e?.message ?? e).slice(0, 120) }
}

export async function domainStatuses(container: any, refresh = false): Promise<Status[]> {
  if (!refresh && cache && Date.now() - cache.at < 10 * 60_000) return cache.rows
  const tenants = await container.resolve(TENANT_MODULE).listTenants({}, { take: 1000, select: ["id", "handle", "domains", "status"] })
  const byId = new Map(tenants.map((t: any) => [t.id, t]))
  const records = await container.resolve(WEBSITE_MODULE).listDomains({ status: { $ne: "removed" } }, { take: 1000 })
  const seen = new Set<string>()
  const jobs: Array<Promise<Status>> = []
  const now = () => new Date().toISOString()

  for (const d of records) {
    const t: any = byId.get(d.tenant_id)
    if (!t) continue
    const host = String(d.hostname).toLowerCase()
    seen.add(host)
    const base: any = { host, tenant_id: t.id, handle: t.handle, checked_at: now(), source: "website_domain", domain_id: d.id, kind: d.kind, dns: "not_checked", records: [], https: "not_checked" }
    const internal = /^qa-/.test(t.handle) || t.status === "suspended"
    if (isDevelopmentHost(host)) { jobs.push(Promise.resolve(finish(base, "internal_test", "development", true))); continue }
    jobs.push((async () => {
      if (d.status === "pending_verification" || d.status === "verified" || d.status === "provisioning") return finish(base, d.status === "pending_verification" ? "pending_verification" : "unconfigured", internal ? "internal_test" : "production")
      await probe(host, base)
      const state: DomainState = base.dns !== "resolves" ? "dns_failure" : base.https !== "ok" ? "https_failure" : "active"
      return finish(base, state, internal ? "internal_test" : "production")
    })())
  }
  for (const t of tenants as any[]) {
    for (const raw of t.domains?.hosts ?? []) {
      const host = String(raw).toLowerCase()
      if (seen.has(host)) continue
      seen.add(host)
      const base: any = { host, tenant_id: t.id, handle: t.handle, checked_at: now(), source: "legacy_hint", domain_id: null, kind: "legacy", dns: "not_checked", records: [], https: "not_checked" }
      if (isDevelopmentHost(host)) { jobs.push(Promise.resolve(finish(base, "internal_test", "development", true))); continue }
      // A legacy hint is not a configured website domain: report it, but only as information.
      jobs.push((async () => { await probe(host, base); return finish(base, base.dns === "resolves" && base.https === "ok" ? "active" : "unconfigured", "production") })())
    }
  }
  const rows = await Promise.all(jobs.slice(0, 200))
  cache = { at: Date.now(), rows }
  return rows
}

export const invalidateDomainStatuses = () => { cache = null }

/** Overview counters derived from the same classification. */
export function domainSummary(rows: Status[]) {
  const count = (f: (r: Status) => boolean) => rows.filter(f).length
  return {
    total: rows.length, alerts: count((r) => r.alert), active: count((r) => r.state === "active"),
    pending_verification: count((r) => r.state === "pending_verification" || r.state === "unconfigured"),
    dns_failures: count((r) => r.state === "dns_failure"), https_failures: count((r) => r.state === "https_failure"),
    ignored_development: count((r) => r.environment === "development" || r.environment === "internal_test"),
  }
}
