import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { performance } from "node:perf_hooks"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { backupConfigured } from "./backup"
import { isProductionRuntime } from "./runtime-env"
import { EVENT_LOOP_DEGRADED_P99_MS, eventLoopStats, eventLoopStatus, isBusy, measureEventLoop, startEventLoopMonitor } from "./event-loop"

/**
 * Probe statuses are measured, never adjusted: a storefront slower than 2,500 ms is "degraded" whatever the cause.
 * Additive attribution fields: when this backend's event loop was blocked for more than EVENT_LOOP_BUSY_MS while a
 * probe was in flight, the probe carries backend_busy: true with the loop delay seen during the probe, so the app can
 * show that part of the latency was this process being busy (storefront Workers call back into this backend).
 */
export type Probe = {
  name: string; status: "ok" | "degraded" | "down" | "not_configured"; latency_ms?: number; detail?: string
  backend_busy?: boolean; event_loop_p99_ms?: number; event_loop_max_ms?: number
  p99_ms?: number; max_ms?: number; mean_ms?: number; window_s?: number; threshold_ms?: number
}

/** Storefront and service HTTP probes are degraded above this latency (unchanged). */
export const PROBE_DEGRADED_MS = 2500

// Start sampling when the module loads (the health route imports it at boot), so the first check has history.
startEventLoopMonitor()

const elapsed = (t: number) => Math.round(performance.now() - t)

/** Runs a probe and, when the event loop was blocked during it, adds the attribution fields (status unchanged). */
export async function attributed(run: () => Promise<Probe>): Promise<Probe> {
  const { value, loop } = await measureEventLoop(run)
  return isBusy(loop) ? { ...value, backend_busy: true, event_loop_p99_ms: loop.p99_ms, event_loop_max_ms: loop.max_ms } : value
}

/** The "Backend event loop" check: p99 delay over the last 30-60 s; degraded above EVENT_LOOP_DEGRADED_P99_MS. */
export function eventLoopProbe(): Probe {
  const s = eventLoopStats()
  return {
    name: "backend_event_loop", status: eventLoopStatus(s),
    detail: `p99 ${s.p99_ms} ms, max ${s.max_ms} ms over the last ${s.window_s} s (degraded above p99 ${EVENT_LOOP_DEGRADED_P99_MS} ms)`,
    p99_ms: s.p99_ms, max_ms: s.max_ms, mean_ms: s.mean_ms, window_s: s.window_s, threshold_ms: EVENT_LOOP_DEGRADED_P99_MS,
  }
}

/** Public Sedra surfaces probed over HTTPS. Override with SEDRA_PROBE_URLS="name=url,name=url". */
function probeTargets(): Array<[string, string]> {
  const env = process.env.SEDRA_PROBE_URLS
  if (env) return env.split(",").map((p) => p.split("=") as [string, string]).filter(([n, u]) => n && u)
  return [
    ["mcp", "https://mcp.sedra.one/health"],
    ["website", "https://sedra.one/health"],
    ["developer_portal", "https://developers.sedra.one/"],
    ["storefront_midad", "https://midad.sedra.one/"],
    ["storefront_market", "https://market.sedra.one/"],
  ]
}

export async function http(name: string, url: string): Promise<Probe> {
  const t = performance.now()
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(4000), headers: { "user-agent": "sedra-health/1" }, redirect: "manual" })
    const latency_ms = elapsed(t)
    return { name, status: r.status < 500 ? (latency_ms > PROBE_DEGRADED_MS ? "degraded" : "ok") : "down", latency_ms, detail: `HTTP ${r.status}` }
  } catch (e: any) {
    return { name, status: "down", latency_ms: elapsed(t), detail: String(e?.name === "TimeoutError" ? "timeout" : e?.message ?? e).slice(0, 120) }
  }
}

async function database(container: any): Promise<Probe> {
  const t = performance.now()
  try {
    await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw("select 1")
    return { name: "postgres", status: "ok", latency_ms: elapsed(t) }
  } catch (e: any) {
    return { name: "postgres", status: "down", latency_ms: elapsed(t), detail: String(e?.message ?? e).slice(0, 120) }
  }
}

async function redis(): Promise<Probe> {
  if (!process.env.REDIS_URL) return { name: "redis", status: "not_configured", detail: "in-memory event bus and cache" }
  const t = performance.now()
  let client: any
  try {
    const Redis = require("ioredis")
    client = new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, connectTimeout: 3000, enableOfflineQueue: false })
    await client.connect()
    const pong = await client.ping()
    return { name: "redis", status: pong === "PONG" ? "ok" : "degraded", latency_ms: elapsed(t) }
  } catch (e: any) {
    return { name: "redis", status: "down", latency_ms: elapsed(t), detail: String(e?.message ?? e).slice(0, 120) }
  } finally {
    try { client?.disconnect() } catch {}
  }
}

