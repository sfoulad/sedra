/**
 * Consent and sign-in pages: read only switches the write permissions off (CSS) and the server drops them, permission
 * categories, plain language with scope ids under "Technical details", English and Arabic (dir="rtl"), provider
 * buttons and CSP in the page language, and error pages with a logged reference and no secrets. Runs the real
 * authorize handler (bundled with esbuild) against an in-memory KV and a stubbed Sedra Core. Offline.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "consent-ui-"))
for (const m of ["authorize", "security", "i18n"]) await build({ entryPoints: [path.join(here, `../src/${m}.ts`)], bundle: true, format: "esm", platform: "neutral", outfile: path.join(dir, `${m}.mjs`), logLevel: "silent" })
const { authorizeHandler } = await import(pathToFileURL(path.join(dir, "authorize.mjs")).href)
const { appleJsUrl, csp, errorRef, scopesForAccess, sealSession } = await import(pathToFileURL(path.join(dir, "security.mjs")).href)
const { groupOf, negotiate, own, pickLocale } = await import(pathToFileURL(path.join(dir, "i18n.mjs")).href)

const PROD = "https://mcp.sedra.one"
const KEY = "k".repeat(40)
const S = "stateA0123456789abcdefgh"
const CSRF = "c".repeat(32)
const SID = "s".repeat(40)
const SECRET_ACCESS = "acc_SECRET_access_token_value"
const SECRET_REFRESH = "fos_rt_SECRET_refresh_value"

const info = (scope, en, ar, group) => ({ scope, en, ar, group })
const SCOPES = [
  info("platform:read", "See which businesses and features you can use", "عرض الأنشطة", "business"),
  info("catalog:read", "Read products, categories and prices", "قراءة المنتجات", "catalog"),
  info("catalog:write", "Create and edit products", "إنشاء المنتجات وتعديلها", "catalog"),
  info("orders:read", "Read orders", "قراءة الطلبات", "orders"),
  info("orders:write", "Update orders and shipping", "تحديث الطلبات", "orders"),
  info("promotions:read", "Read promotions", "قراءة العروض", "marketing"),
  info("storefront:write", "Edit the website draft", "تعديل مسودة الموقع", "website"),
  info("storefront:read", "Read the website", "قراءة الموقع", "website"),
  info("bookings:read", "Read bookings", "قراءة الحجوزات", "bookings"),
  info("inventory:read", "Read stock", "قراءة المخزون", "inventory"),
  info("customers:read", "Read customers", "قراءة العملاء", "customers"),
  info("reports:read", "Read reports", "قراءة التقارير", "reports"),
  info("memory:read", "Read the business workspace", "قراءة مساحة العمل", "workspace"),
]
const READ = SCOPES.filter((x) => x.scope.endsWith(":read"))
const options = {
  businesses: [{ tenant_id: "ten_1", name: "Shop One", can_authorize: true, role: "owner", existing_connections: [] }],
  access_levels: [
    { key: "read_only", label: { en: "Read only: reports, products, orders, website", ar: "قراءة فقط" }, default: true, scopes: READ },
    { key: "assistant", label: { en: "Assistant: drafts", ar: "مساعد" }, default: false, scopes: SCOPES },
  ],
  human_only: [{ en: "Payments need your approval.", ar: "المدفوعات تحتاج موافقتك." }],
}

const core = { authorizations: [], providers: ["google", "apple"], options: null }
globalThis.fetch = async (url, init) => {
  const u = String(url)
  const body = init?.body ? JSON.parse(init.body) : null
  if (u.endsWith("/sedra/app/auth/providers")) return Response.json({ providers: core.providers.map((id) => ({ id })), email: { available: true } })
  if (u.endsWith("/sedra/app/me")) return Response.json({ user: { id: "usr_1", name: "Sara" } })
  if (u.includes("/sedra/app/ai/authorization-options")) return Response.json(core.options ?? options)
  if (u.endsWith("/sedra/app/ai/authorizations")) { core.authorizations.push(body); return Response.json({ error: { code: "invalid_input", message: "stop here" } }, { status: 400 }) }
  return Response.json({})
}
function kv() {
  const m = new Map()
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v) }, delete: async (k) => { m.delete(k) }, _m: m }
}
const claims = []
const claim = { idFromName: (n) => n, get: (id) => ({ fetch: async (_u, init) => { claims.push({ id, method: init?.method ?? "GET" }); return new Response("claimed") } }) }
async function env(extra = {}) {
  const e = { OAUTH_KV: kv(), AUTHZ_CLAIM: claim, PUBLIC_URL: PROD, ANON_DAILY_PER_IP: "100000", ANON_DAILY_BUDGET: "100000", FOULAD_API_URL: "https://api.sedra.test", SESSION_ENCRYPTION_KEY: KEY,
    GOOGLE_WEB_CLIENT_ID: "123456789012-dummywebclientid000000000000000.apps.googleusercontent.com", APPLE_SERVICES_ID: "com.example.dummy.web", ...extra }
  await e.OAUTH_KV.put(`authz:${S}`, JSON.stringify({ oauthReq: { clientId: "c", redirectUri: "https://claude.ai/api/mcp/auth_callback", scope: [] }, client: { name: "Claude", client_id: "c", metadata_host: null, verified_domain: null, verified_platform: null, redirect_loopback: false }, csrf: CSRF, sid: SID, user_id: "usr_1" }))
  const now = Date.now()
  await e.OAUTH_KV.put(`sess:${SID}`, await sealSession({ refresh: SECRET_REFRESH, access: SECRET_ACCESS, access_exp: now + 120_000, user_id: "usr_1", created_at: now, seen_at: now }, KEY))
  return e
}
const cookie = `__Host-sedra_sid=${SID}`
const consent = async (e, headers = {}, q = "") => authorizeHandler.fetch(new Request(`${PROD}/authorize/consent?s=${S}${q}`, { headers: { cookie, ...headers } }), e)
const submit = (e, fields, headers = {}) => {
  const body = new URLSearchParams({ s: S, csrf: CSRF, tenant: "ten_1", decision: "approve", days: "90" })
  for (const [k, v] of fields) body.append(k, v)
  return authorizeHandler.fetch(new Request(`${PROD}/authorize/consent`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: PROD, "sec-fetch-site": "same-origin", cookie, ...headers }, body }), e)
}
/** Runs fn while capturing console.log lines. */
async function logs(fn) {
  const lines = [], orig = console.log
  console.log = (...a) => { lines.push(a.join(" ")) }
  try { return { result: await fn(), lines } } finally { console.log = orig }
}

