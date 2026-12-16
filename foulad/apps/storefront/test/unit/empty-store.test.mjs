/** SFX-04: a store with nothing to sell shows a branded, non-indexed coming-soon page; no orphan headings. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "../helpers/harness.mjs"

const emptyStore = async (site = { mode: "published", config: { contact: { whatsapp: "+973 3300 0000", phone: "+973 1700 0000" }, home: { sections: [{ type: "hero", title: { en: "Welcome" } }, { type: "product_collection", title: { en: "Featured" } }] } } }) => {
  const sf = await storefront()
  sf.backend.products = []
  sf.backend.site = site
  return sf
}

test("home and product list of an empty store: coming soon, noindex, contact in both languages, no empty grid", async () => {
  const sf = await emptyStore()
  for (const [lang, heading, wa] of [["en", "Coming soon", "Message on WhatsApp"], ["ar", "قريبًا", "راسلنا على واتساب"]]) {
    for (const path of ["/", "/products"]) {
      const r = await sf.get(path, { lang })
      assert.equal(r.status, 200)
      assert.match(r.html, /<meta name="robots" content="noindex"\/>/, `${lang} ${path}`)
      assert.match(r.html, new RegExp(`<h1 id="coming-soon">${heading}</h1>`), `${lang} ${path}`)
      assert.ok(r.text.includes(wa), `${lang} ${path}`)
      assert.doesNotMatch(r.html, /class="grid"|0 products|Featured|مختارات/, `${lang} ${path}`)
    }
  }
})

test("an empty store without a published site (fallback home) is also coming soon", async () => {
  const sf = await emptyStore(null)
  const r = await sf.get("/")
  assert.match(r.html, /id="coming-soon"/)
  assert.doesNotMatch(r.text, /Featured/)
})

test("a services site (service list or booking section) is not treated as empty", async () => {
  const sf = await emptyStore({ mode: "published", config: { home: { sections: [{ type: "hero", title: { en: "Salon" } }, { type: "booking_cta", title: { en: "Book" } }] } } })
  const r = await sf.get("/")
  assert.doesNotMatch(r.html, /id="coming-soon"|name="robots"/)
})

test("a store with products: no noindex; a search with no result says so instead of an empty grid", async () => {
  const sf = await storefront()
  const home = await sf.get("/")
  assert.doesNotMatch(home.html, /name="robots"|id="coming-soon"/)
  const r = await sf.get("/products?q=zzz")
  assert.ok(r.text.includes("No products found"))
  assert.doesNotMatch(r.html, /<div class="grid"><\/div>/)
})

test("fallback home without categories renders no empty category nav", async () => {
  const sf = await storefront()
  const r = await sf.get("/")
  assert.doesNotMatch(r.html, /<nav class="chips" aria-label="Categories"><\/nav>/)
})
