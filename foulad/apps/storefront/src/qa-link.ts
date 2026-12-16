/** Worker-side helpers of the private QA storefront link (pure; used by address.ts). */
/**
 * Private QA storefront link (D15 qa mode; Core: lib/foulad/qa-link.ts). `?qa=<token>` (once, then a cookie) opens ONE test business that the
 * public resolver refuses. This Worker never verifies a token: Core does (signature, expiry, the business's test_business flag, and that the
 * token names exactly this address's business), so a forged, expired or foreign token resolves nothing. A QA response is never indexed or
 * cached. Real businesses resolve publicly first and never reach this path.
 */
export const QA_COOKIE = "fos_qa"
const QA_TOKEN = /^qa_[A-Za-z0-9_-]{60,300}$/
const QA_NO_INDEX = "noindex, nofollow, noarchive"

export function qaTokenOf(url: URL, cookieHeader: string | null): { token: string; fromQuery: boolean } | null {
  const q = url.searchParams.get("qa")
  if (q && QA_TOKEN.test(q)) return { token: q, fromQuery: true }
  const c = new RegExp(`(?:^|;\\s*)${QA_COOKIE}=([A-Za-z0-9_-]+)`).exec(cookieHeader ?? "")?.[1]
  return c && QA_TOKEN.test(c) ? { token: c, fromQuery: false } : null
}

/** Seconds the token still lives (read from its public payload; Core is the authority), at most 24 hours. */
export function qaCookieMaxAge(token: string, nowMs = Date.now()): number {
  try {
    const payload = token.slice(3, -43)
    const e = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")))?.e
    if (typeof e === "number") return Math.max(0, Math.min(24 * 3600, Math.floor(e - nowMs / 1000)))
  } catch { /* fall through */ }
  return 8 * 3600
}

/**
 * Private, never indexed, never cached. Referrer-Policy same-origin: the QA link never leaves sedra.one in a Referer, and
 * same-origin form POSTs keep a real Origin (no-referrer makes browsers send `Origin: null`, which the CSRF check refuses).
 */
export function qaPrivate(res: Response): Response {
  const h = new Headers(res.headers)
  h.set("x-robots-tag", QA_NO_INDEX)
  h.set("cache-control", "private, no-store")
  h.set("referrer-policy", "same-origin")
  h.delete("cdn-cache-control")
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h })
}
export const qaCookie = (token: string) => `${QA_COOKIE}=${token}; Path=/; Max-Age=${qaCookieMaxAge(token)}; HttpOnly; Secure; SameSite=Lax`

/**
 * Apple / Google web sign-in from the central account (sedra.one/account/signin/via/:p) in a QA flow. The browser's redirect to Core's
 * start route carries no QA link (the cookie belongs to sedra.one, not the API host), and Core marks the OAuth state as QA only when
 * the START request itself is in a QA context. So when this request came with a QA link, the Worker makes the start call itself, with
 * the link header, and sends the browser on to the provider URL Core answered. Only a provider host is ever followed; anything else
 * (an error, a missing Location) returns null and the caller falls back to the plain redirect, which simply is not a QA flow.
 */
const PROVIDER_ORIGINS = ["https://accounts.google.com", "https://appleid.apple.com"]
export async function qaOAuthStartUrl(fetcher: typeof fetch, api: string, provider: "apple" | "google", returnTo: string, token: string): Promise<string | null> {
  try {
    const res = await fetcher(`${api.replace(/\/$/, "")}/sedra/customer/auth/${provider}/start?return_to=${encodeURIComponent(returnTo)}`, { method: "GET", redirect: "manual", headers: { "x-sedra-qa-link": token }, signal: AbortSignal.timeout(5_000) })
    const loc = res.headers.get("location")
    if (res.status < 300 || res.status > 399 || !loc) return null
    return PROVIDER_ORIGINS.includes(new URL(loc).origin) ? loc : null
  } catch { return null }
}
