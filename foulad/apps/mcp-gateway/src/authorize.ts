import { authorizeBudget, grantableScopes } from "./oauth-guards"
import { FouladApi, isFouladToken } from "./foulad-api"
import { signedUserId } from "./grant-id"
import { claimAuthorization, readOutcome, recordOutcome, releaseAuthorization } from "./claim"
import type { Env } from "./index"
import {
  accessCacheUntil, appleServicesId, isPinnedClientId, browserOpened, clientIdentity, FIREBASE_SCRIPTS, googleLoginUri, googleWebClientId, isSameOriginPost, loginStateCookie, loginStateCookieName,
  loginStates, openSession, readCookie, scopesForAccess, sealSession, sessionCookie, sessionCookieName, sessionsAllowed, sessionTtl, signedCimdHeaders, signedClientIpHeaders, unverifiedIdTokenNonce,
  type ClientIdentity, type Locale,
} from "./security"
import { confirmIdentity } from "./client-attestation"
import { isLocale, negotiate, own, pickLocale, t } from "./i18n"
import { accessOptions, areaSummary, clientHeader as renderClientHeader, errorPage, esc, page as renderPage, permissionGroups, providerButtons, type ErrorKind, type PageOpts, type View } from "./pages"

/**
 * Sedra MCP authorization: OAuth 2.1 (PKCE, dynamic client registration and tokens are handled by
 * @cloudflare/workers-oauth-provider) with Sedra login and consent.
 *
 * 1. /authorize parses and validates the client's request (redirect URI must match its registration).
 * 2. The person signs in with their existing Sedra account (email code, Google, Apple, phone when enabled), or is
 *    already signed in on this gateway (opaque session id cookie; the Sedra refresh token stays server-side in KV,
 *    encrypted when SESSION_ENCRYPTION_KEY is set, and rotates on use).
 * 3. Consent: business, requesting assistant, access level and permissions; approve or deny.
 * 4. Approve: Sedra Core creates the AI connection (owner only, audited, revocable in the Sedra app) and returns its
 *    credential, which goes straight into the encrypted OAuth grant. The assistant receives an OAuth access token.
 * Alternatives kept: the one-time connect code from the Sedra app, and a Sedra API credential (developers).
 *
 * Every form post carries the authorization's CSRF token and must be same-origin, except Apple's form_post (nonce)
 * and Google's GIS post (g_csrf_token, state cookie and ID-token nonce).
 */

const STATE_TTL = 1200
/** Device name of the Sedra session (fixed: never the client's self-declared name). */
const DEVICE_NAME = "Sedra MCP authorization"

/**
 * The request as the pages see it: public origin, page language and the same page in the other language. Built
 * once per request (`ui`), and again with the authorization's remembered language (`ui(st)`).
 */
type Ui = View & { path: string }
function pageView(env: Env, request: Request, st?: { ui_locale?: Locale } | null, switchPath?: string | null): Ui {
  const url = new URL(request.url)
  const explicit = request.method === "GET" ? url.searchParams.get("lang") : null
  const uiLocales = url.pathname === "/authorize" && request.method === "GET" ? url.searchParams.get("ui_locales") : null
  const locale = pickLocale(request, env.PUBLIC_URL, { explicit, uiLocales: uiLocales ?? st?.ui_locale ?? null })
  let switchHref: string | null = null
  if (switchPath) {
    const u = new URL(switchPath, url.origin)
    u.searchParams.set("lang", locale === "ar" ? "en" : "ar")
    switchHref = `${u.pathname}${u.search}`
  }
  return { publicUrl: env.PUBLIC_URL, locale, switchHref, rememberLang: isLocale(explicit), path: url.pathname }
}
const page = (v: Ui, title: string, body: string, o: PageOpts = {}) => renderPage(v, title, body, o)
const fail = (v: Ui, kind: ErrorKind, reason: string, status: number, detail?: string | null) => errorPage(v, kind, { reason, status, detail, path: v.path })
/** Who is asking, in the page language. */
export const clientHeader = (st: Pick<AuthzState, "oauthReq" | "client">, locale: Locale = "en") => renderClientHeader(st, locale)

/* ---------------------------------------------------------------- helpers */

/** Redirect URI policy for every client (DCR and CIMD). Returns a reason, or null when acceptable. */
export function redirectProblem(uri: string): string | null {
  let u: URL
  try { u = new URL(uri) } catch { return "The assistant's redirect address is not valid." }
  if (u.username || u.password || u.hash) return "The assistant's redirect address must not contain credentials or a fragment."
  if (u.protocol === "https:") return null
  if (u.protocol === "http:") return ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname) ? null : "The assistant's redirect address must use https."
  // Private-use URI scheme of a native app (reverse domain, RFC 8252 7.1), for example com.example.app:/callback.
  if (/^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$/i.test(u.protocol) && !/^(javascript|data|vbscript|file|blob|about|chrome|mailto):$/i.test(u.protocol)) return null
  return "The assistant's redirect address uses an unsupported scheme."
}