test("read only (the default) greys out every write permission: a disabled, unticked stand-in replaces it (CSS :has)", async () => {
  const res = await consent(await env())
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.match(html, /<input type="radio" name="access" value="read_only" checked required>/)
  for (const w of ["catalog:write", "orders:write", "storefront:write"]) {
    // The real checkbox (Assistant) and, next to it, the read-only stand-in: disabled and never checked.
    const m = html.match(new RegExp(`<div class="perm w"><label class="opt live" for="(sc-\\d+)"><input id="\\1" type="checkbox" name="scope" value="${w}" checked>.*?</label><label class="opt ro"><input type="checkbox" disabled data-scope="${w}">`))
    assert.ok(m, `write permission ${w} has its read-only stand-in`)
  }
  assert.ok(!/<input type="checkbox" disabled[^>]*checked/.test(html), "a stand-in is never ticked")
  assert.ok(!/<input type="checkbox" disabled[^>]*name=/.test(html), "a stand-in is never submitted")
  // Read permissions are single, enabled checkboxes.
  for (const r of READ) assert.match(html, new RegExp(`<label class="opt perm r" for="sc-\\d+"><input id="sc-\\d+" type="checkbox" name="scope" value="${r.scope}" checked>`))
  // The CSS that switches writes off while Read only is checked (no script on the page).
  for (const rule of [
    ".consent:has(input[name=access][value=read_only]:checked) .perm.w .live{display:none}",
    ".consent:has(input[name=access][value=read_only]:checked) .perm.w .ro{display:flex;opacity:.5",
    ".perm .ro{display:none}",
  ]) assert.ok(html.includes(rule), rule)
  assert.match(html, /<form class="consent" method="post" action="\/authorize\/consent">/)
  assert.match(res.headers.get("content-security-policy"), /script-src 'none'/)
  assert.ok(!html.includes("<script"))
})

