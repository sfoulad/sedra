import crypto from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * Atomic SMS counters on Postgres (table foulad_sms_counter, onboarding module). Every limit is a fixed window per
 * key. `reserve` takes all the keys of one send in ONE transaction, in key order, each with a conditional upsert:
 *
 *   insert ... on conflict (key) do update set count = count + 1 ... where window_end <= now() or count < :limit
 *
 * Postgres locks the row for the update and re-checks the WHERE clause against the latest committed row, so of two
 * concurrent sends at a limit exactly one passes. When any key is at its limit nothing is counted (the transaction
 * rolls back) and the first refusing key is reported. Usage keys (limit null) always count.
 *
 * Not the cache (Redis) on purpose: cache counters are get-then-set and can be passed by a burst.
 */
type C = any
export type Reservation = { key: string; limit: number | null; windowEnd: Date }
export type ReserveResult = { ok: true } | { ok: false; key: string }
export interface CounterStore {
  reserve(c: C, items: Reservation[]): Promise<ReserveResult>
  refund(c: C, keys: string[]): Promise<void>
  read(c: C, keys: string[]): Promise<Record<string, number>>
  readPrefix(c: C, prefix: string): Promise<Record<string, number>>
  prune(c: C): Promise<void>
}

const TABLE = "foulad_sms_counter"
const newId = () => `smsc_${crypto.randomBytes(12).toString("hex")}`

const UPSERT = `
  insert into ${TABLE} (id, key, count, window_end, created_at, updated_at)
  values (?, ?, 1, ?, now(), now())
  on conflict (key) where deleted_at is null do update set
    count = case when ${TABLE}.window_end <= now() then 1 else ${TABLE}.count + 1 end,
    window_end = case when ${TABLE}.window_end <= now() then excluded.window_end else ${TABLE}.window_end end,
    updated_at = now()
  where ${TABLE}.window_end <= now() or ?::int is null or ${TABLE}.count < ?::int
  returning count`

export const pgCounterStore: CounterStore = {
  async reserve(c, items) {
    // A limit of 0 (or less) refuses without touching the database.
    const zero = items.find((i) => i.limit !== null && i.limit <= 0)
    if (zero) return { ok: false, key: zero.key }
    const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const sorted = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    let refused: string | null = null
    try {
      await pg.transaction(async (trx: any) => {
        for (const i of sorted) {
          const r = await trx.raw(UPSERT, [newId(), i.key, i.windowEnd, i.limit, i.limit])
          if (!r.rows?.length) { refused = i.key; throw new Error("limit") }
        }
      })
    } catch (e) {
      if (!refused) throw e
    }
    return refused ? { ok: false, key: refused } : { ok: true }
  },
  async refund(c, keys) {
    if (!keys.length) return
    await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update ${TABLE} set count = greatest(count - 1, 0), updated_at = now() where key in (${keys.map(() => "?").join(",")}) and deleted_at is null and window_end > now()`, keys)
  },
  async read(c, keys) {
    if (!keys.length) return {}
    const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select key, count from ${TABLE} where key in (${keys.map(() => "?").join(",")}) and deleted_at is null and window_end > now()`, keys)
    return Object.fromEntries(rows.map((r: any) => [r.key, Number(r.count)]))
  },
  async readPrefix(c, prefix) {
    const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select key, count from ${TABLE} where key like ? and deleted_at is null and window_end > now()`, [`${prefix.replace(/[%_\\]/g, "\\$&")}%`])
    return Object.fromEntries(rows.map((r: any) => [r.key, Number(r.count)]))
  },
  async prune(c) {
    await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`delete from ${TABLE} where window_end < now() - interval '2 days'`)
  },
}

/** In-memory store with the same semantics, for unit tests (single process, so each call is atomic). */
export function memoryCounterStore(): CounterStore & { rows: Map<string, { n: number; end: number }> } {
  const rows = new Map<string, { n: number; end: number }>()
  const live = (k: string) => { const r = rows.get(k); return r && r.end > Date.now() ? r : null }
  return {
    rows,
    async reserve(_c, items) {
      for (const i of [...items].sort((a, b) => (a.key < b.key ? -1 : 1))) {
        if (i.limit !== null && (i.limit <= 0 || (live(i.key)?.n ?? 0) >= i.limit)) return { ok: false, key: i.key }
      }
      for (const i of items) { const r = live(i.key); rows.set(i.key, r ? { n: r.n + 1, end: r.end } : { n: 1, end: i.windowEnd.getTime() }) }
      return { ok: true }
    },
    async refund(_c, keys) { for (const k of keys) { const r = live(k); if (r) r.n = Math.max(0, r.n - 1) } },
    async read(_c, keys) { return Object.fromEntries(keys.flatMap((k) => (live(k) ? [[k, live(k)!.n]] : []))) },
    async readPrefix(_c, prefix) { return Object.fromEntries([...rows.keys()].filter((k) => k.startsWith(prefix) && live(k)).map((k) => [k, live(k)!.n])) },
    async prune() {},
  }
}

let store: CounterStore = pgCounterStore
export const counters = () => store
/** Tests only. */
export function setCounterStoreForTests(s: CounterStore | null) { store = s ?? pgCounterStore }

/* ---------------------------------------------------------------- windows (UTC) */

export const utcDay = (now = new Date()) => now.toISOString().slice(0, 10)
export const utcMonth = (now = new Date()) => now.toISOString().slice(0, 7)
export function endOfUtcDay(now = new Date()) { const d = new Date(now); d.setUTCHours(24, 0, 0, 0); return d }
export function endOfUtcMonth(now = new Date()) { return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) }
export const inSeconds = (s: number, now = Date.now()) => new Date(now + s * 1000)
export const hashKey = (s: string) => crypto.createHash("sha256").update(`sedra-sms:${s}`).digest("hex").slice(0, 32)
