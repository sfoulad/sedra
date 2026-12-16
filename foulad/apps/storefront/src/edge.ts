/**
 * Edge layer for Store API calls (AR-03 phase A, AR-12, AR-13).
 *
 * - Public, non-personalised reads (tenant, site, categories, product lists and product by handle, delivery options,
 *   address/host resolution) are cached per Cloudflare data centre with the Workers Cache API, behind a small
 *   isolate-local copy. Short fresh TTLs, a short stale-while-revalidate window, and a longer stale-if-error window.
 * - Everything else (carts, customers, orders, auth, previews, any call carrying a customer token, any non-GET)
 *   bypasses the cache entirely and is never served stale.
 * - Every Core call is timed; the timings feed `Server-Timing` and one structured log line per request (colo and
 *   country included, so Gulf latency can be read from Workers Observability). The request itself is made by the
 *   storefront's `send` in medusa.ts; this layer only adds caching and the stale fallback on top.
 *
 * HTML is NOT cached here (phase B needs owner approval).
 */

export type CacheStatus = "hit" | "miss" | "stale" | "stale-if-error" | "bypass"
export type CallTiming = { name: string; ms: number; cache: CacheStatus; status: number }

/** How long a public read may be served stale when Core is failing (owner rule: one hour at most). */
export const STALE_IF_ERROR_S = 60 * 60
/**
 * Site resolution (address or host to business) is served stale for 15 minutes at most: during an outage a removed
 * domain or a suspended business must not keep being served for hours.
 */
export const RESOLVE_STALE_IF_ERROR_S = 15 * 60

/**
 * staleIfError: seconds a copy may be served when Core fails, capped at STALE_IF_ERROR_S; 0 means never. The tenant
 * carries the checkout and sign-in policy and the sandbox flags, so it is never served on error.
 */
type Rule = { name: string; test: RegExp; fresh: number; swr: number; staleIfError?: number }
/** The only Store API reads that may be cached at the edge (seconds). Anything not listed is never cached. */
export const EDGE_RULES: Rule[] = [
  { name: "tenant", test: /^\/store\/sedra\/tenant$/, fresh: 60, swr: 60, staleIfError: 0 },
  // The site carries the campaign overlay (D5): at most 60 s old, never revalidated in the background or served stale
  // on error, so a cancelled or ended campaign disappears within about a minute.
  { name: "site", test: /^\/store\/sedra\/site$/, fresh: 60, swr: 0, staleIfError: 0 },
  { name: "categories", test: /^\/store\/sedra\/categories$/, fresh: 120, swr: 120 },
  { name: "products", test: /^\/store\/products$/, fresh: 30, swr: 30 },
  { name: "delivery", test: /^\/store\/sedra\/delivery-options$/, fresh: 60, swr: 60 },
  // The verified badge (SFX-21): at most 60 s old, never revalidated in the background or served stale on error, so a
  // badge Core withdraws disappears within a minute and an outage never shows one. Core's no-store still wins.
  { name: "verification", test: /^\/store\/sedra\/verification$/, fresh: 60, swr: 0, staleIfError: 0 },
  { name: "resolve", test: /^\/sedra\/sites\/resolve$/, fresh: 60, swr: 60, staleIfError: RESOLVE_STALE_IF_ERROR_S },
]

/** Query parameters that make a read personal or unpublished: such reads are never cached. */
const PRIVATE_PARAMS = ["preview", "campaign_preview", "cart_id", "customer_id", "token", "qa"]

/** A short name for a Core call, used in Server-Timing and logs (never the full path or query). */
export function callName(path: string): string {
  const p = path.split("?")[0]
  // The live availability read (never cached) is reported apart from the cacheable catalog read.
  if (p === "/store/products" && path.includes("inventory_quantity")) return "stock"
  const rule = EDGE_RULES.find((r) => r.test.test(p))
  if (rule) return rule.name
  if (p.startsWith("/store/carts")) return "cart"
  if (p.startsWith("/store/sedra/payment-providers")) return "payments"
  if (p.startsWith("/store/orders") || p.startsWith("/store/sedra/orders")) return "orders"
  if (p.startsWith("/sedra/customer") || p.startsWith("/store/customers") || p.startsWith("/auth/")) return "customer"
  if (p.startsWith("/store/shipping-options")) return "shipping"
  if (p.startsWith("/store/payment-collections")) return "payment"
  return "core"
}