test("permissions are grouped into categories (<details>) in plain language; scope ids only under Technical details", async () => {
  const html = await (await consent(await env())).text()
  const groups = [...html.matchAll(/<details class="grp" data-group="([a-z]+)"><summary><span class="gname">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]])
  assert.deepEqual(groups, [["catalog", "Catalog"], ["inventory", "Inventory"], ["orders", "Orders"], ["customers", "Customers"], ["promotions", "Promotions"], ["reports", "Reports"], ["website", "Website"], ["bookings", "Bookings"], ["workspace", "Business memory and AI workforce"], ["operations", "Operations"]])
  assert.match(html, /data-group="catalog"><summary><span class="gname">Catalog<\/span><span class="chips"><span class="chip">View<\/span><span class="chip w">Change<\/span>/)
  assert.ok(html.includes("Read products, categories and prices"))
  // Visible text never shows the identifiers; they appear in attributes and in the collapsed Technical details only.
  const tech = html.match(/<details class="tech"><summary>Technical details<\/summary>.*?<\/details>/s)?.[0] ?? ""
  const visible = html.replace(tech, "").replace(/<[^>]+>/g, " ")
  for (const x of SCOPES) {
    assert.ok(!visible.includes(x.scope), `${x.scope} is not in the visible text`)
    assert.ok(tech.includes(`<code dir="ltr">${x.scope}</code>`), `${x.scope} is in Technical details`)
  }
  assert.ok(!/<details class="tech" open/.test(html))
})

test("the server ignores write permissions under read only, whatever the form posts", async () => {
  core.authorizations.length = 0
  const e = await env()
  const posted = ["catalog:read", "catalog:write", "orders:read", "orders:write", "storefront:write"]
  await submit(e, [["access", "read_only"], ...posted.map((s) => ["scope", s])])
  assert.equal(core.authorizations.length, 1)
  assert.deepEqual(core.authorizations[0].scopes, ["catalog:read", "orders:read"])
  assert.equal(core.authorizations[0].access, "read_only")
  assert.equal(core.authorizations[0].intersect_scopes, true)
  // A missing or unknown access level is read only too.
  await submit(await env(), [["access", "owner"], ["scope", "catalog:write"], ["scope", "reports:read"]])
  assert.deepEqual(core.authorizations[1], { ...core.authorizations[1], access: "read_only", scopes: ["reports:read"] })
  // Assistant keeps what was ticked.
  await submit(await env(), [["access", "assistant"], ...posted.map((s) => ["scope", s])])
  assert.deepEqual(core.authorizations[2].scopes, posted)
  // Pure helper.
  assert.deepEqual(scopesForAccess("read_only", ["a:write", "a:read", "a:read", "b:sensitive"]), ["a:read"])
  assert.deepEqual(scopesForAccess("assistant", ["a:write", "a:read", "a:read"]), ["a:write", "a:read"])
})

