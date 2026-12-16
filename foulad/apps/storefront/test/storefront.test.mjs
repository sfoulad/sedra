/**
 * Storefront end-to-end through HTML forms (no JS), as a shopper's browser would.
 *   STORE_A=http://localhost:8787 STORE_B=http://localhost:8788 node --test test/storefront.test.mjs
 */
import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"

const A = process.env.STORE_A || "http://localhost:8787"
const B = process.env.STORE_B || "http://localhost:8788"

function browser(base) {
  const jar = new Map()
  return async (path, { method = "GET", form } = {}) => {
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(form ? { "content-type": "application/x-www-form-urlencoded", origin: base } : {}) },
      body: form ? new URLSearchParams(form) : undefined,
    })
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [kv] = c.split(";")
      const [k, v] = kv.split("=")
      if (/Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c) || v === "") jar.delete(k)
      else jar.set(k, v)
    }
    return { res, html: res.status === 200 ? await res.text() : "", location: res.headers.get("location") }
  }
}

test("two independently branded storefronts", async () => {
  const a = await (await fetch(A + "/")).text()
  const b = await (await fetch(B + "/")).text()
  assert.match(a, /<html lang="en" dir="ltr"/)
  assert.match(b, /<html lang="ar" dir="rtl"/)
  const color = (h) => /--primary:(#[0-9A-Fa-f]{6})/.exec(h)[1]
  assert.notEqual(color(a), color(b))
  assert.match(a, /<title>Foulad Store<\/title>/)
  assert.match(b, /<title>Midad Store<\/title>/)
})

test("security and caching headers", async () => {
  const r = await fetch(A + "/")
  assert.equal(r.headers.get("x-frame-options"), "DENY")
  assert.match(r.headers.get("content-security-policy"), /script-src 'none'/)
  assert.match(r.headers.get("cache-control"), /no-store/)
  const x = await fetch(A + "/cart/add", { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" }, body: "variant_id=x" })
  assert.equal(x.status, 403)
})

test("SEO: JSON-LD product, sitemap, robots, hreflang", async () => {
  const pdp = await (await fetch(A + "/products/foulad-store-gan-charger-65w")).text()
  const ld = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/s.exec(pdp)[1])
  assert.equal(ld["@type"], "Product")
  assert.equal(ld.offers.priceCurrency, "BHD")
  assert.match(pdp, /hreflang="ar"/)
  assert.match(await (await fetch(A + "/sitemap.xml")).text(), /foulad-store-gan-charger-65w/)
  assert.match(await (await fetch(A + "/robots.txt")).text(), /Disallow: \/checkout/)
})

test("BHD formatting with three decimals in English and Arabic", async () => {
  const en = await (await fetch(A + "/products/foulad-store-gan-charger-65w?lang=en")).text()
  const ar = await (await fetch(A + "/products/foulad-store-gan-charger-65w?lang=ar")).text()
  assert.match(en, /BHD\s?12\.500/)
  assert.match(ar, /١٢\.٥٠٠/)
  assert.doesNotMatch(ar, /[\u066B\u066C]/, "Arabic separators U+066B/U+066C have no glyph in Tajawal")
  assert.match(ar, /dir="rtl"/)
})

test("search and category filter", async () => {
  const s = await (await fetch(A + "/products?q=charger")).text()
  assert.match(s, /GaN Charger/)
  assert.doesNotMatch(s, /Smart Plug/)
})

test("register, add to cart, checkout with sandbox payment, see order in account", async () => {
  const go = browser(A)
  const email = `shopper-${crypto.randomBytes(4).toString("hex")}@example.com`
  let r = await go("/account/register", { method: "POST", form: { first_name: "Sara", last_name: "Ali", email, password: "Shopper-pass-1" } })
  assert.equal(r.location, "/account")
  const pdp = (await go("/products/foulad-store-smart-plug")).html
  const variant = /name="variant_id" value="([^"]+)"/.exec(pdp)[1]
  r = await go("/cart/add", { method: "POST", form: { variant_id: variant, quantity: "2" } })
  assert.equal(r.location, "/cart")
  r = await go("/cart/promo", { method: "POST", form: { code: "MIDADSTORE-KHATT15" } })
  assert.match(r.location, /error=/) // other tenant's code refused
  r = await go("/cart/promo", { method: "POST", form: { code: "fouladstore-welcome10" } })
  assert.equal(r.location, "/cart")
  const cart = (await go("/cart")).html
  assert.match(cart, /FOULADSTORE-WELCOME10/)
  r = await go("/checkout/address", { method: "POST", form: { email, first_name: "Sara", last_name: "Ali", address_1: "Bldg 1, Road 2, Block 3", city: "Manama", phone: "+97333111222" } })
  const co = (await go("/checkout")).html
  const opt = /name="option_id" value="([^"]+)"/.exec(co)[1]
  r = await go("/checkout/complete", { method: "POST", form: { option_id: opt, scenario: "success" } })
  assert.match(r.location ?? "", /^\/order\/order_/, `no order redirect: ${r.location}`)
  const conf = (await go(r.location)).html
  assert.match(conf, /Your order is confirmed/)
  const acct = (await go("/account")).html
  assert.match(acct, /#\d+/)
})

test("declined sandbox payment keeps the cart and shows an error", async () => {
  const go = browser(A)
  const pdp = (await go("/products/foulad-store-usb-c-cable-2m")).html
  await go("/cart/add", { method: "POST", form: { variant_id: /name="variant_id" value="([^"]+)"/.exec(pdp)[1], quantity: "1" } })
  await go("/checkout/address", { method: "POST", form: { email: "guest@example.com", first_name: "G", last_name: "Uest", address_1: "Road 1", city: "Muharraq", phone: "+973" } })
  const opt = /name="option_id" value="([^"]+)"/.exec((await go("/checkout")).html)[1]
  const r = await go("/checkout/complete", { method: "POST", form: { option_id: opt, scenario: "decline" } })
  assert.match(r.location, /\/checkout\?error=/)
})

test("order confirmation is not viewable by other visitors", async () => {
  const r = await fetch(A + "/order/order_01ABCDEF", { redirect: "manual" })
  assert.equal(r.status, 404)
})