const origin = (env: Env) => new URL(env.PUBLIC_URL).origin
const api = (env: Env) => env.FOULAD_API_URL.replace(/\/$/, "")
/** Calls Sedra Core. The person's IP travels only in the signed header (MCP_GATEWAY_SHARED_SECRET), never unsigned. */
async function core(env: Env, request: Request, path: string, init: { method?: string; body?: unknown; token?: string; cimd?: string | null; headers?: Record<string, string> } = {}) {
  const ipHeaders = await signedClientIpHeaders(request.headers.get("cf-connecting-ip"), env.MCP_GATEWAY_SHARED_SECRET)
  // Signed attestation that the library resolved this client through its metadata document (Core trusts no other).
  const cimdHeaders = await signedCimdHeaders(init.cimd ?? null, env.MCP_GATEWAY_SHARED_SECRET)
  const r = await fetch(`${api(env)}${path}`, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    // ADR 0015: consent is evaluated in Merchant View (real memberships only; Core enforces it as well).
    headers: { "content-type": "application/json", "user-agent": "sedra-mcp-gateway/0.5", ...ipHeaders, ...cimdHeaders, ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...(path.startsWith("/sedra/app/ai/") ? { "x-sedra-context": "merchant" } : {}), ...(init.headers ?? {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  })
  const j: any = await r.json().catch(() => null)
  return { ok: r.ok, status: r.status, json: j }
}
/** Sedra Core's own message on an English page; on an Arabic page the localized fallback (Core answers in English). */
const errText = (j: any, fallback: string, locale: Locale = "en") => (locale === "en" ? j?.error?.message ?? fallback : fallback)
/**
 * The phone page script (served from /authorize/phone.js, allowed by the page's CSP): before the form is posted it
 * fills two reCAPTCHA Enterprise tokens (action sendVerificationCode for Firebase, sedra_phone_start for Core's own
 * assessment; a token can be assessed only once) and an App Check token. No Firebase Auth.
 */
export const PHONE_JS = `(function(){var d=document.getElementById("phone-app").dataset;firebase.initializeApp({apiKey:d.apiKey,appId:d.appId,projectId:d.projectId});var ac=firebase.appCheck();ac.activate(new firebase.appCheck.ReCaptchaEnterpriseProvider(d.appCheckKey),true);var f=document.getElementById("pf"),e=document.getElementById("perr");
f.addEventListener("submit",function(ev){if(f.dataset.ready==="1")return;ev.preventDefault();e.textContent="";grecaptcha.enterprise.ready(function(){Promise.all([grecaptcha.enterprise.execute(d.siteKey,{action:"sendVerificationCode"}),grecaptcha.enterprise.execute(d.siteKey,{action:"sedra_phone_start"}),ac.getToken(false)]).then(function(r){f.elements.recaptcha_token.value=r[0];f.elements.assessment_token.value=r[1];f.elements.app_check.value=r[2].token;f.dataset.ready="1";f.submit()}).catch(function(){e.textContent="Could not prepare the check. Reload the page and try again."})})})})();`
const rand = (n = 24) => { const b = new Uint8Array(n); crypto.getRandomValues(b); return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") }
async function sha256hex(s: string) { const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("") }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type AuthzState = { oauthReq: any; client: ClientIdentity; csrf: string; sid?: string; user_id?: string | null; apple_nonce?: string; google_nonce?: string; ui_locale?: Locale }
async function getState(env: Env, s: string | null): Promise<AuthzState | null> {
  if (!s || !/^[A-Za-z0-9_-]{20,64}$/.test(s)) return null
  const raw = await env.OAUTH_KV.get(`authz:${s}`)
  return raw ? JSON.parse(raw) : null
}
const putState = (env: Env, s: string, st: AuthzState) => env.OAUTH_KV.put(`authz:${s}`, JSON.stringify(st), { expirationTtl: STATE_TTL })
/** The client_id to attest to Core as resolved through its metadata document (CIMD), or null for a registered client. */
// Attested to Core only when the gateway's own verdict agrees: a pinned client_id that did not verify (redirect not
// pinned, or the confirm fetch failed) is not attested, so Core cannot record it as verified either.
const cimdOf = (st: Pick<AuthzState, "client">) => (st.client.metadata_host && (st.client.verified_domain || !isPinnedClientId(st.client.client_id)) ? st.client.client_id : null)

/** Gateway-side limit for sign-in code requests: per person's IP and per authorization (AUTH_RATE_LIMITER). */
async function signInAllowed(env: Env, request: Request, s: string) {
  if (!env.AUTH_RATE_LIMITER) return true
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown"
  const [a, b] = await Promise.all([env.AUTH_RATE_LIMITER.limit({ key: `email:ip:${ip}` }), env.AUTH_RATE_LIMITER.limit({ key: `email:s:${s}` })])
  return a.success && b.success
}

/* ---------------------------------------------------------------- session */

/*
 * Gateway browser session. The cookie holds only an opaque id; the Sedra refresh token stays in KV (AES-GCM sealed
 * with SESSION_ENCRYPTION_KEY when set) and rotates on use. Lifetime: 7 days idle, 30 days absolute. A cached Sedra
 * access token is reused for at most 5 minutes; refresh is single-flight per session (short KV lock), so parallel
 * requests do not present a rotated refresh token (which Core treats as reuse and revokes). Before rendering consent
 * and before approving, the session is re-validated with Sedra Core (/sedra/app/me): a sign-out, "sign out
 * everywhere", phone change, account deletion or a different person ends it at once.
 */
type Session = { refresh: string; access?: string; access_exp?: number; user_id?: string | null; created_at?: number; seen_at?: number }
type Live = { sid: string; access: string; user_id: string | null; me?: any }
const sessKey = (sid: string) => `sess:${sid}`
async function loadSession(env: Env, sid: string) {
  const raw = await env.OAUTH_KV.get(sessKey(sid))
  return raw ? openSession<Session>(raw, env.SESSION_ENCRYPTION_KEY) : null
}
async function putSession(env: Env, sid: string, s: Session) {
  // KV refuses expirations under 60 s; a session that close to its end is simply ended.
  const ttl = sessionTtl(s)
  if (ttl < 60) return env.OAUTH_KV.delete(sessKey(sid))
  return env.OAUTH_KV.put(sessKey(sid), await sealSession(s, env.SESSION_ENCRYPTION_KEY), { expirationTtl: ttl })
}
async function createSession(env: Env, request: Request, tokens: { access_token: string; refresh_token: string; expires_in: number }) {
  const sid = rand(32)
  const me = await core(env, request, "/sedra/app/me", { token: tokens.access_token }).catch(() => null)
  const now = Date.now()
  await putSession(env, sid, { refresh: tokens.refresh_token, access: tokens.access_token, access_exp: accessCacheUntil(tokens.expires_in, now), user_id: me?.json?.user?.id ?? null, created_at: now, seen_at: now })
  return sid
}
/** Ends the gateway session and revokes the Sedra session behind it (POST /sedra/app/auth/logout). */
async function endSession(env: Env, request: Request, sid: string, s?: Session | null) {
  let access = s?.access && s.access_exp && s.access_exp > Date.now() ? s.access : undefined
  if (!access && s?.refresh) {
    const r = await core(env, request, "/sedra/app/auth/refresh", { body: { refresh_token: s.refresh } }).catch(() => null)
    access = r?.ok ? r.json?.access_token : undefined
  }
  if (access) await core(env, request, "/sedra/app/auth/logout", { method: "POST", body: {}, token: access }).catch(() => null)
  await env.OAUTH_KV.delete(sessKey(sid))
}
/** Single-flight refresh: one request refreshes; the others wait for its result instead of reusing the old token. */
async function refreshed(env: Env, request: Request, sid: string, s: Session): Promise<Session | null | "unavailable"> {
  const lock = `sesslock:${sid}`
  if (await env.OAUTH_KV.get(lock)) {
    for (let i = 0; i < 8; i++) {
      await sleep(400)
      const again = await loadSession(env, sid)
      if (!again) return null
      if (again.access && again.access_exp && again.access_exp > Date.now()) return again
    }
    return "unavailable"
  }
  await env.OAUTH_KV.put(lock, "1", { expirationTtl: 60 })
  try {
    const r = await core(env, request, "/sedra/app/auth/refresh", { body: { refresh_token: s.refresh } }).catch(() => null)
    if (!r || r.status >= 500) return "unavailable"
    if (!r.ok || !r.json?.access_token) { await env.OAUTH_KV.delete(sessKey(sid)); return null }
    const next = { ...s, refresh: r.json.refresh_token, access: r.json.access_token, access_exp: accessCacheUntil(r.json.expires_in) }
    await putSession(env, sid, next)
    return next
  } finally {
    await env.OAUTH_KV.delete(lock)
  }
}
/**
 * The browser's live session with a usable Sedra access token, or null. With validate, Sedra Core confirms the
 * session and identity now. "unavailable" when Core cannot be reached.
 */
async function sessionToken(env: Env, request: Request, o: { validate?: boolean } = {}): Promise<Live | null | "unavailable"> {
  if (!sessionsAllowed(env.PUBLIC_URL, env.SESSION_ENCRYPTION_KEY)) return null
  const sid = readCookie(request, sessionCookieName(env.PUBLIC_URL))
  if (!sid || !/^[A-Za-z0-9_-]{30,64}$/.test(sid)) return null
  let s = await loadSession(env, sid)
  if (!s) { await env.OAUTH_KV.delete(sessKey(sid)); return null }
  // Over the idle or absolute limit (sessions from before this tracking have no created_at): sign in again.
  if (sessionTtl(s) <= 0) { await endSession(env, request, sid, s); return null }
  if (!s.access || !s.access_exp || s.access_exp <= Date.now()) {
    const r = await refreshed(env, request, sid, s)
    if (r === null || r === "unavailable") return r
    s = r
  }
  let me: any
  if (o.validate) {
    const r = await core(env, request, "/sedra/app/me", { token: s.access }).catch(() => null)
    if (!r || r.status >= 500) return "unavailable"
    const id = r.json?.user?.id
    if (!r.ok || !id || (s.user_id && id !== s.user_id)) { await endSession(env, request, sid, r.ok ? s : null); return null }
    me = r.json
    s.user_id = id
  }
  s.seen_at = Date.now()
  await putSession(env, sid, s)
  return { sid, access: s.access!, user_id: s.user_id ?? null, me }
}
/**
 * After a successful Google or Apple sign-in, the authorization's provider nonces are used up: the Google lookup
 * (gnonce:<commitment>) is deleted and both nonces are cleared, so a still-valid token from that sign-in cannot be
 * posted again, and "Not you?" gets fresh nonces on the next sign-in page.
 */
async function burnProviderNonces(env: Env, s: string, st: AuthzState) {
  if (st.google_nonce) await env.OAUTH_KV.delete(`gnonce:${await sha256hex(st.google_nonce)}`)
  if (!st.google_nonce && !st.apple_nonce) return
  delete st.google_nonce; delete st.apple_nonce
  await putState(env, s, st)
}
async function signedIn(env: Env, request: Request, v: Ui, s: string, tokens: any) {
  if (!sessionsAllowed(env.PUBLIC_URL, env.SESSION_ENCRYPTION_KEY)) {
    // Never keep plaintext Sedra tokens: end the Sedra session that was just created.
    await core(env, request, "/sedra/app/auth/logout", { method: "POST", body: {}, token: tokens.access_token }).catch(() => null)
    return notConfigured(v, "session_key_missing")
  }
  const sid = await createSession(env, request, tokens)
  const headers = new Headers({ location: `/authorize/consent?s=${encodeURIComponent(s)}`, "cache-control": "no-store" })
  headers.append("set-cookie", sessionCookie(env.PUBLIC_URL, sid))
  // The provider binding for this authorization is used up; other tabs keep theirs.
  const rest = loginStates(request, env.PUBLIC_URL).filter((x) => x !== s)
  headers.append("set-cookie", rest.length ? loginStateCookie(env.PUBLIC_URL, rest.slice(1), rest[0]) : loginStateCookie(env.PUBLIC_URL, [], null))
  return new Response(null, { status: 303, headers })
}
/** Production without SESSION_ENCRYPTION_KEY: sign-in is refused rather than storing plaintext tokens. */
const notConfigured = (v: Ui, reason: string) => fail(v, "not_configured", reason, 503)

function denyRedirect(oauthReq: any, error = "access_denied", description = "The person declined the request") {
  const u = new URL(oauthReq.redirectUri)
  u.searchParams.set("error", error)
  u.searchParams.set("error_description", description)
  if (oauthReq.state) u.searchParams.set("state", oauthReq.state)
  if (oauthReq.issuer) u.searchParams.set("iss", oauthReq.issuer)
  return Response.redirect(u.toString(), 302)
}
/** The authorization is gone (expired, used, or this browser's provider binding has lapsed): start again. */
const expired = (v: Ui, reason: string) => fail(v, "expired", reason, 400)
/** Not from this page: a cross-site post (403), or a form whose CSRF token does not match its authorization (400). */
const blocked = (v: Ui, reason: string, status = 403) => fail(v, "blocked", reason, status)
const unavailable = (v: Ui, reason: string) => fail(v, "unavailable", reason, 503)
const csrfField = (st: AuthzState) => `<input type="hidden" name="csrf" value="${esc(st.csrf)}">`

/* ---------------------------------------------------------------- pages */

/** The sign-in page; `message` is shown as an error, `status` keeps the HTTP status of the cause (429). */
async function loginPage(env: Env, request: Request, s: string, st: AuthzState, message?: string, status = 200) {
  const v = pageView(env, request, st, `/authorize/resume?s=${encodeURIComponent(s)}`)
  const T = t(v.locale)
  const prov = await core(env, request, "/sedra/app/auth/providers").catch(() => null)
  const p = prov?.json ?? {}
  // A button appears only for a well-formed public id (fail closed on a typo or a placeholder) AND when Core
  // verifies that provider (its GOOGLE_AUDIENCES / APPLE_AUDIENCES must also list the id: see mcp-authorization.md).
  const googleId = googleWebClientId(env.GOOGLE_WEB_CLIENT_ID), appleId = appleServicesId(env.APPLE_SERVICES_ID)
  const google = !!googleId && (p.providers ?? []).some((x: any) => x.id === "google")
  const apple = !!appleId && (p.providers ?? []).some((x: any) => x.id === "apple")
  const phone = !!p.phone?.available
  const email = p.email?.available !== false
  const anyLogin = google || apple || email || phone
  let changed = false
  if (apple && !st.apple_nonce) { st.apple_nonce = rand(24); changed = true }
  if (google && !st.google_nonce) {
    st.google_nonce = rand(24); changed = true
    // Google's post carries only the ID token: its nonce (the commitment, SHA-256 hex of the raw nonce) leads back to
    // this authorization. The raw nonce stays in the state and only goes to Core.
    await env.OAUTH_KV.put(`gnonce:${await sha256hex(st.google_nonce)}`, s, { expirationTtl: STATE_TTL })
  }
  if (changed) await putState(env, s, st)
  // Both providers receive only the commitment SHA-256(raw) (lowercase hex); Core receives the raw nonce and checks
  // token.nonce == SHA-256(raw). A leaked token's readable nonce claim is therefore useless at Core.
  const buttons = providerButtons(v.locale, {
    google: google ? { clientId: googleId!, loginUri: googleLoginUri(env.PUBLIC_URL), nonce: await sha256hex(st.google_nonce!) } : null,
    apple: apple ? { servicesId: appleId!, redirectUri: `${origin(env)}/authorize/apple`, state: s, nonce: await sha256hex(st.apple_nonce!) } : null,
  })
  const hidden = `<input type="hidden" name="s" value="${esc(s)}">${csrfField(st)}`
  return page(v, T.signInTitle, `<h1>${anyLogin ? T.signInH1 : T.connectH1}</h1>${anyLogin ? `<p class="lead">${T.signInLead}</p>` : ""}${clientHeader(st, v.locale)}
${message ? `<p class="err" role="alert">${esc(message)}</p>` : ""}
${buttons.body}
${email ? `${google || apple ? `<div class="sep">${T.orEmail}</div>` : ""}
<form method="post" action="/authorize/email/start" autocomplete="on">${hidden}
<label for="e">${T.email}</label><input id="e" type="email" name="email" required maxlength="254" autocomplete="email" dir="ltr">
<button type="submit">${T.sendCode}</button></form>` : ""}
${phone ? `<p class="kv" style="margin-top:1rem"><a href="/authorize/phone?s=${esc(s)}">${T.phoneLink}</a></p>` : ""}
${anyLogin ? "" : `<p>${T.noLoginHint}</p>`}
<details class="more"${anyLogin ? "" : " open"}><summary>${T.haveCode}</summary>
<form method="post" action="/authorize/code" autocomplete="off">${hidden}
<label for="c">${T.connectCode}</label><input id="c" type="text" name="code" required placeholder="SDR-XXXX-XXXX" spellcheck="false" autocapitalize="characters" maxlength="20" pattern="[A-Za-z0-9-]{8,20}" dir="ltr">
<button type="submit">${T.connectWithCode}</button></form>
<details class="more"><summary>${T.devSummary}</summary>
<form method="post" action="/authorize/code" autocomplete="off">${hidden}
<label for="t">${T.devLabel}</label><input id="t" type="password" name="token" placeholder="sdr_ai_..." spellcheck="false" dir="ltr">
<button type="submit">${T.authorize}</button></form></details></details>
<div class="sep">${T.or}</div><form method="post" action="/authorize/consent">${hidden}<input type="hidden" name="decision" value="deny"><button class="ghost" type="submit">${T.cancelReturn}</button></form>`,
    // Binds provider sign-in (Google, Apple) for this authorization to this browser.
    // The provider binding is NOT added here: this page is also reachable by naming an existing state
    // (/authorize/resume, /authorize/consent). Only the request that created the authorization binds it.
    { scripts: buttons.scripts, head: buttons.head, status })
}

async function consentPage(env: Env, request: Request, s: string, st: AuthzState, sess: Live, message?: string, status = 200) {
  const v = pageView(env, request, st, `/authorize/consent?s=${encodeURIComponent(s)}`)
  const T = t(v.locale)
  const q = new URLSearchParams({ client_name: st.client.name ?? "", client_id: st.client.client_id, redirect_uri: st.oauthReq.redirectUri })
  const opt = await core(env, request, `/sedra/app/ai/authorization-options?${q}`, { token: sess.access, cimd: cimdOf(st) })
  if (opt.status === 401) { await endSession(env, request, sess.sid); return loginPage(env, request, s, st, T.signInAgain) }
  if (opt.status >= 500) return unavailable(v, "core_options_5xx")
  if (!opt.ok) return fail(v, "cannot_continue", "core_options_refused", 400, errText(opt.json, T.cannotBody, v.locale))
  const o = opt.json
  const me = sess.me ?? {}
  const name = me.user?.name || me.user?.email || T.yourAccount
  const usable = o.businesses.filter((b: any) => b.can_authorize)
  const access = o.access_levels as any[]
  const assistantScopes = access.find((a) => a.key === "assistant")?.scopes ?? []
  const readScopes = new Set<string>((access.find((a) => a.key === "read_only")?.scopes ?? []).map((x: any) => x.scope))
  const mine = (b: any) => (b.existing_connections ?? []).filter((x: any) => x.authorized_by_me)
  const role = (r: string) => esc(own(T.roles, r) ?? r)
  const body = `<h1>${T.consentH1}</h1>${clientHeader(st, v.locale)}
<div class="who"><span>${T.signedInAs} <strong><bdi>${esc(name)}</bdi></strong></span><form method="post" action="/authorize/signout"><input type="hidden" name="s" value="${esc(s)}">${csrfField(st)}<button class="link" type="submit">${T.notYou}</button></form></div>
${message ? `<p class="err" role="alert">${esc(message)}</p>` : ""}
${!o.businesses.length ? `<p class="err">${T.noBusiness}</p><p>${T.createBusiness}</p>` : `
<form class="consent" method="post" action="/authorize/consent"><input type="hidden" name="s" value="${esc(s)}">${csrfField(st)}
<h2 id="h-business">${T.business}</h2><div role="radiogroup" aria-labelledby="h-business">
${o.businesses.map((b: any) => `<label class="opt${b.can_authorize ? "" : " disabled"}"><input type="radio" name="tenant" value="${esc(b.tenant_id)}" ${b.can_authorize ? "" : "disabled"} ${b.can_authorize && b.tenant_id === usable[0]?.tenant_id ? "checked" : ""} required><span><bdi>${esc(b.name)}</bdi>${b.is_test_business ? ` (${T.test})` : ""}<small>${b.can_authorize ? `${T.yourRole} ${role(b.role)}` : esc(own(T.reasons, b.reason) ?? b.reason)}${mine(b).length ? ` · ${T.connectedBefore(mine(b).length)}` : ""}</small></span></label>`).join("")}</div>
${usable.some((b: any) => mine(b).length) ? `<h2 id="h-conn">${T.connectionChoice}</h2><div role="radiogroup" aria-labelledby="h-conn">
<label class="opt"><input type="radio" name="connection" value="replace" checked><span>${T.replaceMode}<small>${T.replaceModeHelp}</small></span></label>
<label class="opt"><input type="radio" name="connection" value="add"><span>${T.addMode}<small>${T.addModeHelp}</small></span></label></div>` : ""}
<h2 id="h-access">${T.access}</h2>
${accessOptions(v.locale, access)}
<h2>${T.permissions}</h2>
${areaSummary(v.locale, access)}
${permissionGroups(v.locale, assistantScopes, readScopes, access)}
<h2>${T.alwaysYours}</h2><ul class="plain">${o.human_only.map((h: any) => `<li>${esc((v.locale === "ar" ? h.ar : h.en) || h.en)}</li>`).join("")}</ul>
<label for="d">${T.expiresAfter}</label><select id="d" name="days"><option value="30">${T.days30}</option><option value="90" selected>${T.days90}</option><option value="180">${T.days180}</option><option value="365">${T.year1}</option></select>
<div class="row"><button class="ghost" type="submit" name="decision" value="deny" formnovalidate>${T.deny}</button><button type="submit" name="decision" value="approve" ${usable.length ? "" : "disabled"}>${T.allow}</button></div>
<p class="kv">${T.changeLater}</p></form>`}`
  return page(v, T.consentTitle, body, { status })
}

/* ---------------------------------------------------------------- after Allow */

/**
 * The outcome of an approved authorization, kept (sealed) in its claim object: the OAuth redirect and the browser
 * session it belongs to. A repeated submit of the same consent form (double tap, or a second tap because the
 * assistant's callback was slow, as on Claude for iOS) gets this same outcome instead of "expired": never a second
 * code, never a second connection, and only for the same browser (session id cookie, login-binding cookie and the
 * authorization's CSRF token) within REPEAT_WINDOW_MS. Once the assistant exchanged the code, the repeat shows
 * "Connected" and never the code again (replaying a used code would make the OAuth library revoke the grant).
 */
type Outcome = { v: 1; at: number; failed?: true; redirect?: string; sid?: string; user_id?: string | null; csrf?: string; bind?: string; client?: string; locale?: Locale }
const REPEAT_WINDOW_MS = 60_000
/** How long a repeat waits for the first submit, still running (Core call and grant), to record its outcome. */
const REPEAT_WAIT_MS = 15_000
const bindHash = async (env: Env, request: Request) => sha256hex(`bind:${readCookie(request, loginStateCookieName(env.PUBLIC_URL)) ?? ""}`)
/** Web redirect URIs get the "Connected" page first; loopback and app-scheme callbacks keep the direct 302. */
const viaDonePage = (redirect: string) => { try { return new URL(redirect).protocol === "https:" } catch { return false } }
const toDone = (s: string) => new Response(null, { status: 303, headers: { location: `/authorize/done?s=${encodeURIComponent(s)}`, "cache-control": "no-store" } })

/** Records the approval's outcome, then shows "Connected" (web callbacks) or redirects straight to the assistant. */
async function approved(env: Env, request: Request, v: Ui, s: string, st: AuthzState, sess: Live, response: Response) {
  const redirect = response.headers.get("location")
  if (!redirect) return response
  const rec: Outcome = { v: 1, at: Date.now(), redirect, sid: sess.sid, user_id: sess.user_id, csrf: await sha256hex(st.csrf), bind: await bindHash(env, request), client: st.client.name ?? "AI assistant", locale: v.locale }
  const kept = await recordOutcome(env.AUTHZ_CLAIM, s, await sealSession(rec, env.SESSION_ENCRYPTION_KEY)).catch(() => false)
  // Without a recorded outcome the "Connected" page could not find it: the standard direct redirect.
  return kept && viaDonePage(redirect) ? toDone(s) : response
}

/**
 * The recorded outcome of authorization `s`, only for the browser session that approved it (and, for a form post,
 * with its CSRF token). Waits for a first submit that is still running. Null when there is none or it is not this
 * browser's.
 */
async function approvedOutcome(env: Env, request: Request, s: string, csrf: string | null): Promise<{ rec: Outcome; exchanged: boolean } | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(s)) return null
  const sid = readCookie(request, sessionCookieName(env.PUBLIC_URL))
  if (!sid || !/^[A-Za-z0-9_-]{30,64}$/.test(sid)) return null
  const deadline = Date.now() + REPEAT_WAIT_MS
  for (;;) {
    const o = await readOutcome(env.AUTHZ_CLAIM, s)
    // Not claimed (or released because nothing was created): there is nothing to repeat.
    if (!o || !o.claimed) return null
    if (o.outcome) {
      const rec = await openSession<Outcome>(o.outcome, env.SESSION_ENCRYPTION_KEY)
      if (!rec || rec.failed || !rec.redirect || !rec.sid) return null
      if (sid !== rec.sid) return null
      if (csrf !== null && (await sha256hex(csrf)) !== rec.csrf) return null
      if ((await bindHash(env, request)) !== rec.bind) return null
      // The session must still be alive and the same person's (signed out, ended or replaced: nothing to show).
      const live = await loadSession(env, sid)
      if (!live || sessionTtl(live) <= 0 || (live.user_id ?? null) !== (rec.user_id ?? null)) return null
      if (!o.exchanged && Date.now() - rec.at > REPEAT_WINDOW_MS) return null
      return { rec, exchanged: o.exchanged }
    }
    if (Date.now() >= deadline) return null
    await sleep(250)
  }
}

/** A repeated Allow: the first submit's outcome (see Outcome), or null when this request may not have it. */
async function repeatedApproval(env: Env, request: Request, s: string, csrf: string) {
  if (!csrf) return null
  const o = await approvedOutcome(env, request, s, csrf)
  if (!o) return null
  console.log(JSON.stringify({ event: "mcp_authorize_repeat", exchanged: o.exchanged, path: "/authorize/consent" }))
  // Web callbacks: the Connected page, which carries the code only until it is exchanged. A double tap is the case
  // this fixes (the browser shows only the second answer); a client that still exchanged twice loses the grant, and
  // the library then deletes the grant, and its Sedra connection is released (claim.ts), so nothing is left orphaned.
  if (viaDonePage(o.rec.redirect!)) return toDone(s)
  // Loopback and app-scheme callbacks: the code is never sent again (a native client may exchange whatever reaches
  // it); the page says it was already sent.
  return donePage(pageView(env, request, { ui_locale: o.rec.locale }), o.rec, o.exchanged ? "connected" : "sent")
}

/**
 * "Connected": shown at once after Allow, so a slow assistant callback never leaves the consent page (and its Allow
 * button) on screen. It continues to the assistant's registered redirect URI (meta refresh, no script; the URL is
 * exactly the one the OAuth library built), with a button in case the browser does not follow. Once the code was
 * exchanged it only says that the connection is ready ("connected"); a repeat on a loopback or app-scheme callback
 * says the approval was already sent, without the code ("sent").
 */
function donePage(v: Ui, rec: Outcome, state: "continue" | "connected" | "sent") {
  const T = t(v.locale), c = esc(rec.client ?? "AI assistant")
  if (state === "connected") return page({ ...v, switchHref: null }, T.doneTitle, `<h1>${T.doneH1}</h1><p class="lead">${T.doneFinished(c)}</p>`)
  if (state === "sent") return page({ ...v, switchHref: null }, T.doneTitle, `<h1>${T.doneSentH1}</h1><p class="lead">${T.doneSent(c)}</p>`)
  const to = esc(rec.redirect)
  return page({ ...v, switchHref: null }, T.doneTitle, `<h1>${T.doneH1}</h1><p class="lead">${T.doneReturning(c)}</p>
<p><a class="button" href="${to}">${T.doneContinue(c)}</a></p><p class="kv">${T.doneSlow}</p>`, { head: `<meta http-equiv="refresh" content="0;url=${to}">` })
}

/* ---------------------------------------------------------------- handler */

export const authorizeHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const form = request.method === "POST" ? await request.formData().catch(() => null) : null
    const f = (k: string) => String(form?.get(k) ?? "").trim()
    /** Page view of this request, with the authorization's remembered language when there is one. */
    const V = (st?: AuthzState | null) => pageView(env, request, st)

    if (url.pathname === "/health") return Response.json({ service: "sedra-mcp", ok: true })

    if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
      const v = pageView(env, request, null, "/"), T = t(v.locale)
      return page(v, T.homeTitle, `<h1>${T.homeTitle}</h1>
<p class="lead">${T.homeLead}</p>
<p class="kv">Endpoint: <code>${esc(url.origin)}</code> (Streamable HTTP)<br><code>${esc(url.origin)}/mcp</code> remains supported for existing connections.<br>Auth: OAuth 2.1 with PKCE, Client ID Metadata Documents and dynamic client registration. Sign in with your Sedra account and choose the business and permissions (or use a one-time connect code from the Sedra app). Developers can send a Sedra API credential as a Bearer token.</p>
<p>${T.guide} <a href="https://developers.sedra.one/ai/claude/">${T.guideLink}</a></p>`)
    }

    // Every form post is same-origin, except the identity providers' own cross-site posts (checked below by them).
    const providerPost = url.pathname === "/authorize/apple" || url.pathname === "/authorize/google"
    if (request.method === "POST" && !providerPost && !isSameOriginPost(request, url.origin)) return blocked(V(), "cross_site_post")
    // Production without SESSION_ENCRYPTION_KEY: no sign-in at all (fail closed), before anything reaches Core.
    const signInPost = request.method === "POST" && (providerPost || url.pathname.startsWith("/authorize/email/") || url.pathname === "/authorize/phone" || url.pathname === "/authorize/phone/start")
    if (signInPost && !sessionsAllowed(env.PUBLIC_URL, env.SESSION_ENCRYPTION_KEY)) return notConfigured(V(), "session_key_missing")
    /** The authorization a same-origin form belongs to, with its CSRF token checked. */
    let csrfMismatch: AuthzState | null = null
    const formState = async (key = "s") => {
      const s = f(key); const st = await getState(env, s)
      if (st && (!f("csrf") || f("csrf") !== st.csrf)) csrfMismatch = st
      if (!st || !f("csrf") || f("csrf") !== st.csrf) return null
      return { s, st }
    }
    /** Why a form was refused: its authorization is gone (expired), or the form is not this authorization's (blocked). */
    const formRefused = () => (csrfMismatch ? blocked(V(csrfMismatch), "csrf_mismatch", 400) : expired(V(), "state_not_found"))

    // 1. OAuth authorization request (validated by the OAuth provider: client, redirect URI, PKCE, scope, resource).
    if (url.pathname === "/authorize" && request.method === "GET") {
      let oauthReq
      try {
        oauthReq = await env.OAUTH_PROVIDER.parseAuthRequest(request)
      } catch (e: any) {
        return fail(V(), "invalid_request", "oauth_request_invalid", 400, e?.description ?? e?.message ?? "Invalid authorization request")
      }
      // Strict redirect policy (on top of exact matching against the client's registered URIs): https, http only on
      // loopback for native apps (RFC 8252), or a private-use app scheme. Anything else is refused without redirecting.
      const bad = redirectProblem(oauthReq.redirectUri)
      if (bad) return fail(V(), "unsupported_redirect", "redirect_policy", 400, bad)
      // The request is valid: only now does it spend the anonymous daily budget (oauth-guards.ts), before anything is stored.
      const overBudget = authorizeBudget(request, env)
      if (overBudget) return overBudget
      // The library says whether this is a CIMD client (it fetched the client's metadata document); a registered
      // client's name is self-declared.
      const d = await env.OAUTH_PROVIDER.describeConsent(oauthReq).catch(() => null)
      const s = rand(24)
      const st: AuthzState = {
        oauthReq, csrf: rand(24),
        // The assistant's ui_locales (OAuth/OIDC), kept so later pages of this authorization use the same language.
        ...(url.searchParams.get("ui_locales") ? { ui_locale: negotiate(url.searchParams.get("ui_locales")!.replace(/\s+/g, ","), V().locale) } : {}),
        client: await confirmIdentity(clientIdentity({ clientId: oauthReq.clientId, clientName: d?.clientName, isCimd: !!d?.clientDomain, redirectIsLoopback: !!d?.redirectIsLoopback, redirectUri: oauthReq.redirectUri }), oauthReq.redirectUri),
      }
      await putState(env, s, st)
      const sess = await sessionToken(env, request)
      if (sess === "unavailable") return unavailable(V(st), "core_session_unreachable")
      // Bind provider sign-in (Apple, Google) for THIS new authorization to this browser. This is the only place a
      // state joins the binding: the state id was just generated here, so no other party can have chosen it.
      const bind = loginStateCookie(env.PUBLIC_URL, loginStates(request, env.PUBLIC_URL), s)
      const res = sess
        ? new Response(null, { status: 302, headers: { location: `${url.origin}/authorize/consent?s=${encodeURIComponent(s)}`, "cache-control": "no-store" } })
        : await loginPage(env, request, s, st)
      res.headers.append("set-cookie", bind)
      return res
    }

    // 2a. Email code sign-in (CSRF-bound; limited per IP and per authorization).
    if (url.pathname === "/authorize/email/start" && request.method === "POST") {
      const fs = await formState(); if (!fs) return formRefused()
      const { s, st } = fs
      if (!(await signInAllowed(env, request, s))) return loginPage(env, request, s, st, t(V(st).locale).tooMany, 429)
      const email = f("email").toLowerCase()
      const r = await core(env, request, "/sedra/app/auth/email/start", { body: { email } })
      if (!r.ok) return loginPage(env, request, s, st, errText(r.json, t(V(st).locale).couldNotSend, V(st).locale))
      const v = V(st), T = t(v.locale)
      return page(v, T.codeTitle, `<h1>${T.checkEmail}</h1>${clientHeader(st, v.locale)}<p>${T.sentCode(esc(email))}</p>
<form method="post" action="/authorize/email/verify" autocomplete="off"><input type="hidden" name="s" value="${esc(s)}">${csrfField(st)}<input type="hidden" name="email" value="${esc(email)}">
<label for="code">${T.code}</label><input id="code" type="text" name="code" required inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" dir="ltr">
<button type="submit">${T.signIn}</button></form>`)
    }
    if (url.pathname === "/authorize/email/verify" && request.method === "POST") {
      const fs = await formState(); if (!fs) return formRefused()
      const { s, st } = fs
      if (!(await signInAllowed(env, request, s))) return loginPage(env, request, s, st, t(V(st).locale).tooMany, 429)
      const r = await core(env, request, "/sedra/app/auth/email/verify", { body: { email: f("email"), code: f("code"), device_name: DEVICE_NAME } })
      if (!r.ok || !r.json?.access_token) return loginPage(env, request, s, st, errText(r.json, t(V(st).locale).codeFailed, V(st).locale))
      return signedIn(env, request, V(st), s, r.json)
    }

    // 2b. Google (GIS redirect mode). login_uri is the fixed registered URL. The ID token's nonce (SHA-256 of the
    // authorization's raw nonce) names the authorization; Core verifies the token against the RAW nonce, which only
    // this gateway holds (the token alone is not enough at Core). That authorization must be one this browser opened
    // (login-binding cookie), and g_csrf_token double-submit is checked.
    if (url.pathname === "/authorize/google" && request.method === "POST") {
      if (url.search) return blocked(V(), "google_post_query")
      if (!googleWebClientId(env.GOOGLE_WEB_CLIENT_ID)) return expired(V(), "google_not_configured")
      const nonce = unverifiedIdTokenNonce(f("credential"))
      const s = nonce ? await env.OAUTH_KV.get(`gnonce:${nonce}`) : null
      if (!browserOpened(request, env.PUBLIC_URL, s)) return expired(V(), "google_binding_missing")
      const st = await getState(env, s)
      if (!st || !st.google_nonce || (await sha256hex(st.google_nonce)) !== nonce) return expired(V(st), "google_nonce_mismatch")
      const csrfBody = f("g_csrf_token"), csrfCookie = readCookie(request, "g_csrf_token")
      if (!csrfBody || csrfBody !== csrfCookie) return loginPage(env, request, s!, st, t(V(st).locale).googleUnverified)
      const r = await core(env, request, "/sedra/app/auth/google", { body: { id_token: f("credential"), nonce: st.google_nonce, device_name: DEVICE_NAME } })
      if (!r.ok || !r.json?.access_token) return loginPage(env, request, s!, st, errText(r.json, t(V(st).locale).googleFailed, V(st).locale))
      await burnProviderNonces(env, s!, st)
      return signedIn(env, request, V(st), s!, r.json)
    }

    // 2c. Sign in with Apple (form_post with id_token; nonce bound to this authorization). The posted state must be
    // an authorization this browser opened (login-binding cookie): a token replayed into another browser is refused.
    if (url.pathname === "/authorize/apple" && request.method === "POST") {
      const s = f("state")
      if (!appleServicesId(env.APPLE_SERVICES_ID)) return expired(V(), "apple_not_configured")
      if (!browserOpened(request, env.PUBLIC_URL, s)) return expired(V(), "apple_binding_missing")
      const st = await getState(env, s)
      if (!st || !st.apple_nonce) return expired(V(st), "apple_nonce_missing")
      // The person cancelled at Apple (or Apple reported an error): nothing to verify, Core is not called.
      if (f("error") || !f("id_token")) return loginPage(env, request, s, st, f("error") === "user_cancelled_authorize" ? t(V(st).locale).appleCancelled : t(V(st).locale).appleIncomplete)
      let fullName: string | undefined
      try { const u = JSON.parse(f("user") || "null"); fullName = [u?.name?.firstName, u?.name?.lastName].filter(Boolean).join(" ") || undefined } catch {}
      const r = await core(env, request, "/sedra/app/auth/apple", { body: { identity_token: f("id_token"), nonce: st.apple_nonce, full_name: fullName, device_name: DEVICE_NAME } })
      if (!r.ok || !r.json?.access_token) return loginPage(env, request, s, st, errText(r.json, t(V(st).locale).appleFailed, V(st).locale))
      await burnProviderNonces(env, s, st)
      return signedIn(env, request, V(st), s, r.json)
    }

    // 2d. Phone, only when Sedra enables merchant phone sign-in. ADR 0018: Core sends the SMS (same flow, limits and
    // global budget as every Sedra SMS); this page only collects a reCAPTCHA Enterprise token pair and an App Check
    // token (no Firebase Auth), and the code is checked by Core.
    if (url.pathname === "/authorize/phone" && request.method === "GET") {
      const s = url.searchParams.get("s"); const st = await getState(env, s)
      if (!st) return expired(V(), "state_not_found")
      const v = pageView(env, request, st, `/authorize/phone?s=${encodeURIComponent(s!)}`), T = t(v.locale)
      // Public reCAPTCHA Enterprise and App Check values from Core's merchant phone config (no Firebase Auth config).
      // No form unless the config is on and complete (fail closed).
      const cfg = (await core(env, request, "/sedra/app/auth/phone/config").catch(() => null))?.json
      const ac = cfg?.app_check?.web
      const web = cfg && cfg.status !== "off" && ac && cfg.recaptcha?.site_key
        ? { api_key: ac.api_key, app_id: ac.app_id, project_id: ac.project_id, app_check_site_key: ac.site_key, recaptcha_site_key: cfg.recaptcha.site_key }
        : null
      if (!web) return loginPage(env, request, s!, st, T.phoneUnavailable)
      return page(v, T.phoneLink, `<h1>${T.phoneLink}</h1>${clientHeader(st, v.locale)}
<div id="phone-app" data-api-key="${esc(web.api_key)}" data-app-id="${esc(web.app_id)}" data-project-id="${esc(web.project_id)}" data-app-check-key="${esc(web.app_check_site_key)}" data-site-key="${esc(web.recaptcha_site_key)}"></div>
<form id="pf" method="post" action="/authorize/phone/start"><input type="hidden" name="s" value="${esc(s)}">${csrfField(st)}
<input type="hidden" name="recaptcha_token"><input type="hidden" name="assessment_token"><input type="hidden" name="app_check">
<label for="pn">${T.mobile}</label><input id="pn" name="phone" type="tel" autocomplete="tel" placeholder="+973 3XXX XXXX" dir="ltr" required>
<button type="submit">${T.sendCodeBtn}</button><p id="perr" class="kv" role="alert" style="color:var(--err)"></p></form>
${FIREBASE_SCRIPTS.map((src) => `<script src="${src}" crossorigin="anonymous"></script>`).join("")}<script src="https://www.google.com/recaptcha/enterprise.js?render=${encodeURIComponent(web.recaptcha_site_key)}"></script><script src="/authorize/phone.js"></script>`, { scripts: "phone", head: "" })
    }
    if (url.pathname === "/authorize/phone.js") {
      return new Response(PHONE_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } })
    }
    if (url.pathname === "/authorize/phone/start" && request.method === "POST") {
      const fs = await formState(); if (!fs) return formRefused()
      const { s, st } = fs
      const v = V(st), T = t(v.locale)
      const appCheck = f("app_check").slice(0, 4000)
      // The SMS language follows the page (ar/en).
      const r = await core(env, request, "/sedra/app/auth/phone/start", {
        body: { phone: f("phone").slice(0, 32), locale: v.locale, recaptcha: { token: f("recaptcha_token").slice(0, 4000), assessment_token: f("assessment_token").slice(0, 4000) || undefined, version: "enterprise", client: "web" } },
        headers: appCheck ? { "x-firebase-appcheck": appCheck } : {},
      })
      if (!r.ok || !r.json?.verification_id) return loginPage(env, request, s, st, errText(r.json, T.phoneSendFailed, v.locale))
      return page(v, T.codeTitle, `<h1>${T.codeTitle}</h1>${clientHeader(st, v.locale)}<p>${T.sentSms(esc(r.json.phone_masked ?? ""))}</p>
<form method="post" action="/authorize/phone"><input type="hidden" name="s" value="${esc(s)}">${csrfField(st)}<input type="hidden" name="verification_id" value="${esc(r.json.verification_id)}"><input type="hidden" name="app_check" value="${esc(appCheck)}">
<label for="pc">${T.code}</label><input id="pc" name="code" type="text" inputmode="numeric" maxlength="6" pattern="[0-9]{6}" autocomplete="one-time-code" dir="ltr" required>
<button type="submit">${T.signIn}</button></form>`)
    }
    if (url.pathname === "/authorize/phone" && request.method === "POST") {
      const fs = await formState(); if (!fs) return formRefused()
      const { s, st } = fs
      const appCheck = f("app_check").slice(0, 4000)
      const r = await core(env, request, "/sedra/app/auth/phone/verify", { body: { verification_id: f("verification_id").slice(0, 64), code: f("code").slice(0, 10), device_name: DEVICE_NAME }, headers: appCheck ? { "x-firebase-appcheck": appCheck } : {} })
      if (!r.ok || !r.json?.access_token) return loginPage(env, request, s, st, errText(r.json, t(V(st).locale).phoneFailed, V(st).locale))
      return signedIn(env, request, V(st), s, r.json)
    }

    // 3. Consent (signed-in session required; CSRF token bound to the authorization, the session and the person).
    if (url.pathname === "/authorize/consent" && request.method === "GET") {
      const s = url.searchParams.get("s"); const st = await getState(env, s)
      if (!st) return expired(V(), "state_not_found")
      // Validated with Sedra Core now: revoked sessions, deleted accounts and identity changes end here.
      const sess = await sessionToken(env, request, { validate: true })
      if (sess === "unavailable") return unavailable(V(st), "core_session_unreachable")
      if (!sess) return loginPage(env, request, s!, st)
      if (st.sid !== sess.sid || st.user_id !== sess.user_id) { st.sid = sess.sid; st.user_id = sess.user_id; await putState(env, s!, st) }
      return consentPage(env, request, s!, st, sess)
    }
    if (url.pathname === "/authorize/consent" && request.method === "POST") {
      const fs = await formState()
      if (!fs) {
        // A repeat of an approval that already went through (double tap, browser re-submit): the same outcome, for the
        // same browser session only. Never a second code or a second connection.
        if (!csrfMismatch && f("decision") !== "deny") { const again = await repeatedApproval(env, request, f("s"), f("csrf")); if (again) return again }
        return formRefused()
      }
      const { s, st } = fs
      if (f("decision") === "deny") {
        await env.OAUTH_KV.delete(`authz:${s}`)
        return denyRedirect(st.oauthReq)
      }
      // Re-validated with Sedra Core before approving; must be the same session and person that saw the page.
      const sess = await sessionToken(env, request, { validate: true })
      if (sess === "unavailable") return unavailable(V(st), "core_session_unreachable")
      if (!sess || st.sid !== sess.sid || !st.user_id || st.user_id !== sess.user_id) return loginPage(env, request, s, st, t(V(st).locale).signInAgain)
      const tenant = f("tenant")
      const access = f("access") === "assistant" ? "assistant" : "read_only"
      // Read only never carries a write permission, whatever the form posted (the page only greys them out with CSS);
      // Core intersects with the access level again.
      const scopes = scopesForAccess(access, (form?.getAll("scope") ?? []).map(String))
      // Nothing ticked (for this access level): ask again. Never send an empty or missing list, which an older Core
      // widened to every permission of the access level; Core now refuses it too (no_scopes).
      if (!scopes.length) return consentPage(env, request, s, st, sess, t(V(st).locale).noScopes, 400)
      // Claim the authorization atomically before Core creates anything: a double submit gets nothing.
      if (!(await claimAuthorization(env.AUTHZ_CLAIM, s))) return (await repeatedApproval(env, request, s, f("csrf"))) ?? expired(V(st), "already_claimed")
      await env.OAUTH_KV.delete(`authz:${s}`)
      const r = await core(env, request, "/sedra/app/ai/authorizations", {
        cimd: cimdOf(st),
        token: sess.access,
        body: {
          tenant, access,
          scopes, intersect_scopes: true,
          expires_in_days: Math.min(365, Math.max(1, Number(f("days")) || 90)),
          client: { name: st.client.name ?? undefined, client_id: st.client.client_id, redirect_uri: st.oauthReq.redirectUri },
          // Default: replace the person's earlier connection(s) of this same assistant in this business (Core decides
          // which, and revokes them only when the new one is activated). "add" keeps them: an explicit choice.
          connection_mode: f("connection") === "add" ? "add" : "replace",
          // The same authorization never creates two connections: Core returns the same one for the same key.
          idempotency_key: await sha256hex(`mcp-authz:${s}`),
          // The connection stays pending (cannot authenticate) until the assistant exchanges the code (token endpoint).
          activate_on_exchange: true,
        },
      }).catch(() => null)
      if (!r?.ok || !r.json?.token) {
        // Nothing was created: give the authorization back so the person can correct and retry.
        await putState(env, s, st)
        await releaseAuthorization(env.AUTHZ_CLAIM, s)
        if (r?.status === 401) { await endSession(env, request, sess.sid); return loginPage(env, request, s, st, t(V(st).locale).signInAgain) }
        if (!r || r.status >= 500) return unavailable(V(st), "core_authorize_5xx")
        return consentPage(env, request, s, st, sess, errText(r.json, t(V(st).locale).notAccepted, V(st).locale))
      }
      const conn = r.json.connection
      const pending = conn?.status === "pending" ? { id: String(conn.id), name: String(conn.name ?? st.client.name ?? "AI assistant"), authz: s } : undefined
      const done = await complete(env, V(st), st, r.json.token, `${st.client.name ?? "AI assistant"} · ${conn.tenant.name}`, pending)
      if (done.ok) return approved(env, request, V(st), s, st, sess, done.response)
      await recordOutcome(env.AUTHZ_CLAIM, s, await sealSession({ v: 1, failed: true, at: Date.now() }, env.SESSION_ENCRYPTION_KEY)).catch(() => null)
      // Core approved but the OAuth grant could not be completed: disconnect the new connection again.
      await core(env, request, `/sedra/app/businesses/${encodeURIComponent(conn.tenant.id)}/ai/connections/${encodeURIComponent(conn.id)}/revoke`, { method: "POST", body: {}, token: sess.access }).catch(() => null)
      return done.response
    }

    // After Allow: "Connected, returning to the assistant", then on to its redirect URI (see approved()).
    if (url.pathname === "/authorize/done" && request.method === "GET") {
      const s = url.searchParams.get("s") ?? ""
      const o = await approvedOutcome(env, request, s, null)
      if (!o) return expired(V(), "done_not_found")
      return donePage(pageView(env, request, { ui_locale: o.rec.locale }), o.rec, o.exchanged ? "connected" : "continue")
    }

    // Sign out: a same-origin POST with the authorization's CSRF token. Revokes the Sedra session too.
    if (url.pathname === "/authorize/signout") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } })
      const fs = await formState(); if (!fs) return formRefused()
      const sid = readCookie(request, sessionCookieName(env.PUBLIC_URL))
      if (sid && /^[A-Za-z0-9_-]{30,64}$/.test(sid)) await endSession(env, request, sid, await loadSession(env, sid))
      const headers = new Headers({ location: `/authorize/resume?s=${encodeURIComponent(fs.s)}`, "cache-control": "no-store" })
      headers.append("set-cookie", sessionCookie(env.PUBLIC_URL, "", 0))
      // "Not you?" continues the same authorization with another account: re-bind provider sign-in, but only when
      // this browser's own session was the one consenting to it (same-origin post, CSRF token, matching session).
      if (sid && fs.st.sid === sid) headers.append("set-cookie", loginStateCookie(env.PUBLIC_URL, loginStates(request, env.PUBLIC_URL), fs.s))
      return new Response(null, { status: 303, headers })
    }
    if (url.pathname === "/authorize/resume") {
      const s = url.searchParams.get("s"); const st = await getState(env, s)
      if (!st) return expired(V(), "state_not_found")
      return loginPage(env, request, s!, st)
    }

    // Alternative: one-time connect code (from the Sedra app) or a developer credential.
    // POST /authorize with state_id is the earlier form of the same request (kept; it now needs the CSRF token too).
    if ((url.pathname === "/authorize/code" || url.pathname === "/authorize") && request.method === "POST") {
      const fs = (await formState("s")) ?? (await formState("state_id")); if (!fs) return formRefused()
      const { s, st } = fs
      const code = f("code"), token = f("token")
      if (!code && !isFouladToken(token)) return loginPage(env, request, s, st, t(V(st).locale).enterCode)
      // Claim the authorization first (atomically): a code or credential completes it at most once.
      if (!(await claimAuthorization(env.AUTHZ_CLAIM, s))) return expired(V(st), "already_claimed")
      await env.OAUTH_KV.delete(`authz:${s}`)
      let tokenToUse = token
      if (code) {
        const r = await core(env, request, "/sedra/agent/connect/redeem", { body: { code, client_name: st.client.name ?? undefined } })
        if (!r.ok || !r.json?.token) { await putState(env, s, st); await releaseAuthorization(env.AUTHZ_CLAIM, s); return loginPage(env, request, s, st, errText(r.json, t(V(st).locale).codeInvalid, V(st).locale)) }
        tokenToUse = r.json.token
      }
      return (await complete(env, V(st), st, tokenToUse)).response
    }

    return new Response("Not found", { status: 404 })
  },
}

