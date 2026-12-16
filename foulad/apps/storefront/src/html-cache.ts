/**
 * Anonymous HTML cache (AR-03 phase B). Development only: off unless HTML_CACHE=1, and reviewed before production.
 *
 * A page is cached only when ALL of these hold:
 * - the request is a GET for an allow-listed public page (home, product list, product, website page, search form),
 *   with only that page's allow-listed query parameters, each at most once;
 * - the request carries no Authorization header and no cookie other than a valid `fos_lang` and Cloudflare's own
 *   bot cookies (so no session, customer, cart, preview, recent-search or order cookie);
 * - Core gave the business a `cache_version` (see the backend's storefront-cache-version.ts);
 * - the rendered response is a 200 text/html without Set-Cookie.
 * Account, cart, checkout, order, sign-in, language switch, search results (`q`), previews and every other route are
 * never cached, because they are not on the allow-list.
 *
 * Publication gate (owner decision 2026-12-16: no stored copy of an unpublished, suspended or locked site, ever): every
 * cacheable request, hit or miss, first makes ONE live read of Core's GET /store/sedra/storefront-state (never cached, never
 * stale, see Store.gate), before any stored page is looked at. Nothing is served from or written to the cache unless that
 * read says the website is live and the business may transact:
 * - unreadable (Core down, timeout, 403 for a suspended business, 429, an old Core without the route, a malformed answer):
 *   FAIL CLOSED, the store-offline 503 (deps.failClosed), no stored copy;
 * - `unpublished`: all reads of this request are live and the page is the store-offline 503; a render that does not end in
 *   that 503 is replaced by it, so the site read's own failure cannot turn it into a 200;
 * - `never_published`, or a commercial lock (`can_transact: false`): rendered as without the cache (the lock does not take
 *   the site offline, it blocks checkout), but never served from or stored in the cache;
 * - no `cache_version` (stamp failed): not cached, rendered as without the cache.
 * The gate's own `cache_version` (stamp + website URL + publication + commercial state, all read live) is part of the key, so
 * any change of publication, lock, catalog, price or stock gives a new key at once (bounded by Core's 10 s stamp memo for
 * catalog, price and stock; publication and lock are not memoised). It also keys the Store API reads of the render.
 *
 * Key: scheme + host + port + base path (/<address>) + path + the exact query string + locale + currency + build
 * (deploy version id) + the gate's cache_version (which includes the public website URL) + publishable key. Canonical and
 * hreflang links are built from the request origin (or the website URL) and the raw path and query, so every input
 * they use is in the key. Nothing is shared across businesses, domains, addresses, schemes, ports or deploys.
 *
 * Stale-if-error (owner decision 2026-11-30): a stored page may replace a 5xx for at most one hour after its
 * revalidation window, and only when ALL of these hold (otherwise the shopper gets the error page):
 * - the publication gate above passed on this very request (so never for an unpublished, suspended or locked site, and not
 *   while Core cannot be read), and the failing response is not the store-offline 503 (`c.get("storeOffline")`, set by
 *   whoever renders it: that 503 is never replaced by a stored page);
 * - the request is eligible (`staleIfErrorRequest`: GET, no cookie at all except Cloudflare's bot cookies, no
 *   Authorization, not a cart, checkout, payment, account, customer or order path);
 * - the page was stored with the stale-if-error mark, which it gets only when every Core read made to render it is itself
 *   allowed to be served stale on error (the edge rules' own `staleIfError`, see `staleEligibleCall`). The tenant, site
 *   and verification reads are never served stale on error, so a page that read any of them is stored without the
 *   mark; likewise a page that read products, delivery options, stock, carts or customers. Today this leaves almost no
 *   page eligible: an open owner decision (see docs/storefront.md);
 * - the rendered response had no Set-Cookie and no `private` / `no-store` of its own (such pages are never stored).
 * A page rendered while any Core read was itself a stale-if-error answer is never stored, so staleness cannot chain.
 * A page rendered with a live stock read (product lists, product pages) is never stored: availability is never stale.
 */
import type { MiddlewareHandler } from "hono"
import { Obs, STALE_IF_ERROR_S, staleEligibleCall, staleIfErrorRequest } from "./edge"
import type { Env, KeyHints } from "./medusa"

/**
 * Seconds a page is fresh. No stale-while-revalidate for HTML. Publication, lock, catalog, price and stock changes are
 * not bounded by this: they change the key (the gate is read live on every request), within Core's 10 s stamp memo. What
 * the freshness window bounds is what the key does not cover: the campaign overlay and the verification badge (each read at
 * most 60 s old, keyed by the same version), delivery options and reserved stock.
 */
