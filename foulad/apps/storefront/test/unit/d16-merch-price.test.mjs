/**
 * D16 criterion 8 (merchandising: related rail, sold-out never leads) and criterion 6 (price and tax clarity:
 * "calculated next", price-basis statement from VAT registration, no VAT claim when Core does not say).
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, cartFixture, product, load } from "../helpers/harness.mjs"

const handles = (html) => [...html.matchAll(/<a class="card[^"]*" href="\/products\/([^"]+)"/g)].map((m) => m[1])
const railOf = (html) => /<section class="related"[\s\S]*?<\/section>/.exec(html)?.[0] ?? ""
const TEA = { id: "pcat_1", name: "Tea", name_ar: "شاي" }
const inCat = (p, cats = [TEA]) => ({ ...p, categories: cats })

// ---- criterion 8 ---------------------------------------------------------------------------------------------

test("scenario 1, related available: same category, in stock first, the product itself excluded, at most four", async () => {
  const sf = await storefront()
  sf.backend.products = [
    inCat(product("main", 5, 3)), inCat(product("sold-1", 5, 0)), inCat(product("ok-1", 5, 4)), inCat(product("sold-2", 5, 0)), inCat(product("ok-2", 5, 9)),
    inCat(product("ok-3", 5, 9)), inCat(product("ok-4", 5, 9)), product("other-cat", 5, 9),
  ]
  for (const lang of ["en", "ar"]) {
    const r = await sf.get("/products/main", { lang })
    const rail = railOf(r.html)
    assert.ok(rail, lang)
    assert.deepEqual(handles(rail), ["ok-1", "ok-2", "ok-3", "ok-4"], lang)
    assert.ok(rail.includes(lang === "en" ? "You may also like" : "قد يعجبك أيضًا"))
    assert.match(rail, /<h2 id="related-h">/)
  }
})

test("scenario 2, none related: the rail is hidden (a lone product in its category)", async () => {
  const sf = await storefront()
  sf.backend.products = [inCat(product("only", 5, 3)), product("elsewhere", 5, 3)]
  const r = await sf.get("/products/only")
  assert.equal(railOf(r.html), "")
  assert.doesNotMatch(r.html, /related-h/)
})

test("scenario 3, all related sold out: no row of sold-out items; with one in stock, sold-out ones only follow it", async () => {
  const sf = await storefront()
  sf.backend.products = [inCat(product("main", 5, 3)), inCat(product("s1", 5, 0)), inCat(product("s2", 5, 0))]
  assert.equal(railOf((await sf.get("/products/main")).html), "")
  const sf2 = await storefront()
  sf2.backend.products = [inCat(product("main", 5, 3)), inCat(product("s1", 5, 0)), inCat(product("ok", 5, 2)), inCat(product("s2", 5, 0))]
  assert.deepEqual(handles(railOf((await sf2.get("/products/main")).html)), ["ok", "s1", "s2"])
})

test("a product without a category gets the store's newest in-stock products, under its own heading", async () => {
  const sf = await storefront()
  sf.backend.products = [product("lone", 5, 3), product("a", 5, 0), product("b", 5, 2)]
  const rail = railOf((await sf.get("/products/lone")).html)
  assert.deepEqual(handles(rail), ["b", "a"])
  assert.ok(rail.includes("More from this store"))
})

test("sold-out products never lead a collection, the default home or the list; curated picks keep the merchant's order", async () => {
  const sf = await storefront()
  // 14 newest are sold out; the in-stock ones sit beyond a 12-item limit and must still lead.
  const sold = Array.from({ length: 14 }, (_, i) => product(`sold-${i}`, 1, 0))
  sf.backend.products = [...sold, product("ok-1", 1, 5), product("ok-2", 1, 5)]
  sf.backend.site = { mode: "published", config: { home: { sections: [{ type: "product_collection", title: { en: "New" }, limit: 12 }] } } }
  const col = handles((await sf.get("/")).html)
  assert.deepEqual(col.slice(0, 2), ["ok-1", "ok-2"])
  assert.equal(col.length, 12)
  const plain = await storefront()
  plain.backend.products = sf.backend.products
  const home = handles((await plain.get("/")).html)
  assert.deepEqual(home.slice(0, 2), ["ok-1", "ok-2"])
  const list = handles((await plain.get("/products")).html)
  assert.deepEqual(list.slice(0, 2), ["ok-1", "ok-2"])
  const curated = await storefront()
  curated.backend.products = sf.backend.products
  curated.backend.site = { mode: "published", config: { home: { sections: [{ type: "product_collection", product_ids: ["prod_sold-0", "prod_ok-1"], limit: 12 }] } } }
  assert.deepEqual(handles((await curated.get("/")).html), ["sold-0", "ok-1"])
})

// ---- criterion 6 ---------------------------------------------------------------------------------------------

const VAT_ON = { vat_registered: true, charges_vat: true }
const VAT_OFF = { vat_registered: false, charges_vat: false }
const BASIS = {
  on: { en: "Prices exclude VAT. VAT is added at checkout.", ar: "الأسعار لا تشمل ضريبة القيمة المضافة. تُضاف عند إتمام الطلب." },
  off: { en: "No VAT is charged.", ar: "لا تُحتسب ضريبة قيمة مضافة." },
}
/** A cart as Core prices it for a business that charges no VAT: tax_total 0 and no VAT in the total. */
const untaxed = (c) => ({ ...c, items: c.items.map((i) => ({ ...i, tax_total: 0, original_total: i.subtotal, total: i.subtotal })), total: Math.round((c.total - c.tax_total) * 1000) / 1000, tax_total: 0 })
/** The page without its styles and without the one price-basis statement (the only place VAT may be named when it is off). */
const stripBasis = (html) => html.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<p class="small muted price-basis">[^<]*<\/p>/g, "")
const surfaces = async (sf, lang) => {
  sf.backend.carts.cart_1 = sf.backend.tenant.charges_vat === true ? cartFixture() : untaxed(cartFixture())
  return {
    product: (await sf.get("/products/in-stock-a", { lang })).html,
    cart: (await sf.get("/cart", { lang, cookie: "fos_cart=cart_1" })).html,
    checkout: (await sf.get("/checkout", { lang, cookie: "fos_cart=cart_1; fos_ct=tok_test" })).html,
  }
}