/**
 * Completes the OAuth grant with the Sedra credential. A pending connection (consent with activate_on_exchange)
 * cannot call Sedra yet, so its identity comes from Core's answer; it is activated when the code is exchanged
 * (index.ts, tokenExchangeCallback). Any other credential (connect code, developer key) is checked with Sedra now.
 */
async function complete(env: Env, v: Ui, st: AuthzState, apiToken: string, label?: string, pending?: { id: string; name: string; authz: string }): Promise<{ ok: boolean; response: Response }> {
  let actor: { id: string; name?: string }
  if (pending) actor = { id: pending.id, name: pending.name }
  else {
    try {
      actor = (await new FouladApi(env.FOULAD_API_URL, apiToken).catalog()).actor
    } catch {
      return { ok: false, response: fail(v, "credential_rejected", "credential_catalog_refused", 401) }
    }
  }
  try {
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: st.oauthReq,
      // Signed (grant-id.ts): a token naming another connection id is refused before any lookup.
      userId: await signedUserId(env.SESSION_ENCRYPTION_KEY, actor.id),
      metadata: { label: label ?? actor.name ?? actor.id },
      scope: grantableScopes(st.oauthReq.scope),
      props: { apiToken, actorId: actor.id, actorName: actor.name, ...(pending ? { activation: "pending", authz: pending.authz } : {}) },
    })
    return { ok: true, response: Response.redirect(redirectTo, 302) }
  } catch {
    return { ok: false, response: fail(v, "incomplete", "oauth_grant_failed", 500) }
  }
}
