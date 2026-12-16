/** SFX-15: branded error pages, error codes instead of backend text, no 500 from cart actions, time limits. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, cartFixture, tags } from "../helpers/harness.mjs"

test("unknown product and unknown path: branded 404 inside the layout, with search and two ways back, in both languages", async () => {
  const sf = await storefront()
  for (const [lang, title] of [["en", "Page not found"], ["ar", "الصفحة غير موجودة"]]) {
    for (const path of ["/products/nope", "/no/such/page", "/pages/nope"]) {
      const r = await sf.get(path, { lang })
      assert.equal(r.status, 404, path)
      assert.match(r.html, new RegExp(`<h1 id="err-h">${title}</h1>`), `${lang} ${path}`)
      assert.match(r.html, /<header class="site/)
      assert.equal(tags(r.html, /action="\/products"/).length >= 1, true)
      assert.match(r.html, /<a class="btn ghost" href="\/">/)
      assert.match(r.html, /<meta name="robots" content="noindex"\/>/)
    }
  }
})

test("backend down: the store answers 503 with Retry-After and a bilingual page, not a hang or plain text", async () => {
  const sf = await storefront()
  sf.backend.fail["/store/sedra/tenant"] = "network"
  const r = await sf.get("/")
  assert.equal(r.status, 503)
  assert.equal(r.headers.get("retry-after"), "30")
  assert.match(r.html, /This store is temporarily unavailable/)
  assert.match(r.html, /المتجر غير متاح مؤقتًا/)
})

test("a stalled backend is abandoned after the read time limit (3 s)", async () => {
  const sf = await storefront()
  sf.backend.fail["/store/sedra/tenant"] = "timeout"
  const t0 = Date.now()
  const r = await sf.get("/products")
  assert.equal(r.status, 503)
  assert.ok(Date.now() - t0 < 4500, `took ${Date.now() - t0} ms`)
})

test("an unexpected failure renders the branded 500 inside the layout", async () => {
  const sf = await storefront()
  sf.backend.fail["/store/products"] = { status: 500, body: { message: "internal: relation does not exist" } }
  const r = await sf.get("/products")
  assert.equal(r.status, 500)
  assert.match(r.html, /<h1 id="err-h">Something went wrong<\/h1>/)
  assert.doesNotMatch(r.html, /relation does not exist/)
})

test("cart: '+' above stock never returns a 500; it redirects with a code and the text comes from the dictionary", async () => {
  const sf = await storefront()
  sf.backend.carts.cart_1 = cartFixture()
  sf.backend.fail["/store/carts/cart_1/line-items/li_1"] = { status: 400, body: { message: "Variant var_in-stock-a does not have the required inventory" } }
  const r = await sf.post("/cart/update", { line_id: "li_1", quantity: "9" }, { cookie: "fos_cart=cart_1" })
  assert.equal(r.status, 303)
  assert.equal(r.location, "/cart?error=stock")
  const page = await sf.get("/cart?error=stock", { cookie: "fos_cart=cart_1", lang: "ar" })
  assert.ok(page.text.includes("الكمية المتوفرة لا تكفي لهذا الطلب."))
  assert.doesNotMatch(page.html, /required inventory/)
})

test("cart: the '+' button is not offered at the stock limit", async () => {
  const sf = await storefront()
  const cart = cartFixture()
  cart.items[1].quantity = 3 // in-stock-c has 3 in stock
  cart.items[1].product_id = "prod_in-stock-c"
  cart.items[0].product_id = "prod_in-stock-a"
  sf.backend.carts.cart_1 = cart
  const r = await sf.get("/cart", { cookie: "fos_cart=cart_1" })
  assert.equal(tags(r.html, /name="quantity" value="4"/).length, 0, "no +1 above stock for in-stock-c")
  assert.equal(tags(r.html, /name="quantity" value="3"/).length, 1, "in-stock-a (8 in stock) can still go from 2 to 3")
  assert.equal(tags(r.html, /class="step-max"/).length, 1)
})

test("error text in the query string is ignored: only known codes are shown", async () => {
  const sf = await storefront()
  sf.backend.carts.cart_1 = cartFixture()
  const r = await sf.get("/cart?error=" + encodeURIComponent("Call +1 555 to claim a prize"), { cookie: "fos_cart=cart_1" })
  assert.doesNotMatch(r.html, /claim a prize/)
  assert.ok(r.text.includes("Something went wrong. Please try again."))
})

test("promo error appears next to the promo field; a declined payment reopens the payment step with the message inside it", async () => {
  const sf = await storefront()
  sf.backend.carts.cart_1 = cartFixture()
  sf.backend.fail["/store/carts/cart_1/promotions"] = { status: 400, body: { message: "The promotion code BAD is invalid" } }
  const p = await sf.post("/cart/promo", { code: "bad" }, { cookie: "fos_cart=cart_1" })
  assert.equal(p.location, "/cart?error=promo")
  const cart = await sf.get(p.location, { cookie: "fos_cart=cart_1" })
  assert.match(cart.html, /<p class="field-error" id="code-err" role="alert">This code cannot be used/)
  assert.doesNotMatch(cart.html, /is invalid/)

  const c2 = cartFixture({ withShipping: true, shipping: 1 })
  c2.email = "a@b.test"
  c2.shipping_address = { address_1: "Road 1" }
  c2.metadata = { sedra_checkout: { mode: "delivery", name: "Sara", option_id: "so_standard", provider: "sandbox:decline" } }
  sf.backend.carts.cart_2 = c2
  const co = await sf.get("/checkout?edit=3&error=payment", { cookie: "fos_cart=cart_2" })
  const open = /<section class="co-sec open"[^>]*aria-labelledby="co-3">([\s\S]*?)<\/section>/.exec(co.html)?.[1] ?? ""
  assert.match(open, /<div class="alert" role="alert">The payment was declined/)
})

test("browser-requested files (favicon.ico) get a tiny 404 without any Store API call", async () => {
  const sf = await storefront()
  const before = sf.backend.calls.length
  const r = await sf.get("/favicon.ico")
  assert.equal(r.status, 404)
  assert.equal(r.html, "")
  assert.equal(sf.backend.calls.length, before, "no Core call")
})