for (const [mode, vat] of [["on", VAT_ON], ["off", VAT_OFF]]) {
  for (const lang of ["en", "ar"]) {
    test(`price basis, VAT ${mode} (${lang}): stated once on the product page, the cart and the checkout summary`, async () => {
      const sf = await storefront()
      Object.assign(sf.backend.tenant, vat)
      const s = await surfaces(sf, lang)
      for (const [name, html] of Object.entries(s)) {
        assert.equal((html.match(/class="small muted price-basis"/g) ?? []).length, 1, `${name}: one statement`)
        assert.ok(html.includes(`>${BASIS[mode][lang]}<`), `${name}: ${BASIS[mode][lang]}`)
      }
      if (mode === "off") for (const html of [s.cart, s.checkout]) assert.doesNotMatch(stripBasis(html), /VAT|ضريبة/)
    })
  }
}

test("no VAT claim when Core does not say: fields missing, or registered but not charging yet", async () => {
  for (const vat of [{}, { vat_registered: undefined, charges_vat: undefined }, { vat_registered: null, charges_vat: null }, { vat_registered: true, charges_vat: false }, { charges_vat: false }, { vat_registered: false }]) {
    const sf = await storefront()
    delete sf.backend.tenant.vat_registered; delete sf.backend.tenant.charges_vat
    Object.assign(sf.backend.tenant, vat)
    for (const lang of ["en", "ar"]) {
      const s = await surfaces(sf, lang)
      for (const [name, html] of Object.entries(s)) {
        assert.doesNotMatch(html, /price-basis/, `${name} ${JSON.stringify(vat)}`)
        assert.doesNotMatch(html.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<script[\s\S]*?<\/script>/g, ""), /VAT|ضريبة/, `${name} ${JSON.stringify(vat)}`)
      }
    }
  }
})

test("Foulad regression: not registered, no tax line, no VAT wording, in English and Arabic", async () => {
  const sf = await storefront()
  Object.assign(sf.backend.tenant, VAT_OFF)
  sf.backend.carts.cart_1 = untaxed(cartFixture())
  for (const lang of ["en", "ar"]) {
    const html = (await sf.get("/cart", { lang, cookie: "fos_cart=cart_1" })).html
    assert.doesNotMatch(stripBasis(html), /VAT|ضريبة/)
    assert.ok(html.includes(BASIS.off[lang]))
  }
})

test("shipping reads 'calculated next' until an option is chosen, then the amount", async () => {
  const sf = await storefront()
  for (const [lang, next, label] of [["en", "Calculated next", "Shipping"], ["ar", "يُحسب في الخطوة التالية", "التوصيل"]]) {
    sf.backend.carts.cart_1 = cartFixture()
    const cart = await sf.get("/cart", { lang, cookie: "fos_cart=cart_1" })
    assert.ok(cart.html.includes(`<span class="muted">${next}</span>`), `${lang} cart`)
    assert.doesNotMatch(cart.html, /Shipping<\/span><span class="price">/)
    const co = await sf.get("/checkout", { lang, cookie: "fos_cart=cart_1; fos_ct=tok_test" })
    assert.ok(co.html.includes(`<span class="muted">${next}</span>`), `${lang} checkout`)
    sf.backend.carts.cart_1 = cartFixture({ withShipping: true, shipping: 1.8 })
    const chosen = await sf.get("/checkout", { lang, cookie: "fos_cart=cart_1; fos_ct=tok_test" })
    assert.ok(!chosen.html.includes(next), `${lang} chosen`)
    assert.match(chosen.html, new RegExp(`${label}</span><span class="price">`), lang)
  }
})

test("priceBasis and shippingChosen as pure functions", async () => {
  const { priceBasis, shippingChosen } = await load("totals.ts")
  assert.equal(priceBasis("en", null), null)
  assert.equal(priceBasis("en", { charges_vat: true }), BASIS.on.en)
  assert.equal(priceBasis("en", { charges_vat: false, vat_registered: false }), BASIS.off.en)
  assert.equal(shippingChosen({ shipping_methods: [] }), false)
  assert.equal(shippingChosen({ shipping_methods: [{ id: "sm_1" }] }), true)
  assert.equal(shippingChosen(null), false)
})
