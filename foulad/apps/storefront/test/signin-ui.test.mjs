/** D15 sign-in UI (EN and AR): texts, error mapping, resend countdown, no guest/email/password wording. */
import test from "node:test"
import assert from "node:assert/strict"
import { load } from "./helpers/harness.mjs"
const { V2_AR, V2_EN, CLAIM_ERROR_KEYS, PHONE_ERROR_KEYS, ERROR_CODES, CODE_ERROR_TEXT, codeErrorOf, errorKey, resendLeft, v2Error, v2Text } = await load("signin-ui.tsx")

test("English and Arabic have the same keys, no key is empty, and Arabic is Arabic", () => {
  assert.deepEqual(Object.keys(V2_AR).sort(), Object.keys(V2_EN).sort())
  for (const [k, v] of Object.entries(V2_EN)) assert.ok(String(v).length > 1, k)
  for (const [k, v] of Object.entries(V2_AR)) assert.match(v, /[؀-ۿ]/, k)
})
test("no guest, no password or email sign-in wording on the sign-in page (the brand spelling is guarded by tools/guard/brand-name.test.mjs)", () => {
  for (const k of ["title", "subtitle", "phone_title", "number_hint", "send_code", "or_with", "apple", "google", "cart_kept", "code_title", "code_sent"]) {
    assert.doesNotMatch(V2_EN[k], /guest|password|e-?mail/i, k)
    assert.doesNotMatch(V2_AR[k], /(^|[^\u0600-\u06FF])ضيف|كضيف|الضيف|كلمة مرور|البريد/, k) // a standalone "guest" word too (not "hosts", تستضيف)
  }
})
test("every Core reason maps to a translated sentence; unknown reasons get the generic one; Core's text is never used", () => {
  for (const [reason, key] of Object.entries({ ...PHONE_ERROR_KEYS, ...CLAIM_ERROR_KEYS })) {
    assert.ok(V2_EN[key] && V2_AR[key], `${reason} -> ${key}`)
    assert.equal(v2Error("en", reason, reason in CLAIM_ERROR_KEYS ? CLAIM_ERROR_KEYS : undefined), V2_EN[key])
  }
  assert.equal(v2Error("ar", "something_new"), V2_AR.e_generic)
  assert.equal(v2Error("en", null), V2_EN.e_generic)
  assert.equal(errorKey("constructor"), "e_generic") // not an own property of the map
  assert.equal(v2Text("ar"), V2_AR); assert.equal(v2Text("xx"), V2_EN)
})
test("code page errors are a closed set of codes, each with a sentence", () => {
  for (const c of ERROR_CODES) assert.ok(V2_EN[CODE_ERROR_TEXT[c]], c)
  assert.equal(codeErrorOf("invalid_code"), "wrong_code"); assert.equal(codeErrorOf("code_expired"), "expired"); assert.equal(codeErrorOf("too_many_attempts"), "attempts")
  assert.equal(codeErrorOf("rate_limited"), "rate"); assert.equal(codeErrorOf("sms_daily_limit_reached"), "unavailable"); assert.equal(codeErrorOf("nope"), "generic")
})
test("resend countdown counts from the moment the code was sent and never goes below zero", () => {
  assert.equal(resendLeft(1_000_000, 60, 1_000_000), 60)
  assert.equal(resendLeft(1_000_000, 60, 1_000_000 + 15_500), 45)
  assert.equal(resendLeft(1_000_000, 60, 1_000_000 + 61_000), 0)
  assert.equal(resendLeft(1_000_000, 60, 1_000_000 + 999_000), 0)
})

// ---- Official Google and Apple buttons, the shared SignInPanel
const { GoogleButton, AppleButton, SignInPanel, SIGNIN_CSS, SIGNIN_BUTTON_CSS } = await load("signin-ui.tsx")
const html = (node) => String(node)
const TERMS = { terms: "https://sedra.one/terms", privacy: "https://sedra.one/privacy" }

