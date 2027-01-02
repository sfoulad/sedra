/**
 * Single-use claim of an authorization request. KV cannot make "read then delete" atomic, so two concurrent submits
 * of one consent form could both pass; one Durable Object per authorization state id serializes them: the first
 * claim wins, every later one gets 409. The record removes itself after 20 minutes (the state's lifetime).
 *
 * The same object also keeps the OUTCOME of the winning submit (the OAuth redirect, sealed, with the browser session
 * it belongs to) for a short time, so a repeated submit of the same form (double tap, browser re-submit) gets the
 * same redirect instead of "expired". Durable Object storage is strongly consistent, unlike KV (a KV miss can be
 * cached at the edge for up to 60 s), so a submit that arrives while the first is still running sees its result.
 * The outcome is never a second code: it is the first response, replayed only to the same browser session.
 */
import { releaseOutcome } from "./release"
import { CONNECTION_ID, GRANT_KEY, TOKEN_KEY, connectionOf } from "./token-format"
import { usageAlert, type Metric } from "./monitor"
import type { Env } from "./index"

/** A deleted grant or token stays deleted here at least this long (and until its own expiry). */
const TOMBSTONE_MS = 10 * 60_000
/** Without an expiry, an entry is kept for the refresh token lifetime (30 days) plus a day. */
const DEFAULT_ENTRY_MS = 31 * 86400_000
const RELEASE_RETRY_MS = 10 * 60_000
const RELEASE_ATTEMPTS = 3

type Entry = { v?: string; exp?: number | null; gone?: number }

/**
 * Refresh token rotation state of one grant (key "rt:<grant key>"), changed only inside this object together with the
 * grant record itself, so the check and the write are one atomic step (refresh-rotation.ts has the policy):
 *  - epoch: number of committed rotations; a ticket is only valid at the epoch it was issued in
 *  - rotAt: time of the last rotation (start of the grace window for the token it replaced)
 *  - consumed: refresh token ids that are dead for good (superseded, or rotated a second time)
 *  - replay: the response of the last rotation, sealed with the request that asked for it, for duplicates of it
 *  - tickets: refresh token ids that passed the token endpoint's check and may commit one rotation at that epoch
 */
type Rotation = { epoch: number; rotAt: number; consumed: string[]; tickets: Record<string, { kind: "cur" | "grace"; epoch: number; at: number }>; replay?: { h: string; sealed: string } }
const GRACE_MS = 60_000
const TICKET_MS = 120_000
/** A rotation this recent may still be producing its response: a duplicate waits for it instead of rotating again. */
const PENDING_MS = 10_000
const CONSUMED_MAX = 256
const rtKey = (grantKey: string) => `rt:${grantKey}`
const isGrantKey = (k: string) => GRANT_KEY.test(k)
const grantOfToken = (k: string) => { const m = TOKEN_KEY.exec(k); return m ? `grant:${m[1]}:${k.split(":")[2]}` : null }

/*
 * The same class also serves one object per Sedra connection (named kv:<connection id>): the strongly consistent copy
 * of the OAuth library's grant:<connection>:* and token:<connection>:* records (consistent-kv.ts). The library's KV
 * reads go here first, so a refresh right after the code exchange and a revocation take effect on the very next
 * request in every location (Workers KV alone may serve a cached copy for 60 s). When the library deletes a grant
 * (a revocation, a replayed code, a refused refresh), the connection's credential has no holder any more, and the
 * object releases the connection in Sedra Core (retried, except after a 404; see release.ts).
 */
