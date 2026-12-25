/**
 * Server-rendered HTML of the authorization pages (sign-in, consent, errors) in the Midad design family: Figtree for
 * Latin, Tajawal for Arabic, black and white. English and Arabic (dir="rtl"). Pure: no Worker bindings.
 *
 * The pages run no script of their own (CSP script-src is 'none', or the exact provider script URLs on the sign-in
 * page). Interactive behaviour is CSS only: permission categories are <details>, and "Read only" greys out the
 * write permissions with :has(). The server never relies on that: it drops write permissions under read only.
 */
import { appleJsUrl, csp, errorRef, GOOGLE_GSI, referrerPolicy, type ClientIdentity, type Locale, type PageScripts } from "./security"
import { dirOf, groupOf, GROUP_ORDER, langCookie, own, t, type Group } from "./i18n"

export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)

/** What a page needs to know about the request: the public origin and the page language. */
export type View = {
  publicUrl: string
  locale: Locale
  /** Same page in the other language (GET pages only), or null to hide the language switch. */
  switchHref?: string | null
  /** The language was chosen explicitly (?lang=): remember it. */
  rememberLang?: boolean
}
export type PageOpts = { scripts?: PageScripts; status?: number; headers?: HeadersInit; head?: string }

const originOf = (publicUrl: string) => new URL(publicUrl).origin

export function securityHeaders(v: Pick<View, "publicUrl" | "locale">, scripts: PageScripts): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": csp(scripts, originOf(v.publicUrl), v.locale),
    "x-frame-options": "DENY",
    "referrer-policy": referrerPolicy(scripts),
    "x-content-type-options": "nosniff",
    "content-language": v.locale,
    vary: "Accept-Language, Cookie",
  }
}