/** The edge rule for a read, or null when it must not be cached. */
export function edgeRule(method: string, pathWithQuery: string, hasAuth: boolean): Rule | null {
  if (method !== "GET" || hasAuth) return null
  const [p, q = ""] = pathWithQuery.split("?")
  const params = new URLSearchParams(q)
  if (PRIVATE_PARAMS.some((k) => params.has(k))) return null
  return EDGE_RULES.find((r) => r.test.test(p)) ?? null
}

export type KeyParts = {
  /** Store API base URL (environment). */
  api: string
  /** Path and query of the read. */
  path: string
  /** Publishable key: selects the business and its sales channel. */
  pk: string
  /** Host and base path the shopper is on (tenant scope on shared origins). */
  host: string
  base: string
  /** Locale and currency the request asked for (query or cookie), "default" otherwise. */
  locale: string
  currency: string
}

/** Canonical cache identity: every input that could change the response. Query parameters are sorted by name. */
export function canonicalKey(k: KeyParts): string {
  const [p, q = ""] = k.path.split("?")
  const params = [...new URLSearchParams(q)]
  // Stable sort by name only: repeated parameters (id[]) keep their order.
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return JSON.stringify(["sf-edge-v1", k.api.replace(/\/$/, ""), p, params, k.pk, k.host.toLowerCase(), k.base, k.locale, k.currency])
}

async function sha256Hex(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** Cache API key: a URL on the shopper's own host (so it stays inside the zone), named by the key's hash. */
export async function cacheKeyUrl(k: KeyParts) {
  return `https://${k.host.toLowerCase()}/__sedra-edge/v1/${await sha256Hex(canonicalKey(k))}`
}

/**
 * A site answer is stored only for a published website (or no website at all): a preview, an unpublished (offline) state or
 * anything else the answer does not call "published" always reads live. Other reads are stored as Core allows.
 */
export function storableBody(rule: string, body: string): boolean {
  if (rule !== "site") return true
  try {
    const site = JSON.parse(body)?.site
    return !site || (site.mode === "published" && !site.published_state)
  } catch {
    return false
  }
}

export type StorePolicy = { fresh: number; shared: boolean } | null

function directives(v: string) {
  const cc = v.toLowerCase()
  const has = (d: string) => new RegExp(`(^|[\\s,])${d}($|[\\s,=])`).test(cc)
  const num = (d: string) => { const m = new RegExp(`(?:^|[\\s,])${d}=(\\d+)`).exec(cc); return m ? Number(m[1]) : null }
  return { has, num }
}

/**
 * How Core's response may be stored. Core's own words win:
 * - `Sedra-Edge-Cache-Control` (a targeted field, RFC 9213 style, addressed to this storefront edge whose keys carry
 *   the publishable key) takes precedence when present;
 * - otherwise `Cache-Control`: `no-store` / `no-cache` / `max-age=0` mean never store; `private` means the isolate copy
 *   only (what the storefront already did before), never the shared Cache API;
 * - a `max-age` / `s-maxage` shortens our TTL, it never lengthens it.
 * Set-Cookie or any status other than 200: never stored.
 */
/**
 * Vary fields a stored copy may carry. The key already holds the publishable key. `Origin` is what Core's CORS layer
 * adds to every /store response; the Worker never sends an Origin header to Core, so every copy answers the same
 * (Origin-less) request. `Accept-Encoding` is added by Core's compression layer to every body large enough to compress
 * (the tenant, site, categories, product lists, delivery options); the Worker's fetch decodes the body, so the stored text
 * is the same whatever was negotiated. Before this was allowed none of those reads was ever stored (D14: every call was a
 * miss). Anything else (or `*`) means the answer depends on a request field the key does not hold.
 */
const VARY_OK = new Set(["x-publishable-api-key", "origin", "accept-encoding"])
export function varyAllowed(vary: string | null) {
  if (!vary) return true
  return vary.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).every((x) => VARY_OK.has(x))
}

/** Pages whose responses depend on the shopper (cart, checkout, account, orders): read live, never timed publicly. */
export function isPrivatePage(path: string) {
  return /^\/(cart|checkout|account|order|orders)(\/|$)/.test(path)
}

export function storePolicy(status: number, headers: Headers, ruleFresh: number): StorePolicy {
  if (status !== 200 || headers.has("set-cookie")) return null
  if (!varyAllowed(headers.get("vary"))) return null
  const targeted = headers.get("sedra-edge-cache-control")
  const cc = targeted ?? headers.get("cache-control")
  if (!cc) return { fresh: ruleFresh, shared: true }
  const d = directives(cc)
  if (d.has("no-store") || d.has("no-cache")) return null
  const age = (targeted ? null : d.num("s-maxage")) ?? d.num("max-age")
  if (age === 0) return null
  const fresh = age ? Math.min(age, ruleFresh) : ruleFresh
  return { fresh, shared: !d.has("private") }
}