export const HTML_FRESH_S = 30
export const HTML_SWR_S = 0
/** Seconds after the revalidation window a page may still replace a 5xx (eligible pages only; never above one hour). */
export const HTML_STALE_IF_ERROR_S = STALE_IF_ERROR_S
/** Renderer version used when no deploy version id is bound (local and tests). Bump when HTML changes shape. */
export const RENDERER_VERSION = "html-1"
const MAX_BYTES = 2_000_000

/** Allow-listed public pages and the query parameters each may carry. */
const PAGES: Array<[RegExp, string[]]> = [
  [/^\/$/, ["lang"]],
  [/^\/products$/, ["lang", "category", "sort"]],
  [/^\/products\/[^/]+$/, ["lang", "variant"]],
  [/^\/pages\/[^/]+$/, ["lang"]],
  [/^\/search$/, ["lang"]],
]
/** Accepted values: anything else bypasses the cache (no unbounded key space from arbitrary values). */
const VALUES: Record<string, (v: string) => boolean> = {
  lang: (v) => v === "en" || v === "ar",
  sort: (v) => v === "newest" || v === "price_low" || v === "price_high",
  category: (v) => /^pcat_[0-9A-Za-z]{1,64}$/.test(v),
  variant: (v) => /^variant_[0-9A-Za-z_]{1,64}$/.test(v),
}
/** Cookies that do not make a page personal. Anything else (any fos_*, sedra_* or unknown cookie) bypasses. */
const NEUTRAL_COOKIES = /^(__cf_bm|cf_clearance|_cfuvid)$/
const LOCALES = new Set(["en", "ar"])

/**
 * `query` is the query string as received, which must already be in canonical form (pages render it into canonical
 * links, so the key and the page always agree).
 */
export type Verdict = { cacheable: true; query: string } | { cacheable: false; reason: string }

/** Whether a request may be answered from (and stored in) the HTML cache. `path` is the path inside the store. */
export function classifyRequest(method: string, path: string, search: string, cookieHeader: string | null, authorization: string | null): Verdict {
  if (method !== "GET") return { cacheable: false, reason: "method" }
  if (authorization) return { cacheable: false, reason: "authorization" }
  const page = PAGES.find(([re]) => re.test(path))
  if (!page) return { cacheable: false, reason: "route" }
  for (const part of (cookieHeader ?? "").split(";")) {
    const i = part.indexOf("=")
    const name = (i < 0 ? part : part.slice(0, i)).trim()
    if (!name || NEUTRAL_COOKIES.test(name)) continue
    if (name === "fos_lang" && LOCALES.has(part.slice(i + 1).trim())) continue
    return { cacheable: false, reason: "cookie" }
  }
  const params = [...new URLSearchParams(search)]
  const seen = new Set<string>()
  for (const [k, v] of params) {
    if (!page[1].includes(k)) return { cacheable: false, reason: "query" }
    if (seen.has(k)) return { cacheable: false, reason: "query" }
    if (!VALUES[k]?.(v)) return { cacheable: false, reason: "query" }
    seen.add(k)
  }
  // Only the canonical form is cached: parameters sorted by name, encoded the standard way, no stray "&", "=" or
  // percent-encoded names. Any other spelling of the same page is served uncached, so it cannot create extra keys.
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const canonical = new URLSearchParams(params).toString()
  if (search.replace(/^\?/, "") !== canonical) return { cacheable: false, reason: "query-form" }
  return { cacheable: true, query: canonical }
}

export type HtmlKeyParts = { scheme: string; host: string; port: string; base: string; path: string; query: string; locale: string; currency: string; build: string; version: string; pk: string }

export function htmlCanonicalKey(k: HtmlKeyParts) {
  return JSON.stringify(["sf-html-v2", k.scheme, k.host.toLowerCase(), k.port, k.base, k.path, k.query, k.locale, k.currency, k.build, k.version, k.pk])
}

export async function htmlKeyUrl(k: HtmlKeyParts) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(htmlCanonicalKey(k)))
  const hex = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("")
  return `https://${k.host.toLowerCase()}/__sedra-html/v1/${hex}`
}

/** Whether a rendered page may be stored. */
export function storableResponse(res: Response) {
  if (res.status !== 200) return false
  if (!(res.headers.get("content-type") ?? "").includes("text/html")) return false
  if (res.headers.has("set-cookie")) return false
  if (((res.headers as any).getSetCookie?.() ?? []).length) return false
  // A page that marks itself private or no-store is personal or must be live: never stored.
  if (/(^|[\s,])(private|no-store)($|[\s,=])/i.test(res.headers.get("cache-control") ?? "")) return false
  const len = Number(res.headers.get("content-length") ?? 0)
  return !(len && len > MAX_BYTES)
}

