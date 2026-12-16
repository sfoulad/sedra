/** Website taken offline (website.unpublish): a bilingual closed page, 503 + Retry-After, nothing to buy. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "../helpers/harness.mjs"

const OFFLINE = {
  mode: "unpublished", published_state: "unpublished", config: null,
  unavailable: { since: "2026-12-01T10:00:00.000Z", branding: { store_name: { en: "Rose Shop", ar: "متجر الورد" }, logo_url: "https://media.sedra.one/logo.png" }, contact: { whatsapp: "+973 3300 0000", phone: "+973 1700 0000", email: null, opening_hours: null } },
}
const offline = async () => { const sf = await storefront(); sf.backend.site = OFFLINE; return sf }

test("every public page is the closed page: 503, Retry-After, no-store, noindex, both languages", async () => {
  const sf = await offline()
  for (const path of ["/", "/products", "/products/rose", "/search?q=x", "/pages/about", "/cart", "/checkout", "/sitemap.xml", "/nope"]) {
    const r = await sf.get(path)
    assert.equal(r.status, 503, path)
    assert.equal(r.headers.get("retry-after"), "3600", path)
    assert.equal(r.headers.get("cache-control"), "no-store", path)
    assert.match(r.html, /<meta name="robots" content="noindex"\/>/, path)
    assert.ok(r.text.includes("Temporarily closed") && r.text.includes("مغلق مؤقتًا"), path)
    assert.ok(r.text.includes("Rose Shop"), path)
    assert.doesNotMatch(r.html, /add_to_cart|Add to cart|name="quantity"|<script/i, path)
  }
})

test("Arabic first for an Arabic visitor (lang and dir), contact actions, viewport meta", async () => {
  const sf = await offline()
  const r = await sf.get("/", { lang: "ar" })
  assert.equal(r.status, 503)
  assert.match(r.html, /<html lang="ar" dir="rtl">/)
  assert.ok(r.text.includes("متجر الورد"))
  assert.ok(r.text.indexOf("مغلق مؤقتًا") < r.text.indexOf("Temporarily closed"))
  assert.match(r.html, /href="https:\/\/wa.me\/97333000000"/)
  assert.match(r.html, /href="tel:\+97317000000"/)
  assert.match(r.html, /name="viewport" content="width=device-width, initial-scale=1"/)
})

test("a POST cannot add to the cart while offline", async () => {
  const sf = await offline()
  const r = await sf.post("/cart/add", { variant_id: "var_rose", quantity: "1" })
  assert.equal(r.status, 503)
  assert.ok(!sf.backend.calls.some((x) => x.method === "POST" && /\/store\/carts/.test(x.path)), "no cart write reached Core")
})

test("account pages stay reachable; robots.txt and health are unchanged", async () => {
  const sf = await offline()
  assert.notEqual((await sf.get("/account/login")).status, 503)
  assert.equal((await sf.get("/robots.txt")).status, 200)
  assert.equal((await sf.get("/health")).status, 200)
})

test("a live or never-published site is not affected", async () => {
  const sf = await storefront()
  sf.backend.site = { mode: "unpublished", config: null }
  const r = await sf.get("/")
  assert.equal(r.status, 200)
  assert.doesNotMatch(r.text, /Temporarily closed/)
})
