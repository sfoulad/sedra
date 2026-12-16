/**
 * Live publication gate (owner decisions 2026-12-16 on PR 365). Runs for EVERY storefront page render, whether or not the
 * HTML cache is on (HTML_CACHE) and whether or not the edge cache is (EDGE_CACHE), before anything is served:
 *
 * - ONE live read of Core's GET /store/sedra/storefront-state per request (never cached, never stale, 2 s timeout, no
 *   per-IP limit, unsigned; see Store.gate). The Worker's cached tenant and site reads are NOT authoritative for
 *   whether the site is public: they are keyed by the gate's version, so a change of publication, suspension or the
 *   commercial lock is a different key (a fresh read) on the very next request, and the gate decides on its own.
 * - Unreadable (Core down, timeout, 5xx, 403 for a suspended business, 429, an old Core without the route, a malformed or
 *   unknown answer, an unknown publication state): FAIL CLOSED, the store-offline 503 (deps.failClosed). No stored page,
 *   no stale-if-error, no cached copy ever replaces it.
 * - `unpublished`: every read of this request is live and the answer is the store-offline 503 whatever the render does
 *   (the render only supplies the business's name and contact details for that page), except on the paths in
 *   offlineExempt (account, orders, payment returns, language switch: customers can still follow orders) and for a
 *   request with a valid-looking preview token, where Core's own site read decides (a preview shows only with a token
 *   Core accepts; context() throws StoreOffline for anything but mode "preview").
 * - `never_published`: all reads live; rendered as before (there is no published site to hide).
 * - A commercial lock (`can_transact: false`) blocks checkout and commercial transactions (Core enforces it on carts and
 *   checkout) but does NOT take the public site offline.
 *
 * Only GET and HEAD page renders are gated. Static assets, /health, /robots.txt, /lang/, the asset-extension 404 and
 * /_sedra/edge-health make no Core calls and are never gated. POSTs (cart, checkout, sign-in) are not gated here: Core
 * enforces publication, suspension and the lock on every one of them, and their response is a redirect to a gated page.
 * /sitemap.xml and the 404 page do render through context(), so they are gated.
 *
 * Cost: one cheap Core read per page view (see docs/storefront.md), and a Core outage now shows the store-offline 503 on
 * public pages (previously fresh edge copies covered it); that is the fail-closed choice.
 */
import type { MiddlewareHandler } from "hono"
import { offlineExempt } from "./offline"
import type { Env, KeyHints } from "./medusa"

/** What Core's live storefront-state read must answer; anything else is an unreadable state. */
export type Gate = { state: "live" | "unpublished" | "never_published"; can_transact: boolean; cache_version: string | null; live_version: string }

/** Strict reading of the gate: null (unreadable, fail closed) unless every field is exactly what Core documents. */
export function parseGate(raw: any): Gate | null {
  if (!raw || typeof raw !== "object") return null
  const { state, can_transact, cache_version, live_version } = raw
  if (state !== "live" && state !== "unpublished" && state !== "never_published") return null
  if (typeof can_transact !== "boolean") return null
  if (cache_version !== null && (typeof cache_version !== "string" || !cache_version)) return null
  if (typeof live_version !== "string" || !live_version) return null
  return { state, can_transact, cache_version, live_version }
}

/** Files a browser asks for on its own: never gated (index.tsx answers them with a tiny 404 and no Core call). */
export const ASSET_PATH = /\.(ico|png|jpe?g|gif|svg|webp|css|js|map|txt|json|woff2?)$/i

/** Whether a request is a page render that must pass the live gate. `path` is the path inside the store. */
export function gatedRequest(method: string, path: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false
  if (path === "/health" || path === "/robots.txt" || path.startsWith("/lang/") || path.startsWith("/_sedra/")) return false
  return !ASSET_PATH.test(path)
}

/** The store-offline 503 is the one response a stored page may never replace (the unpublished-site page is itself a 503). */
export const isStoreOffline = (c: any) => c.get("storeOffline") === true

/** The gate that passed for this request (set by publicationGate), or undefined where the gate did not run. */
export const gateOf = (c: any): Gate | undefined => c.get("gate")

type Store = { gate(stamp?: boolean): Promise<any>; hints?: KeyHints; live?: boolean }
type GateDeps = {
  /** The request's Store client (shared with the page). */
  store: (c: any) => Store
  /** The store-offline 503 (offline.tsx), without business details. Must mark the context `storeOffline`. */
  failClosed: (c: any) => Response | Promise<Response>
}

/** A preview or private QA link: Core verifies the token; the gate does not turn a verified preview into the offline page. */
const hasPreview = (c: any) => !!c.req.query("preview") || /(^|;\s*)fos_preview=/.test(c.req.header("cookie") ?? "") || !!c.env.QA_LINK

export function publicationGate(deps: GateDeps): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const url = new URL(c.req.url)
    if (!gatedRequest(c.req.method, url.pathname)) return next()
    const env = c.env
    const obs = env.OBS
    const store = deps.store(c)
    // The catalog stamp is only for the HTML cache's keys: without the cache Core skips it and the read stays cheap.
    const htmlOn = env.HTML_CACHE === "1" && env.EDGE_CACHE !== "0"
    let gate: Gate | null = null
    try { gate = parseGate(await store.gate(htmlOn)) } catch { gate = null }
    if (!gate) {
      if (obs) { obs.gate = "unreadable"; if (htmlOn) obs.html = { status: "bypass", reason: "gate-unreadable" } }
      return deps.failClosed(c)
    }
    if (obs) obs.gate = gate.state
    ;(c as any).set("gate", gate)
    // Every Store API read of this render is keyed by the live version: with the HTML cache the full cache_version (live
    // parts + stamp), otherwise the live parts alone. A change of publication, suspension or lock is a new key at once.
    const version = (htmlOn && gate.cache_version) || gate.live_version
    store.hints = { host: url.hostname.toLowerCase(), base: env.BASE_PATH ?? "", locale: "default", currency: "default", ...store.hints, version }
    ;(c as any).set("keyHints", store.hints)
    if (gate.state !== "live") store.live = true
    if (gate.state === "unpublished" && !offlineExempt(url.pathname) && !hasPreview(c)) {
      // Website taken offline: nothing from any cache, and the answer is the store-offline 503 whatever the render does.
      await next()
      if (!isStoreOffline(c)) c.res = await deps.failClosed(c)
      if (obs && htmlOn) obs.html = { status: "bypass", reason: "unpublished" }
      return
    }
    return next()
  }
}
