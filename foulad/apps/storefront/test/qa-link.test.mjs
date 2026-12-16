/** Private QA storefront link, Worker side (address.ts): which token is read from where, the cookie lifetime, the private response, and that a real address never uses it. */
import test from "node:test"
import assert from "node:assert/strict"
import { qaTokenOf, qaCookieMaxAge, qaCookie, qaPrivate, QA_COOKIE } from "../src/qa-link.ts"

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const SIG = "A".repeat(43)
const tok = (exp) => `qa_${b64({ v: 1, t: "ten_01TEST", e: exp, n: "abcdefgh" })}${SIG}`
const T = tok(Math.floor(Date.now() / 1000) + 3600)

test("the token comes from ?qa= (once) or the cookie; anything else is ignored", () => {
  assert.deepEqual(qaTokenOf(new URL(`https://sedra.one/qashop?qa=${T}`), null), { token: T, fromQuery: true })
  assert.deepEqual(qaTokenOf(new URL("https://sedra.one/qashop"), `a=b; ${QA_COOKIE}=${T}; c=d`), { token: T, fromQuery: false })
  for (const bad of ["x", "qa_short", "pk_" + "a".repeat(80), `${T}!`, ""]) {
    assert.equal(qaTokenOf(new URL(`https://sedra.one/qashop?qa=${encodeURIComponent(bad)}`), null), null)
    if (bad !== `${T}!`) assert.equal(qaTokenOf(new URL("https://sedra.one/qashop"), `${QA_COOKIE}=${bad}`), null)
  }
  assert.equal(qaTokenOf(new URL("https://sedra.one/qashop"), "fos_preview=abc"), null)
})

test("cookie lifetime follows the token expiry, at most 24 hours; an unreadable token gets 8 hours", () => {
  const now = Date.now()
  assert.ok(Math.abs(qaCookieMaxAge(tok(Math.floor(now / 1000) + 600), now) - 600) <= 1)
  assert.equal(qaCookieMaxAge(tok(Math.floor(now / 1000) + 10 ** 7), now), 86400)
  assert.equal(qaCookieMaxAge(tok(Math.floor(now / 1000) - 5), now), 0)
  assert.equal(qaCookieMaxAge("qa_" + "@".repeat(80) + SIG, now), 8 * 3600)
})

test("the cookie is private to the browser: HttpOnly, Secure, SameSite=Lax, bounded by the token", () => {
  const c = qaCookie(T)
  assert.match(c, new RegExp(`^${QA_COOKIE}=qa_`))
  for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) assert.ok(c.includes(part), part)
  assert.match(c, /Max-Age=\d+/)
})

test("a QA response is never indexed or cached and does not leak the link through the referrer", () => {
  const r = qaPrivate(new Response("<html></html>", { headers: { "content-type": "text/html", "cache-control": "public, max-age=3600", "cdn-cache-control": "max-age=60" } }))
  assert.match(r.headers.get("x-robots-tag"), /noindex.*nofollow.*noarchive/)
  assert.equal(r.headers.get("cache-control"), "private, no-store")
  assert.equal(r.headers.get("cdn-cache-control"), null)
  assert.equal(r.headers.get("referrer-policy"), "same-origin")
  assert.equal(r.headers.get("content-type"), "text/html")
})

import { qaOAuthStartUrl } from "../src/qa-link.ts"

test("QA OAuth start: the Worker calls Core with the QA link header (manual redirect) and follows only a provider URL", async () => {
  const seen = []
  const ok = async (url, init) => { seen.push({ url, init }); return new Response(null, { status: 302, headers: { location: "https://accounts.google.com/o/oauth2/v2/auth?state=s" } }) }
  assert.equal(await qaOAuthStartUrl(ok, "https://api.sedra.one/", "google", "https://sedra.one/account/authorize?x=1", T), "https://accounts.google.com/o/oauth2/v2/auth?state=s")
  assert.equal(seen[0].url, "https://api.sedra.one/sedra/customer/auth/google/start?return_to=" + encodeURIComponent("https://sedra.one/account/authorize?x=1"))
  assert.equal(seen[0].init.redirect, "manual"); assert.equal(seen[0].init.headers["x-sedra-qa-link"], T)
  const apple = async () => new Response(null, { status: 302, headers: { location: "https://appleid.apple.com/auth/authorize?state=s" } })
  assert.match(await qaOAuthStartUrl(apple, "https://api.sedra.one", "apple", "https://sedra.one/account", T), /^https:\/\/appleid\.apple\.com\//)
  // Anything else (a foreign Location, an error, no Location, a network failure) is null: the caller falls back to the plain redirect.
  const foreign = async () => new Response(null, { status: 302, headers: { location: "https://evil.example/auth" } })
  const err = async () => new Response("{}", { status: 409 })
  const none = async () => new Response(null, { status: 302 })
  const boom = async () => { throw new Error("network") }
  for (const f of [foreign, err, none, boom]) assert.equal(await qaOAuthStartUrl(f, "https://api.sedra.one", "google", "https://sedra.one/account", T), null)
})
