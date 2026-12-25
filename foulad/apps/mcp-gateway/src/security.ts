/**
 * Pure security helpers for the authorization pages (no Worker bindings, no imports), unit-tested in
 * test/security.test.mjs: client identity, browser session lifetime, cookies, request origin checks, page CSP,
 * session encryption at rest and the signed client-IP header for Sedra Core.
 */

/* ------------------------------------------------------------ client identity */

/**
 * Client ID Metadata Documents shown as verified: EXACT pinned client_id URLs, not whole hosts. A platform host may
 * serve other paths (an open redirect, user content) that are not its client's document, so only a URL the platform
 * publishes as its client_id counts. Add an entry only from the platform's own published documentation.
 * Sedra Core keeps the same list (apps/backend/src/lib/foulad/ai-authorization.ts, VERIFIED_CIMD_CLIENTS).
 */
export type PinnedClient = {
  platform: string; domain: string; redirect_uris: string[]; loopback?: boolean
  /**
   * Also re-fetch the published document at authorization time and compare it with the pin (src/client-attestation.ts:
   * no redirects, size and time limits, short cache, fail closed). The OAuth library's own fetch follows redirects, so
   * entries added after it carry this flag. Entries without it rely on the library's fetch plus the redirect pin.
   */
  confirm?: boolean
}
export const VERIFIED_CIMD_CLIENTS: Record<string, PinnedClient> = {
  // Claude (claude.ai web, desktop and mobile apps). Fetched from claude.ai over TLS with redirects refused on
  // 2026-11-30: client_id equals its URL and the only redirect is the callback below.
  "https://claude.ai/oauth/mcp-oauth-client-metadata": { platform: "Claude", domain: "claude.ai", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] },
  // Claude Code (CLI). Loopback callbacks on any port (RFC 8252), so only host and path are pinned.
  "https://claude.ai/oauth/claude-code-client-metadata": { platform: "Claude Code", domain: "claude.ai", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"], loopback: true },
  // ChatGPT (OpenAI). Published at https://developers.openai.com/apps-sdk/build/auth (stable client_id and stable
  // callback, used when the authorization server supports RFC 9207 issuer identification, as this one does). The
  // document at this URL was fetched on 2026-12-25: client_id equals its URL, one redirect_uri (below), private_key_jwt.
  // The per-app forms (https://chatgpt.com/oauth/<callback id>/client.json, https://chatgpt.com/connector/oauth/<id>) are
  // deliberately NOT pinned: no wildcard on a guess. They stay "Unverified app published at chatgpt.com".
  "https://chatgpt.com/oauth/client.json": { platform: "ChatGPT", domain: "chatgpt.com", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"], confirm: true },
}

/** True when `clientId` is on the pinned list (whatever the redirect). Used to decide whether to attest it to Sedra Core. */
export const isPinnedClientId = (clientId: string) => Object.prototype.hasOwnProperty.call(VERIFIED_CIMD_CLIENTS, clientId)

/**
 * A pinned client is verified only when the redirect of THIS authorization is one the pin allows. The metadata
 * document is fetched from the platform at request time; pinning the redirect too means a changed document can
 * never send tokens somewhere else under the "verified" label.
 */
export function pinnedRedirectMatches(pin: PinnedClient, redirectUri: string | null | undefined): boolean {
  if (!redirectUri) return false
  let u: URL
  try { u = new URL(redirectUri) } catch { return false }
  if (u.username || u.password || u.hash || u.search) return false
  return pin.redirect_uris.some((allowed) => {
    const a = new URL(allowed)
    if (pin.loopback) return u.protocol === "http:" && u.hostname === a.hostname && u.pathname === a.pathname
    return u.href === a.href
  })
}

/** The host of a Client ID Metadata Document client_id (https URL with a path, on a domain name), or null. */
export function cimdHost(clientId: string): string | null {
  let u: URL
  try { u = new URL(clientId) } catch { return null }
  if (u.protocol !== "https:" || u.username || u.password || u.hash || !/^https:\/\/[^/?#]+\//i.test(clientId)) return null
  const h = u.hostname.toLowerCase()
  if (!h.includes(".") || h.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.endsWith(".")) return null
  return h
}

const UNSAFE_NAME_CHARS = new RegExp("[\\p{Cc}\\p{Cf}\\u2028\\u2029]", "gu")
/** A self-declared client name without control, format or bidi-override characters (U+202E and friends). */
export function cleanClientName(name?: string | null): string | null {
  const s = String(name ?? "").normalize("NFKC").replace(UNSAFE_NAME_CHARS, "").replace(/\s+/g, " ").trim()
  return s ? s.slice(0, 80) : null
}

export type ClientIdentity = {
  name: string | null
  client_id: string
  /** Host of the CIMD URL when the library resolved the client through a metadata document. */
  metadata_host: string | null
  /** Set only for a pinned CIMD client_id URL (VERIFIED_CIMD_CLIENTS). */
  verified_domain: string | null
  verified_platform: string | null
  redirect_loopback: boolean
}

/**
 * What the consent page may claim about a client. `isCimd` must come from the OAuth library (it resolved the
 * client through its metadata document); a registered (DCR) client is never verified, whatever its redirect host.
 */
export function clientIdentity(o: { clientId: string; clientName?: string | null; isCimd: boolean; redirectIsLoopback?: boolean; redirectUri?: string | null }): ClientIdentity {
  const host = o.isCimd ? cimdHost(o.clientId) : null
  const pin = host ? VERIFIED_CIMD_CLIENTS[o.clientId] ?? null : null
  const pinned = pin && pinnedRedirectMatches(pin, o.redirectUri) ? pin : null
  const name = cleanClientName(o.clientName && o.clientName !== o.clientId ? o.clientName : null)
  return { name, client_id: o.clientId, metadata_host: host, verified_domain: pinned && pinned.domain === host ? host : null, verified_platform: pinned && pinned.domain === host ? pinned.platform : null, redirect_loopback: !!o.redirectIsLoopback }
}

/* ------------------------------------------------------------ browser session */

export const SESSION_ABSOLUTE_S = 30 * 86400
export const SESSION_IDLE_S = 7 * 86400
export const ACCESS_CACHE_MS = 5 * 60_000

/** Seconds a gateway session may still live (7 days idle, 30 days absolute); 0 when over or without a start time. */
export function sessionTtl(s: { created_at?: number; seen_at?: number }, now = Date.now()) {
  if (!s.created_at) return 0
  const absolute = s.created_at + SESSION_ABSOLUTE_S * 1000 - now
  const idle = (s.seen_at ?? s.created_at) + SESSION_IDLE_S * 1000 - now
  return Math.max(0, Math.floor(Math.min(absolute, idle) / 1000))
}
/** Until when a Sedra access token may be reused from the session cache: at most 5 minutes. */
export const accessCacheUntil = (expiresIn: number, now = Date.now()) => now + Math.max(0, Math.min(ACCESS_CACHE_MS, (Number(expiresIn) - 60) * 1000))

/* ------------------------------------------------------------ cookies and requests */

export const isSecure = (publicUrl: string) => publicUrl.startsWith("https://")
export const sessionCookieName = (publicUrl: string) => (isSecure(publicUrl) ? "__Host-sedra_sid" : "sedra_sid")
export const sessionCookie = (publicUrl: string, sid: string, maxAge = SESSION_ABSOLUTE_S) =>
  `${sessionCookieName(publicUrl)}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isSecure(publicUrl) ? "; Secure" : ""}`

/*
 * Provider sign-in (Google, Apple) is bound to the browser that opened the sign-in page. Both providers answer with a
 * cross-site form post, so the binding is a short-lived cookie (10 minutes, HttpOnly, SameSite=None; Secure, __Host-
 * on https) that lists the authorization state ids this browser opened (newest first, at most 5): two tabs with two
 * authorizations each keep their own binding. A provider post is accepted only for a state id in this cookie:
 * - Apple's form_post carries the state id; it must be listed.
 * - Google posts to ONE fixed login_uri, exactly the redirect URI registered with Google (no query string, no
 *   wildcards): <PUBLIC_URL>/authorize/google. The ID token's nonce names the authorization (looked up server-side,
 *   and verified by Sedra Core); its state id must be listed. Google's g_csrf_token double-submit check also applies.
 */
export const LOGIN_STATE_TTL = 600
export const LOGIN_STATE_MAX = 5
export const loginStateCookieName = (publicUrl: string) => (isSecure(publicUrl) ? "__Host-sedra_login" : "sedra_login")
const STATE_ID = /^[A-Za-z0-9_-]{20,64}$/
/** The state ids listed in this browser's login-binding cookie. */
export function loginStates(request: Request, publicUrl: string): string[] {
  return (readCookie(request, loginStateCookieName(publicUrl)) ?? "").split(".").filter((x) => STATE_ID.test(x)).slice(0, LOGIN_STATE_MAX)
}
/** Set-Cookie that adds `s` to this browser's login binding (or, with s = null, clears it). */
export function loginStateCookie(publicUrl: string, current: string[], s: string | null) {
  const list = s ? [s, ...current.filter((x) => x !== s)].slice(0, LOGIN_STATE_MAX) : []
  const attrs = `Path=/; HttpOnly; Max-Age=${list.length ? LOGIN_STATE_TTL : 0}${isSecure(publicUrl) ? "; SameSite=None; Secure" : "; SameSite=Lax"}`
  return `${loginStateCookieName(publicUrl)}=${list.join(".")}; ${attrs}`
}
export const browserOpened = (request: Request, publicUrl: string, s: string | null | undefined) => !!s && loginStates(request, publicUrl).includes(s)
export const googleLoginUri = (publicUrl: string) => `${publicUrl.replace(/\/$/, "")}/authorize/google`

/**
 * The public provider ids, validated (null when unset, empty or malformed, so the button is hidden: fail closed).
 * - Google: an OAuth "Web application" client id, <digits>-<id>.apps.googleusercontent.com.
 * - Apple: a Services ID in reverse-DNS form. The App ID of the iOS app (com.sedra.app) is NOT a Services ID: Apple
 *   refuses web sign-in for it, so it is rejected here rather than rendering a button that cannot work.
 */
export const APPLE_APP_IDS = ["com.sedra.app"]
export function googleWebClientId(v?: string | null): string | null {
  const s = String(v ?? "").trim()
  return /^[0-9]{6,20}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/.test(s) ? s : null
}
export function appleServicesId(v?: string | null): string | null {
  const s = String(v ?? "").trim()
  if (!/^[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63}){1,6}$/.test(s) || s.length > 150) return null
  return APPLE_APP_IDS.includes(s.toLowerCase()) ? null : s
}

/**
 * Referrer policy of a page. Google Identity Services checks the page origin of its button iframe against the
 * client's Authorized JavaScript origins and recommends strict-origin-when-cross-origin; with no-referrer the button
 * can fail with "origin not allowed". Cross-origin requests then carry only the origin (https://mcp.sedra.one),
 * never the path or query (which holds the authorization's client_id, redirect_uri and state). Every other page
 * sends the referrer only to itself (same-origin), so its own form posts keep their Origin.
 */
// "same-origin", not "no-referrer": with no-referrer, browsers send `Origin: null` on a page's own form posts (Fetch
// standard), so isSameOriginPost refused the consent page's Allow button. same-origin still sends nothing cross-origin.
export const referrerPolicy = (scripts: PageScripts) => (scripts === "google" || scripts === "google_apple" ? "strict-origin-when-cross-origin" : "same-origin")

/**
 * The `nonce` claim of a Google ID token (the commitment SHA-256 hex of the raw nonce), read WITHOUT verification only to
 * find the authorization; Core verifies the token against the raw nonce.
 */
export function unverifiedIdTokenNonce(idToken: string): string | null {
  const part = idToken.split(".")[1]
  if (!part || part.length > 8000) return null
  try {
    const claims = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")))
    return typeof claims?.nonce === "string" && /^[0-9a-f]{64}$/.test(claims.nonce) ? claims.nonce : null
  } catch {
    return null
  }
}

/**
 * Production must not keep plaintext Sedra tokens in KV: on https, browser sessions need SESSION_ENCRYPTION_KEY
 * (32+ characters). Local http development may run without it.
 */
export const sessionsAllowed = (publicUrl: string, key?: string) => !isSecure(publicUrl) || (!!key && key.length >= 32)

export function readCookie(request: Request, name: string) {
  const m = (request.headers.get("cookie") ?? "").split(/;\s*/).find((p) => p.startsWith(`${name}=`))
  if (!m) return null
  try { return decodeURIComponent(m.slice(name.length + 1)) } catch { return null }
}

/**
 * Same-origin form posts only (login CSRF, session swap): a foreign Origin is refused, and so is a browser that
 * reports a cross-site request (Sec-Fetch-Site). Apple's form_post and Google's GIS post are cross-site by design
 * and are not checked here; they carry their own proofs (Apple nonce; Google g_csrf_token plus the state cookie).
 */
export function isSameOriginPost(request: Request, origin: string) {
  const o = request.headers.get("origin")
  if (o && o !== origin) return false
  const site = request.headers.get("sec-fetch-site")
  if (site && site !== "same-origin" && site !== "none") return false
  return true
}

/* ------------------------------------------------------------ content security policy */

export type PageScripts = "none" | "google" | "apple" | "google_apple" | "phone"
export const FIREBASE_VERSION = "10.14.1"
/**
 * Phone page (ADR 0018): Core sends the SMS, so no Firebase Auth. Only the Firebase app and App Check builds (for the
 * App Check token) and Google's reCAPTCHA Enterprise loader.
 */
export const FIREBASE_SCRIPTS = [`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app-compat.js`, `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app-check-compat.js`]
export const GOOGLE_GSI = "https://accounts.google.com/gsi/client"

/** Page languages of the authorization pages. */
export type Locale = "en" | "ar"
/**
 * Sign in with Apple JS is published per locale (the button label follows the file), so the page loads the file of
 * its own language and the CSP lists exactly that one URL. Google's button takes the language from data-locale.
 */
export const APPLE_JS_LOCALES: Record<Locale, string> = { en: "en_US", ar: "ar_SA" }
export const appleJsUrl = (locale: Locale = "en") => `https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/${APPLE_JS_LOCALES[locale] ?? "en_US"}/appleid.auth.js`

/** Exact script URLs per page (path-prefixes only where a provider loads further files, such as reCAPTCHA). */
export function csp(scripts: PageScripts, origin: string, locale: Locale = "en") {
  const google = scripts === "google" || scripts === "google_apple"
  const apple = scripts === "apple" || scripts === "google_apple"
  const phone = scripts === "phone"
  const src = [
    ...(google ? [GOOGLE_GSI] : []),
    ...(apple ? [appleJsUrl(locale)] : []),
    ...(phone ? [...FIREBASE_SCRIPTS, `${origin}/authorize/phone.js`, "https://www.google.com/recaptcha/", "https://www.gstatic.com/recaptcha/"] : []),
  ]
  const frames = [...(google ? ["https://accounts.google.com/gsi/"] : []), ...(phone ? ["https://www.google.com/recaptcha/", "https://recaptcha.google.com/recaptcha/"] : [])]
  // App Check web SDK (@firebase/app-check 0.8.8, firebase 10.14.1) exchanges tokens at content-firebaseappcheck.
  const connect = [...(google ? ["https://accounts.google.com/gsi/"] : []), ...(phone ? ["https://content-firebaseappcheck.googleapis.com", "https://www.google.com/recaptcha/"] : [])]
  return [
    "default-src 'none'",
    "img-src https://media.sedra.one https://*.gstatic.com https://*.googleusercontent.com data:",
    `style-src 'unsafe-inline' https://fonts.bunny.net${google ? " https://accounts.google.com/gsi/style" : ""}`,
    // Sign in with Apple JS draws its label with fonts embedded as data: URIs (Apple's button typeface); without
    // them the label falls back to a serif. Only pages that load Apple JS allow data: fonts.
    `font-src https://fonts.bunny.net${apple ? " data:" : ""}`,
    src.length ? `script-src ${src.join(" ")}` : "script-src 'none'",
    frames.length ? `frame-src ${frames.join(" ")}` : "frame-src 'none'",
    `connect-src 'self'${connect.length ? ` ${connect.join(" ")}` : ""}`,
    "form-action 'self' https://appleid.apple.com",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ")
}

/* ------------------------------------------------------------ access levels */

/**
 * The permissions a consent form may ask for under an access level. Read only keeps only reading permissions
 * (Sedra Core's READ_ONLY_SCOPES are exactly the ":read" scopes), whatever the browser posted: the page greys the
 * write permissions out with CSS only, so their checkboxes are still submitted. Sedra Core intersects again
 * (intersect_scopes) and gives read-only connections the viewer role.
 */
export function scopesForAccess(access: string, scopes: string[]): string[] {
  const unique = scopes.filter((s, i, a) => typeof s === "string" && s.length > 0 && a.indexOf(s) === i)
  return access === "assistant" ? unique : unique.filter((s) => s.endsWith(":read"))
}

/* ------------------------------------------------------------ error references */

const REF_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ" // Crockford base32: no I, L, O, U
/**
 * A random reference for an error page (80 bits, crypto.getRandomValues), shown to the person and logged with the
 * reason, so support can find the log line. It is not derived from any state, token or request value.
 */
export function errorRef(): string {
  const b = crypto.getRandomValues(new Uint8Array(16))
  const c = [...b].map((x) => REF_ALPHABET[x & 31]).join("")
  return `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8, 12)}-${c.slice(12, 16)}`
}

/* ------------------------------------------------------------ crypto */

const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))

async function aesKey(secret: string) {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`sedra-mcp-session:${secret}`))
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"])
}
/** Encrypts a session record for KV (AES-GCM, key derived from a Worker secret). Plain JSON when no secret is set. */
export async function sealSession(value: unknown, secret?: string) {
  const json = JSON.stringify(value)
  if (!secret || secret.length < 32) return json
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret), new TextEncoder().encode(json)))
  return `enc:v1:${b64u(iv)}:${b64u(ct)}`
}
/** Reads a sealed (or older plain) session record; null when it cannot be decrypted. */
export async function openSession<T>(raw: string, secret?: string): Promise<T | null> {
  try {
    if (!raw.startsWith("enc:v1:")) return JSON.parse(raw)
    if (!secret || secret.length < 32) return null
    const [, , iv, ct] = raw.split(":")
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64u(iv) }, await aesKey(secret), fromB64u(ct))
    return JSON.parse(new TextDecoder().decode(pt))
  } catch {
    return null
  }
}

