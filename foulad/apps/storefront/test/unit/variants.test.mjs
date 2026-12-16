/** SFX-13: variant choices are links; each variant URL renders that variant's price, stock, photo and selected chip. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, product, variant, tags, visibleText } from "../helpers/harness.mjs"

const tee = () => {
  const opt = (size, colour) => [{ option_id: "opt_size", value: size }, { option_id: "opt_colour", value: colour }]
  return product("tee", 5, 10, {
    options: [{ id: "opt_size", title: "Size", values: [{ value: "S" }, { value: "M" }] }, { id: "opt_colour", title: "Colour", values: [{ value: "Black" }, { value: "White" }] }],
    variants: [
      variant("v_s_black", 5, 4, { options: opt("S", "Black"), thumbnail: "https://img.test/s-black.jpg" }),
      variant("v_s_white", 6, 0, { options: opt("S", "White"), thumbnail: "https://img.test/s-white.jpg" }),
      variant("v_m_black", 7, 2, { options: opt("M", "Black"), thumbnail: "https://img.test/m-black.jpg" }),
      variant("v_m_white", 8, 9, { options: opt("M", "White"), thumbnail: "https://img.test/m-white.jpg" }),
    ],
  })
}

test("each variant URL renders its own price, stock, photo and selected chip, with JavaScript off", async () => {
  const sf = await storefront()
  sf.backend.products = [tee()]
  const cases = { v_s_black: ["5.000", "Only 4 left", "s-black"], v_m_black: ["7.000", "Only 2 left", "m-black"], v_m_white: ["8.000", "In stock", "m-white"] }
  for (const [id, [price, stock, img]] of Object.entries(cases)) {
    const r = await sf.get(`/products/tee?variant=${id}`)
    const text = visibleText(r.html)
    assert.ok(text.includes(`BHD ${price}`), `${id} price`)
    assert.ok(text.includes(stock), `${id} stock`)
    assert.match(r.html, new RegExp(`<figure[^>]*><img src="https://img\\.test/${img}\\.jpg"`), `${id} photo first`)
    assert.match(r.html, new RegExp(`<input type="hidden" name="variant_id" value="${id}"/>`), `${id} in the form`)
    assert.equal(tags(r.html, /aria-current="true"/).length, 2, `${id}: one selected chip per option`)
    assert.equal(tags(r.html, /type="radio"/).length, 0, "no radios")
  }
})

test("chips keep the other choice: from M / Black, 'White' links to M / White and 'S' to S / Black", async () => {
  const sf = await storefront()
  sf.backend.products = [tee()]
  const r = await sf.get("/products/tee?variant=v_m_black")
  assert.match(r.html, /href="\/products\/tee\?variant=v_m_white"[^>]*><bdi>White<\/bdi>/)
  assert.match(r.html, /href="\/products\/tee\?variant=v_s_black"[^>]*><bdi>S<\/bdi>/)
  assert.match(visibleText(r.html), /Size\s*:\s*M/)
})

test("a sold-out choice is marked in text and offers no buy form", async () => {
  const sf = await storefront()
  sf.backend.products = [tee()]
  const r = await sf.get("/products/tee?variant=v_s_white")
  assert.match(r.html, /class="chip opt-chip on off"[^>]*><bdi>White<\/bdi><span class="sr"> \(Sold out\)<\/span>/)
  assert.equal(tags(r.html, /action="\/cart\/add"/).length, 0)
  assert.ok(visibleText(r.html).includes("This option is sold out"))
})

test("a product without options lists its variants as chips; a single-variant product has none", async () => {
  const sf = await storefront()
  sf.backend.products = [product("plain", 2, 5, { variants: [variant("va", 2, 5, { title: "Small" }), variant("vb", 3, 5, { title: "Large" })] }), product("one", 2, 5)]
  const r = await sf.get("/products/plain")
  assert.match(r.html, /href="\/products\/plain\?variant=vb"[^>]*><bdi>Large<\/bdi>/)
  assert.equal(tags((await sf.get("/products/one")).html, /opt-chip/).length, 0)
})