test("Arabic pages are right-to-left in Tajawal, from Accept-Language, ?lang= (remembered) or the assistant's ui_locales", async () => {
  const ar = await consent(await env(), { "accept-language": "ar-BH,ar;q=0.9,en;q=0.5" })
  const html = await ar.text()
  assert.match(html, /^<!doctype html><html lang="ar" dir="rtl">/)
  assert.ok(html.includes("tajawal"))
  assert.ok(html.includes("السماح بالوصول؟"))
  assert.ok(html.includes('<span class="gname">المنتجات</span>'))
  assert.ok(html.includes("قراءة المنتجات"), "Core's Arabic permission text")
  assert.equal(ar.headers.get("content-language"), "ar")
  // Language switch to English on the same page.
  assert.match(html, new RegExp(`<a class="lang" href="/authorize/consent\\?s=${S}&amp;lang=en" lang="en"`))
  const en = await (await consent(await env(), { "accept-language": "en-GB,en;q=0.9" })).text()
  assert.match(en, /^<!doctype html><html lang="en" dir="ltr">/)
  // An explicit choice wins and is remembered in a cookie.
  const chosen = await consent(await env(), { "accept-language": "en" }, "&lang=ar")
  assert.match(await chosen.text(), /<html lang="ar" dir="rtl">/)
  assert.match(chosen.headers.get("set-cookie"), /__Host-sedra_lang=ar; Path=\/; HttpOnly; SameSite=Lax; Max-Age=31536000; Secure/)
  const remembered = await consent(await env(), { "accept-language": "en", cookie: `${cookie}; __Host-sedra_lang=ar` })
  assert.match(await remembered.text(), /<html lang="ar" dir="rtl">/)
  // Negotiation.
  assert.equal(negotiate("fr-FR,ar;q=0.8,en;q=0.7"), "ar")
  assert.equal(negotiate("en;q=0.9,ar;q=0.4"), "en")
  assert.equal(negotiate("ar;q=0"), "en")
  assert.equal(negotiate("de"), "en")
  assert.equal(pickLocale(new Request(PROD, { headers: { "accept-language": "en" } }), PROD, { uiLocales: "ar en" }), "ar")
  assert.equal(pickLocale(new Request(PROD, { headers: { cookie: "__Host-sedra_lang=xx", "accept-language": "ar" } }), PROD), "ar")
})

test("provider buttons and CSP follow the page language; both buttons share size and shape", async () => {
  for (const [lang, gl, al, other] of [["ar", "ar", "ar_SA", "en_US"], ["en", "en", "en_US", "ar_SA"]]) {
    const e = await env()
    const res = await authorizeHandler.fetch(new Request(`${PROD}/authorize/resume?s=${S}`, { headers: { "accept-language": lang } }), e)
    const html = await res.text()
    const policy = res.headers.get("content-security-policy")
    assert.match(html, new RegExp(`<html lang="${lang}"`))
    assert.ok(html.includes(`<script src="https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/${al}/appleid.auth.js" async></script>`), `Apple JS ${al}`)
    assert.ok(!html.includes(`/${other}/appleid.auth.js`))
    assert.match(html, new RegExp(`<div class="g_id_signin" data-type="standard" data-theme="outline" data-size="large" data-shape="pill" data-text="continue_with" data-logo_alignment="center" data-width="320" data-locale="${gl}"></div>`))
    assert.match(html, /<div id="appleid-signin" data-mode="center-align" data-type="continue" data-color="white" data-border="true" data-border-radius="50" data-width="320" data-height="40"><\/div>/)
    // The provider scripts and Apple's meta tags are in <head>.
    assert.ok(html.indexOf('name="appleid-signin-client-id"') < html.indexOf("</head>"))
    // CSP: exactly the locale's Apple file, nothing else from Apple; Google's single GIS URL.
    assert.match(policy, new RegExp(`script-src https://accounts\\.google\\.com/gsi/client https://appleid\\.cdn-apple\\.com/appleauth/static/jsapi/appleid/1/${al}/appleid\\.auth\\.js(;|$)`))
    assert.ok(!policy.includes(other))
    assert.equal(res.headers.get("x-frame-options"), "DENY")
    assert.match(policy, /frame-ancestors 'none'/)
  }
  assert.equal(appleJsUrl("ar"), "https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/ar_SA/appleid.auth.js")
  assert.ok(csp("apple", PROD, "ar").includes("/ar_SA/appleid.auth.js") && !csp("apple", PROD, "ar").includes("en_US"))
  assert.ok(csp("apple", PROD).includes("/en_US/appleid.auth.js"))
  assert.match(csp("none", PROD, "ar"), /script-src 'none'/)
  // Apple's button typeface is embedded as data: fonts: allowed only where Apple JS loads.
  assert.match(csp("apple", PROD, "ar"), /font-src https:\/\/fonts\.bunny\.net data:(;|$)/)
  for (const p of ["none", "google", "phone"]) assert.match(csp(p, PROD), /font-src https:\/\/fonts\.bunny\.net(;|$)/, p)
})

