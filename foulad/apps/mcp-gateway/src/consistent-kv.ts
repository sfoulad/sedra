import { grantStore } from "./claim"
import { GRANT_KEY, TOKEN_KEY, TOKEN_LIST_PREFIX } from "./token-format"
import { countDo, countKvRead, countKvWrite } from "./monitor"
import { RotationConflict, auditRefresh } from "./refresh-rotation"

/**
 * Workers KV with strongly consistent OAuth grants and tokens. Workers KV caches a read in each location for at least
 * 60 s, and a read just after a write can bring back the old value and keep it. For the OAuth library's grant and
 * token records that meant a refresh right after the code exchange could see the pre-exchange grant ("Invalid
 * refresh token"), and a revoked token or grant could still be accepted for up to a minute.
 *
 * This wrapper gives the library the same KV interface, with every `grant:<connection>:<grant>` and
 * `token:<connection>:<grant>:<id>` record also kept in one Durable Object per connection (kv:<connection>), written
 * before KV and read first. A record that object does not know (written before this existed) is read from KV. A
 * deleted record stays deleted there (tombstone). Listing a grant's tokens adds the object's records to KV's list.
 * Every other key (clients, the gateway's own records) goes to KV unchanged. If the object cannot be reached, the
 * read fails (never a possibly stale KV copy of a grant or token).
 */
/** The connection a record belongs to; only exact grant/token record shapes (token-format.ts) go to its object. */
const ownerOf = (key: string) => GRANT_KEY.exec(key)?.[1] ?? TOKEN_KEY.exec(key)?.[1] ?? null
const TOKEN_PREFIX = TOKEN_LIST_PREFIX

function expiryOf(o: any): number | null {
  if (o?.expiration) return Number(o.expiration) * 1000
  if (o?.expirationTtl) return Date.now() + Number(o.expirationTtl) * 1000
  return null
}
function decode(value: string, o: any) {
  const type = typeof o === "string" ? o : o?.type ?? "text"
  if (type === "json") return JSON.parse(value)
  if (type === "text") return value
  if (type === "arrayBuffer") return new TextEncoder().encode(value).buffer
  throw new Error(`consistent-kv: unsupported read type ${type}`)
}

export function consistentKv(kv: KVNamespace, nsRaw: DurableObjectNamespace): KVNamespace {
  // Every call to a connection's object is counted toward the daily usage alerts (monitor.ts).
  const ns = { idFromName: (n: string) => nsRaw.idFromName(n), get: (id: any) => { countDo(1, true); return nsRaw.get(id) } } as unknown as DurableObjectNamespace
  const wrapped = {
    async get(key: string, o?: any) {
      const owner = ownerOf(key)
      if (!owner) { countKvRead(); return kv.get(key, o) } // anonymous-reachable keys: alerts only
      const r = await grantStore(ns, owner, { op: "get", key })
      if (r.state === "live") return decode(r.value, o)
      if (r.state === "gone") return null
      countKvRead(1, true)
      return kv.get(key, o)
    },
    async put(key: string, value: any, o?: any) {
      const owner = ownerOf(key)
      if (owner) {
        // The object compares and sets (claim.ts): a refused write never reaches Workers KV.
        const r = await grantStore(ns, owner, { op: "put", key, value: String(value), exp: expiryOf(o) })
        if (r?.conflict) {
          auditRefresh("mcp_refresh_conflict", { connection: owner.split(".")[0], reason: String(r.conflict) })
          throw new RotationConflict(String(r.conflict), owner.split(".")[0])
        }
      }
      countKvWrite(1, !!owner) // anonymous writes (/register, authorization state) never feed the hard stop
      return kv.put(key, value, o)
    },
    async delete(key: string) {
      const owner = ownerOf(key)
      if (owner) await grantStore(ns, owner, { op: "delete", key })
      countKvWrite(1, !!owner) // deletes have the same free allowance (1,000 a day)
      return kv.delete(key)
    },
    async list(o?: any) {
      const res: any = await kv.list(o)
      const m = TOKEN_PREFIX.exec(o?.prefix ?? "")
      if (!m || o?.cursor) return res
      const { live, gone } = await grantStore(ns, m[1], { op: "keys", prefix: o.prefix })
      const names = new Set<string>(res.keys.map((k: any) => k.name).filter((n: string) => !gone.includes(n)))
      for (const n of live) names.add(n)
      return { ...res, keys: [...names].sort().map((name) => ({ name })) }
    },
  }
  return new Proxy(kv, { get: (t: any, p) => (p in wrapped ? (wrapped as any)[p] : typeof t[p] === "function" ? t[p].bind(t) : t[p]) }) as KVNamespace
}

const wrappedEnvs = new WeakMap<object, any>()
/** The env with OAUTH_KV wrapped (one wrapper per env object). */
export function withConsistentKv<E extends { OAUTH_KV: KVNamespace; AUTHZ_CLAIM: DurableObjectNamespace }>(env: E): E {
  let w = wrappedEnvs.get(env)
  if (!w) { w = { ...env, OAUTH_KV: consistentKv(env.OAUTH_KV, env.AUTHZ_CLAIM) }; wrappedEnvs.set(env, w) }
  return w
}