const CSS = `
:root{--bg:#f7f7f8;--card:#fff;--line:#e4e4e7;--line-strong:#d4d4d8;--muted:#52525b;--soft:#71717a;--ink:#09090b;--black:#000;--err:#b91c1c;--err-bg:#fef2f2;color-scheme:light}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font-family:Figtree,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;line-height:1.55;font-size:1rem}
:lang(ar) body,body:lang(ar){font-family:Tajawal,Figtree,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;line-height:1.7}
a{color:inherit;text-underline-offset:.2em}
:focus-visible{outline:2px solid var(--black);outline-offset:2px;border-radius:.375rem}
.shell{min-height:100vh;display:flex;flex-direction:column;align-items:center;padding:1rem 1rem 2rem}
@media (min-width:640px){.shell{justify-content:center;padding:2.5rem 1.5rem}}
.top{width:100%;max-width:30rem;display:flex;align-items:center;justify-content:space-between;gap:1rem;min-height:44px}
.brand{display:inline-flex;align-items:center;gap:.6rem;color:var(--ink);text-decoration:none;font-weight:600;font-size:1.25rem;letter-spacing:-.02em;font-family:Figtree,ui-sans-serif,system-ui,sans-serif}.brand img{width:34px;height:auto}
.lang{display:inline-flex;align-items:center;min-height:44px;padding:0 .875rem;border:1px solid var(--line-strong);border-radius:999px;background:var(--card);color:var(--ink);text-decoration:none;font-size:.875rem;font-weight:500}
.lang:hover{border-color:var(--ink)}
.lang[lang=ar]{font-family:Tajawal,system-ui,sans-serif}.lang[lang=en]{font-family:Figtree,system-ui,sans-serif}
.card{width:100%;max-width:30rem;margin-top:1rem;padding:1.5rem 1.25rem;background:var(--card);border:1px solid var(--line);border-radius:1rem;box-shadow:0 1px 2px rgb(0 0 0/.04),0 8px 24px -12px rgb(0 0 0/.08)}
@media (min-width:640px){.card{padding:2rem}}
h1{font-weight:700;font-size:1.375rem;line-height:1.3;letter-spacing:-.015em;margin:0}
:lang(ar) h1{letter-spacing:0}
h2{font-size:.8125rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:1.75rem 0 .5rem}
:lang(ar) h2{text-transform:none;letter-spacing:0;font-size:.9375rem;color:var(--ink)}
p{margin:.5rem 0 0;font-size:.9375rem;color:var(--muted)}
.lead{font-size:1rem;color:var(--muted)}
.kv{font-size:.8125rem;color:var(--soft);overflow-wrap:anywhere}
code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.8125rem;overflow-wrap:anywhere}
.id{margin-top:1rem;padding:.75rem .875rem;border:1px solid var(--line);border-radius:.75rem;font-size:.9375rem;color:var(--ink);overflow-wrap:break-word;background:#fafafa}
.id.unverified{border-style:dashed}.id .host{overflow-wrap:anywhere;color:var(--muted)}.id .sub{display:block;margin-top:.25rem;font-size:.75rem;color:var(--soft)}
.badge{display:inline-block;padding:.05rem .5rem;border-radius:999px;background:var(--black);color:#fff;font-size:.75rem;font-weight:600;vertical-align:1px}
label{display:block;margin-top:1rem;font-weight:500;font-size:.9375rem;color:var(--ink)}
input[type=text],input[type=email],input[type=password],input[type=tel],select{display:block;width:100%;min-height:48px;margin-top:.375rem;padding:.625rem .875rem;font:inherit;font-size:1rem;color:var(--ink);border:1px solid var(--line-strong);border-radius:.75rem;background:#fff}
input[type=text]:focus,input[type=email]:focus,input[type=password]:focus,input[type=tel]:focus,select:focus{outline:none;border-color:var(--black);box-shadow:0 0 0 1px var(--black)}
input[type=checkbox],input[type=radio]{accent-color:var(--black);width:1.125rem;height:1.125rem;margin:.2rem 0 0;flex:none}
.opt{display:flex;gap:.75rem;align-items:flex-start;margin-top:.5rem;padding:.75rem .875rem;min-height:48px;border:1px solid var(--line);border-radius:.75rem;font-weight:500;cursor:pointer;background:#fff}
.opt:hover{border-color:var(--line-strong)}
.opt:has(input:checked){border-color:var(--black);box-shadow:inset 0 0 0 1px var(--black)}
.opt:has(input:focus-visible){outline:2px solid var(--black);outline-offset:2px}
.opt small{display:block;margin-top:.125rem;font-weight:400;font-size:.8125rem;color:var(--soft)}
.opt.disabled{opacity:.55;cursor:not-allowed}
button,a.button{display:inline-flex;text-decoration:none;box-sizing:border-box;align-items:center;justify-content:center;margin-top:1.25rem;width:100%;min-height:48px;padding:0 1.25rem;border:1px solid var(--black);border-radius:999px;background:var(--black);color:#fff;font:inherit;font-weight:600;font-size:1rem;cursor:pointer}
button:hover{background:#27272a}
button:disabled{opacity:.45;cursor:not-allowed}
button.ghost{background:#fff;color:var(--ink);border-color:var(--line-strong)}button.ghost:hover{background:#f4f4f5;border-color:var(--ink)}
button.link{all:unset;cursor:pointer;color:var(--ink);text-decoration:underline;text-underline-offset:.2em;font-size:.875rem;min-height:44px;display:inline-flex;align-items:center;padding:0 .25rem}
button.link:focus-visible{outline:2px solid var(--black);outline-offset:2px}
.row{display:flex;gap:.75rem}.row button{flex:1}
.sep{display:flex;align-items:center;gap:.75rem;margin:1.5rem 0 0;color:var(--soft);font-size:.8125rem}.sep:before,.sep:after{content:"";flex:1;border-top:1px solid var(--line)}
.who{display:flex;justify-content:space-between;align-items:center;gap:.5rem;margin-top:1rem;padding-top:.75rem;border-top:1px solid var(--line);font-size:.875rem;color:var(--muted)}.who form{margin:0}.who button{margin:0;width:auto}
ul.plain{margin:.5rem 0 0;padding-inline-start:1.1rem;font-size:.875rem;color:var(--muted)}ul.plain li+li{margin-top:.375rem}
.err{margin-top:1rem;padding:.75rem .875rem;border-radius:.75rem;background:var(--err-bg);color:var(--err);font-weight:500;font-size:.9375rem}
.foot{margin:1.5rem 0 0;font-size:.8125rem;color:var(--muted)}.foot a{text-decoration:none;display:inline-block;padding:.5rem .25rem}.foot a:hover{text-decoration:underline}.foot a+a{margin-inline-start:.75rem}
details>summary{cursor:pointer}
.more{margin-top:1.25rem}.more>summary{font-size:.875rem;color:var(--muted);min-height:44px;display:flex;align-items:center}
/* provider buttons: same width, height and pill shape; each brand renders its own logo and label */
.prov{display:flex;flex-direction:column;align-items:center;gap:.75rem;margin-top:1.5rem}
.prov .g_id_signin,.prov #appleid-signin{width:320px;max-width:100%;height:40px}
.prov #appleid-signin{cursor:pointer}
/* consent */
.access .opt{align-items:flex-start}.access .opt strong{display:block;font-weight:600}
.grp{margin-top:.5rem;border:1px solid var(--line);border-radius:.75rem;background:#fff}
.grp>summary{list-style:none;display:flex;align-items:center;gap:.75rem;min-height:52px;padding:.5rem .875rem;font-weight:600;font-size:.9375rem}
.grp>summary::-webkit-details-marker{display:none}
.grp>summary:after,.more>summary:before,.tech>summary:before{content:"";flex:none;width:.45rem;height:.45rem;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(45deg) translateY(-2px);margin-inline-start:.25rem;transition:transform .15s}
.more>summary:before,.tech>summary:before{margin-inline:0 .75rem}
.grp[open]>summary:after,.more[open]>summary:before,.tech[open]>summary:before{transform:rotate(225deg) translateY(-2px)}
.more>summary,.tech>summary{list-style:none}.more>summary::-webkit-details-marker,.tech>summary::-webkit-details-marker{display:none}
.grp>summary:focus-visible{outline-offset:-2px;border-radius:.75rem}
.gname{flex:1}
.chips{display:flex;gap:.375rem}
.chip{display:inline-block;padding:.05rem .5rem;border:1px solid var(--line-strong);border-radius:999px;font-size:.75rem;font-weight:500;color:var(--muted)}
.chip.w{border-color:var(--ink);color:var(--ink)}
.gbody{padding:0 .875rem .875rem}.gbody .opt:first-child{margin-top:0}
.perm .ro{display:none}
.lv{display:none}
.consent:has(input[name=access][value=assistant]:checked) .lv-assistant,.consent:has(input[name=access][value=read_only]:checked) .lv-read_only{display:block}
.areas{list-style:none;margin:.5rem 0;padding:0;border:1px solid var(--line);border-radius:.75rem;background:#fff}
.areas li{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.25rem .75rem;padding:.5rem .875rem;font-size:.875rem}
.areas li+li{border-top:1px solid var(--line)}
.areas .an{font-weight:600}
.covers{list-style:none;margin:.375rem 0 0;padding:0;font-size:.75rem;color:var(--muted)}
.covers li{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem .5rem;padding:.125rem 0}
.covers .an{font-weight:600;color:var(--ink)}
.n{display:inline-block;padding:.05rem .5rem;border:1px solid var(--line-strong);border-radius:999px;font-size:.75rem;color:var(--muted)}
.n.w{border-color:var(--ink);color:var(--ink)}.n.a{border-style:dashed;border-color:var(--ink);color:var(--ink)}
.cap{margin-top:.5rem}
.ronote{display:none}
.tech{margin-top:1rem}.tech>summary{font-size:.875rem;color:var(--muted);min-height:44px;display:flex;align-items:center}
.techlist{list-style:none;margin:.25rem 0 0;padding:0;font-size:.8125rem;color:var(--muted)}.techlist li{display:flex;flex-wrap:wrap;gap:.25rem .75rem;justify-content:space-between;padding:.375rem 0;border-top:1px solid var(--line)}
.consent:has(input[name=access][value=read_only]:checked) .perm.w .live{display:none}
.consent:has(input[name=access][value=read_only]:checked) .perm.w .ro{display:flex;opacity:.5;cursor:not-allowed;background:#fafafa;border-style:dashed}
.consent:has(input[name=access][value=read_only]:checked) .chip.w{opacity:.5;text-decoration:line-through;border-color:var(--line-strong);color:var(--soft)}
.consent:has(input[name=access][value=read_only]:checked) .techlist li.w{opacity:.5;text-decoration:line-through}
.consent:has(input[name=access][value=read_only]:checked) .ronote{display:block}
.consent:has(input[name=access][value=read_only]:checked) .untick{display:none}
/* errors */
.ref{margin-top:1.25rem;padding:.75rem .875rem;border:1px solid var(--line);border-radius:.75rem;background:#fafafa;font-size:.8125rem;color:var(--muted)}
.ref strong{display:block;color:var(--ink);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9375rem;letter-spacing:.04em;user-select:all}
.mark{display:inline-flex;align-items:center;justify-content:center;width:2.5rem;height:2.5rem;margin-bottom:1rem;border-radius:999px;border:1.5px solid var(--ink);font-weight:700}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`