async function hmac(secret: string, message: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return b64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message))))
}

/** Headers carrying the person's IP to Sedra Core, signed with MCP_GATEWAY_SHARED_SECRET (verified by Core's clientIp). */
export async function signedClientIpHeaders(ip: string | null, secret?: string, now = Date.now()): Promise<Record<string, string>> {
  if (!ip || !secret || secret.length < 32) return {}
  const ts = String(Math.floor(now / 1000))
  return { "x-sedra-client-ip": ip, "x-sedra-client-ip-ts": ts, "x-sedra-client-ip-sig": await hmac(secret, `${ip}.${ts}`) }
}

/**
 * Headers of the gateway's request to release (disconnect) Sedra connection `id` whose OAuth grant it lost, signed with
 * MCP_GATEWAY_SHARED_SECRET over "release:<id>.<unix seconds>" (verified by Core's verifiedGatewayRelease).
 */
export async function signedReleaseHeaders(id: string, secret?: string, now = Date.now()): Promise<Record<string, string> | null> {
  if (!id || !secret || secret.length < 32) return null
  const ts = String(Math.floor(now / 1000))
  return { "x-sedra-release-ts": ts, "x-sedra-release-sig": await hmac(secret, `release:${id}.${ts}`) }
}

/**
 * Headers attesting that the OAuth library resolved this client_id through its Client ID Metadata Document, signed
 * with MCP_GATEWAY_SHARED_SECRET over "cimd:<client_id>.<unix seconds>". Sedra Core shows a client as verified only
 * with this attestation (and only for a pinned client_id); a direct API call cannot claim it.
 */
export async function signedCimdHeaders(clientId: string | null, secret?: string, now = Date.now()): Promise<Record<string, string>> {
  if (!clientId || !secret || secret.length < 32) return {}
  const ts = String(Math.floor(now / 1000))
  return { "x-sedra-client-cimd": encodeURIComponent(clientId), "x-sedra-client-cimd-ts": ts, "x-sedra-client-cimd-sig": await hmac(secret, `cimd:${clientId}.${ts}`) }
}
