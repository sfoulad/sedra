import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"

/**
 * Stable cursors for incremental sync and pagination over append/update feeds (business brief, continuity log,
 * Living Office activity feed).
 *
 * Rules:
 * - One clock: row timestamps (created_at, updated_at) are written by the database (trigger
 *   foulad_stamp_db_time, millisecond precision), and the cursor horizon is read from the database too. The app's
 *   clock never enters a cursor, so app/DB clock skew in either direction cannot skip or repeat records.
 * - Total order: records are ordered by the pair (timestamp, id). id breaks ties deterministically (byte order,
 *   compared here in JS, never with a database collation).
 * - Strictly after: a page returns records whose pair is strictly greater than the cursor's pair.
 * - Settling: a record whose transaction started before a read can commit after it with an earlier timestamp. The
 *   cursor's watermark therefore never advances past `db_now - SETTLE_MS`; records newer than that which were
 *   already delivered are listed in the cursor's `tail` (id + timestamp) so they are not delivered twice, while a
 *   late commit below the newest delivered record is still picked up. This holds for writes whose transactions
 *   last less than SETTLE_MS (business-memory writes are single short statements).
 */
export const SETTLE_MS = 5000
export const TAIL_MAX = 200

export type Key = { t: number; id: string }
export type Cursor = Key & { tail: Array<[string, number]> }

export const cmpKey = (a: Key, b: Key) => (a.t !== b.t ? (a.t < b.t ? -1 : 1) : a.id === b.id ? 0 : a.id < b.id ? -1 : 1)
export const keyOf = (r: any, field = "created_at"): Key => ({ t: +new Date(r[field]), id: String(r.id) })

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify({ v: 2, t: c.t, i: c.id, ...(c.tail.length ? { x: c.tail } : {}) })).toString("base64url")
}

/** Parses a cursor. Version-1 brief cursors ({ t: ISO }) are accepted as (t, "") with an empty tail. */
export function decodeCursor(s?: string | null): Cursor | null {
  if (!s) return null
  let o: any
  try {
    o = JSON.parse(Buffer.from(String(s), "base64url").toString("utf8"))
  } catch {
    throw new FouladError("invalid_input", "Invalid cursor")
  }
  if (o?.v === 1 && typeof o.t === "string" && !isNaN(+new Date(o.t))) return { t: +new Date(o.t), id: "", tail: [] }
  const ok = o?.v === 2 && Number.isFinite(o.t) && typeof o.i === "string" && o.i.length <= 64 &&
    (o.x === undefined || (Array.isArray(o.x) && o.x.length <= TAIL_MAX && o.x.every((e: any) => Array.isArray(e) && typeof e[0] === "string" && e[0].length <= 64 && Number.isFinite(e[1]))))
  if (!ok) throw new FouladError("invalid_input", "Invalid cursor")
  return { t: o.t, id: o.i, tail: o.x ?? [] }
}

/** The database's current time (millisecond precision). The only clock used for cursors. */
export async function dbNow(container: any): Promise<Date> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const res = await pg.raw(`select (extract(epoch from date_trunc('milliseconds', clock_timestamp())) * 1000)::bigint as ms`)
  const ms = Number(res?.rows?.[0]?.ms)
  if (!Number.isFinite(ms)) throw new FouladError("internal", "Database time unavailable")
  return new Date(ms)
}

const inTail = (c: Cursor | null, k: Key) => !!c?.tail.some(([id, t]) => id === k.id && t === k.t)

/** Records strictly after the cursor, not already delivered from its tail. */
export const isAfter = (c: Cursor | null, k: Key) => !c || (cmpKey(k, c) > 0 && !inTail(c, k))

/**
 * The next cursor after delivering `delivered` (sorted ascending) from the candidates strictly after `prev`.
 * `complete` says every candidate up to the horizon was delivered (no page limit cut the list).
 */
export function nextCursor(prev: Cursor | null, delivered: Key[], horizonMs: number, complete: boolean): Cursor {
  // No cursor yet: the watermark starts before every record (epoch 0, empty id).
  const base: Key = prev ? { t: prev.t, id: prev.id } : { t: 0, id: "" }
  let w: Key = base
  for (const k of delivered) if (k.t <= horizonMs && cmpKey(k, w) > 0) w = k
  // Nothing at or before the horizon remains undelivered, so the watermark can move up to the horizon itself.
  if (complete && horizonMs > w.t) w = { t: horizonMs, id: "" }
  const tail = new Map<string, [string, number]>()
  for (const e of prev?.tail ?? []) if (cmpKey({ t: e[1], id: e[0] }, w) > 0) tail.set(`${e[0]}@${e[1]}`, e)
  for (const k of delivered) if (cmpKey(k, w) > 0) tail.set(`${k.id}@${k.t}`, [k.id, k.t])
  let entries = [...tail.values()].sort((a, b) => cmpKey({ t: a[1], id: a[0] }, { t: b[1], id: b[0] }))
  if (entries.length > TAIL_MAX) {
    // Extreme write bursts only: advance the watermark to the oldest tail entries we must drop (they were delivered).
    const drop = entries.slice(0, entries.length - TAIL_MAX)
    const last = drop[drop.length - 1]
    w = { t: last[1], id: last[0] }
    entries = entries.slice(drop.length)
  }
  return { t: w.t, id: w.id, tail: entries }
}

/**
 * One ascending page of a time-ordered table, strictly after `cursor`, ordered by (field, id).
 * `list(filter, options)` is a MedusaService list method (filter on `field` with $gte / exact Date).
 * Rows sharing the boundary timestamp are always fetched as a whole group and ordered in JS, so a page boundary
 * inside a group of equal timestamps is deterministic.
 */
export async function pageAfter<T = any>(o: {
  list: (filter: any, options: any) => Promise<T[]>
  filter: Record<string, any>
  field?: "created_at" | "updated_at"
  cursor: Cursor | null
  limit: number
  horizonMs: number
}): Promise<{ items: T[]; cursor: Cursor; has_more: boolean }> {
  const field = o.field ?? "created_at"
  const take = o.limit + 1 + (o.cursor?.tail.length ?? 0)
  const isCand = (r: any) => isAfter(o.cursor, keyOf(r, field))
  let lower: any = o.cursor ? { $gte: new Date(o.cursor.t) } : undefined
  const rows: T[] = []
  for (let guard = 0; guard < 1000; guard++) {
    const batch = await o.list({ ...o.filter, ...(lower ? { [field]: lower } : {}) }, { take, order: { [field]: "ASC" } })
    if (batch.length < take) { rows.push(...batch); break }
    // The fetch may have cut the last timestamp group in database order: load that whole group, then continue
    // strictly after it until there are more candidates than the page holds.
    const lastT = +new Date((batch[batch.length - 1] as any)[field])
    const group = await o.list({ ...o.filter, [field]: new Date(lastT) }, { take: 100000 })
    rows.push(...batch.filter((r: any) => +new Date(r[field]) < lastT), ...group)
    if (rows.filter(isCand).length > o.limit) break
    lower = { $gt: new Date(lastT) }
  }
  const cand = rows.map((r) => ({ r, k: keyOf(r, field) })).filter((x) => isAfter(o.cursor, x.k)).sort((a, b) => cmpKey(a.k, b.k))
  const page = cand.slice(0, o.limit)
  const has_more = cand.length > o.limit
  return { items: page.map((x) => x.r), cursor: nextCursor(o.cursor, page.map((x) => x.k), o.horizonMs, !has_more), has_more }
}
