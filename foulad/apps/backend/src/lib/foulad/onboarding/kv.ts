import { Modules } from "@medusajs/framework/utils"

/** Short-lived counters and markers in the shared cache (Redis), with an in-process fallback for local runs. */
type C = any
const memory = new Map<string, { v: string; exp: number }>()

/**
 * Strict mode (budgets and abuse limits): when the cache module exists but an operation on it fails (Redis down),
 * throw KvUnavailable instead of silently counting in this process's memory, so callers can fail closed. When no
 * cache module can be resolved (unit tests, broken setups) the in-process fallback is used as before.
 */
export class KvUnavailable extends Error {}
const cacheOf = (c: C) => {
  try { const m = c.resolve(Modules.CACHE); return m && typeof m.get === "function" && typeof m.set === "function" ? m : null } catch { return null }
}
const unavailable = (e: unknown) => new KvUnavailable(`shared cache unavailable: ${(e as any)?.message ?? e}`)
export async function kvGet(c: C, key: string, strict = false) {
  const cache = cacheOf(c)
  if (cache) {
    try { const v = await cache.get(key); if (v !== null && v !== undefined) return v } catch (e) { if (strict) throw unavailable(e) }
  }
  const m = memory.get(key)
  return m && m.exp > Date.now() ? JSON.parse(m.v) : null
}
export async function kvSet(c: C, key: string, value: any, ttlS: number, strict = false) {
  const cache = cacheOf(c)
  if (cache) {
    try { await cache.set(key, value, ttlS); return } catch (e) { if (strict) throw unavailable(e) }
  }
  memory.set(key, { v: JSON.stringify(value), exp: Date.now() + ttlS * 1000 })
}
export async function kvDel(c: C, key: string) {
  try { await c.resolve(Modules.CACHE).invalidate(key) } catch {}
  memory.delete(key)
}
/** Fixed-window counter: returns the new count. */
export async function kvIncr(c: C, key: string, ttlS: number, strict = false) {
  const cur = (await kvGet(c, key, strict)) as { n: number; exp: number } | null
  const exp = cur?.exp && cur.exp > Date.now() ? cur.exp : Date.now() + ttlS * 1000
  const n = (cur?.exp && cur.exp > Date.now() ? cur.n : 0) + 1
  await kvSet(c, key, { n, exp }, Math.max(1, Math.ceil((exp - Date.now()) / 1000)), strict)
  return n
}
export async function kvCount(c: C, key: string, strict = false) {
  const cur = (await kvGet(c, key, strict)) as { n: number; exp: number } | null
  return cur && cur.exp > Date.now() ? cur.n : 0
}

/* ---------------------------------------------------------------- serialized updates */

const local = new Map<string, Promise<unknown>>()
/** Process-local mutex, used only when the locking module cannot be resolved (unit tests, broken setups). */
async function localLock<T>(key: string, job: () => Promise<T>): Promise<T> {
  const prev = local.get(key) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>((r) => (release = r))
  const chained = prev.then(() => mine)
  local.set(key, chained)
  await prev
  try { return await job() } finally { release(); if (local.get(key) === chained) local.delete(key) }
}

/**
 * Runs `job` while holding a lock on `key`: Medusa's locking module (Redis in production, so it holds across
 * processes), or a process-local mutex when the module is not available. Read-then-write updates of the counters
 * above are atomic for everyone who takes the same lock.
 */
export async function withLock<T>(c: C, key: string, job: () => Promise<T>, timeoutS = 10): Promise<T> {
  let locking: any = null
  try { locking = c.resolve(Modules.LOCKING) } catch {}
  if (!locking?.execute) return localLock(key, job)
  return locking.execute(`sedra:${key}`, job, { timeout: timeoutS })
}

/** Atomic fixed-window increment (under a lock on the counter's key). */
export const kvIncrLocked = (c: C, key: string, ttlS: number, strict = false) => withLock(c, `kv:${key}`, () => kvIncr(c, key, ttlS, strict))

/** Atomic release of one unit from a fixed-window counter (never below zero; keeps the window's expiry). */
export const kvDecrLocked = (c: C, key: string, strict = false) =>
  withLock(c, `kv:${key}`, async () => {
    const cur = (await kvGet(c, key, strict)) as { n: number; exp: number } | null
    if (!cur || cur.exp <= Date.now() || cur.n <= 0) return 0
    const n = cur.n - 1
    await kvSet(c, key, { n, exp: cur.exp }, Math.max(1, Math.ceil((cur.exp - Date.now()) / 1000)), strict)
    return n
  })

/** Atomic set-if-absent: true for the first caller only, until the marker expires. */
export const kvClaimOnce = (c: C, key: string, ttlS: number) =>
  withLock(c, `kv:${key}`, async () => {
    if (await kvGet(c, key)) return false
    await kvSet(c, key, 1, ttlS)
    return true
  })
