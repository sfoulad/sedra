/**
 * D16 criteria 4 and 5: the no-JavaScript phone menu, one h1 and a store-named title on every page, and the fourteen
 * named states (heading, recovery action, status; EN and AR goldens in test/golden/state-*.html).
 * Regenerate the goldens only for an intended change: UPDATE_GOLDEN=1 node --test test/unit/d16-nav-states.test.mjs
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { storefront, cartFixture, product } from "../helpers/harness.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN = path.join(here, "..", "golden")
const AUTH = "fos_ct=tok_test"
const CATS = [{ id: "pcat_1", name: "Tea", name_ar: "شاي" }, { id: "pcat_2", name: "Coffee", name_ar: "قهوة" }]
const SITE = (extra = {}) => ({ mode: "published", config: { contact: {}, navigation: { header: [{ label: { en: "Our story", ar: "قصتنا" }, href: "/pages/about" }] }, pages: [{ slug: "about", title: { en: "About us", ar: "من نحن" }, sections: [{ type: "text", id: "t1", title: { en: "Hello", ar: "مرحبا" }, body: { en: "Text", ar: "نص" } }] }], ...extra } })
const mainOf = (html) => /<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? ""
const h1s = (html) => (html.match(/<h1[\s>]/g) ?? []).length
const store = async () => { const sf = await storefront(); sf.backend.categories = CATS; sf.backend.site = SITE(); return sf }

test("phone menu: a no-JavaScript <details> with the shop and the site's header links, in both languages", async () => {
  const sf = await store()
  for (const [lang, menu, story] of [["en", "Menu", "Our story"], ["ar", "القائمة", "قصتنا"]]) {
    const r = await sf.get("/", { lang })
    const m = /<details class="menu narrow">([\s\S]*?)<\/details>/.exec(r.html)
    assert.ok(m, lang)
    assert.match(m[1], new RegExp(`<summary class="icon" aria-label="${menu}">`))
    assert.match(m[1], /<a href="\/products">/)
    assert.ok(m[1].includes(`>${story}</a>`), lang)
    assert.doesNotMatch(r.html, /<script(?![^>]*ld\+json)/i, "no client script")
  }
  // Desktop navigation is unchanged and the phone menu is hidden from 761 px up.
  const css = (await sf.get("/")).html
  assert.match(css, /@media \(min-width:761px\)\{\.mob\{display:none!important\}\}/)
  assert.match(css, /@media \(max-width:760px\)\{\.desk\{display:none!important\}/)
})

test("every page carries exactly one h1 and a title that names the store, in both languages", async () => {
  const sf = await store()
  sf.backend.carts.cart_1 = cartFixture()
  sf.backend.wishlist = []
  const pages = [
    ["home", "/"], ["list", "/products"], ["category", "/products?category=pcat_1"], ["search", "/search"], ["no results", "/products?q=zzz"],
    ["product", "/products/in-stock-a"], ["sold out", "/products/sold-out-b"], ["cart", "/cart", "fos_cart=cart_1"], ["empty cart", "/cart"],
    ["checkout", "/checkout", `fos_cart=cart_1; ${AUTH}`], ["content page", "/pages/about"], ["404", "/nope"], ["sign in", "/account/login"],
    ["orders", "/account/orders", AUTH], ["wishlist", "/account/wishlist", AUTH], ["addresses", "/account/addresses", AUTH],
  ]
  for (const lang of ["en", "ar"]) {
    for (const [name, p, cookie] of pages) {
      const r = await sf.get(p, { lang, cookie })
      assert.equal(h1s(r.html), 1, `${name} (${lang}) h1 count`)
      const title = /<title>([^<]*)<\/title>/.exec(r.html)?.[1] ?? ""
      assert.ok(title.includes("QA Shop") || title.includes("متجر الاختبار"), `${name} (${lang}) title: ${title}`)
    }
  }
})

/** The fourteen states: how to reach each, the status it answers with, its heading and its primary recovery action. */
const STATES = [
  { id: "not-found", status: 404, go: (sf) => sf.get("/products/nope", {}), h: { en: "Page not found", ar: "الصفحة غير موجودة" }, action: "/" },
  { id: "server-error", status: 500, go: (sf) => { sf.backend.fail["/store/products"] = { status: 500, body: { message: "boom" } }; return sf.get("/products", {}) }, h: { en: "Something went wrong", ar: "حدث خطأ" }, action: "/" },
  { id: "unavailable", status: 503, go: (sf) => { sf.backend.fail["/store/sedra/tenant"] = "network"; return sf.get("/", {}) }, h: { en: "This store is temporarily unavailable", ar: "المتجر غير متاح مؤقتًا" }, action: "./", standalone: true },
  { id: "empty-cart", status: 200, go: (sf) => sf.get("/cart", {}), h: { en: "Your cart is empty", ar: "سلتك فارغة" }, action: "/products" },
  { id: "no-results", status: 200, go: (sf) => sf.get("/products?q=zzz", {}), h: { en: "No products found", ar: "لم نجد منتجات" }, action: "/products", suggests: true, main: true },
  { id: "empty-category", status: 200, go: (sf) => { sf.backend.products = []; return sf.get("/products?category=pcat_1", {}) }, h: { en: "Nothing in this category yet", ar: "لا شيء في هذه الفئة بعد" }, action: "/products" },
  { id: "sold-out", status: 200, go: (sf) => sf.get("/products/sold-out-b", {}), h: { en: "Sold out", ar: "نفدت الكمية" }, action: "/products", main: true },
  { id: "option-sold-out", status: 200, go: (sf) => { sf.backend.products = [optionProduct()]; return sf.get("/products/shirt?variant=var_s", {}) }, h: { en: "This option is sold out. Choose another option above.", ar: "نفدت كمية هذا الخيار. اختر خيارًا آخر أعلاه." }, action: "/products/shirt?variant=var_m", main: true },
  { id: "store-closed", status: 503, go: (sf) => { sf.backend.site = { mode: "unpublished", published_state: "unpublished", config: null, unavailable: { branding: { store_name: { en: "QA Shop", ar: "متجر الاختبار" } }, contact: { phone: "+973 1700 0000" } } }; return sf.get("/", {}) }, h: { en: "Temporarily closed", ar: "مغلق مؤقتًا" }, action: "tel:", standalone: true },
  { id: "coming-soon", status: 200, go: (sf) => { sf.backend.products = []; sf.backend.site = null; return sf.get("/", {}) }, h: { en: "Coming soon", ar: "قريبًا" }, action: null },
  { id: "empty-orders", status: 200, go: (sf) => sf.get("/account/orders", { cookie: AUTH }), h: { en: "No orders yet", ar: "لا توجد طلبات بعد" }, action: "/products" , private: true },
  { id: "empty-wishlist", status: 200, go: (sf) => sf.get("/account/wishlist", { cookie: AUTH }), h: { en: "Your wishlist is empty", ar: "قائمة المفضلة فارغة" }, action: "/products" , private: true },
  { id: "empty-addresses", status: 200, go: (sf) => sf.get("/account/addresses", { cookie: AUTH }), h: { en: "No saved addresses", ar: "لا توجد عناوين محفوظة" }, action: "#add-address" , private: true },
  { id: "declined-payment", status: 200, go: (sf) => { sf.backend.carts.cart_1 = cartFixture(); return sf.get("/checkout?edit=3&error=payment", { cookie: `fos_cart=cart_1; ${AUTH}` }) }, h: { en: "The payment was declined. Please try another method.", ar: "تم رفض الدفع. يرجى تجربة طريقة أخرى." }, action: null, alert: true, private: true },
  { id: "overstocked-line", status: 200, go: (sf) => { sf.backend.carts.cart_1 = cartFixture({ items: [cartItem(5, 2)] }); sf.backend.products = [product("in-stock-a", 10, 2)]; return sf.get("/cart", { cookie: "fos_cart=cart_1" }) }, h: { en: "Only 2 available. Your cart has more than we can supply.", ar: "المتوفر ٢ فقط. سلتك تحتوي كمية أكبر من المتوفر." }, action: "/cart/update", alert: true, private: true },
]
function optionProduct() {
  const v = (id, title, stock) => ({ id, title, sku: id, manage_inventory: true, inventory_quantity: stock, options: [{ option_id: "opt_1", value: title, option: { id: "opt_1", title: "Size" } }], calculated_price: { calculated_amount: 5, calculated_amount_with_tax: 5, currency_code: "bhd" } })
  return { ...product("shirt", 5, 1), options: [{ id: "opt_1", title: "Size", values: [{ value: "S" }, { value: "M" }] }], variants: [v("var_s", "S", 0), v("var_m", "M", 4)] }
}
function cartItem(quantity, stock) {
  return { id: "li_1", product_id: "prod_in-stock-a", title: "Default", product_title: "in stock a", quantity, unit_price: 10, variant_id: "var_in-stock-a", variant: { id: "var_in-stock-a", manage_inventory: true, inventory_quantity: stock } }
}

