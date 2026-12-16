/**
 * Independent health measurement from the Cloudflare edge (B2).
 *
 * A cron trigger runs `runEdgeProbe`, which measures the public storefront and API endpoints from outside Core and
 * stores the latest results (plus a short history) in the EDGE_HEALTH KV namespace. Core or the admin reads them from
 * `GET /_sedra/edge-health` with `Authorization: Bearer <EDGE_HEALTH_TOKEN>`, so Core's health no longer measures
 * itself.
 *
 * Inert unless ALL of these are configured (owner confirmation needed before deploy):
 *   - var EDGE_PROBE = "1"
 *   - KV binding EDGE_HEALTH
 *   - a cron trigger on the Worker environment that runs it
 *   - secret EDGE_HEALTH_TOKEN (only for the read endpoint; without it the endpoint is 404)
 *
 * Thresholds are the same as Core's platform-health probes: 4 s timeout, "degraded" above 2.5 s, "down" on 5xx,
 * timeout or network error.
 */
import type { Env } from "./medusa"

export type EdgeProbe = { name: string; url: string; status: "ok" | "degraded" | "down"; http: number | null; latency_ms: number; colo: string | null; detail?: string }
export type EdgeHealth = { checked_at: string; source: "edge-probe"; cron: string | null; overall: "ok" | "degraded" | "down"; probes: EdgeProbe[] }

export const PROBE_TIMEOUT_MS = 4_000
export const DEGRADED_MS = 2_500
export const HISTORY_MAX = 60
const KV_KEY = "edge-health:v1"

/** Public endpoints only (GET, no credentials). Override with EDGE_PROBE_URLS="name=url,name=url". */
export const DEFAULT_TARGETS: Array<[string, string]> = [
  ["api_health", "https://api.sedra.one/health"],
  ["api_store_resolve", "https://api.sedra.one/sedra/sites/resolve?address=fouladstore"],
  ["website", "https://sedra.one/health"],
  ["storefront_foulad_address", "https://sedra.one/fouladstore/"],
  ["storefront_foulad", "https://foulad.sedra.one/"],
  ["storefront_midad", "https://midad.sedra.one/"],
  ["storefront_market", "https://market.sedra.one/"],
]

export function probeTargets(env: Pick<Env, "EDGE_PROBE_URLS">): Array<[string, string]> {
  if (!env.EDGE_PROBE_URLS) return DEFAULT_TARGETS
  return env.EDGE_PROBE_URLS.split(",")
    .map((p) => { const i = p.indexOf("="); return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as [string, string] })
    .filter(([n, u]) => n && /^https:\/\//.test(u))
}

/** The data centre that served a subrequest, from its cf-ray suffix ("8f1c…-BAH"). */
const coloOf = (res: Response) => /-([A-Z]{3})$/.exec(res.headers.get("cf-ray") ?? "")?.[1] ?? null

export async function probeOne(name: string, url: string): Promise<EdgeProbe> {
  const t = Date.now()
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "manual", headers: { "user-agent": "sedra-edge-health/1" } })
    await res.body?.cancel().catch(() => undefined)
    const latency_ms = Date.now() - t
    const status = res.status >= 500 ? "down" : latency_ms > DEGRADED_MS ? "degraded" : "ok"
    return { name, url, status, http: res.status, latency_ms, colo: coloOf(res), detail: `HTTP ${res.status}` }
  } catch (e: any) {
    return { name, url, status: "down", http: null, latency_ms: Date.now() - t, colo: null, detail: e?.name === "TimeoutError" ? "timeout" : String(e?.message ?? e).slice(0, 120) }
  }
}

export function overallOf(probes: EdgeProbe[]): EdgeHealth["overall"] {
  return probes.some((p) => p.status === "down") ? "down" : probes.some((p) => p.status === "degraded") ? "degraded" : "ok"
}

export async function runEdgeProbe(env: Env, cron?: string): Promise<EdgeHealth | null> {
  if (env.EDGE_PROBE !== "1" || !env.EDGE_HEALTH) {
    console.log(JSON.stringify({ msg: "edge-probe.skipped", reason: env.EDGE_PROBE !== "1" ? "EDGE_PROBE not 1" : "no EDGE_HEALTH binding" }))
    return null
  }
  const probes = await Promise.all(probeTargets(env).map(([n, u]) => probeOne(n, u)))
  const result: EdgeHealth = { checked_at: new Date().toISOString(), source: "edge-probe", cron: cron ?? null, overall: overallOf(probes), probes }
  let history: EdgeHealth[] = []
  try {
    history = ((await env.EDGE_HEALTH.get(KV_KEY, "json")) as any)?.history ?? []
  } catch {}
  history = [result, ...history].slice(0, HISTORY_MAX)
  // One write per run: at the documented 5-minute cron that is 288 writes a day.
  await env.EDGE_HEALTH.put(KV_KEY, JSON.stringify({ latest: result, history }))
  console.log(JSON.stringify({ msg: "edge-probe.result", overall: result.overall, probes: probes.map((p) => ({ n: p.name, s: p.status, ms: p.latency_ms, http: p.http, colo: p.colo })) }))
  return result
}

export function sameSecret(a: string, b: string) {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

/** GET /_sedra/edge-health (bearer token). 404 unless the token and the KV binding are configured. */
export async function readEdgeHealth(req: Request, env: Env): Promise<Response> {
  const notFound = () => new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } })
  if (!env.EDGE_HEALTH_TOKEN || !env.EDGE_HEALTH || req.method !== "GET") return notFound()
  const token = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? ""
  if (!sameSecret(token, env.EDGE_HEALTH_TOKEN)) return new Response("Unauthorized", { status: 401, headers: { "cache-control": "no-store" } })
  const v = await env.EDGE_HEALTH.get(KV_KEY, "json").catch(() => null)
  return new Response(JSON.stringify(v ?? { latest: null, history: [] }), { headers: { "content-type": "application/json", "cache-control": "no-store" } })
}