/** A Sedra page. `head` goes into <head> (provider meta tags and scripts); the body is the card's content. */
export function page(v: View, title: string, body: string, o: PageOpts = {}) {
  const T = t(v.locale)
  const headers = new Headers(securityHeaders(v, o.scripts ?? "none"))
  new Headers(o.headers ?? {}).forEach((val, k) => headers.append(k, val))
  if (v.rememberLang) headers.append("set-cookie", langCookie(v.publicUrl, v.locale))
  const sw = v.switchHref ? `<a class="lang" href="${esc(v.switchHref)}" lang="${T.switchToLang}" hreflang="${T.switchToLang}" aria-label="${esc(T.switchLabel)}">${esc(T.switchTo)}</a>` : ""
  return new Response(
    `<!doctype html><html lang="${v.locale}" dir="${dirOf(v.locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<link rel="icon" href="https://media.sedra.one/media/brand/sedra-logo-180.png"><link rel="preconnect" href="https://fonts.bunny.net">
<link rel="stylesheet" href="https://fonts.bunny.net/css?family=figtree:400,500,600,700|tajawal:400,500,700&display=swap">
<style>${CSS}</style>${o.head ?? ""}</head><body><div class="shell"><header class="top"><a class="brand" href="https://sedra.one/" dir="ltr"><img src="https://media.sedra.one/media/brand/sedra-icon-transparent-512.png" alt="" width="34" height="35">Sedra</a>${sw}</header>
<main class="card">${body}</main><footer class="foot"><a href="https://sedra.one/privacy">${T.privacy}</a><a href="https://sedra.one/terms">${T.terms}</a><a href="https://sedra.one/support">${T.support}</a></footer></div></body></html>`,
    { status: o.status ?? 200, headers }
  )
}

