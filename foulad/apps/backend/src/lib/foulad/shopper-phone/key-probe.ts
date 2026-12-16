import { probePublicKey, type KeyProbe } from "./identity-toolkit"

/**
 * Public-key lockdown self-check (ADR 0018, security review of #80, finding 1). Core's limits cover only the SMS Core
 * sends. The public client keys (FIREBASE_WEB_API_KEY in the web pages, the iOS key in the app) can call Identity
 * Toolkit directly unless their API restrictions exclude it (owner checklist step 10), which would send SMS outside
 * every Sedra counter. So phone is never `production` until Core has PROVEN, recently, that every public key it knows
 * is refused by Identity Toolkit (identity-toolkit.ts probePublicKey). Fail closed: no key configured, a key that is
 * open, a key restricted only by referrer or app id (forgeable), a network error, or a result older than
 * MAX_AGE_MS all block production.
 *
 * The keys: FIREBASE_WEB_API_KEY, FIREBASE_IOS_API_KEY and any listed in FIREBASE_PUBLIC_API_KEYS (comma separated).
 * Core cannot discover keys it is not told about: list every client key of the Firebase project. The probe runs at most
 * once per REFRESH_MS per process (lazily, on availability checks and sends) and never sends an SMS.
 */
type Env = Record<string, string | undefined>
export type KeyLockdown = { status: "locked" | "open" | "not_proven" | "unknown" | "not_configured"; checked_at: string | null; keys: { key: string; result: KeyProbe; detail: string }[] }
const REFRESH_MS = 60 * 60_000
const MAX_AGE_MS = 2 * REFRESH_MS

export const publicKeysOf = (env: Env = process.env) =>
  [...new Set([env.FIREBASE_WEB_API_KEY, env.FIREBASE_IOS_API_KEY, ...(env.FIREBASE_PUBLIC_API_KEYS ?? "").split(",")].map((k) => String(k ?? "").trim()).filter(Boolean))].sort()

/** A key's first and last 4 characters only (the admin view shows which key failed, never the whole key). */
const mask = (k: string) => (k.length > 10 ? `${k.slice(0, 4)}…${k.slice(-4)}` : "…")

let cache: { id: string; at: number; value: KeyLockdown } | null = null
let inflight: { id: string; p: Promise<KeyLockdown> } | null = null

async function run(keys: string[]): Promise<KeyLockdown> {
  const results = await Promise.all(keys.map(async (k) => ({ key: mask(k), ...(await probePublicKey(k)) })))
  const worst = results.find((r) => r.result === "open") ?? results.find((r) => r.result === "not_proven") ?? results.find((r) => r.result === "unknown")
  return { status: worst ? (worst.result as KeyLockdown["status"]) : "locked", checked_at: new Date().toISOString(), keys: results }
}

/** Runs the probe when the last result is older than an hour (or `force`); one probe at a time per process. */
export async function ensureKeyLockdown(env: Env = process.env, force = false): Promise<KeyLockdown> {
  const keys = publicKeysOf(env)
  if (!keys.length) return { status: "not_configured", checked_at: null, keys: [] }
  const id = keys.join(",")
  if (!force && cache && cache.id === id && Date.now() - cache.at < REFRESH_MS) return cache.value
  if (inflight && inflight.id === id) return inflight.p
  const p = run(keys).then((value) => { cache = { id, at: Date.now(), value }; return value }).finally(() => { inflight = null })
  inflight = { id, p }
  return p
}

/** Synchronous view for availability reporting: the last result, or "not_configured"/"unknown" (fail closed). */
export function keyLockdown(env: Env = process.env, now = Date.now()): KeyLockdown {
  const keys = publicKeysOf(env)
  if (!keys.length) return { status: "not_configured", checked_at: null, keys: [] }
  if (!cache || cache.id !== keys.join(",") || now - cache.at > MAX_AGE_MS) {
    ensureKeyLockdown(env).catch(() => undefined)
    return { status: "unknown", checked_at: cache?.value.checked_at ?? null, keys: [] }
  }
  return cache.value
}

/** Tests only. */
export function setKeyLockdownForTests(status: KeyLockdown["status"] | null, env: Env = process.env) {
  cache = status ? { id: publicKeysOf(env).join(","), at: Date.now(), value: { status, checked_at: new Date().toISOString(), keys: [] } } : null
  inflight = null
}