export class AuthzClaim {
  constructor(private state: DurableObjectState, private env?: Env) {}
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (path === "/kv" && request.method === "POST") return Response.json(await this.kv((await request.json()) as any))
    if (path === "/legacy") return Response.json(await this.legacy(Number(new URL(request.url).searchParams.get("max_age_ms")) || 3600_000))
    if (path === "/usage" && request.method === "POST") return Response.json(await this.usage((await request.json()) as any))
    // Release: nothing was created (Core refused or was unreachable), so the person may correct and retry.
    if (request.method === "DELETE") { await this.state.storage.deleteAll(); return new Response("released") }
    if (path === "/outcome") {
      const claimed = !!(await this.state.storage.get("claimed"))
      if (request.method === "PUT") {
        // Only the claim holder records an outcome, and only once (the first outcome is final).
        if (!claimed) return new Response("not claimed", { status: 409 })
        if (await this.state.storage.get("outcome")) return new Response("already recorded", { status: 409 })
        await this.state.storage.put("outcome", await request.text())
        return new Response("recorded")
      }
      return Response.json({ claimed, outcome: claimed ? ((await this.state.storage.get<string>("outcome")) ?? null) : null, exchanged: claimed && !!(await this.state.storage.get("exchanged")) })
    }
    // The client exchanged this authorization's code at the token endpoint: a repeat submit never gets the code again.
    if (path === "/exchanged" && request.method === "PUT") {
      if (!(await this.state.storage.get("claimed"))) return new Response("not claimed", { status: 409 })
      await this.state.storage.put("exchanged", Date.now())
      return new Response("recorded")
    }
    if (await this.state.storage.get("claimed")) return new Response("already claimed", { status: 409 })
    await this.state.storage.put("claimed", Date.now())
    await this.state.storage.put("expire_at", Date.now() + 1200_000)
    await this.arm()
    return new Response("claimed")
  }

  /** One operation on the grant/token copy. `state`: live (value), gone (deleted or expired) or unknown (not here). */
  private async kv(op: { op: "get" | "put" | "delete" | "keys" | "refresh_check" | "replay_put" | "replay_get"; sealed?: string; key?: string; value?: string; exp?: number | null; prefix?: string; hash?: string; client?: string | null; grant?: string | null }) {
    const s = this.state.storage, now = Date.now()
    if (op.op === "keys") {
      const rows = await s.list<Entry>({ prefix: `kv:${op.prefix ?? ""}` })
      const live: string[] = [], gone: string[] = []
      for (const [k, e] of rows) (e.v !== undefined && !(e.exp && e.exp <= now) ? live : gone).push(k.slice(3))
      return { live, gone }
    }
    const key = String(op.key)
    if (op.op === "refresh_check") return this.refreshCheck(key, String(op.hash), op.client ?? null, op.grant ?? null, now)
    if (op.op === "replay_put" || op.op === "replay_get") return this.replay(key, String(op.hash), op.sealed, now)
    const e = await s.get<Entry>(`kv:${key}`)
    if (op.op === "get") {
      if (!e) return { state: "unknown" }
      if (e.v !== undefined && !(e.exp && e.exp <= now)) return { state: "live", value: e.v }
      return { state: "gone" }
    }
    if (op.op === "put") {
      const exp = op.exp ?? null
      const conflict = await this.rotationConflict(key, e, String(op.value), now)
      if (conflict) return { conflict }
      await s.put(`kv:${key}`, { v: String(op.value), exp } satisfies Entry)
      await this.keepUntil((exp ?? now + DEFAULT_ENTRY_MS) + TOMBSTONE_MS)
      if (key.startsWith("token:")) await this.prune(now)
      return { ok: true }
    }
    await this.deleteEntry(key, e, now)
    return { ok: true }
  }

  /**
   * delete: a tombstone, kept at least as long as the value could still be served from Workers KV.
   * The library deletes a grant only after finding it (revocation, replayed code, refused refresh), so a delete of a
   * grant this object never saw (issued before it existed) is still a real grant ending: released too. A grant
   * already deleted here is not released twice. Deleting a grant also ends every one of its access tokens in the same
   * step, so a token written by a refresh that was in flight during the revocation cannot outlive it.
   */
  private async deleteEntry(key: string, e: Entry | undefined, now: number) {
    const s = this.state.storage
    const wasLive = !(e && e.gone !== undefined) && !(e?.exp && e.exp <= now && e.v !== undefined)
    const until = Math.max(now + TOMBSTONE_MS, e?.exp ?? 0)
    await s.put(`kv:${key}`, { gone: until, exp: until } satisfies Entry)
    await this.keepUntil(until + TOMBSTONE_MS)
    if (isGrantKey(key)) {
      const [, user, gid] = key.split(":")
      const rows = await s.list<Entry>({ prefix: `kv:token:${user}:${gid}:` })
      for (const [k, t] of rows) {
        if (t.v === undefined) continue
        const end = Math.max(now + TOMBSTONE_MS, t.exp ?? 0)
        await s.put(k, { gone: end, exp: end } satisfies Entry)
      }
    }
    if (wasLive && key.startsWith("grant:") && CONNECTION_ID.test(connectionOf(key.split(":")[1]))) {
      await s.put("release", { userId: connectionOf(key.split(":")[1]), attempts: 0, at: now })
      await this.arm()
    }
  }

  private live(e: Entry | undefined, now: number) {
    return !!e && e.v !== undefined && !(e.exp && e.exp <= now)
  }
  private async rotation(grantKey: string): Promise<Rotation> {
    return (await this.state.storage.get<Rotation>(rtKey(grantKey))) ?? { epoch: 0, rotAt: 0, consumed: [], tickets: {} }
  }

  /**
   * The token endpoint's check of a presented refresh token against its grant, in one atomic step with the bookkeeping
   * (this object handles one request at a time between storage awaits):
   *  - the current token: passes, with a ticket for one rotation
   *  - the previous token, within GRACE_MS of the rotation that replaced it, by the grant's own client (a lost
   *    response, a retry, a parallel refresh): that rotation's response again ("replay"), or "pending" while it is
   *    being produced; a grace ticket only if it was never stored
   *  - a token that was superseded (consumed), or the previous one past the window: REUSE. The whole grant family
   *    (grant and all access tokens) is ended here, and the connection released in Sedra.
   *  - anything else (never issued, grant gone): passes; the library refuses it (no revocation, so a made-up token is
   *    no lever against a real grant).
   * `grant` is the KV copy of a grant this object has not seen (issued before the object kept grants); it is imported
   * so the compare-and-set at the write applies to it too.
   */
  private async refreshCheck(key: string, h: string, client: string | null, grant: string | null, now: number) {
    const s = this.state.storage
    if (!isGrantKey(key)) return { decision: "pass" }
    let e = await s.get<Entry>(`kv:${key}`)
    if (!e) {
      if (grant === null) return { decision: "need_grant" }
      let exp: number | null = null
      try {
        const g = JSON.parse(grant)
        if (typeof g?.expiresAt === "number") exp = g.expiresAt * 1000
      } catch {
        return { decision: "pass" }
      }
      e = { v: grant, exp }
      await s.put(`kv:${key}`, e)
      await this.keepUntil((exp ?? now + DEFAULT_ENTRY_MS) + TOMBSTONE_MS)
    }
    if (!this.live(e, now)) return { decision: "pass" }
    let g: any
    try {
      g = JSON.parse(e.v!)
    } catch {
      return { decision: "pass" }
    }
    if (typeof g?.refreshTokenId !== "string") return { decision: "pass" }
    const rt = await this.rotation(key)
    const reuse = async (reason: string) => {
      await this.deleteEntry(key, e, now)
      return { decision: "reuse", reason }
    }
    const ticket = async (kind: "cur" | "grace") => {
      for (const [t, v] of Object.entries(rt.tickets)) if (v.at + TICKET_MS <= now || v.epoch !== rt.epoch) delete rt.tickets[t]
      rt.tickets[h] = { kind, epoch: rt.epoch, at: now }
      await s.put(rtKey(key), rt)
      return { decision: "pass", kind }
    }
    if (h === g.refreshTokenId) return ticket("cur")
    const spent = rt.consumed.includes(h)
    if (h === g.previousRefreshTokenId) {
      // rotAt 0: a grant from before this state, whose rotation time is unknown; its previous token gets one grace rotation.
      if (rt.rotAt !== 0 && now - rt.rotAt > GRACE_MS) return reuse("grace_expired")
      if (!client || client !== g.clientId) return { decision: "deny", reason: "client_mismatch" }
      // A duplicate or retry of the last rotation gets that rotation's own response, so no second token exists.
      if (rt.replay?.h === h) return { decision: "replay", sealed: rt.replay.sealed }
      if (rt.rotAt !== 0 && (spent || now - rt.rotAt < PENDING_MS)) return { decision: "pending" }
      // The response was never stored (the request that rotated failed afterwards).
      return ticket("grace")
    }
    if (spent) return reuse("consumed")
    return { decision: "pass" }
  }

  /** Stores, or reads, the sealed response of the rotation that consumed refresh token `h`, while it is the last one. */
  private async replay(grantKey: string, h: string, sealed: string | undefined, now: number) {
    const e = await this.state.storage.get<Entry>(`kv:${grantKey}`)
    if (!isGrantKey(grantKey) || !this.live(e, now) || JSON.parse(e!.v!).previousRefreshTokenId !== h) return {}
    const rt = await this.rotation(grantKey)
    if (rt.rotAt === 0 || now - rt.rotAt > GRACE_MS) return {}
    if (sealed === undefined) return rt.replay?.h === h ? { sealed: rt.replay.sealed } : {}
    await this.state.storage.put(rtKey(grantKey), { ...rt, replay: { h, sealed } } satisfies Rotation)
    return {}
  }

  /**
   * The compare-and-set. A write that changes a grant's current refresh token (a rotation) is accepted only when
   * its token passed the check above at the grant's current epoch and no other rotation committed since; otherwise
   * it is refused and the library never hands out a second token family. Writes to a grant, or to a token of a grant,
   * that was deleted are refused (a refresh in flight during a revocation cannot bring the grant back). Returns the
   * refusal reason, or null (the write may go ahead).
   */
  private async rotationConflict(key: string, e: Entry | undefined, value: string, now: number): Promise<string | null> {
    const s = this.state.storage
    const tokenGrant = grantOfToken(key)
    if (tokenGrant) return (await s.get<Entry>(`kv:${tokenGrant}`))?.gone !== undefined ? "grant_revoked" : null
    if (!isGrantKey(key)) return null
    if (e?.gone !== undefined) return "grant_revoked"
    let next: any
    try {
      next = JSON.parse(value)
    } catch {
      return null
    }
    if (typeof next?.refreshTokenId !== "string") return null
    let old: any = null
    if (this.live(e, now)) {
      try {
        old = JSON.parse(e!.v!)
      } catch {
        old = null
      }
    }
    if (!old || typeof old.refreshTokenId !== "string") {
      // The code exchange sets the first refresh token. A rotation of a grant this object does not hold cannot be verified.
      return next.previousRefreshTokenId === undefined ? null : "unverified_rotation"
    }
    if (next.refreshTokenId === old.refreshTokenId) return null
    const rt = await this.rotation(key)
    const t = typeof next.previousRefreshTokenId === "string" ? rt.tickets[next.previousRefreshTokenId] : undefined
    if (!t || t.epoch !== rt.epoch || t.at + TICKET_MS <= now) return "stale_rotation"
    const dead = t.kind === "cur" ? [old.previousRefreshTokenId] : [old.previousRefreshTokenId, old.refreshTokenId]
    const consumed = [...rt.consumed, ...dead.filter((x): x is string => typeof x === "string")]
    await s.put(rtKey(key), { epoch: rt.epoch + 1, rotAt: now, consumed: consumed.slice(-CONSUMED_MAX), tickets: {} } satisfies Rotation)
    return null
  }

  /**
   * Registry object ("legacy-grants"): the connections whose grants were issued before signed grant user ids
   * (grant-id.ts), i.e. grant:<bare connection id>:* records in KV. No new ones are created, so the list is rebuilt
   * (KV list, paginated) only when older than `maxAge` (LEGACY_REGISTRY_REBUILD_MINUTES), never per request.
   */
  private async legacy(maxAge: number) {
    const now = Date.now()
    const cur = await this.state.storage.get<{ ids: string[]; built_at: number }>("legacy")
    if (cur && now - cur.built_at < maxAge) return cur
    if (!this.env) return cur ?? { ids: [], built_at: 0 }
    const ids = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 50; page++) {
      const r: any = await this.env.OAUTH_KV.list({ prefix: "grant:", ...(cursor ? { cursor } : {}) })
      for (const k of r.keys) { const u = String(k.name).split(":")[1]; if (CONNECTION_ID.test(u)) ids.add(u) }
      if (r.list_complete || !r.cursor) break
      cursor = r.cursor
    }
    const next = { ids: [...ids].sort(), built_at: now }
    await this.state.storage.put("legacy", next)
    return next
  }

  /**
   * Usage object ("usage:<UTC day>"): the gateway's estimated Durable Object requests, KV reads and KV writes that day
   * (batched by each isolate, monitor.ts). Crossing each alert percentage of a metric's daily allowance raises one
   * alert (log and a signed notice to Sedra Core, which notifies platform administrators).
   */
  private async usage(o: { add: Record<Metric, number>; stop?: Record<Metric, number>; misses?: number; allowances: Record<Metric, number>; percents: number[]; day: string }) {
    const s = this.state.storage
    const totals: Record<string, number> = {}
    const misses = ((await s.get<number>("misses")) ?? 0) + Math.max(0, Math.floor(o.misses || 0))
    await s.put("misses", misses)
    // Trusted totals (authenticated work only): the only input of the gateway's hard stop (monitor.ts atCapacity).
    const stopTotals: Record<string, number> = {}
    for (const metric of ["do", "kv_read", "kv_write"] as Metric[]) {
      stopTotals[metric] = ((await s.get<number>(`stop:${metric}`)) ?? 0) + Math.max(0, Math.floor(o.stop?.[metric] || 0))
      await s.put(`stop:${metric}`, stopTotals[metric])
    }
    const alerted: string[] = (await s.get<string[]>("alerted")) ?? []
    for (const metric of ["do", "kv_read", "kv_write"] as Metric[]) {
      const total = ((await s.get<number>(`count:${metric}`)) ?? 0) + Math.max(0, Math.floor(o.add?.[metric] || 0))
      await s.put(`count:${metric}`, total)
      totals[metric] = total
      const allowance = o.allowances?.[metric]
      if (!allowance) continue
      for (const p of o.percents ?? []) {
        const id = `${metric}:${p}`
        if (alerted.includes(id) || total < (allowance * p) / 100) continue
        alerted.push(id)
        await s.put("alerted", alerted)
        await usageAlert(this.env, { day: o.day, metric, percent: p, count: total, misses, allowance })
      }
    }
    if (!(await s.get("expire_at"))) { await s.put("expire_at", Date.now() + 3 * 86400_000); await this.arm() }
    return { totals, stopTotals, misses, alerted }
  }

  /** Drops entries whose expiry and tombstone time have passed (access tokens accumulate, one per refresh). */
  private async prune(now: number) {
    const rows = await this.state.storage.list<Entry>({ prefix: "kv:token:" })
    const old = [...rows].filter(([, e]) => e.exp && e.exp + TOMBSTONE_MS <= now).map(([k]) => k)
    // Durable Object storage deletes at most 128 keys per call.
    for (let i = 0; i < old.length; i += 128) await this.state.storage.delete(old.slice(i, i + 128))
  }

  private async keepUntil(t: number) {
    const cur = (await this.state.storage.get<number>("expire_at")) ?? 0
    if (t > cur) await this.state.storage.put("expire_at", t)
    await this.arm()
  }

  /** Arms the single alarm for the earliest due time (a pending release, or the object's end). */
  private async arm() {
    const rel = await this.state.storage.get<{ at: number }>("release")
    const end = await this.state.storage.get<number>("expire_at")
    const times = [rel?.at, end].filter((x): x is number => typeof x === "number")
    if (times.length) await this.state.storage.setAlarm(Math.min(...times))
  }

  async alarm() {
    const now = Date.now()
    const rel = await this.state.storage.get<{ userId: string; attempts: number; at: number }>("release")
    if (rel && rel.at <= now) {
      const outcome = this.env ? await releaseOutcome(this.env, rel.userId) : "failed"
      // Released, or Core has no such connection (404): done. Otherwise retried, at most RELEASE_ATTEMPTS times.
      if (outcome !== "failed" || rel.attempts + 1 >= RELEASE_ATTEMPTS) await this.state.storage.delete("release")
      else await this.state.storage.put("release", { ...rel, attempts: rel.attempts + 1, at: now + RELEASE_RETRY_MS })
    }
    const end = await this.state.storage.get<number>("expire_at")
    // Past its end, or an object from before due times were stored: removed.
    if ((!end || end <= now) && !(await this.state.storage.get("release"))) { await this.state.storage.deleteAll(); return }
    await this.arm()
  }
}