for (const s of STATES) {
  for (const lang of ["en", "ar"]) {
    test(`state ${s.id} (${lang}): status ${s.status}, heading, recovery action and golden`, async () => {
      const base = await store()
      const sf = { backend: base.backend, get: (p, o = {}) => base.get(p, { lang, ...o }) }
      const r = await s.go(sf)
      assert.equal(r.status, s.status, "status")
      const heading = s.h[lang]
      const text = r.text
      assert.ok(text.includes(heading) || text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)).includes(heading.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))), `heading "${heading}" in: ${text.slice(0, 300)}`)
      if (s.action) assert.ok(r.html.includes(`href="${s.action}`) || r.html.includes(`action="${s.action}`), `recovery action ${s.action}`)
      if (s.suggests) assert.match(r.html, /<nav class="chips sug"[\s\S]*pcat_1/, "category suggestions")
      if (s.alert) assert.match(r.html, /role="alert"/)
      // States that are not a page the shopper keeps are noindex; unavailable pages carry Retry-After.
      if (!s.main && !s.standalone) assert.match(r.html, /<meta name="robots" content="noindex"\/>/, "noindex")
      if (s.status === 503) assert.ok(r.headers.get("retry-after"), "Retry-After")
      // Golden: the state's own markup (the page shell is covered by the theme goldens).
      const body = s.standalone ? r.html.replace(/<style>[\s\S]*?<\/style>/, "<style>…</style>") : mainOf(r.html)
      const file = path.join(GOLDEN, `state-${s.id}.${lang}.html`)
      if (process.env.UPDATE_GOLDEN === "1") fs.writeFileSync(file, body + "\n")
      assert.equal(body + "\n", fs.readFileSync(file, "utf8"))
    })
  }
}