test("error pages carry a logged random reference, a specific message and no secrets", async () => {
  const e = await env()
  const ref = /<strong dir="ltr" data-ref>([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})<\/strong>/
  const check = async (fn, { status, title, reason, kind }) => {
    const { result: res, lines } = await logs(fn)
    assert.equal(res.status, status, reason)
    const html = await res.text()
    const m = html.match(ref)
    assert.ok(m, `reference on ${reason}`)
    assert.ok(html.includes(title), `${title} on ${reason}`)
    const log = lines.map((l) => { try { return JSON.parse(l) } catch { return null } }).find((l) => l?.event === "mcp_authorize_error")
    assert.deepEqual({ ref: log.ref, kind: log.kind, reason: log.reason, status: log.status }, { ref: m[1], kind, reason, status })
    for (const secret of [S, CSRF, SID, SECRET_ACCESS, SECRET_REFRESH, KEY]) {
      assert.ok(!html.includes(secret), `${reason}: page has no secret`)
      assert.ok(!lines.join("\n").includes(secret), `${reason}: log has no secret`)
    }
    assert.match(res.headers.get("content-security-policy"), /script-src 'none'/)
    assert.equal(res.headers.get("x-frame-options"), "DENY")
    return html
  }
  const form = (body, headers) => authorizeHandler.fetch(new Request(`${PROD}/authorize/consent`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(body) }), e)
  // A real cross-site post: "Request blocked", 403.
  await check(() => form({ s: S, csrf: CSRF, decision: "approve" }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }), { status: 403, title: "Request blocked", reason: "cross_site_post", kind: "blocked" })
  // A same-origin form whose CSRF token is not this authorization's: not from this page.
  await check(() => form({ s: S, csrf: "wrong".repeat(8), decision: "approve" }, { origin: PROD }), { status: 400, title: "didn't come from this Sedra page", reason: "csrf_mismatch", kind: "blocked" })
  // The authorization is gone: session expired, start again.
  await check(() => form({ s: "gone0123456789abcdefghij", csrf: CSRF, decision: "approve" }, { origin: PROD }), { status: 400, title: "Your session expired", reason: "state_not_found", kind: "expired" })
  // Sedra unreachable.
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error("down") }
  try {
    await check(() => consent(e), { status: 503, title: "Sedra is unavailable right now", reason: "core_session_unreachable", kind: "unavailable" })
  } finally { globalThis.fetch = realFetch }
  // Arabic error page.
  const ar = await check(() => form({ s: "gone0123456789abcdefghij", csrf: CSRF }, { origin: PROD, "accept-language": "ar" }), { status: 400, title: "انتهت صلاحية الجلسة", reason: "state_not_found", kind: "expired" })
  assert.match(ar, /<html lang="ar" dir="rtl">/)
  assert.ok(ar.includes("الرقم المرجعي"))
  // References are random and unguessable (80 bits): never repeated.
  const refs = new Set(Array.from({ length: 2000 }, () => errorRef()))
  assert.equal(refs.size, 2000)
})