/* ------------------------------------------------------------ errors */

export type ErrorKind = "expired" | "blocked" | "unavailable" | "not_configured" | "invalid_request" | "unsupported_redirect" | "credential_rejected" | "incomplete" | "cannot_continue"

/**
 * An error page with a meaningful, safe message and a random reference. The reference and the reason (a fixed
 * code chosen by the caller, never a token or a request value) are logged together, so support can find the case
 * in the Workers logs. `detail` is shown escaped and must be safe for the person to read (no state or tokens).
 */
export function errorPage(v: View, kind: ErrorKind, o: { reason: string; status: number; detail?: string | null; path?: string }) {
  const T = t(v.locale)
  const ref = errorRef()
  console.log(JSON.stringify({ event: "mcp_authorize_error", ref, kind, reason: o.reason, status: o.status, path: o.path ?? null }))
  const text: Record<ErrorKind, [string, string, boolean]> = {
    expired: [T.expiredTitle, T.expiredBody, true],
    blocked: [T.blockedTitle, T.blockedBody, true],
    unavailable: [T.unavailableTitle, T.unavailableBody, false],
    not_configured: [T.notConfiguredTitle, T.notConfiguredBody, false],
    invalid_request: [T.invalidTitle, T.invalidBody, true],
    unsupported_redirect: [T.redirectTitle, T.redirectBody, true],
    credential_rejected: [T.credentialTitle, T.credentialBody, true],
    incomplete: [T.incompleteTitle, T.incompleteBody, true],
    cannot_continue: [T.cannotTitle, T.cannotBody, false],
  }
  const [title, body, again] = text[kind]
  const detail = o.detail ? `<details class="tech"><summary>${T.technical}</summary><p class="kv" dir="auto">${esc(String(o.detail).slice(0, 300))}</p></details>` : ""
  return page({ ...v, switchHref: null }, title, `<div class="mark" aria-hidden="true">!</div><h1>${title}</h1><p class="lead">${body}${again ? ` ${T.startAgain}` : ""}</p>${detail}
<p class="ref">${T.ref}<strong dir="ltr" data-ref>${ref}</strong>${T.refHelp}</p>`, { status: o.status })
}

