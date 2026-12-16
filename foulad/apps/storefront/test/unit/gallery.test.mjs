/** SFX-14: every photo is reachable by click and keyboard; one sticky bar on mobile. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, product, tags } from "../helpers/harness.mjs"

const withPhotos = async () => {
  const sf = await storefront()
  sf.backend.products = [product("lamp", 4, 9, { thumbnail: "https://img.test/1.jpg", images: [{ url: "https://img.test/2.jpg" }, { url: "https://img.test/3.jpg" }] })]
  return sf
}

test("gallery: focusable named region, one anchor per photo, counter isolated left-to-right", async () => {
  const sf = await withPhotos()
  for (const [lang, label, d] of [["en", "Photos", "0123456789"], ["ar", "الصور", "٠١٢٣٤٥٦٧٨٩"]]) {
    sf.backend.tenant.numerals = lang === "ar" ? "arab" : undefined // Arabic-Indic is the per-business option; Western is the default
    const { html } = await sf.get("/products/lamp", { lang })
    assert.match(html, new RegExp(`<div class="pgallery" role="region" aria-label="${label}" tabindex="0">`))
    for (const n of [1, 2, 3]) {
      assert.match(html, new RegExp(`<figure id="m-${n}">`))
      assert.match(html, new RegExp(`<a href="#m-${n}" aria-label="[^"]+ ${d[n]} / ${d[3]}">`))
    }
    assert.match(html, new RegExp(`<figcaption aria-hidden="true"><bdi dir="ltr">${d[2]} / ${d[3]}</bdi></figcaption>`))
  }
})

test("mobile: the product page has one sticky bar (price and add to cart) and no tab bar", async () => {
  const sf = await withPhotos()
  const { html } = await sf.get("/products/lamp")
  assert.equal(tags(html, /class="tabbar"/).length, 0)
  const bar = /<div class="buybar">([\s\S]*?)<\/div>/.exec(html)[1]
  assert.match(bar, /class="price mob"/)
  assert.equal(tags(bar, /<button/).length, 1, "only the main action is sticky")
  assert.match(html, /scroll-padding-bottom:96px/)
  assert.match(html, /\.buybar\{position:fixed;inset-inline:0;bottom:0;/)
})

test("desktop: photos stack in the first column instead of a mouse-unreachable scroll strip", async () => {
  const sf = await withPhotos()
  const { html } = await sf.get("/products/lamp")
  assert.match(html, /@media \(min-width:761px\)\{\.pgallery\{grid-auto-flow:row;/)
})

test("other pages keep the tab bar", async () => {
  const sf = await withPhotos()
  assert.equal(tags((await sf.get("/products")).html, /class="tabbar"/).length, 1)
})
