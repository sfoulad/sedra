/**
 * Confirms a pinned client (security.ts VERIFIED_CIMD_CLIENTS entries with `confirm: true`) against the document it
 * publishes, at authorization time. The OAuth library already resolves Client ID Metadata Documents, but its fetch
 * follows redirects and serves a stored copy when the origin is down; verification must not depend on either.
 *
 * Only a URL that is an exact key of the pin list is ever fetched, so no client-supplied URL reaches this fetch (no
 * SSRF surface: not a private address, not an IP, not http, not a lookalike host). Rules, all fail closed to the
 * unverified line: https only, `redirect: "manual"` and any non-200 refused (so a 3xx is a failure), 5 s timeout, body
 * read as a stream and refused above 5 KB, JSON content type, client_id equal to its URL, the redirect URI of this
 * authorization listed by the document, and no redirect URI in the document outside the pin. Results are cached in
 * the isolate for a short time, failures too (negative cache), so a flapping origin is not hammered.
 *
 * Verification is identity only: it never changes scopes, roles, approvals or which businesses the person may connect.
 */
import { VERIFIED_CIMD_CLIENTS, type ClientIdentity } from "./security"

export const CONFIRM_TIMEOUT_MS = 5_000
export const CONFIRM_MAX_BYTES = 5 * 1024
export const CONFIRM_TTL_MS = 5 * 60_000
export const CONFIRM_NEGATIVE_TTL_MS = 60_000
const CACHE_MAX = 32

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>
export type ConfirmDeps = { fetch?: Fetcher; now?: () => number; cache?: Map<string, { ok: boolean; until: number }> }
const sharedCache = new Map<string, { ok: boolean; until: number }>()

async function readCapped(res: Response, max: number, signal: AbortSignal): Promise<string | null> {
  if (!res.body) return null
  const len = Number(res.headers.get("content-length"))
  if (Number.isFinite(len) && len > max) { await res.body.cancel().catch(() => {}); return null }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    if (signal.aborted) { await reader.cancel().catch(() => {}); return null }
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) { await reader.cancel().catch(() => {}); return null }
    chunks.push(value)
  }
  const all = new Uint8Array(total)
  let o = 0
  for (const c of chunks) { all.set(c, o); o += c.byteLength }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(all)
}

/** The document at pinned URL `clientId` is valid and lists `redirectUri`. False on any problem; never throws. */
export async function confirmPinnedDocument(clientId: string, redirectUri: string, deps: ConfirmDeps = {}): Promise<boolean> {
  const pin = Object.prototype.hasOwnProperty.call(VERIFIED_CIMD_CLIENTS, clientId) ? VERIFIED_CIMD_CLIENTS[clientId] : null
  if (!pin || !pin.confirm || pin.loopback || !/^https:\/\/[a-z0-9.-]+\/[^\s?#]*$/.test(clientId)) return false
  const now = (deps.now ?? Date.now)()
  const cache = deps.cache ?? sharedCache
  const key = `${clientId}\n${redirectUri}`
  const hit = cache.get(key)
  if (hit && hit.until > now) return hit.ok
  const remember = (ok: boolean) => {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
    cache.set(key, { ok, until: now + (ok ? CONFIRM_TTL_MS : CONFIRM_NEGATIVE_TTL_MS) })
    return ok
  }
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), CONFIRM_TIMEOUT_MS)
  try {
    const res = await (deps.fetch ?? ((u, i) => fetch(u, i)))(clientId, { method: "GET", redirect: "manual", headers: { accept: "application/json" }, signal: ctl.signal })
    if (res.status !== 200 || !/^application\/json\b/i.test(res.headers.get("content-type") ?? "")) { await res.body?.cancel().catch(() => {}); return remember(false) }
    const text = await readCapped(res, CONFIRM_MAX_BYTES, ctl.signal)
    if (text === null) return remember(false)
    const doc = JSON.parse(text)
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || doc.client_id !== clientId) return remember(false)
    if ("client_secret" in doc) return remember(false)
    const uris = doc.redirect_uris
    if (!Array.isArray(uris) || !uris.length || !uris.every((u: unknown) => typeof u === "string" && pin.redirect_uris.includes(u))) return remember(false)
    return remember(uris.includes(redirectUri) && pin.redirect_uris.includes(redirectUri))
  } catch {
    return remember(false)
  } finally {
    clearTimeout(timer)
  }
}

/** Drops the verified claim when the pinned document cannot be confirmed; leaves every other identity untouched. */
export async function confirmIdentity(c: ClientIdentity, redirectUri: string, deps: ConfirmDeps = {}): Promise<ClientIdentity> {
  if (!c.verified_domain) return c
  const pin = Object.prototype.hasOwnProperty.call(VERIFIED_CIMD_CLIENTS, c.client_id) ? VERIFIED_CIMD_CLIENTS[c.client_id] : null
  if (!pin?.confirm) return c
  if (await confirmPinnedDocument(c.client_id, redirectUri, deps)) return c
  return { ...c, verified_domain: null, verified_platform: null }
}