/** Per-request observability: Core call timings, cache results, Server-Timing and the log line. */
export class Obs {
  readonly t0 = Date.now()
  calls: CallTiming[] = []
  base = ""
  constructor(private ctx?: { waitUntil?: (p: Promise<unknown>) => void }) {}
  waitUntil(p: Promise<unknown>) {
    if (this.ctx?.waitUntil) this.ctx.waitUntil(p)
    else p.catch(() => undefined)
  }
  get canDefer() {
    return !!this.ctx?.waitUntil
  }
  record(t: CallTiming) {
    this.calls.push(t)
  }
  serverTiming(totalMs: number) {
    const parts = this.calls.map((c) => `core-${c.name};dur=${c.ms};desc="${c.cache}"`)
    const coreMs = this.calls.length ? Math.max(...this.calls.map((c) => c.ms)) : 0
    const any = (...s: CacheStatus[]) => this.calls.some((c) => s.includes(c.cache))
    const cache = any("miss") ? "miss" : any("stale", "stale-if-error") ? "stale" : any("hit") ? "hit" : "none"
    parts.push(`cache;desc="${cache}"`, `core;dur=${coreMs}`, `total;dur=${totalMs}`)
    return parts.join(", ")
  }
  /**
   * Finishes the request: writes one JSON log line (no query strings, cookies or tokens) and, only when `timing` is
   * true (a debug request carrying the token, never a cart, checkout, account or order page), adds Server-Timing.
   */
  finish(req: Request, res: Response, route: string, timing = false) {
    const ms = Date.now() - this.t0
    let out = res
    if (timing) {
      try {
        out = new Response(res.body, res)
        out.headers.set("server-timing", this.serverTiming(ms))
      } catch {}
    }
    const cf = (req as any).cf ?? {}
    const count = (s: CacheStatus) => this.calls.filter((c) => c.cache === s).length
    console.log(JSON.stringify({
      msg: "storefront.request",
      method: req.method,
      host: new URL(req.url).hostname,
      base: this.base || undefined,
      route,
      status: res.status,
      ms,
      colo: cf.colo ?? null,
      country: cf.country ?? null,
      core_calls: this.calls.length,
      core_ms: this.calls.reduce((s, c) => s + c.ms, 0),
      cache_hit: count("hit"),
      cache_miss: count("miss"),
      cache_stale: count("stale") + count("stale-if-error"),
      calls: this.calls.map((c) => ({ n: c.name, ms: c.ms, cache: c.cache, s: c.status })),
    }))
    return out
  }
}

/** Route shape for logs: the first segment, then placeholders (no handles, ids or queries). */
export function routeOf(pathname: string) {
  const segs = pathname.split("/").filter(Boolean)
  if (!segs.length) return "/"
  return "/" + [segs[0], ...segs.slice(1).map(() => ":p")].join("/")
}

export type CoreResult = { status: number; ok: boolean; json: any; cache: CacheStatus }

type Entry = { storedAt: number; fresh: number; swr: number; body: string }
const l1 = new Map<string, Entry>()
const L1_MAX = 500
const refreshing = new Set<string>()

/** Exposed for tests. */
export function resetEdgeState() {
  l1.clear()
  refreshing.clear()
}

function edgeCache(enabled: boolean): Cache | null {
  if (!enabled) return null
  try {
    return (globalThis as any).caches?.default ?? null
  } catch {
    return null
  }
}

const parse = (body: string) => {
  try {
    return JSON.parse(body)
  } catch {
    return {}
  }
}

export type CoreRequest = {
  url: string
  path: string
  init: RequestInit
  /** The storefront's fetch (throws on network failure). */
  send: (url: string, init: RequestInit) => Promise<Response>
  method: string
  hasAuth: boolean
  key: Omit<KeyParts, "path" | "api"> & { api: string }
  obs?: Obs
  /** false: skip the Cache API (kill switch EDGE_CACHE=0); the isolate copy still applies. */
  edge: boolean
}

/**
 * Performs one Core call. Public reads go through the edge cache with stale-while-revalidate and
 * stale-if-error; everything else is an uncached call. A timeout or network failure (thrown by `send`) is
 * rethrown unless a public read has a stale copy to fall back to.
 */