const stub = (ns: DurableObjectNamespace, s: string) => ns.get(ns.idFromName(`authz:${s}`))

/** True when this request is the first to claim authorization state `s`. */
export async function claimAuthorization(ns: DurableObjectNamespace, s: string) {
  const r = await stub(ns, s).fetch("https://claim/")
  return r.status === 200
}
export async function releaseAuthorization(ns: DurableObjectNamespace, s: string) {
  await stub(ns, s).fetch("https://claim/", { method: "DELETE" })
}
/** Records the outcome of the claimed authorization (an opaque, sealed string). */
export async function recordOutcome(ns: DurableObjectNamespace, s: string, sealed: string) {
  const r = await stub(ns, s).fetch("https://claim/outcome", { method: "PUT", body: sealed })
  return r.ok
}
/** Marks the authorization's code as exchanged (token endpoint). */
export async function markExchanged(ns: DurableObjectNamespace, s: string) {
  await stub(ns, s).fetch("https://claim/exchanged", { method: "PUT" })
}
/** Whether `s` is claimed, the outcome recorded for it so far (null while the first submit is still running), and
 * whether its code was exchanged. */
export async function readOutcome(ns: DurableObjectNamespace, s: string): Promise<{ claimed: boolean; outcome: string | null; exchanged: boolean } | null> {
  const r = await stub(ns, s).fetch("https://claim/outcome").catch(() => null)
  if (!r || !r.ok) return null
  const j: any = await r.json().catch(() => null)
  return j && typeof j.claimed === "boolean" ? { claimed: j.claimed, outcome: typeof j.outcome === "string" ? j.outcome : null, exchanged: j.exchanged === true } : null
}