/* ------------------------------------------------------------ client identity */

/**
 * Who is asking. The primary line is what can be checked: the verified CIMD domain, the CIMD host, or the redirect
 * host. A self-declared name is never the heading and is labelled as provided by the app. No client logos or links.
 */
export function clientHeader(st: { oauthReq: { redirectUri: string }; client: ClientIdentity }, locale: Locale = "en") {
  const T = t(locale)
  let host = ""
  try { host = new URL(st.oauthReq.redirectUri).host || st.oauthReq.redirectUri } catch {}
  const c = st.client
  const h = `<bdi dir="ltr">${esc(host)}</bdi>`
  const name = c.name ? `<p class="kv">${T.nameByApp} <strong><bdi>${esc(c.name)}</bdi></strong></p>` : ""
  const primary = c.verified_domain
    ? `<p class="id"><span class="badge">${T.verified}</span> <strong>${esc(c.verified_platform ?? c.verified_domain)}</strong> <span class="host" dir="ltr">${esc(c.verified_domain)}</span><span class="sub">${T.verifiedSub}</span></p>`
    : c.metadata_host
      ? `<p class="id unverified">${T.unverifiedAt} <span class="host" dir="ltr">${esc(c.metadata_host)}</span><span class="sub">${T.cimd}</span></p>`
      : `<p class="id unverified">${T.unverifiedSelf(h)}</p>`
  const loopback = c.redirect_loopback ? `<p class="kv">${T.loopback}</p>` : ""
  return `<p class="lead">${T.appWants}</p>${primary}${name}<p class="kv">${T.returnsTo} <code dir="ltr">${esc(host)}</code></p>${loopback}`
}

/* ------------------------------------------------------------ provider buttons */

export type Providers = {
  google?: { clientId: string; loginUri: string; nonce: string } | null
  apple?: { servicesId: string; redirectUri: string; state: string; nonce: string } | null
}
/**
 * Google and Apple buttons in the page language, the same size (320 x 40) and pill shape, white with an outline.
 * Each brand draws its own logo and label (Google: GIS button with data-locale; Apple: the locale's JS file).
 */
