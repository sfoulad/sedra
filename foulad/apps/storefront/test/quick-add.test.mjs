/**
 * Quick add on product cards (Sedra theme): a one-option product is added from the card and the shopper comes back
 * to that card with a confirmation; products with options open their page; sold-out cards and stores that cannot take
 * orders get no button; the return address is always this site. Offline: node --test test/quick-add.test.mjs
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, product } from "./helpers/harness.mjs"
import { sedraSite } from "./evidence/sedra-store.mjs"

async function sedraStore() {
  const sf = await storefront()
  sf.backend.site = (await sedraSite("retail")).site
  return sf
}

test("quick add: Sedra cards carry an Add-to-cart button that returns to the card; sold-out cards have none", async () => {
  const sf = await sedraStore()
  const r = await sf.get("/products")
  assert.equal(r.status, 200)
  assert.match(r.html, /<div class="card-qa" id="p-in-stock-a">/)
  const form = /<div class="card-qa" id="p-in-stock-a">[\s\S]*?<form class="qa" method="post" action="\/cart\/add">([\s\S]*?)<\/form>/.exec(r.html)[1]
  assert.match(form, /name="quantity" value="1"/)
  assert.match(form, /name="back" value="\/products#p-in-stock-a"/)
  assert.match(form, /aria-label="Add to cart: in stock a"/)
  assert.doesNotMatch(r.html, /id="p-sold-out-b"/)
  assert.doesNotMatch(r.html, /<script(?![^>]*ld\+json)/)
})

test("quick add: a product with options links to its page instead of adding", async () => {
  const sf = await sedraStore()
  const p = product("two-sizes", 4, 5)
  p.variants = [{ ...p.variants[0], id: "var_s" }, { ...p.variants[0], id: "var_m" }]
  sf.backend.products = [p]
  const r = await sf.get("/products")
  assert.match(r.html, /<div class="card-qa" id="p-two-sizes">[\s\S]*?<a class="qa-btn" href="\/products\/two-sizes" aria-label="Choose an option: two sizes">/)
  assert.doesNotMatch(r.html, /name="variant_id" value="var_s"/)
})

test("quick add: posting from a card comes back to the card with a confirmation; a hostile back goes to the cart", async () => {
  const sf = await sedraStore()
  const ok = await sf.post("/cart/add", { variant_id: "var_in-stock-a", quantity: "1", back: "/products?category=x#p-in-stock-a" })
  assert.equal(ok.status, 303)
  assert.equal(ok.location, "/products?category=x&added=1#p-in-stock-a")
  for (const back of ["//evil.example/x", "https://evil.example/", "/\\evil.example"]) {
    const bad = await sf.post("/cart/add", { variant_id: "var_in-stock-a", quantity: "1", back })
    assert.equal(bad.location, "/cart", back)
  }
  const plain = await sf.post("/cart/add", { variant_id: "var_in-stock-a", quantity: "1" })
  assert.equal(plain.location, "/cart")
  const page = await sf.get("/products?added=1")
  assert.match(page.html, /<div class="added-toast" role="status"><span>Added to your cart<\/span><a href="\/cart">View cart<\/a><\/div>/)
  assert.doesNotMatch(page.html, /<link rel="canonical" href="[^"]*added=1/)
})

test("quick add: no button when the store cannot take orders, and none outside the Sedra theme", async () => {
  const closed = await sedraStore()
  closed.backend.tenant = { ...closed.backend.tenant, demo_data: false, is_test_business: false }
  assert.doesNotMatch((await closed.get("/products")).html, /class="qa-btn"/)
  const legacy = await storefront()
  assert.doesNotMatch((await legacy.get("/products")).html, /class="qa-btn"|card-qa/)
})

test("compact footer (Sedra theme): folding link groups, contact as named icon buttons, legal identity kept", async () => {
  const sf = await sedraStore()
  const site = sf.backend.site
  site.config.footer = { ...(site.config.footer ?? {}), show_locations: true }
  site.config.contact = { phone: "+973 1700 0000", whatsapp: "+973 3300 0000", email: "hi@x.test", address: { en: "Road 1, Manama", ar: "طريق 1، المنامة" } }
  site.business = { legal_name: { en: "QA Trading W.L.L.", ar: "كيو إيه للتجارة" }, cr_number: "12345", cr_branch: "1" }
  const f = /<footer class="site"[\s\S]*?<\/footer>/.exec((await sf.get("/")).html)[0]
  assert.match(f, /<details class="fc-acc"><summary>Shop<\/summary><nav aria-label="Shop"><ul><li><a href="\/products">All products<\/a>/)
  assert.match(f, /<details class="fc-acc"><summary>Help<\/summary>/)
  assert.match(f, /<a href="tel:\+97317000000" aria-label="Call \+973 1700 0000"/)
  assert.match(f, /<a href="https:\/\/wa\.me\/97333000000" aria-label="WhatsApp \+973 3300 0000"/)
  assert.match(f, /<a href="mailto:hi@x\.test" aria-label="hi@x\.test"/)
  assert.match(f, /QA Trading W\.L\.L\. · CR 12345-1/)
  assert.match(f, /Road 1, Manama/)
  assert.doesNotMatch(f, /<details[^>]* open/)
})