/** One operation on connection `owner`'s strongly consistent grant/token copy (consistent-kv.ts). */
export async function grantStore(ns: DurableObjectNamespace, owner: string, op: Record<string, unknown>): Promise<any> {
  const r = await ns.get(ns.idFromName(`kv:${owner}`)).fetch("https://claim/kv", { method: "POST", body: JSON.stringify(op) })
  if (!r.ok) throw new Error(`grant store ${r.status}`)
  return r.json()
}

/** The registry of connections with grants from before signed user ids (rebuilt when older than `maxAgeMs`). */
export async function legacyRegistry(ns: DurableObjectNamespace, maxAgeMs: number): Promise<{ ids: string[]; built_at: number }> {
  const r = await ns.get(ns.idFromName("legacy-grants")).fetch(`https://claim/legacy?max_age_ms=${Math.floor(maxAgeMs)}`)
  if (!r.ok) throw new Error(`legacy registry ${r.status}`)
  return r.json()
}
/** Adds to today's usage counter. */
export async function addUsage(ns: DurableObjectNamespace, o: { add: Record<Metric, number>; stop?: Record<Metric, number>; misses: number; allowances: Record<Metric, number>; percents: number[]; day: string }) {
  const r = await ns.get(ns.idFromName(`usage:${o.day}`)).fetch("https://claim/usage", { method: "POST", body: JSON.stringify(o) })
  return r.ok ? r.json() : null
}