export function providerButtons(locale: Locale, p: Providers): { head: string; body: string; scripts: PageScripts } {
  const g = p.google, a = p.apple
  const head = `${g ? `<script src="${GOOGLE_GSI}" async></script>` : ""}${a ? `<meta name="appleid-signin-client-id" content="${esc(a.servicesId)}"><meta name="appleid-signin-scope" content="name email"><meta name="appleid-signin-redirect-uri" content="${esc(a.redirectUri)}"><meta name="appleid-signin-state" content="${esc(a.state)}"><meta name="appleid-signin-nonce" content="${esc(a.nonce)}"><meta name="appleid-signin-use-popup" content="false"><script src="${appleJsUrl(locale)}" async></script>` : ""}`
  const body = g || a ? `<div class="prov">${g ? `<div id="g_id_onload" data-client_id="${esc(g.clientId)}" data-ux_mode="redirect" data-login_uri="${esc(g.loginUri)}" data-nonce="${esc(g.nonce)}" data-auto_prompt="false"></div><div class="g_id_signin" data-type="standard" data-theme="outline" data-size="large" data-shape="pill" data-text="continue_with" data-logo_alignment="center" data-width="320" data-locale="${locale}"></div>` : ""}${a ? `<div id="appleid-signin" data-mode="center-align" data-type="continue" data-color="white" data-border="true" data-border-radius="50" data-width="320" data-height="40"></div>` : ""}</div>` : ""
  return { head, body, scripts: g && a ? "google_apple" : g ? "google" : a ? "apple" : "none" }
}

/* ------------------------------------------------------------ consent: access and permissions */

/** What a tool kind count means: view = reads, change = the assistant writes itself, approval = only creates a request a person approves. */
export type Cover = { area: string; read: number; write: number; approval: number }
type AccessLevel = { key: string; label?: { en?: string; ar?: string }; default?: boolean; role?: string; areas?: Cover[]; scopes?: ScopeInfo[] }
type ScopeInfo = { scope: string; en?: string; ar?: string; group?: string; covers?: Cover[] }

export function accessOptions(locale: Locale, access: AccessLevel[]) {
  const T = t(locale)
  const known: Record<string, [string, string]> = { read_only: [T.readOnly, T.readOnlyHelp], assistant: [T.assistant, T.assistantHelp] }
  return `<div class="access" role="radiogroup" aria-labelledby="h-access">${access.map((a) => {
    const [title, help] = own(known, a.key) ?? [(locale === "ar" ? a.label?.ar : a.label?.en) ?? a.label?.en ?? a.key, ""]
    const role = a.role ? own(T.roles, a.role) : undefined
    return `<label class="opt"><input type="radio" name="access" value="${esc(a.key)}" ${a.default ? "checked" : ""} required><span><strong>${esc(title)}</strong>${help ? `<small>${esc(help)}</small>` : ""}${role ? `<small>${esc(T.worksAs(role))}</small>` : ""}</span></label>`
  }).join("")}</div><details class="more cap"><summary>${T.capSummary}</summary><p class="kv">${T.capBody}</p></details>`
}

/** One line per area: "Finance and accounting  View 22  Change 4  Needs your approval 27" (zero kinds are left out). */
const coverChips = (T: ReturnType<typeof t>, c: Cover) =>
  [c.read ? `<span class="n">${T.kView} <bdi>${c.read}</bdi></span>` : "", c.write ? `<span class="n w">${T.kChange} <bdi>${c.write}</bdi></span>` : "", c.approval ? `<span class="n a">${T.kApprove} <bdi>${c.approval}</bdi></span>` : ""].join("")
const areaName = (T: ReturnType<typeof t>, area: string) => esc(own(T.areas, area) ?? area)

/**
 * "What the assistant can do": per access level (the selected one is shown, CSS :has), each area with how many things
 * the assistant can view, change itself, and only propose for your approval. Core computes the counts from the same
 * rules as the MCP tool list. Absent from an older Core: nothing is rendered.
 */