export async function coreCall(r: CoreRequest): Promise<CoreResult> {
  const name = callName(r.path)
  const t = Date.now()
  const rule = edgeRule(r.method, r.path, r.hasAuth)
  const done = (res: CoreResult) => {
    r.obs?.record({ name, ms: Date.now() - t, cache: res.cache, status: res.status })
    return res
  }
  if (!rule) {
    try {
      const res = await r.send(r.url, r.init)
      const json = await res.json().catch(() => ({}))
      return done({ status: res.status, ok: res.ok, json, cache: "bypass" })
    } catch (e) {
      r.obs?.record({ name, ms: Date.now() - t, cache: "bypass", status: 503 })
      throw e
    }
  }

  const parts: KeyParts = { ...r.key, path: r.path }
  const canon = canonicalKey(parts)
  const now = Date.now()
  const cache = edgeCache(r.edge)
  const keyUrl = cache ? await cacheKeyUrl(parts) : ""

  let entry: Entry | null = l1.get(canon) ?? null
  const sie = Math.min(rule.staleIfError ?? STALE_IF_ERROR_S, STALE_IF_ERROR_S)
  const tooOld = (e: Entry) => now - e.storedAt > (e.fresh + e.swr + sie) * 1000
  if (entry && tooOld(entry)) entry = null
  if (entry && now - entry.storedAt < entry.fresh * 1000) return done({ status: 200, ok: true, json: parse(entry.body), cache: "hit" })
  if (cache) {
    try {
      const m = await cache.match(keyUrl)
      if (m) {
        const e: Entry = { storedAt: Number(m.headers.get("x-sedra-stored-at")), fresh: Number(m.headers.get("x-sedra-fresh")), swr: Number(m.headers.get("x-sedra-swr")), body: await m.text() }
        if (!tooOld(e) && (!entry || e.storedAt > entry.storedAt)) entry = e
      }
    } catch {}
  }
  if (entry && now - entry.storedAt < entry.fresh * 1000) {
    remember(canon, entry)
    return done({ status: 200, ok: true, json: parse(entry.body), cache: "hit" })
  }

  const fetchAndStore = async (): Promise<{ status: number; ok: boolean; body: string; stored: boolean }> => {
    const res = await r.send(r.url, r.init)
    const body = await res.text()
    if (res.status >= 400 && res.status < 500) {
      // Gone or no longer allowed (a removed product, a suspended business): drop the stored copy so it is never
      // served again, by stale-while-revalidate or stale-if-error.
      l1.delete(canon)
      if (cache) r.obs?.waitUntil(cache.delete(keyUrl).catch(() => false))
    }
    let stored = false
    const policy = storePolicy(res.status, res.headers, rule.fresh)
    if (policy && storableBody(rule.name, body)) {
      const fresh = policy.fresh
      const e: Entry = { storedAt: Date.now(), fresh, swr: rule.swr, body }
      remember(canon, e)
      stored = true
      if (cache && policy.shared) {
        const put = cache.put(keyUrl, new Response(body, {
          headers: {
            "content-type": "application/json",
            "cache-control": `public, max-age=${fresh + rule.swr + sie}`,
            "x-sedra-stored-at": String(e.storedAt), "x-sedra-fresh": String(fresh), "x-sedra-swr": String(rule.swr),
          },
        })).catch(() => undefined)
        r.obs?.waitUntil(put)
      }
    }
    return { status: res.status, ok: res.ok, body, stored }
  }

  // Stale but within the revalidation window: answer now, refresh in the background.
  if (entry && now - entry.storedAt < (entry.fresh + entry.swr) * 1000 && r.obs?.canDefer) {
    if (!refreshing.has(canon)) {
      refreshing.add(canon)
      r.obs.waitUntil(fetchAndStore().catch(() => undefined).finally(() => refreshing.delete(canon)))
    }
    return done({ status: 200, ok: true, json: parse(entry.body), cache: "stale" })
  }

  try {
    const res = await fetchAndStore()
    if (res.status >= 500 && entry && sie > 0) return done({ status: 200, ok: true, json: parse(entry.body), cache: "stale-if-error" })
    return done({ status: res.status, ok: res.ok, json: parse(res.body), cache: "miss" })
  } catch (e) {
    if (entry && sie > 0) return done({ status: 200, ok: true, json: parse(entry.body), cache: "stale-if-error" })
    r.obs?.record({ name, ms: Date.now() - t, cache: "miss", status: 503 })
    throw e
  }
}

function remember(canon: string, e: Entry) {
  if (l1.size >= L1_MAX) l1.clear()
  l1.set(canon, e)
}
