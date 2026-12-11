import type { Env } from "./index"
import { route } from "./routing"

/**
 * Security monitoring and usage alerts for token validation (foulad/docs/security-standards.md, "MCP gateway token
 * validation and abuse controls").
 *
 * Log events (JSON, Workers Logs): event "mcp_token_check" with `kind`:
 *   ok (sampled, LOG_SAMPLE_RATE), malformed, forged, unknown_legacy, miss, throttled_connection,
 *   throttled_token_endpoint, throttled_unknown_ip, throttled_unknown_global
 * plus `count` (occurrences in this isolate since the previous line of that kind; repeated kinds are logged at most
 * every 10 s), a random `ref`, `path`, `ip` (a 12-hex keyed hash, never the address) and, for verified connections
 * only, `connection` (a connection id is not a secret). Never a token, code, secret or full IP.
 * Usage: "mcp_usage_alert" when the day's estimated Durable Object requests (`do`), KV reads (`kv_read`) or KV writes
 * and deletes (`kv_write`) cross USAGE_ALERT_PERCENTS of their daily allowance (USAGE_DAILY_DO_ALLOWANCE,
 * USAGE_DAILY_KV_READ_ALLOWANCE, USAGE_DAILY_KV_WRITE_ALLOWANCE); also sent, signed, to Sedra Core, which notifies
 * platform administrators.
 */
export type CheckKind = "ok" | "malformed" | "forged" | "unknown_legacy" | "miss" | "throttled_miss" | "throttled_connection" | "throttled_token_endpoint" | "throttled_unknown_ip" | "throttled_unknown_global"

const num = (v: unknown, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d }
/** Thresholds from wrangler vars (no code change; a deploy or `wrangler versions deploy` with new vars applies them). */
export function config(env: Partial<Env>) {
  const e = env as any
  return {
    allowance: num(e.USAGE_DAILY_DO_ALLOWANCE, 100_000),
    allowances: { do: num(e.USAGE_DAILY_DO_ALLOWANCE, 100_000), kv_read: num(e.USAGE_DAILY_KV_READ_ALLOWANCE, 100_000), kv_write: num(e.USAGE_DAILY_KV_WRITE_ALLOWANCE, 1_000) } as Record<Metric, number>,
    percents: String(e.USAGE_ALERT_PERCENTS ?? "50,80").split(",").map(Number).filter((n) => n > 0 && n <= 100),
    sampleRate: Math.min(1, Math.max(0, Number(e.LOG_SAMPLE_RATE ?? 0.01))),
    legacyMaxAgeMs: num(e.LEGACY_REGISTRY_REBUILD_MINUTES, 15) * 60_000,
    legacyRefreshMs: num(e.LEGACY_REGISTRY_REFRESH_MINUTES, 5) * 60_000,
  }
}

const counts = new Map<string, { n: number; last: number }>()
const REPEAT_MS = 10_000
let rand = () => Math.random()
/** Tests only: deterministic sampling. */
export const setRandom = (f: () => number) => { rand = f }