test("a cancelled Apple sign-in is a notice on the sign-in page, not an error page", async () => {
  const e = await env()
  await e.OAUTH_KV.put(`authz:${S}`, JSON.stringify({ ...JSON.parse(await e.OAUTH_KV.get(`authz:${S}`)), apple_nonce: "apple-raw-nonce-A0123456" }))
  const res = await authorizeHandler.fetch(new Request(`${PROD}/authorize/apple`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://appleid.apple.com", "sec-fetch-site": "cross-site", cookie: `__Host-sedra_login=${S}`, "accept-language": "ar" }, body: new URLSearchParams({ state: S, error: "user_cancelled_authorize" }) }), e)
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(html.includes("تم إلغاء تسجيل الدخول عبر Apple"))
  assert.ok(!html.includes("data-ref"))
})

test("no permission left for the access level: the page asks again (en/ar); Core is never called and nothing is claimed", async () => {
  for (const [access, fields] of [
    ["read_only", [["scope", "catalog:write"], ["scope", "orders:write"]]], // only greyed-out writes were posted
    ["read_only", []],
    ["assistant", []],
  ]) {
    for (const [lang, msg] of [["en", "Choose at least one permission."], ["ar", "اختر صلاحية واحدة على الأقل."]]) {
      core.authorizations.length = 0; claims.length = 0
      const e = await env()
      const res = await submit(e, [["access", access], ...fields], { "accept-language": lang })
      const label = `${access} ${JSON.stringify(fields)} ${lang}`
      assert.equal(res.status, 400, label)
      const html = await res.text()
      assert.ok(html.includes(`<p class="err" role="alert">${msg}</p>`), label)
      assert.match(html, /<form class="consent"/, `${label}: the consent form is shown again`)
      assert.equal(core.authorizations.length, 0, `${label}: Core not called`)
      assert.equal(claims.length, 0, `${label}: authorization not claimed`)
      assert.ok(await e.OAUTH_KV.get(`authz:${S}`), `${label}: the authorization is kept for a retry`)
    }
  }
  // Whatever is sent to Core is always an explicit, non-empty list.
  core.authorizations.length = 0
  await submit(await env(), [["access", "read_only"], ["scope", "reports:read"]])
  assert.deepEqual(core.authorizations[0].scopes, ["reports:read"])
})

test("client name, business name and Core texts are escaped (no markup or attribute injection)", async () => {
  const XSS = `<script>alert(1)</script>"><img src=x onerror=alert(2)>`
  const ESC = "&lt;script&gt;alert(1)&lt;/script&gt;&quot;&gt;&lt;img src=x onerror=alert(2)&gt;"
  const saved = JSON.stringify(options)
  options.businesses = [
    { tenant_id: `ten_${XSS}`, name: `Shop ${XSS}`, can_authorize: true, role: `owner${XSS}`, existing_connections: [] },
    { tenant_id: "ten_2", name: "Other", can_authorize: false, reason: `odd${XSS}`, role: "viewer" },
  ]
  options.access_levels = [
    { key: "read_only", label: { en: "Read only" }, default: true, scopes: [{ ...READ[0], en: `Read ${XSS}`, ar: `قراءة ${XSS}`, scope: READ[0].scope }] },
    { key: "assistant", label: { en: "Assistant" }, scopes: [{ ...READ[0], en: `Read ${XSS}`, ar: `قراءة ${XSS}` }, info("catalog:write", `Write ${XSS}`, `كتابة ${XSS}`, `catalog${XSS}`)] },
    { key: `custom${XSS}`, label: { en: `Custom ${XSS}`, ar: `مخصص ${XSS}` }, scopes: [] },
  ]
  options.human_only = [{ en: `Human ${XSS}`, ar: `بشري ${XSS}` }]
  try {
    for (const lang of ["en", "ar"]) {
      const e = await env()
      const st = JSON.parse(await e.OAUTH_KV.get(`authz:${S}`))
      st.client = { ...st.client, name: `Claude ${XSS}` }
      st.oauthReq.redirectUri = "https://claude.ai/api/mcp/auth_callback"
      await e.OAUTH_KV.put(`authz:${S}`, JSON.stringify(st))
      const html = await (await consent(e, { "accept-language": lang })).text()
      for (const bad of ["<script>alert", "<img src=x", "onerror=alert(2)>"]) { const i = html.indexOf(bad); assert.ok(i < 0, `${lang}: ${bad} not rendered as markup: ${html.slice(Math.max(0, i - 120), i + 40)}`) }
      // Every injected value is present, escaped: client name, business name, role, reason, access label and key,
      // permission description, human-only text and the business id in its attribute.
      const count = html.split(ESC).length - 1
      assert.ok(count >= 8, `${lang}: escaped occurrences ${count}`)
      assert.ok(html.includes(`Claude ${ESC}`), `${lang}: client name escaped`)
      assert.ok(html.includes(`Shop ${ESC}`), `${lang}: business name escaped`)
      assert.ok(html.includes(`value="ten_${ESC}"`), `${lang}: business id escaped in its attribute`)
      // The sign-in page shows the client name too.
      const login = await (await authorizeHandler.fetch(new Request(`${PROD}/authorize/resume?s=${S}`, { headers: { "accept-language": lang } }), e)).text()
      assert.ok(!login.includes("<script>alert") && login.includes(`Claude ${ESC}`), `${lang}: sign-in page escapes the client name`)
    }
  } finally { Object.assign(options, JSON.parse(saved)) }
})

test("lookups by outside values use own keys only (never Object.prototype)", async () => {
  assert.equal(groupOf("__proto__:read", "__proto__"), "operations")
  assert.equal(groupOf("constructor:read", "toString"), "operations")
  assert.equal(groupOf("x:read", "marketing"), "promotions")
  assert.equal(own({ a: 1 }, "__proto__"), undefined)
  assert.equal(own({ a: 1 }, "hasOwnProperty"), undefined)
  assert.equal(own({ a: 1 }, "a"), 1)
  const saved = JSON.stringify(options)
  options.businesses = [
    { tenant_id: "ten_1", name: "Shop", can_authorize: true, role: "constructor", existing_connections: [] },
    { tenant_id: "ten_2", name: "Other", can_authorize: false, reason: "__proto__", role: "viewer" },
  ]
  options.access_levels = [{ ...options.access_levels[0] }, { ...options.access_levels[1] }, { key: "toString", label: { en: "Odd level" }, scopes: [] }]
  try {
    const html = await (await consent(await env())).text()
    assert.ok(html.includes("Your role: constructor"))
    assert.ok(html.includes("<small>__proto__</small>"))
    assert.ok(html.includes("<strong>Odd level</strong>"))
    assert.ok(!/function|\[object/.test(html.replace(/<style>[\s\S]*?<\/style>/, "")), "no prototype value rendered")
  } finally { Object.assign(options, JSON.parse(saved)) }
})

/* ------------------------------------------------------------ permission presentation: areas, kinds, role cap */

const COV = (area, read, write, approval) => ({ area, read, write, approval })
const withCoverage = () => {
  const covered = SCOPES.map((x) => x.scope === "orders:write" ? { ...x, covers: [COV("orders", 0, 9, 2), COV("finance", 0, 4, 27), COV("purchasing", 0, 0, 13)] }
    : x.scope === "reports:read" ? { ...x, covers: [COV("finance", 22, 0, 0)] }
    : x.scope === "memory:read" ? { ...x, covers: [COV("business_memory", 16, 0, 0), COV("ai_workforce", 5, 0, 0)] }
    : x.scope === "customers:read" ? { ...x, covers: [COV("customers", 3, 3, 1)] } : x)
  const roCovered = READ.map((x) => x.scope === "reports:read" ? { ...x, covers: [COV("finance", 22, 0, 0)] } : x.scope === "customers:read" ? { ...x, covers: [COV("customers", 3, 0, 0)] } : x)
  return {
    ...options,
    access_levels: [
      { key: "read_only", label: { en: "Read only", ar: "قراءة فقط" }, default: true, role: "viewer", scopes: roCovered, areas: [COV("finance", 22, 0, 0), COV("customers", 3, 0, 0)] },
      { key: "assistant", label: { en: "Assistant", ar: "مساعد" }, default: false, role: "manager", scopes: covered, areas: [COV("orders", 0, 9, 2), COV("finance", 22, 4, 27), COV("purchasing", 0, 0, 13), COV("customers", 3, 3, 1), COV("business_memory", 16, 0, 0), COV("ai_workforce", 5, 0, 0)] },
    ],
  }
}

test("the page says what the assistant can do by area: view, change, needs your approval, per access level", async () => {
  core.options = withCoverage()
  try {
    const html = await (await consent(await env())).text()
    assert.match(html, /<h2>What the assistant can do<\/h2>/)
    const lv = (k) => html.match(new RegExp(`<ul class="areas lv lv-${k}">(.*?)</ul>`, "s"))?.[1] ?? ""
    assert.match(lv("assistant"), /Finance and accounting<\/span><span class="chips"><span class="n">View <bdi>22<\/bdi><\/span><span class="n w">Change <bdi>4<\/bdi><\/span><span class="n a">Needs your approval <bdi>27<\/bdi><\/span>/)
    assert.match(lv("assistant"), /Purchasing and suppliers/)
    assert.match(lv("assistant"), /Business memory/)
    assert.match(lv("assistant"), /AI workforce/)
    assert.ok(!/Needs your approval|Change/.test(lv("read_only")), "Read only lists nothing it can change")
    // A zero kind is left out; the selected level is the only one shown (CSS).
    assert.ok(!/Purchasing and suppliers.*?View <bdi>0/.test(lv("assistant")))
    for (const rule of [".lv{display:none}", ".consent:has(input[name=access][value=assistant]:checked) .lv-assistant"]) assert.ok(html.includes(rule), rule)
    // Per permission: what the ticked box opens up, for each level (a read scope can differ between them).
    assert.match(html, /name="scope" value="customers:read" checked><span>Read customers<ul class="covers lv lv-read_only"><li><span class="an">Customers<\/span><span class="n">View <bdi>3<\/bdi><\/span><\/li><\/ul><ul class="covers lv lv-assistant"><li><span class="an">Customers<\/span><span class="n">View <bdi>3<\/bdi><\/span><span class="n w">Change <bdi>3<\/bdi><\/span><span class="n a">Needs your approval <bdi>1<\/bdi><\/span>/)
    assert.match(html, /value="orders:write" checked><span>Update orders and shipping<small>Needs Assistant access<\/small><ul class="covers lv lv-assistant">/)
    // Business memory and the AI workforce get their own group, not Operations.
    assert.match(html, /data-group="workspace"><summary><span class="gname">Business memory and AI workforce<\/span>/)
    // Role shown per level, and why it stops at Manager.
    assert.ok(html.includes("Works as: Viewer") && html.includes("Works as: Manager"))
    assert.match(html, /<details class="more cap"><summary>Why Manager level at most\?<\/summary><p class="kv">An AI connection never works above Manager level/)
    assert.ok(!/<details class="more cap" open/.test(html))
    assert.ok(!html.includes("<script"))
  } finally { core.options = null }
})

test("the permission presentation in Arabic is right-to-left, labelled in Arabic, with numbers isolated", async () => {
  core.options = withCoverage()
  try {
    const html = await (await consent(await env({}), {}, "&lang=ar")).text()
    assert.match(html, /<html lang="ar" dir="rtl">/)
    assert.ok(html.includes("ما يستطيع المساعد فعله"))
    assert.ok(html.includes("المالية والمحاسبة") && html.includes("المشتريات والموردون") && html.includes("ذاكرة النشاط") && html.includes("فريق الذكاء الاصطناعي"))
    assert.match(html, /<span class="n a">يحتاج موافقتك <bdi>27<\/bdi><\/span>/)
    assert.ok(html.includes("لماذا بمستوى «مدير» كحد أقصى؟") && html.includes("ذاكرة النشاط وفريق الذكاء الاصطناعي"))
    // Logical properties only (no left/right) in the new rules, so they flip with dir.
    const css = html.match(/<style>(.*?)<\/style>/s)[1]
    for (const rule of css.split("}").filter((r) => /\.(areas|covers|\bn\b)/.test(r))) assert.ok(!/(margin|padding|border)-(left|right)|text-align:\s*(left|right)/.test(rule), rule)
  } finally { core.options = null }
})

test("an older Core without coverage data still renders the permissions, with no areas section", async () => {
  const html = await (await consent(await env())).text()
  assert.ok(!html.includes("What the assistant can do") && !html.includes('class="covers'))
  assert.ok(html.includes("Read products, categories and prices"))
})