/** `sie`: whether the page may replace a 5xx during the stale-if-error window. */
export type HtmlEntry = { body: string; storedAt: number; fresh: number; swr: number; sie: boolean }

export function toStored(body: string, storedAt: number, sie = false): Response {
  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=UTF-8",
      // Only for the Cache API's own retention; shoppers never see this header.
      "cache-control": `public, max-age=${HTML_FRESH_S + HTML_SWR_S + (sie ? HTML_STALE_IF_ERROR_S : 0)}`,
      "x-sedra-stored-at": String(storedAt), "x-sedra-fresh": String(HTML_FRESH_S), "x-sedra-swr": String(HTML_SWR_S),
      "x-sedra-sie": sie ? "1" : "0",
    },
  })
}

/** Whether a page rendered with these Core reads may later replace a 5xx: allow-listed public reads only. */
export function staleEligibleRender(obs: Obs | undefined) {
  if (!obs) return false
  return obs.calls.every((c) => staleEligibleCall(c.name) && c.cache !== "stale-if-error")
}

/** Whether a stored page is still inside its stale-if-error window (and was marked for it). */
export function withinStaleIfError(e: HtmlEntry, now: number) {
  return e.sie && now - e.storedAt < (e.fresh + e.swr + HTML_STALE_IF_ERROR_S) * 1000
}

export async function fromStored(res: Response | undefined): Promise<HtmlEntry | null> {
  if (!res) return null
  const storedAt = Number(res.headers.get("x-sedra-stored-at"))
  if (!storedAt) return null
  return { body: await res.text(), storedAt, fresh: Number(res.headers.get("x-sedra-fresh")), swr: Number(res.headers.get("x-sedra-swr")), sie: res.headers.get("x-sedra-sie") === "1" }
}

export function ageState(e: HtmlEntry, now: number): "fresh" | "stale" | "expired" {
  const age = now - e.storedAt
  if (age < e.fresh * 1000) return "fresh"
  if (age < (e.fresh + e.swr) * 1000) return "stale"
  return "expired"
}

/** What shoppers receive for any page, cached or not: no shared cache may store it; the content varies by cookie. */
export const CLIENT_HEADERS = { "cache-control": "private, no-store", vary: "Cookie" }

/** What Core's live storefront-state read must answer; anything else is an unreadable state. */
export type Gate = { state: "live" | "unpublished" | "never_published"; can_transact: boolean; cache_version: string | null }

/** Strict reading of the gate: null (unreadable, fail closed) unless every field is exactly what Core documents. */
export function parseGate(raw: any): Gate | null {
  if (!raw || typeof raw !== "object") return null
  const { state, can_transact, cache_version } = raw
  if (state !== "live" && state !== "unpublished" && state !== "never_published") return null
  if (typeof can_transact !== "boolean") return null
  if (cache_version !== null && (typeof cache_version !== "string" || !cache_version)) return null
  return { state, can_transact, cache_version }
}

type Store = { gate(): Promise<any>; hints?: KeyHints; live?: boolean }
type HtmlCacheDeps = {
  /** The request's Store client (shared with the page). */
  store: (c: any) => Store
  /** Renders the same request again (background refresh). */
  refetch: (req: Request, env: Env, ctx: any) => Response | Promise<Response>
  /** The store-offline 503 (offline.tsx), for a state that cannot be established. Must mark the context `storeOffline`. */
  failClosed: (c: any) => Response | Promise<Response>
}

/** The store-offline 503 is the one response a stored page may never replace (the unpublished-site page is itself a 503). */
export const isStoreOffline = (c: any) => c.get("storeOffline") === true

/**
 * The HTML cache middleware. Order: request rules, then the live publication gate, then (only for a live, transacting
 * site with a version) the stored page or a render that is stored.
 */
