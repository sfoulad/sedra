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
import { CONNECTION_ID, connectionOf } from "./token-format"
import { usageAlert, type Metric } from "./monitor"
import type { Env } from "./index"

/** A deleted grant or token stays deleted here at least this long (and until its own expiry). */
const TOMBSTONE_MS = 10 * 60_000
/** Without an expiry, an entry is kept for the refresh token lifetime (30 days) plus a day. */
const DEFAULT_ENTRY_MS = 31 * 86400_000
const RELEASE_RETRY_MS = 10 * 60_000
const RELEASE_ATTEMPTS = 3

type Entry = { v?: string; exp?: number | null; gone?: number }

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
  private async kv(op: { op: "get" | "put" | "delete" | "keys"; key?: string; value?: string; exp?: number | null; prefix?: string }) {
    const s = this.state.storage, now = Date.now()
    if (op.op === "keys") {
      const rows = await s.list<Entry>({ prefix: `kv:${op.prefix ?? ""}` })
      const live: string[] = [], gone: string[] = []
      for (const [k, e] of rows) (e.v !== undefined && !(e.exp && e.exp <= now) ? live : gone).push(k.slice(3))
      return { live, gone }
    }
    const key = String(op.key)
    const e = await s.get<Entry>(`kv:${key}`)
    if (op.op === "get") {
      if (!e) return { state: "unknown" }
      if (e.v !== undefined && !(e.exp && e.exp <= now)) return { state: "live", value: e.v }
      return { state: "gone" }
    }
    if (op.op === "put") {
      const exp = op.exp ?? null
      await s.put(`kv:${key}`, { v: String(op.value), exp } satisfies Entry)
      await this.keepUntil((exp ?? now + DEFAULT_ENTRY_MS) + TOMBSTONE_MS)
      if (key.startsWith("token:")) await this.prune(now)
      return { ok: true }
    }
    // delete: a tombstone, kept at least as long as the value could still be served from Workers KV.
    // The library deletes a grant only after finding it (revocation, replayed code, refused refresh), so a delete of a
    // grant this object never saw (issued before it existed) is still a real grant ending: released too. A grant
    // already deleted here is not released twice.
    const wasLive = !(e && e.gone !== undefined) && !(e?.exp && e.exp <= now && e.v !== undefined)
    const until = Math.max(now + TOMBSTONE_MS, e?.exp ?? 0)
    await s.put(`kv:${key}`, { gone: until, exp: until } satisfies Entry)
    await this.keepUntil(until + TOMBSTONE_MS)
    if (wasLive && key.startsWith("grant:") && CONNECTION_ID.test(connectionOf(key.split(":")[1]))) {
      await s.put("release", { userId: connectionOf(key.split(":")[1]), attempts: 0, at: now })
      await this.arm()
    }
    return { ok: true }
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
