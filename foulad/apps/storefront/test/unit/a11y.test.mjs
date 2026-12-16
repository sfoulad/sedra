/** SFX-25: skip link, named controls, a real wishlist toggle, 44 px targets and heading order. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, cartFixture, tags } from "../helpers/harness.mjs"

test("skip link: translated, first in the page, visible on focus, lands on a focusable main", async () => {
  const sf = await storefront()
  for (const [lang, label] of [["en", "Skip to content"], ["ar", "انتقل إلى المحتوى"]]) {
    const { html } = await sf.get("/", { lang })
    assert.match(html, new RegExp(`<body[^>]*><a class="skip" href="#main">${label}</a>`))
    assert.match(html, /\.skip:focus\{position:fixed;[^}]*width:auto;height:auto;clip:auto/)
    assert.match(html, /<main id="main" class="wrap" tabindex="-1">/)
  }
})

test("cart stepper: named buttons per product and the quantity as an <output>", async () => {
  const sf = await storefront()
  sf.backend.carts.cart_1 = cartFixture()
  const { html } = await sf.get("/cart", { cookie: "fos_cart=cart_1" })
  assert.match(html, /aria-label="Decrease quantity of in stock a"/)
  assert.match(html, /aria-label="Increase quantity of in stock a"/)
  assert.match(html, /<output aria-label="Quantity of in stock a">2<\/output>/)
  assert.doesNotMatch(html, /aria-label="[−+]"/)
  assert.match(html, /Remove<span class="sr"> <bdi>in stock a<\/bdi><\/span>/)
})

test("wishlist: an SVG toggle with aria-pressed, reflecting the saved state", async () => {
  const sf = await storefront()
  const anon = await sf.get("/products/in-stock-a")
  assert.match(anon.html, /<button class="icon heart" type="submit" aria-pressed="false" aria-label="Save to wishlist"><svg/)
  sf.backend.wishlist = [{ id: "wl_1", product: { id: "prod_in-stock-a" } }]
  const saved = await sf.get("/products/in-stock-a", { cookie: "fos_ct=tok_test" })
  assert.match(saved.html, /<form method="post" action="\/account\/wishlist\/wl_1\/delete"><button class="icon heart on" type="submit" aria-pressed="true"/)
  assert.doesNotMatch(saved.html, />♡</)
})

test("hit areas: chips, the category link and checkout Edit links are at least 44 px tall", async () => {
  const sf = await storefront()
  const { html } = await sf.get("/products/in-stock-a")
  for (const sel of [/\.chip\{min-height:44px/, /\.co-head a\{[^}]*min-height:44px/, /\.crumb\{[^}]*min-height:44px/]) assert.match(html, sel)
  assert.match(html, /<a class="small muted crumb"/)
})

test("heading order: the product list has an h2 between the page h1 and the card h3s", async () => {
  const sf = await storefront()
  const { html } = await sf.get("/products")
  const levels = [...html.matchAll(/<h([1-6])/g)].map((m) => Number(m[1]))
  for (let i = 1; i < levels.length; i++) assert.ok(levels[i] - levels[i - 1] <= 1, `h${levels[i - 1]} -> h${levels[i]}`)
  assert.equal(tags(html, /<h2 class="sr">/).length, 1)
})