export function areaSummary(locale: Locale, access: AccessLevel[]) {
  const T = t(locale)
  const levels = access.filter((a) => a.areas?.length)
  if (!levels.length) return ""
  return `<h2>${T.coverH}</h2><p class="kv">${T.coverIntro}</p>${levels.map((a) => `<ul class="areas lv lv-${esc(a.key)}">${a.areas!.map((c) => `<li><span class="an">${areaName(T, c.area)}</span><span class="chips">${coverChips(T, c)}</span></li>`).join("")}</ul>`).join("")}`
}

/**
 * Permissions grouped into categories (<details>), in plain language. Reading permissions are plain checkboxes.
 * A write permission has two renderings: the real checkbox (Assistant) and a disabled, unticked stand-in shown
 * instead while Read only is selected (CSS :has). The real one keeps its state, so switching back to Assistant
 * restores it; the server ignores write permissions under read only either way. Scope identifiers are listed in a
 * collapsed "Technical details".
 */
export function permissionGroups(locale: Locale, scopes: ScopeInfo[], readScopes: Set<string>, levels: AccessLevel[] = []) {
  const T = t(locale)
  const groups = new Map<Group, ScopeInfo[]>()
  for (const x of scopes) {
    const g = groupOf(x.scope, x.group)
    groups.set(g, [...(groups.get(g) ?? []), x])
  }
  const desc = (x: ScopeInfo) => esc((locale === "ar" ? x.ar : x.en) || x.en || x.scope)
  // What this one permission opens up, per access level (Read only and Assistant differ: the role differs).
  const covers = (x: ScopeInfo) => {
    const per = levels.map((l) => [l.key, l.scopes?.find((s) => s.scope === x.scope)?.covers ?? []] as const).filter(([, c]) => c.length)
    return per.length ? per.map(([k, c]) => `<ul class="covers lv lv-${esc(k)}">${c.map((r) => `<li><span class="an">${areaName(T, r.area)}</span>${coverChips(T, r)}</li>`).join("")}</ul>`).join("") : ""
  }
  let i = 0
  const row = (x: ScopeInfo) => {
    const id = `sc-${i++}`
    if (readScopes.has(x.scope)) return `<label class="opt perm r" for="${id}"><input id="${id}" type="checkbox" name="scope" value="${esc(x.scope)}" checked><span>${desc(x)}${covers(x)}</span></label>`
    return `<div class="perm w"><label class="opt live" for="${id}"><input id="${id}" type="checkbox" name="scope" value="${esc(x.scope)}" checked><span>${desc(x)}<small>${T.needsAssistant}</small>${covers(x)}</span></label><label class="opt ro"><input type="checkbox" disabled data-scope="${esc(x.scope)}"><span>${desc(x)}<small>${T.offReadOnly}</small></span></label></div>`
  }
  const html = GROUP_ORDER.filter((g) => groups.has(g)).map((g) => {
    const items = groups.get(g)!
    const r = items.some((x) => readScopes.has(x.scope)), w = items.some((x) => !readScopes.has(x.scope))
    return `<details class="grp" data-group="${g}"><summary><span class="gname">${T.groups[g]}</span><span class="chips">${r ? `<span class="chip">${T.view}</span>` : ""}${w ? `<span class="chip w">${T.change}</span>` : ""}</span></summary><div class="gbody">${items.map(row).join("")}</div></details>`
  }).join("")
  const tech = `<details class="tech"><summary>${T.technical}</summary><p class="kv">${T.techIntro}</p><ul class="techlist">${scopes.map((x) => `<li class="${readScopes.has(x.scope) ? "r" : "w"}"><code dir="ltr">${esc(x.scope)}</code>${readScopes.has(x.scope) ? "" : `<span>${T.assistantOnly}</span>`}</li>`).join("")}</ul></details>`
  return `<p class="kv untick">${T.untick}</p><p class="kv ronote" role="note">${T.roNote}</p>${html}${tech}`
}
