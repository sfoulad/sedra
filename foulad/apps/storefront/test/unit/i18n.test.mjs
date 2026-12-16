/** SFX-11: every engine string comes from the dictionary in both languages; merchant text is isolated with <bdi>. */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { load, storefront, product, cartFixture } from "../helpers/harness.mjs"

const { dict } = await load("i18n.ts")
const { accountText, addressLine } = await load("account.tsx")

test("every dictionary key has an English and an Arabic value", () => {
  for (const [name, en, ar] of [["engine", dict.en, dict.ar], ["account", accountText("en"), accountText("ar")]]) {
    assert.deepEqual(Object.keys(ar).sort(), Object.keys(en).sort(), `${name}: same keys`)
    for (const k of Object.keys(en)) {
      if (typeof en[k] === "string") {
        assert.ok(en[k].trim(), `${name}.en.${k}`)
        assert.ok(ar[k].trim(), `${name}.ar.${k}`)
      }
    }
  }
})

test("no Arabic or English UI text is written inline in the engine pages", () => {
  for (const f of ["index.tsx", "views.tsx", "site.tsx"]) {
    const src = readFileSync(new URL(`../../src/${f}`, import.meta.url), "utf8")
    const inline = [...src.matchAll(/\?\s*"[^"]*[؀-ۿ][^"]*"/g)].map((m) => m[0])
    assert.deepEqual(inline, [], `${f} has inline Arabic strings`)
  }
})

const arabicStore = async () => {
  const sf = await storefront()
  sf.backend.tenant.default_locale = "ar"
  sf.backend.categories = [{ id: "pcat_1", name: "Power", name_ar: "الطاقة" }]
  for (const p of sf.backend.products) { p.metadata = { title_ar: "منتج", description_ar: "وصف" }; p.title = "Product"; p.description = "Description" }
  sf.backend.delivery = sf.backend.delivery.map((o) => ({ ...o, description: null, pickup: o.pickup ? { name: "المتجر", address: "طريق ١", city: "المنامة", hours: "٩-٥" } : null }))
  return sf
}
// Brand names and codes allowed in Arabic pages: the currency code is formatted by Intl (ar-BH uses Arabic).
const latinWords = (text) => (text.match(/[A-Za-z]{2,}/g) ?? []).filter((w) => !["EN", "QA", "Shop", "Sedra"].includes(w))

test("with complete merchant Arabic, Arabic pages contain no English engine text", async () => {
  const sf = await arabicStore()
  sf.backend.carts.cart_1 = cartFixture()
  sf.backend.carts.cart_1.items[1].variant.product.metadata.title_ar = "منتج ج"
  for (const path of ["/", "/products", "/products/in-stock-a", "/search", "/cart", "/account/login", "/nope/x"]) {
    const r = await sf.get(path, { lang: "ar", cookie: "fos_cart=cart_1" })
    const words = latinWords(r.text)
    assert.deepEqual(words, [], `${path}: ${words.join(" ")}`)
  }
})

test("checkout in Arabic: labels, delivery names and the address summary are Arabic", async () => {
  const sf = await arabicStore()
  const cart = cartFixture({ withShipping: true, shipping: 1 })
  cart.email = "a@b.test"
  cart.shipping_address = { address_1: "Building 12, Road 3803, Block 338", city: "Manama" }
  cart.metadata = { sedra_checkout: { mode: "delivery", name: "سارة", phone: "+973", option_id: "so_standard", addr: { building: "12", road: "3803", area: "مجمع 338" } } }
  sf.backend.carts.cart_1 = cart
  const r = await sf.get("/checkout", { lang: "ar", cookie: "fos_cart=cart_1" })
  assert.match(r.text, /مبنى 12، طريق 3803، مجمع 338 · عادي/)
  const words = latinWords(r.text.replace(/a@b\.test/g, ""))
  assert.deepEqual(words, [], words.join(" "))
})

test("address summary: localised labels, never a repeated label", () => {
  assert.equal(addressLine({ building: "Building 12", flat: "4", road: "Rd 3803", block: "338" }, "en"), "Building 12, Flat 4, Rd 3803, Block 338")
  assert.equal(addressLine({ building: "12", road: "3803", block: "338", area: "Manama" }, "ar"), "مبنى 12، طريق 3803، مجمع 338، Manama")
  assert.equal(addressLine({ building: "مبنى 5" }, "ar"), "مبنى 5")
})

test("merchant text is wrapped in <bdi> so it cannot reorder the page around it", async () => {
  const sf = await arabicStore()
  const list = await sf.get("/products", { lang: "ar" })
  assert.match(list.html, /<h3><bdi>منتج<\/bdi><\/h3>/)
  const pdp = await sf.get("/products/in-stock-a", { lang: "ar" })
  assert.match(pdp.html, /<h1><bdi>منتج<\/bdi><\/h1>/)
  assert.match(pdp.html, /<bdi>عادي<\/bdi>/)
})

test("the language switch has an accessible name in the target language", async () => {
  const sf = await storefront()
  const { html } = await sf.get("/", { lang: "ar" })
  assert.match(html, /<a class="icon" href="\/lang\/en\?next=%2F" lang="en" hreflang="en" aria-label="Switch to English">/)
})