test("a quantity above the stock offers the available quantity; a sold-out line offers removal", async () => {
  const sf = await store()
  sf.backend.products = [product("in-stock-a", 10, 2), product("in-stock-c", 2.5, 0)]
  const gone = { ...cartItem(1, 0), id: "li_2", product_title: "in stock c", product_id: "prod_in-stock-c", variant_id: "var_in-stock-c", variant: { id: "var_in-stock-c", manage_inventory: true, inventory_quantity: 0 } }
  sf.backend.carts.cart_1 = cartFixture({ items: [cartItem(5, 2), gone] })
  const r = await sf.get("/cart", { cookie: "fos_cart=cart_1" })
  assert.match(r.html, /name="quantity" value="2"\/><button class="btn ghost" type="submit">Change to 2<\/button>/)
  assert.ok(r.text.includes("This item is sold out and cannot be ordered."))
  assert.match(r.html, /name="line_id" value="li_2"\/><input type="hidden" name="quantity" value="0"\/><button class="linkish small"/)
  const fine = await sf.get("/cart", { cookie: "fos_cart=cart_1" })
  sf.backend.carts.cart_1 = cartFixture()
  assert.doesNotMatch((await sf.get("/cart", { cookie: "fos_cart=cart_1" })).html, /Only \d+ available/)
  assert.ok(fine)
})

test("private pages are noindex (meta and X-Robots-Tag) and disallowed in robots.txt: cart, checkout, account", async () => {
  const sf = await store()
  sf.backend.carts.cart_1 = cartFixture()
  for (const [p, cookie] of [["/cart", "fos_cart=cart_1"], ["/checkout", `fos_cart=cart_1; ${AUTH}`], ["/account/orders", AUTH], ["/account/addresses", AUTH]]) {
    const r = await sf.get(p, { cookie })
    assert.equal(r.headers.get("x-robots-tag"), "noindex", p)
    assert.match(r.html, /<meta name="robots" content="noindex"\/>/, p)
  }
  assert.equal((await sf.get("/products")).headers.get("x-robots-tag"), null)
  const r = await sf.get("/robots.txt")
  for (const p of ["/cart", "/checkout", "/account"]) assert.ok(r.html.includes(`Disallow: ${p}\n`), p)
})