test("official Google button: the four G colours, the label in English and Arabic, never recoloured", () => {
  for (const [t, label] of [[V2_EN, "Continue with Google"], [V2_AR, "المتابعة باستخدام Google"]]) {
    const h = html(GoogleButton({ href: "/x", label: t.google }))
    for (const c of ["#EA4335", "#4285F4", "#FBBC05", "#34A853"]) assert.ok(h.includes(`fill="${c}"`), c)
    assert.ok(h.includes(label)); assert.match(h, /viewBox="0 0 48 48"/); assert.match(h, /aria-hidden="true"/); assert.match(h, /<a class="sbtn sbtn-google" href="\/x"/)
  }
  assert.doesNotMatch(SIGNIN_BUTTON_CSS, /\.sbtn-google[^{]*svg|svg[^{]*\{[^}]*fill:/) // the mark is never restyled
})
test("official Apple button: the Apple logo in currentColor and the label in English and Arabic", () => {
  for (const [t, label] of [[V2_EN, "Continue with Apple"], [V2_AR, "المتابعة باستخدام Apple"]]) {
    const h = html(AppleButton({ href: "/y", label: t.apple }))
    assert.match(h, /viewBox="0 0 24 24"/); assert.match(h, /fill="currentColor"/); assert.ok(h.includes("M16.365 1.43")); assert.ok(h.includes(label)); assert.match(h, /aria-hidden="true"/)
  }
})
test("button CSS: Google light #fff/#747775/#1F1F1F, dark #131314/#8E918F/#E3E3E3; Apple black, white in dark; system follows the OS; logos never mirrored; no external loads", () => {
  assert.match(SIGNIN_BUTTON_CSS, /\.sbtn-google\{background:#fff;border-color:#747775;color:#1f1f1f/)
  assert.match(SIGNIN_BUTTON_CSS, /:root\[data-theme=dark\] \.sbtn-google\{background:#131314;border-color:#8e918f;color:#e3e3e3\}/)
  assert.match(SIGNIN_BUTTON_CSS, /\.sbtn-apple\{background:#000;border-color:#000;color:#fff/)
  assert.match(SIGNIN_BUTTON_CSS, /:root\[data-theme=dark\] \.sbtn-apple\{background:#fff;border-color:#fff;color:#000\}/)
  assert.match(SIGNIN_BUTTON_CSS, /@media \(prefers-color-scheme:dark\)\{:root\[data-theme=system\] \.sbtn-google\{background:#131314[\s\S]*?:root\[data-theme=system\] \.sbtn-apple\{background:#fff/)
  assert.ok(SIGNIN_CSS.includes(SIGNIN_BUTTON_CSS)); assert.match(SIGNIN_BUTTON_CSS, /min-height:48px/); assert.match(SIGNIN_BUTTON_CSS, /inset-inline-start/)
  assert.doesNotMatch(SIGNIN_BUTTON_CSS, /url\(|@import|scaleX|rotate/)
})
test("SignInPanel: phone, Google, Apple in order; never a guest entry; recovery link; no Sedra account or password entry; nothing offered says so", () => {
  const all = html(SignInPanel({ t: V2_EN, methods: { phone: "/p", google: "/g", apple: "/a" }, recoveryHref: "https://sedra.one/account/earlier", ...TERMS }))
  assert.ok(all.indexOf('href="/p"') < all.indexOf('href="/g"') && all.indexOf('href="/g"') < all.indexOf('href="/a"'))
  assert.doesNotMatch(all, /checkout\/guest|Continue as guest/); assert.match(all, /Had an account with an email and password\? <a href="https:\/\/sedra\.one\/account\/earlier">Recover it<\/a>/)
  assert.doesNotMatch(all, /type="password"|Sedra account/)
  const g = html(SignInPanel({ t: V2_AR, heading: "h2", methods: { google: "/g" }, guestHref: "/checkout/guest", ...TERMS }))
  assert.match(g, /<h2>/); assert.ok(!g.includes("المتابعة كضيف")); assert.doesNotMatch(g, /checkout\/guest/) // a leftover guestHref is ignored: the prop no longer exists
  assert.ok(html(SignInPanel({ t: V2_EN, methods: {}, ...TERMS })).includes(V2_EN.no_methods))
})