export async function ipHash(env: Partial<Env>, ip: string | null | undefined) {
  if (!ip) return "none"
  const salt = (env as any).SESSION_ENCRYPTION_KEY ?? "sedra-mcp"
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ip:${salt}:${ip}`)))
  return [...d.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

export async function tokenCheckEvent(env: Partial<Env>, kind: CheckKind, o: { request?: Request; connection?: string | null; path?: string }) {
  if (kind === "ok" && rand() >= config(env).sampleRate) return
  const now = Date.now()
  const c = counts.get(kind) ?? { n: 0, last: 0 }
  c.n++
  counts.set(kind, c)
  if (kind !== "ok" && c.last && now - c.last < REPEAT_MS) return
  const line = { event: "mcp_token_check", kind, count: c.n, ref: crypto.randomUUID(), path: o.path ?? (o.request ? new URL(o.request.url).pathname : null), ip: await ipHash(env, o.request?.headers.get("cf-connecting-ip")), ...(o.connection ? { connection: o.connection } : {}) }
  c.n = 0
  c.last = now
  console.log(JSON.stringify(line))
}

/* ------------------------------------------------------------------ usage counter */

/** The Cloudflare Free plan allowances watched: DO requests, KV reads, KV writes (and deletes). */
export type Metric = "do" | "kv_read" | "kv_write"
const METRICS: Metric[] = ["do", "kv_read", "kv_write"]
let pending: Record<Metric, number> = { do: 0, kv_read: 0, kv_write: 0 }
// Same counts, but only for work an authenticated or authentic-connection request caused. The hard stop uses these alone, so
// anonymous traffic (junk bearers, /register, page loads) can raise alerts but can never switch new sessions off.
let pendingStop: Record<Metric, number> = { do: 0, kv_read: 0, kv_write: 0 }
let pendingMiss = 0, lastFlush = 0
const FLUSH_MS = 60_000, FLUSH_AT = 500
/** `trusted`: the work was caused by a request that passed authentication (counts toward the hard stop as well). */
export const countDo = (n = 1, trusted = false) => { pending.do += n; if (trusted) pendingStop.do += n }
export const countKvRead = (n = 1, trusted = false) => { pending.kv_read += n; if (trusted) pendingStop.kv_read += n }
export const countKvWrite = (n = 1, trusted = false) => { pending.kv_write += n; if (trusted) pendingStop.kv_write += n }
export const countMiss = (n = 1) => { pendingMiss += n }
export const utcDay = (t = Date.now()) => new Date(t).toISOString().slice(0, 10)

/*
 * Hard stop at 100% of a daily allowance: NEW sessions and authorization claims are refused with 503 `capacity`; sessions
 * already open and token refreshes keep working. Decided in this isolate from the TRUSTED totals the usage object last returned
 * (refreshed about once a minute by flushUsage, so no extra Durable Object request per call) plus what this isolate
 * has counted since. Totals are the day's; a new UTC day clears the stop.
 */
let known: { day: string; totals: Partial<Record<Metric, number>> } | null = null
const noteTotals = (day: string, totals: Partial<Record<Metric, number>> | null | undefined) => { if (totals) known = { day, totals } }
export function atCapacity(env: Partial<Env>, now = Date.now()) {
  const day = utcDay(now)
  const cfg = config(env)
  for (const m of METRICS) {
    const base = known && known.day === day ? known.totals[m] ?? 0 : 0
    if (base + pendingStop[m] >= cfg.allowances[m]) return true
  }
  return false
}
/** The 503 for a new session (POST without a session id) or a new authorization claim while at capacity; otherwise null. */
export function capacityGate(request: Request, env: Partial<Env>): Response | null {
  if (request.method !== "POST" || !atCapacity(env)) return null
  const r = route(request)
  const p = new URL(request.url).pathname
  const newSession = (r === "mcp" || r === "root") && !request.headers.has("mcp-session-id")
  const newClaim = r === "app" && (p === "/authorize/consent" || p === "/authorize/code" || p === "/authorize")
  return newSession || newClaim ? capacityResponse() : null
}
/** 503 for a refused new session or claim. */
export function capacityResponse() {
  return new Response(JSON.stringify({ error: "capacity", error_description: "Sedra is at capacity for today. Open sessions keep working; try connecting again later." }), {
    status: 503, headers: { "content-type": "application/json", "retry-after": "600", "cache-control": "no-store" },
  })
}

/** Sends this isolate's counts to today's usage object about once a minute (one extra DO request per isolate-minute). */
export function flushUsage(env: Env, ctx?: { waitUntil(p: Promise<unknown>): void }, force = false) {
  const now = Date.now()
  const total = pending.do + pending.kv_read + pending.kv_write
  if (!force && total < FLUSH_AT && now - lastFlush < FLUSH_MS) return null
  if (!total && !pendingMiss) return null
  const add = { ...pending, do: pending.do + 1 }, misses = pendingMiss // + 1: the flush itself is a DO request
  const stop = { ...pendingStop, do: pendingStop.do + 1 }
  pending = { do: 0, kv_read: 0, kv_write: 0 }; pendingStop = { do: 0, kv_read: 0, kv_write: 0 }; pendingMiss = 0; lastFlush = now
  const cfg = config(env)
  const p = (async () => {
    try {
      const { addUsage } = await import("./claim")
      const r = await addUsage(env.AUTHZ_CLAIM, { add, stop, misses, allowances: cfg.allowances, percents: cfg.percents, day: utcDay(now) })
      noteTotals(utcDay(now), (r as any)?.stopTotals)
    } catch {
      for (const m of METRICS) { pending[m] += add[m]; pendingStop[m] += stop[m] }
      pendingMiss += misses
    }
  })()
  ctx?.waitUntil(p)
  return p
}

export type UsageAlert = { day: string; metric: Metric; percent: number; count: number; misses: number; allowance: number }
/** The string both sides sign (Core rebuilds it): every field of the alert. */
export const usageAlertFields = (a: UsageAlert) => `${a.day}:${a.metric}:${a.percent}:${a.count}:${a.misses}:${a.allowance}`

/** One usage alert: a log line and a signed notice to Sedra Core (platform administrators). Never throws. */
export async function usageAlert(env: Env | undefined, a: UsageAlert) {
  console.log(JSON.stringify({ event: "mcp_usage_alert", ref: crypto.randomUUID(), ...a }))
  const secret = env?.MCP_GATEWAY_SHARED_SECRET
  if (!env || !secret || secret.length < 32) return
  try {
    const ts = String(Math.floor(Date.now() / 1000))
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`usage-alert:${usageAlertFields(a)}.${ts}`)))
    const sig = btoa(String.fromCharCode(...mac)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
    const r = await fetch(`${env.FOULAD_API_URL.replace(/\/$/, "")}/sedra/agent/gateway/usage-alert`, { method: "POST", headers: { "content-type": "application/json", "x-sedra-alert-ts": ts, "x-sedra-alert-sig": sig }, body: JSON.stringify(a), signal: AbortSignal.timeout(5000) })
    await r.body?.cancel().catch(() => undefined)
  } catch {
    console.log(JSON.stringify({ event: "mcp_usage_alert_not_delivered", day: a.day, metric: a.metric, percent: a.percent }))
  }
}

/** Tests only. */
export const _reset = () => { known = null; counts.clear(); pending = { do: 0, kv_read: 0, kv_write: 0 }; pendingStop = { do: 0, kv_read: 0, kv_write: 0 }; pendingMiss = 0; lastFlush = 0 }