async function jobs(container: any): Promise<Probe> {
  try {
    const rows = await container.resolve(AGENT_GOVERNANCE_MODULE).listJobRuns({}, { take: 50 })
    const failed = rows.filter((j: any) => j.status === "failed").map((j: any) => j.name)
    return { name: "background_jobs", status: failed.length ? "degraded" : "ok", detail: failed.length ? `failed: ${failed.join(", ")}` : `${rows.length} jobs` }
  } catch (e: any) {
    return { name: "background_jobs", status: "down", detail: String(e?.message ?? e).slice(0, 120) }
  }
}

/** The nightly backup runs once a day; two hours of slack. */
export const BACKUP_STALE_MS = 26 * 3_600_000
const BACKUP_STUCK_MS = 3_600_000

/**
 * The "database_backup" check. background_jobs only sees a run that failed: a backup that is not configured (the job
 * returns without a trace), never ran, stopped running or hangs would otherwise look healthy.
 */
export function backupStatus(row: any, configured: boolean, production: boolean, now: number): Probe {
  const probe = (status: Probe["status"], detail: string): Probe => ({ name: "database_backup", status, detail })
  const age = (at: any) => (at ? now - new Date(at).getTime() : Infinity)
  const hours = (ms: number) => `${Math.floor(ms / 3_600_000)} h`
  if (!configured) return probe(production ? "degraded" : "not_configured", "backup is not configured")
  if (!row) return probe("degraded", "no backup run recorded")
  if (row.status === "failed") return probe("degraded", "last run failed")
  if (row.status === "running") {
    return age(row.last_started_at) > BACKUP_STUCK_MS ? probe("degraded", `running for ${hours(age(row.last_started_at))}`) : probe("ok", "running")
  }
  const since = age(row.last_finished_at)
  if (since === Infinity) return probe("degraded", "no successful run recorded")
  return probe(since > BACKUP_STALE_MS ? "degraded" : "ok", `last success ${hours(since)} ago`)
}

async function databaseBackup(container: any): Promise<Probe> {
  try {
    const [row] = await container.resolve(AGENT_GOVERNANCE_MODULE).listJobRuns({ name: "database-backup" }, { take: 1 })
    return backupStatus(row, backupConfigured(), isProductionRuntime(process.env), Date.now())
  } catch (e: any) {
    return { name: "database_backup", status: "down", detail: String(e?.message ?? e).slice(0, 120) }
  }
}

let cache: { at: number; value: any } | null = null

function logHealth(container: any, loop: Probe, probes: Probe[]) {
  let logger: any = console
  try { logger = container.resolve("logger") } catch {}
  const busy = probes.filter((p) => p.backend_busy).map((p) => `${p.name}(${p.latency_ms} ms, loop max ${p.event_loop_max_ms} ms)`)
  const line = `[sedra-health] event_loop status=${loop.status} p99=${loop.p99_ms}ms max=${loop.max_ms}ms window=${loop.window_s}s` + (busy.length ? ` backend_busy: ${busy.join(", ")}` : "")
  loop.status === "ok" && !busy.length ? logger.info(line) : logger.warn(line)
}

/** Per-service health for super admins. Cached for 30 s so the app can refresh freely. */
export async function platformHealth(container: any) {
  if (cache && Date.now() - cache.at < 30_000) return { ...cache.value, cached: true }
  const checks: Array<() => Promise<Probe>> = [() => database(container), redis, () => jobs(container), () => databaseBackup(container), ...probeTargets().map(([n, u]) => () => http(n, u))]
  const measured = await Promise.all(checks.map(attributed))
  const loop = eventLoopProbe()
  const probes = [...measured, loop]
  logHealth(container, loop, measured)
  const value = {
    checked_at: new Date().toISOString(),
    overall: probes.some((p) => p.status === "down") ? "down" : probes.some((p) => p.status === "degraded") ? "degraded" : "ok",
    backend: {
      version: (process.env.FOULAD_BUILD_SHA ?? process.env.RAILWAY_GIT_COMMIT_SHA ?? "dev").slice(0, 7),
      uptime_s: Math.round(process.uptime()), memory_mb: Math.round(process.memoryUsage().rss / 1048576),
      worker_mode: process.env.MEDUSA_WORKER_MODE ?? "shared", region: process.env.RAILWAY_REPLICA_REGION ?? null,
    },
    services: probes,
  }
  cache = { at: Date.now(), value }
  return { ...value, cached: false }
}
