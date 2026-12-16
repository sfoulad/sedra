/** SFX-05: in-stock products first, a text sold-out badge, and one alternative action on a sold-out product page. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, product, tags } from "../helpers/harness.mjs"

const handles = (html) => [...html.matchAll(/<a class="card[^"]*" href="\/products\/([^"]+)"/g)].map((m) => m[1])

test("lists put in-stock products first, in every sort order and on the home page", async () => {
  const sf = await storefront()
  sf.backend.products = [product("sold-1", 1, 0), product("ok-1", 9, 4), product("sold-2", 3, 0), product("ok-2", 2, 50)]
  assert.deepEqual(handles((await sf.get("/products")).html), ["ok-1", "ok-2", "sold-1", "sold-2"])
  assert.deepEqual(handles((await sf.get("/products?sort=price_low")).html), ["ok-2", "ok-1", "sold-1", "sold-2"])
  assert.deepEqual(handles((await sf.get("/products?sort=price_high")).html), ["ok-1", "ok-2", "sold-2", "sold-1"])
  assert.deepEqual(handles((await sf.get("/")).html), ["ok-1", "ok-2", "sold-1", "sold-2"])
})

test("site collections also list in-stock products first (unless the merchant picked the products)", async () => {
  const sf = await storefront()
  sf.backend.products = [product("sold-1", 1, 0), product("ok-1", 9, 4)]
  sf.backend.site = { mode: "published", config: { home: { sections: [{ type: "product_collection", title: { en: "New" } }] } } }
  assert.deepEqual(handles((await sf.get("/")).html), ["ok-1", "sold-1"])
})

test("a sold-out card carries a text badge in the shopper's language", async () => {
  const sf = await storefront()
  const en = await sf.get("/products")
  assert.match(en.html, /<a class="card sold" href="\/products\/sold-out-b"><div class="img">(?:<img[^>]*>)?<span class="sold-badge">Sold out<\/span>/)
  const ar = await sf.get("/products", { lang: "ar" })
  assert.match(ar.html, /<span class="sold-badge">نفدت الكمية<\/span>/)
})

test("sold-out product page: no buy form, no quantity, no disabled button; one alternative action", async () => {
  const sf = await storefront()
  const r = await sf.get("/products/sold-out-b")
  assert.equal(tags(r.html, /<form[^>]*action="\/cart\/add"/).length, 0)
  assert.equal(tags(r.html, /name="quantity"/).length, 0)
  assert.equal(tags(r.html, /disabled/).length, 0)
  assert.ok(r.text.includes("Sold out"))
  assert.equal(tags(r.html, /<a class="btn"/).length, 1)
  assert.match(r.html, /<a class="btn" href="\/products">See products in stock<\/a>/)
  sf.backend.site = { mode: "published", config: { contact: { whatsapp: "+973 3300 0000" } } }
  const sf2 = await storefront()
  sf2.backend.site = { mode: "published", config: { contact: { whatsapp: "+973 3300 0000" } } }
  const w = await sf2.get("/products/sold-out-b", { lang: "ar" })
  assert.match(w.html, /<a class="btn" href="https:\/\/wa\.me\/97333000000\?text=[^"]+" rel="noopener">استفسر عنه على واتساب<\/a>/)
})

test("an in-stock product keeps its enabled buy buttons", async () => {
  const sf = await storefront()
  const r = await sf.get("/products/in-stock-a")
  assert.equal(tags(r.html, /<form[^>]*action="\/cart\/add"/).length, 1)
  assert.equal(tags(r.html, /<button[^>]*disabled/).length, 0)
})