export function htmlCache(deps: HtmlCacheDeps): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const env = c.env
    if (env.HTML_CACHE !== "1" || env.EDGE_CACHE === "0") return next()
    const obs = env.OBS
    const url = new URL(c.req.url)
    const verdict = classifyRequest(c.req.method, url.pathname, url.search, c.req.header("cookie") ?? null, c.req.header("authorization") ?? null)
    if (!verdict.cacheable) {
      if (obs) obs.html = { status: "bypass", reason: verdict.reason }
      return next()
    }
    const store = deps.store(c)
    let gate: Gate | null = null
    try { gate = parseGate(await store.gate()) } catch { gate = null }
    if (!gate) {
      if (obs) obs.html = { status: "bypass", reason: "gate-unreadable" }
      return deps.failClosed(c)
    }
    const version = gate.cache_version
    // The Store API reads of this render are keyed by the live version, so a change shows at once in every read.
    const h: KeyHints = { host: url.hostname.toLowerCase(), base: env.BASE_PATH ?? "", locale: "default", currency: "default", ...store.hints, ...(version ? { version } : {}) }
    store.hints = h
    if (gate.state === "unpublished") {
      // Website taken offline: nothing from any cache, and the answer is the store-offline 503 whatever the render does.
      store.live = true
      await next()
      if (!isStoreOffline(c)) c.res = await deps.failClosed(c)
      if (obs) obs.html = { status: "bypass", reason: "unpublished" }
      return
    }
    if (gate.state !== "live" || !gate.can_transact || !version) {
      // Not live, commercially locked, or no version: rendered as without the cache, never read from or written to it.
      if (gate.state !== "live") store.live = true
      if (obs) obs.html = { status: "bypass", reason: gate.state !== "live" ? gate.state : !gate.can_transact ? "commercial-lock" : "no-version" }
      return next()
    }
    const keyUrl = await htmlKeyUrl({ scheme: url.protocol, host: h.host, port: url.port, base: h.base, path: url.pathname, query: verdict.query, locale: h.locale, currency: h.currency, build: env.CF_VERSION_METADATA?.id ?? RENDERER_VERSION, version, pk: env.PUBLISHABLE_KEY })
    let cache: Cache | null = null
    try { cache = (globalThis as any).caches?.default ?? null } catch {}
    if (!cache) {
      if (obs) obs.html = { status: "bypass", reason: "no-cache-api" }
      return next()
    }
    const entry = env.HTML_REVALIDATE ? null : await cache.match(keyUrl).then(fromStored).catch(() => null)
    const state = entry ? ageState(entry, Date.now()) : "expired"
    const serve = (status: "hit" | "stale" | "stale-if-error") => {
      if (obs) obs.html = { status }
      return c.html(entry!.body, 200)
    }
    if (entry && state === "fresh") return serve("hit")
    if (entry && state === "stale" && obs?.canDefer) {
      // Refresh in the background with the same anonymous request; the shopper gets the stored page now.
      const bg = new Obs(c.executionCtx as any)
      obs.waitUntil(Promise.resolve(deps.refetch(new Request(c.req.url, { headers: c.req.raw.headers }), { ...env, OBS: bg, HTML_REVALIDATE: true }, c.executionCtx)).then((r) => r.body?.cancel()).catch(() => undefined))
      return serve("stale")
    }
    await next()
    const res = c.res
    // A page built from a stale-if-error Core answer is not stored (it would outlive the one-hour bound), nor one
    // rendered while a Core read failed (an optional read left out would be kept as if it were the real page).
    const builtFromStale = !!obs?.calls.some((x) => x.cache === "stale-if-error")
    const readStock = !!obs?.calls.some((x) => x.name === "stock")
    const degraded = !!obs?.calls.some((x) => x.status >= 500 || x.status === 429)
    if (storableResponse(res) && !isStoreOffline(c) && !builtFromStale && !degraded && !readStock) {
      const body = await res.clone().text()
      if (obs) obs.html = { status: "miss" }
      const put = cache.put(keyUrl, toStored(body, Date.now(), staleEligibleRender(obs))).catch(() => undefined)
      if (obs) obs.waitUntil(put)
      else await put
    } else if (entry && !isStoreOffline(c) && res.status >= 500 && withinStaleIfError(entry, Date.now()) && staleIfErrorRequest(c.req.method, url.pathname, url.search, c.req.header("cookie") ?? null, c.req.header("authorization") ?? null).ok) {
      // Core failing while rendering a live, published site (the gate passed above): an eligible public page stored within
      // the last hour is better than an error. Never in place of the store-offline 503.
      c.res = undefined as any
      c.res = serve("stale-if-error")
    } else if (obs) obs.html = { status: "bypass", reason: isStoreOffline(c) ? "store-offline" : readStock ? "live-stock" : builtFromStale ? "built-from-stale" : degraded && res.status < 500 ? "degraded" : res.headers.has("set-cookie") ? "set-cookie" : res.status >= 500 ? "error-no-stale" : `response-${res.status}` }
  }
}
