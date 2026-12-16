/**
 * D15 sign-in UI at the Worker level (EN and AR): the central account pages (sedra.one/account) and a store's sign-in, return to the same
 * cart, session cookies, claim of an earlier account. Core is stubbed (no network); nothing here sends an SMS.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { bundle } from "./helpers/harness.mjs"

const worker = await bundle()
const DAY = 86400
const jwt = (c) => `h.${Buffer.from(JSON.stringify(c)).toString("base64url")}.s`
const NOW = Math.floor(Date.now() / 1000)
const V2_TOKEN = jwt({ iat: NOW, exp: NOW + 30 * DAY, auth_time: NOW })
const OLD_TOKEN = jwt({ iat: NOW, exp: NOW + DAY, auth_time: NOW })
const HUB_ENV = { MEDUSA_URL: "https://api.example.test", PUBLISHABLE_KEY: "", ROOT_HOST: "sedra.one", FIREBASE_WEB_API_KEY: "web-key", FIREBASE_WEB_APP_ID: "1:123:web:abc", FIREBASE_PROJECT_ID: "proj", FIREBASE_APP_CHECK_SITE_KEY: "ac-key" }

function hub(opts = {}) {
  const st = { v2: true, phone: "production", calls: [], verify: { token: V2_TOKEN }, start: { verification_id: "pv_1", phone_masked: "*******1234", resend_after_s: 60 }, claim: { token: "NEWTOK", claimed: true }, ...opts }
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } })
  const err = (status, reason) => json({ ok: false, error: { code: "x", message: "Core English text that must never be shown", details: { reason }, user_message: { en: "Core English text that must never be shown" } } }, status)
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url)); const body = init.body ? JSON.parse(init.body) : undefined
    st.calls.push({ method: init.method ?? "GET", path: u.pathname + u.search, body, headers: init.headers ?? {} })
    if (u.pathname.endsWith("/auth/providers")) return json({ customer_auth_v2: st.v2, phone: st.phone === "production", apple: true, google: true, email: !st.v2, methods: { phone: { available: st.phone !== "off", production: st.phone === "production", status: st.phone } } })
    if (u.pathname.endsWith("/auth/phone/config")) return json({ status: st.phone, countries: [{ iso2: "BH", dial_code: "+973", name: { en: "Bahrain", ar: "البحرين" } }, { iso2: "SA", dial_code: "+966", name: { en: "Saudi Arabia", ar: "السعودية" } }], default_country: u.searchParams.get("country") || "BH", recaptcha: { site_key: "site-key" } })
    if (u.pathname.endsWith("/auth/phone/start")) return st.startError ? err(st.startError.status ?? 409, st.startError.reason) : json(st.start)
    if (u.pathname.endsWith("/auth/phone/verify")) return st.verifyError ? err(st.verifyError.status ?? 401, st.verifyError.reason) : json(st.verify)
    if (u.pathname.endsWith("/account/claim/earlier")) return st.claimError ? err(st.claimError.status ?? 401, st.claimError.reason) : json(st.claim)
    if (u.pathname.endsWith("/account/claim/email-code")) return json({ sent: true })
    if (u.pathname.endsWith("/auth/complete")) return json(st.complete ?? { token: V2_TOKEN, token_type: "Bearer", customer_id: "cus_1", return_to: null })
    if (u.pathname.endsWith("/account/sign-in-methods")) return json({ methods: [] })
    if (u.pathname === "/auth/token/refresh") return json({ token: V2_TOKEN })
    if (u.pathname.endsWith("/account/profile")) return json({ first_name: "Sara", last_name: "A", email: "sara@example.test" })
    if (u.pathname.includes("/account/orders")) return json({ orders: [] })
    if (u.pathname.endsWith("/account/bookings")) return json({ bookings: [] })
    if (u.pathname.endsWith("/account/wishlist")) return json({ items: [] })
    return json({})
  }
  const call = async (path, { method = "GET", form, cookie, lang } = {}) => {
    const headers = {}
    if (form) headers["content-type"] = "application/x-www-form-urlencoded"
    const cookies = [cookie, lang === "ar" ? "sedra_lang=ar" : null].filter(Boolean).join("; ")
    if (cookies) headers.cookie = cookies
    const res = await worker.fetch(new Request(`https://sedra.one${path}`, { method, headers, body: form ? new URLSearchParams(form) : undefined, redirect: "manual" }), HUB_ENV, { waitUntil() {} })
    const html = await res.text()
    return { status: res.status, location: res.headers.get("location"), headers: res.headers, html, cookies: res.headers.getSetCookie?.() ?? [], text: html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ") }
  }
  return { st, get: (p, o) => call(p, o), post: (p, form, o) => call(p, { ...o, method: "POST", form }) }
}
const pv = (o) => `sedra_pv=${Buffer.from(JSON.stringify({ v: "pv_1", m: "*******1234", a: "ac", n: "/account/authorize?host=h", t: Date.now(), r: 60, ...o })).toString("base64url")}`
const csp = (r) => r.headers.get("content-security-policy") ?? ""
const scriptSrc = (r) => (csp(r).split(";").map((s) => s.trim()).find((s) => s.startsWith("script-src")) ?? "")

test("v2: /account/signin goes straight to the mobile number page, keeping the return path and the merchant country", async () => {
  const h = hub()
  const r = await h.get("/account/signin?next=%2Faccount%2Fauthorize%3Fhost%3Dh&cc=SA")
  assert.equal(r.status, 303)
  assert.equal(r.location, "/account/signin/phone?next=%2Faccount%2Fauthorize%3Fhost%3Dh&cc=SA")
})

test("v2 phone page: mobile first, merchant country preselected, one-time-code ready, no email, no password, no guest (EN)", async () => {
  const h = hub()
  const r = await h.get("/account/signin/phone?next=%2Faccount%2Fauthorize%3Fhost%3Dh%26cart%3D1&cc=SA")
  assert.equal(r.status, 200)
  assert.match(r.html, /<option value="SA"[^>]*selected/)
  assert.doesNotMatch(r.html, /<option value="BH"[^>]*selected/)
  assert.match(r.html, /autocomplete="tel-national"/); assert.match(r.html, /inputmode="tel"/); assert.match(r.html, /type="tel"/)
  assert.match(r.text, /Sign in to continue/); assert.match(r.text, /Send code/); assert.match(r.text, /Continue with Apple/); assert.match(r.text, /Continue with Google/)
  assert.match(r.text, /Your cart is saved/)
  assert.doesNotMatch(r.text, /guest|e-?mail address/i); assert.doesNotMatch(r.html, /type="password"|name="password"|Sedra account/i)
  assert.match(r.html, /href="\/account\/earlier"/)
  // The merchant's country went to Core as a hint; Core's answer decides what is offered.
  assert.ok(h.st.calls.some((c) => c.path.includes("/auth/phone/config") && c.path.includes("country=SA")))
  assert.match(scriptSrc(r), /^script-src 'nonce-/)
})

test("v2 phone page in Arabic: right-to-left, Arabic text, the number field stays left-to-right", async () => {
  const r = await hub().get("/account/signin/phone", { lang: "ar" })
  assert.match(r.html, /<html lang="ar" dir="rtl">/)
  assert.match(r.text, /سجّل الدخول للمتابعة/); assert.match(r.text, /أرسل الرمز/)
  assert.match(r.html, /name="phone"[^>]*dir="ltr"|dir="ltr"[^>]*name="phone"/)
})

test("v2 with phone not live: only Apple and Google (never an unavailable phone form), and nothing offered says so plainly", async () => {
  const h = hub({ phone: "test_only" })
  const r = await h.get("/account/signin/phone")
  assert.doesNotMatch(r.html, /name="phone"/)
  assert.match(r.text, /Continue with Apple/)
  const s = await h.get("/account/signin")
  assert.equal(s.status, 200); assert.match(s.text, /Continue with Google/); assert.doesNotMatch(s.text, /guest/i); assert.doesNotMatch(s.html, /type="password"|name="password"|Sedra account/i); assert.match(s.html, /href="\/account\/earlier"/); assert.match(s.html, /class="sbtn sbtn-google"/); assert.match(s.html, /class="sbtn sbtn-apple"/)
})

test("Apple / Google from the central account: a QA link makes Core start the flow in the QA context; without it the redirect is the plain one", async () => {
  const QA = `qa_${"A".repeat(80)}`
  const h = hub()
  const base = globalThis.fetch, starts = []
  globalThis.fetch = async (url, init = {}) => {
    if (/\/sedra\/customer\/auth\/google\/start/.test(String(url))) { starts.push({ url: String(url), headers: init.headers ?? {}, redirect: init.redirect }); return new Response(null, { status: 302, headers: { location: "https://accounts.google.com/o/oauth2/v2/auth?state=qa-state" } }) }
    return base(url, init)
  }
  const next = encodeURIComponent("/account/authorize?host=sedra.one%2Fqa-shop")
  const qa = await h.get(`/account/signin/via/google?next=${next}`, { cookie: `fos_qa=${QA}` })
  assert.equal(qa.status, 302)
  assert.equal(qa.location, "https://accounts.google.com/o/oauth2/v2/auth?state=qa-state")
  assert.equal(starts.length, 1); assert.equal(starts[0].headers["x-sedra-qa-link"], QA); assert.equal(starts[0].redirect, "manual")
  // The return lands back in the store's central authorize step (then the qa-shop handoff), never a client-chosen host.
  assert.match(decodeURIComponent(new URL(starts[0].url).searchParams.get("return_to")), /^https:\/\/sedra\.one\/account\/authorize\?host=sedra\.one\/qa-shop/)
  // No QA link: the earlier behaviour (a plain redirect to Core's start route; no server-side call).
  const plain = await h.get(`/account/signin/via/google?next=${next}`)
  assert.equal(plain.status, 302); assert.match(plain.location, /^https:\/\/api\.example\.test\/sedra\/customer\/auth\/google\/start\?return_to=/)
  assert.equal(starts.length, 1)
})

test("flag off: the earlier sign-in page and phone page are untouched", async () => {
  const h = hub({ v2: false })
  const r = await h.get("/account/signin")
  assert.equal(r.status, 200)
  assert.match(r.text, /Sign in/)
  const p = await h.get("/account/signin/phone")
  assert.match(p.html, /id="phone-form"/); assert.doesNotMatch(p.html, /tel-national/)
})

test("starting the code: the next step is its own page; state lives in short-lived HttpOnly cookies, never in the URL", async () => {
  const h = hub()
  const r = await h.post("/account/signin/phone", { phone: "36001234", country: "BH", next: "/account/authorize?host=h", recaptcha_token: "t1", assessment_token: "t2", app_check: "ac" })
  assert.equal(r.status, 303); assert.equal(r.location, "/account/signin/phone/code")
  const set = r.cookies.join("\n")
  assert.match(set, /sedra_pv=/); assert.match(set, /sedra_pf=/)
  for (const c of r.cookies.filter((x) => /^sedra_p[vf]=/.test(x))) { assert.match(c, /HttpOnly/i); assert.match(c, /Secure/i); assert.match(c, /Max-Age=600/i) }
  assert.ok(!r.location.includes("pv_1"))
  const start = h.st.calls.find((c) => c.path.endsWith("/auth/phone/start"))
  assert.equal(start.body.phone, "36001234"); assert.equal(start.body.country, "BH")
})

test("a refused start comes back to the number page with a translated sentence, the number kept, never Core's text", async () => {
  const h = hub({ startError: { status: 400, reason: "phone_country_not_supported" } })
  const r = await h.post("/account/signin/phone", { phone: "+441234", country: "BH", next: "" })
  assert.equal(r.status, 303); assert.match(r.location, /^\/account\/signin\/phone\?e=phone_country_not_supported/)
  const prefill = r.cookies.find((c) => c.startsWith("sedra_pf="))
  const page = await h.get(r.location, { cookie: prefill.split(";")[0] })
  assert.match(page.text, /cannot be used yet/); assert.doesNotMatch(page.text, /Core English text/)
  assert.match(page.html, /value="\+441234"/)
  const ar = await h.get(r.location, { lang: "ar" })
  assert.match(ar.text, /لا يمكن استخدام أرقام هذه الدولة/)
})

test("code page: nonce-only script policy, one-time-code field, WebOTP and a resend countdown that starts where the server says", async () => {
  const h = hub()
  assert.equal((await h.get("/account/signin/phone/code")).location, "/account/signin/phone") // no code pending
  const r = await h.get("/account/signin/phone/code", { cookie: pv({ t: Date.now() - 10_000 }) })
  assert.equal(r.status, 200)
  assert.match(scriptSrc(r), /^script-src 'nonce-[A-Za-z0-9_-]+'$/, "no third-party script host on the code page")
  assert.match(csp(r), /connect-src 'none'/)
  assert.match(r.html, /autocomplete="one-time-code"/); assert.match(r.html, /inputmode="numeric"/); assert.match(r.html, /maxlength="6"/)
  assert.match(r.html, /OTPCredential/)
  const left = Number(/data-resend="(\d+)"/.exec(r.html)[1]); assert.ok(left >= 49 && left <= 50, String(left))
  assert.match(r.html, /<a id="resend-link"[^>]*hidden/); assert.doesNotMatch(r.html, /<span id="resend-text"[^>]*hidden/)
  assert.match(r.text, /\*{7}1234/)
  assert.equal(r.headers.get("cache-control"), "private, no-store")
  const nonce = /nonce-([A-Za-z0-9_-]+)'/.exec(scriptSrc(r))[1]
  for (const t of r.html.match(/<script[^>]*>/g) ?? []) assert.ok(t.includes(`nonce="${nonce}"`), t)
  // After the cooldown the link is there without the countdown.
  const late = await h.get("/account/signin/phone/code", { cookie: pv({ t: Date.now() - 120_000 }) })
  assert.equal(/data-resend="(\d+)"/.exec(late.html)[1], "0")
  assert.doesNotMatch(late.html, /<a id="resend-link"[^>]*hidden/); assert.match(late.html, /<span id="resend-text"[^>]*hidden/)
})

test("code page in Arabic: Arabic text, the number isolated left-to-right", async () => {
  const r = await hub().get("/account/signin/phone/code", { cookie: pv({}), lang: "ar" })
  assert.match(r.text, /أدخل الرمز/); assert.match(r.html, /data-lang="ar"/); assert.match(r.html, /<strong class="num" dir="ltr">/)
})

test("verify: the session cookie lasts 30 days for a v2 token (14 for an earlier one), pending-code cookies are cleared, back to the same place", async () => {
  const h = hub()
  const ok = await h.post("/account/signin/phone/verify", { code: "123456" }, { cookie: pv({}) })
  assert.equal(ok.status, 303); assert.equal(ok.location, "/account/authorize?host=h")
  const ct = ok.cookies.find((c) => c.startsWith("sedra_ct="))
  assert.match(ct, /Max-Age=2592000/); assert.match(ct, /HttpOnly/i); assert.match(ct, /Secure/i)
  assert.ok(ok.cookies.some((c) => /^sedra_pv=;|^sedra_pv=.*Max-Age=0/i.test(c)))
  const verifyCall = h.st.calls.find((c) => c.path.endsWith("/auth/phone/verify"))
  assert.deepEqual(verifyCall.body, { verification_id: "pv_1", code: "123456" })
  assert.equal(verifyCall.headers["x-firebase-appcheck"], "ac")
  const older = hub({ verify: { token: OLD_TOKEN } })
  assert.match((await older.post("/account/signin/phone/verify", { code: "123456" }, { cookie: pv({}) })).cookies.find((c) => c.startsWith("sedra_ct=")), /Max-Age=1209600/)
})

test("verify errors: wrong code, expired, too many attempts and the dormant-number choice each get their own translated message", async () => {
  for (const [reason, location, en] of [["invalid_code", "/account/signin/phone/code?e=wrong_code", /That code is not right/], ["too_many_attempts", "/account/signin/phone/code?e=attempts", /Too many wrong codes/], ["rate_limited", "/account/signin/phone/code?e=rate", /Too many requests/]]) {
    const h = hub({ verifyError: { reason } })
    const r = await h.post("/account/signin/phone/verify", { code: "000000" }, { cookie: pv({}) })
    assert.equal(r.location, location)
    const page = await h.get(location, { cookie: pv({}) })
    assert.equal(page.status, 400); assert.match(page.text, en); assert.doesNotMatch(page.text, /Core English text/)
  }
  const expired = await hub({ verifyError: { reason: "code_expired" } }).post("/account/signin/phone/verify", { code: "1" }, { cookie: pv({}) })
  assert.match(expired.location, /^\/account\/signin\/phone\?next=.*&e=code_expired$/)
  const choice = hub({ verifyError: { status: 409, reason: "phone_reassignment_check" } })
  assert.equal((await choice.post("/account/signin/phone/verify", { code: "123456" }, { cookie: pv({}) })).location, "/account/signin/phone/code?e=choice")
  const page = await choice.get("/account/signin/phone/code?e=choice", { cookie: pv({}) })
  assert.match(page.html, /name="choice" value="new_account"/); assert.doesNotMatch(page.html, /autocomplete="one-time-code"/)
  const ar = await hub({ verifyError: { reason: "invalid_code" } }).get("/account/signin/phone/code?e=wrong_code", { cookie: pv({}), lang: "ar" })
  assert.match(ar.text, /الرمز غير صحيح/)
})

test("an unknown error value in the URL shows the generic sentence, never the raw value", async () => {
  const r = await hub().get("/account/signin/phone/code?e=%3Cscript%3E", { cookie: pv({}) })
  assert.match(r.text, /We could not sign you in/); assert.doesNotMatch(r.html, /<script>alert|%3Cscript/)
})

test("every other hub page stays script-free; the earlier verify form still works without the new cookie", async () => {
  const h = hub()
  for (const [method, path, form] of [["GET", "/account/signin", undefined], ["GET", "/account", undefined], ["POST", "/account/signin/phone/verify", { code: "123456" }]]) {
    const r = await (method === "GET" ? h.get(path) : h.post(path, form))
    assert.equal(scriptSrc(r), "script-src 'none'", `${method} ${path}`)
  }
  const legacy = await hub({ v2: false }).post("/account/signin/phone/verify", { verification_id: "pv_x", code: "123456", masked: "***", app_check: "" })
  assert.equal(legacy.status, 303) // the earlier flow's form: signs in and redirects
})

test("claiming an earlier account: both proofs go to Core, the new session cookie replaces the old one, errors are translated", async () => {
  const h = hub()
  const ok = await h.post("/account/earlier", { email: "sara@example.test", password: "old-password" }, { cookie: `sedra_ct=${V2_TOKEN}` })
  assert.equal(ok.status, 303); assert.equal(ok.location, "/account/orders?claimed=1")
  assert.match(ok.cookies.find((c) => c.startsWith("sedra_ct=")), /^sedra_ct=NEWTOK/)
  assert.deepEqual(h.st.calls.find((c) => c.path.endsWith("/account/claim/earlier")).body, { email: "sara@example.test", password: "old-password" })
  const byCode = hub()
  await byCode.post("/account/earlier", { email: "sara@example.test", code: "123456" }, { cookie: `sedra_ct=${V2_TOKEN}` })
  assert.deepEqual(byCode.st.calls.find((c) => c.path.endsWith("/account/claim/earlier")).body, { email: "sara@example.test", code: "123456" })
  for (const [reason, en, ar] of [["claim_proof_failed", /could not verify that account/, /تعذّر التحقق من ذلك الحساب/], ["claim_needs_support", /already has orders of its own/, /لهذا الحساب طلبات/], ["recent_auth_required", /sign in again/, /سجّل الدخول مرة أخرى/]]) {
    const bad = hub({ claimError: { reason } })
    assert.match((await bad.post("/account/earlier", { email: "a@b.test", password: "x" }, { cookie: `sedra_ct=${V2_TOKEN}` })).text, en)
    assert.match((await bad.post("/account/earlier", { email: "a@b.test", password: "x" }, { cookie: `sedra_ct=${V2_TOKEN}`, lang: "ar" })).text, ar)
  }
  const page = await hub().get("/account/earlier", { cookie: `sedra_ct=${V2_TOKEN}` })
  assert.match(page.html, /autocomplete="current-password"/); assert.match(page.html, /autocomplete="one-time-code"/)
  assert.equal((await hub().get("/account/earlier")).status, 303) // signed in only
})

test("a Google sign-in that found an earlier account it could not join (claim_available): the person is sent to /account/earlier with the message and the way back to the cart; no refusal, no dead end", async () => {
  const ret = "https://sedra.one/account/authorize?host=sedra.one%2Fshop&challenge=c"
  const h = hub({ complete: { token: V2_TOKEN, token_type: "Bearer", customer_id: "cus_new", return_to: ret, claim_available: true } })
  const r = await h.get("/account/signin/complete?code=sdr_cs_x")
  assert.equal(r.status, 303)
  const to = new URL(r.location, "https://sedra.one")
  assert.equal(to.pathname, "/account/earlier"); assert.equal(to.searchParams.get("found"), "1")
  assert.equal(to.searchParams.get("next"), "/account/authorize?host=sedra.one%2Fshop&challenge=c")
  assert.match(r.cookies.find((c) => c.startsWith("sedra_ct=")), /^sedra_ct=/) // signed in to the NEW account
  // The claim page says it in plain words (EN and AR), keeps the way on, and the skip link continues to the cart.
  for (const [lang, msg] of [["en", /We found an earlier account with this email\. Recover it to see your previous orders\./], ["ar", /وجدنا حسابًا سابقًا بهذا البريد الإلكتروني\. استعده لترى طلباتك السابقة\./]]) {
    const page = await h.get(r.location, { cookie: `sedra_ct=${V2_TOKEN}`, lang })
    assert.equal(page.status, 200); assert.match(page.text, msg)
    assert.match(page.html, /name="next" value="\/account\/authorize\?host=sedra\.one%2Fshop&amp;challenge=c"/)
    assert.match(page.html, /id="claim-skip" href="\/account\/authorize\?host=/)
  }
  // After a proven claim the person goes on to where they were, not to the orders page.
  const ok = await h.post("/account/earlier", { email: "sara@example.test", password: "old-password", next: "/account/authorize?host=sedra.one%2Fshop&challenge=c" }, { cookie: `sedra_ct=${V2_TOKEN}` })
  assert.equal(ok.status, 303); assert.equal(ok.location, "/account/authorize?host=sedra.one%2Fshop&challenge=c")
  // A normal sign-in (no earlier account) goes straight on; an unsafe next is dropped.
  const plain = await hub({ complete: { token: V2_TOKEN, customer_id: "cus_1", return_to: ret } }).get("/account/signin/complete?code=sdr_cs_y")
  assert.match(plain.location, /^\/account\/authorize\?/)
  const evil = await h.get("/account/earlier?found=1&next=https%3A%2F%2Fevil.test%2F", { cookie: `sedra_ct=${V2_TOKEN}` })
  assert.doesNotMatch(evil.html, /evil\.test/)
})

test("the hub rolls a v2 session: a token used after a day is exchanged for a fresh one, an over-age session is dropped", async () => {
  const due = jwt({ iat: NOW - 3 * DAY, exp: NOW + 27 * DAY, auth_time: NOW - 3 * DAY })
  const h = hub()
  const r = await h.get("/account", { cookie: `sedra_ct=${due}` })
  assert.ok(h.st.calls.some((c) => c.path === "/auth/token/refresh" && c.method === "POST"))
  assert.equal(r.status, 200)
  const renewed = r.cookies.find((c) => c.startsWith("sedra_ct="))
  assert.ok(renewed && renewed.startsWith(`sedra_ct=${V2_TOKEN}`) && /Max-Age=2592000/.test(renewed), renewed)
  const over = jwt({ iat: NOW - 3 * DAY, exp: NOW + 27 * DAY, auth_time: NOW - 91 * DAY })
  const o = hub(); const rr = await o.get("/account", { cookie: `sedra_ct=${over}` })
  assert.equal(rr.status, 303); assert.match(rr.location, /\/account\/signin/)
  assert.ok(rr.cookies.some((c) => /^sedra_ct=;|^sedra_ct=.*Max-Age=0/i.test(c)))
  assert.ok(!o.st.calls.some((c) => c.path === "/auth/token/refresh"))
})
