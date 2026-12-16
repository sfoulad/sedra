/**
 * D16 criterion 7 (Arabic and RTL consistency), server side: one digit system per merchant setting on every page type
 * (prices, stock, counts, dates, quantities, the footer year), the price separator and brand spelling regressions from
 * #144, no emoji icons. The visual checklist runs in a browser: test/browser/d16-rtl.test.mjs.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, cartFixture, product, load } from "../helpers/harness.mjs"

const AR_DIGIT = /[٠-٩]/, WESTERN = /[0-9]/
// The old Arabic spelling of the brand, from code points (tools/guard/brand-name.test.mjs does the same over the repository).
const OLD_BRAND = new RegExp(`${"س"}${"د"}${"ر"}[${"ة"}${"ه"}]`)
const MARKS = /[ً-ٰٟـ]/g

const SITE = { mode: "published", config: {
  contact: { phone: "+973 1700 0000", email: "hi@shop.test", address: { en: "Road", ar: "طريق" }, opening_hours: { en: "Daily", ar: "يوميا" } },
  navigation: { header: [{ label: { en: "Our story", ar: "قصتنا" }, href: "/pages/about" }] },
  pages: [{ slug: "about", title: { en: "About", ar: "من نحن" }, sections: [{ type: "text", id: "t", body: { en: "Text", ar: "نص" } }] }],
  home: { sections: [
    { type: "hero", id: "h", title: { en: "Welcome", ar: "أهلا" } },
    { type: "features", id: "f", items: [{ icon: "delivery", title: { en: "Delivery", ar: "توصيل" } }, { icon: "payment", title: { en: "Cash", ar: "نقدا" } }, { icon: "gift", title: { en: "Gifts", ar: "هدايا" } }] },
    { type: "product_collection", id: "p", title: { en: "New", ar: "جديد" } },
  ] },
} }

async function arabicPages(numerals) {
  const sf = await storefront()
  Object.assign(sf.backend.tenant, numerals ? { numerals } : {})
  sf.backend.site = SITE
  sf.backend.categories = [{ id: "pcat_a", name: "Pantry", name_ar: "المؤن" }]
  sf.backend.products = [product("tea", 12.5, 3, { title: "Tea", metadata: { title_ar: "شاي" }, categories: [{ id: "pcat_a" }] }), product("gone", 4, 0, { title: "Gone", metadata: { title_ar: "نفد" } }), product("big", 1234.5, 40, { title: "Big", metadata: { title_ar: "كبير" } })]
  const cart = cartFixture({ withShipping: true, shipping: 1.8 })
  cart.items[0].quantity = 12
  sf.backend.carts.cart_1 = cart
  sf.backend.accountOrders = {}
  // Pickup details are the merchant's own text and are shown as written; keep them free of digits here.
  sf.backend.delivery = sf.backend.delivery.map((o) => (o.pickup ? { ...o, pickup: { ...o.pickup, address: "Road", hours: "Daily" } } : o))
  const pages = [["/", ""], ["/products", ""], ["/products?category=pcat_a", ""], ["/products/tea", ""], ["/products/gone", ""], ["/search", ""], ["/products?q=zzz", ""], ["/cart", "fos_cart=cart_1"], ["/checkout", "fos_cart=cart_1; fos_ct=tok_test"], ["/pages/about", ""], ["/nope", ""], ["/account/orders", "fos_ct=tok_test"]]
  const out = []
  for (const [p, cookie] of pages) out.push([p, (await sf.get(p, { lang: "ar", cookie })).html])
  return out
}
/** The text a shopper reads: no head, style or script, no attribute values; phone numbers and the merchant's own text are checked separately. */
const textNodes = (html) => [...html.replace(/<head>[\s\S]*?<\/head>/, "").replace(/<(style|script)[\s\S]*?<\/\1>/g, "").matchAll(/>([^<>]+)</g)].map((m) => m[1].trim()).filter(Boolean)
const isPhone = (t) => /^\+?[\d\s]{8,}$/.test(t)

test("Arabic digits setting (tenant.numerals = arab, optional): every number and date on 12 page types is Arabic-Indic, the footer year included", async () => {
  for (const [path, html] of await arabicPages("arab")) {
    for (const t of textNodes(html)) {
      if (isPhone(t)) continue
      assert.doesNotMatch(t, WESTERN, `${path}: Western digit in "${t}"`)
    }
    assert.match(html.replace(/<head>[\s\S]*?<\/head>/, ""), /©\s*[٠-٩]{4}\s/, `${path}: footer year`)
  }
})

test("Western digits (the default, also tenant.numerals = latin): every number and date is Western on Arabic pages", async () => {
  for (const [path, html] of await arabicPages("latin")) {
    for (const t of textNodes(html)) assert.doesNotMatch(t, AR_DIGIT, `${path}: Arabic-Indic digit in "${t}"`)
    assert.match(html.replace(/<head>[\s\S]*?<\/head>/, ""), /© \d{4} /, `${path}: footer year`)
  }
  // The setting is per request: another store (Arabic-Indic) rendered right after is not affected.
  const after = await arabicPages("arab")
  assert.match(after[3][1], /[٠-٩]/)
  for (const t of textNodes((await arabicPages())[3][1])) assert.doesNotMatch(t, AR_DIGIT)
})

test("the digit system is per request: overlapping requests with different settings keep their own", async () => {
  const i = await load("i18n.ts")
  const slow = (mode, ms) => i.numeralsStore.run({ mode }, async () => { const before = i.num(12, "ar"); await new Promise((r) => setTimeout(r, ms)); return [before, i.num(12, "ar")] })
  const [a, b] = await Promise.all([slow("latin", 15), slow("arab", 5)])
  assert.deepEqual(a, ["12", "12"])
  assert.deepEqual(b, ["١٢", "١٢"])
})

test("regression from #144: no Arabic decimal or group separator and no old brand spelling anywhere in Arabic output", async () => {
  for (const [path, html] of await arabicPages()) {
    assert.doesNotMatch(html, /[٫٬]/, `${path}: U+066B or U+066C`)
    assert.doesNotMatch(html.replace(MARKS, ""), OLD_BRAND, `${path}: old brand spelling`)
  }
  const { money, numeralsStore } = await load("i18n.ts")
  assert.match(money(1.8, "bhd", "ar"), /1\.800/, "Western digits by default")
  assert.match(numeralsStore.run({ mode: "arab" }, () => money(1234.5, "bhd", "ar")), /١,٢٣٤\.٥٠٠/)
})

test("feature and verification marks are line icons from one set, never emoji or text glyphs", async () => {
  const sf = await storefront()
  sf.backend.site = SITE
  for (const lang of ["en", "ar"]) {
    const html = (await sf.get("/", { lang })).html
    const features = html.match(/<span class="ico" aria-hidden="true"><svg[\s\S]*?<\/svg><\/span>/g) ?? []
    assert.equal(features.length, 3, lang)
    for (const f of features) assert.match(f, /stroke="currentColor" stroke-width="1.8"/)
  }
  const emoji = /[\u{1F300}-\u{1FAFF}☀-➿⭐★♥✦⏱]/u
  for (const [path, html] of await arabicPages()) assert.doesNotMatch(html.replace(/<head>[\s\S]*?<\/head>/, "").replace(/<style>[\s\S]*?<\/style>/g, ""), emoji, `${path}: emoji glyph`)
})

test("digits and dates helpers", async () => {
  const i = await load("i18n.ts")
  assert.equal(i.numeralsOf({ numerals: "latin" }), "latin")
  assert.equal(i.numeralsOf({ numerals: "arab" }), "arab")
  assert.equal(i.numeralsOf({}), i.DEFAULT_NUMERALS)
  assert.equal(i.numeralsOf(null), i.DEFAULT_NUMERALS)
  assert.equal(i.DEFAULT_NUMERALS, "latin", "owner decision 2026-12-02: Western digits are the default in Arabic")
  assert.equal(i.yearText(2026, "ar"), "2026")
  assert.equal(i.numeralsStore.run({ mode: "arab" }, () => i.yearText(2026, "ar")), "٢٠٢٦")
  assert.equal(i.yearText(2026, "en"), "2026")
  const run = (mode, f) => i.numeralsStore.run({ mode }, f)
  assert.match(run("arab", () => i.dateText("2026-12-02T10:00:00Z", "ar")), /^[٠-٩]{1,2} /)
  assert.match(run("latin", () => i.dateText("2026-12-02T10:00:00Z", "ar")), /^\d{1,2} /)
  assert.equal(run("latin", () => i.num(1234.5, "ar")), "1,234.5")
  assert.equal(run("arab", () => i.num(1234.5, "ar")), "١,٢٣٤.٥")
  assert.equal(run("latin", () => i.yearText(2026, "ar")), "2026")
})

test("the quantity field shows the page's digits and accepts Arabic-Indic digits typed by the shopper", async () => {
  const sf = await storefront()
  const ar = await sf.get("/products/in-stock-a", { lang: "ar" })
  assert.match(ar.html, /<input id="qty" class="qty" type="text" name="quantity" value="1" inputmode="numeric"/)
  const sfArab = await storefront() // the Worker caches the tenant per key: Arabic-Indic digits are another store
  sfArab.backend.tenant.numerals = "arab"
  assert.match((await sfArab.get("/products/in-stock-a", { lang: "ar" })).html, /<input id="qty" class="qty" type="text" name="quantity" value="١" inputmode="numeric"/)
  assert.match((await sf.get("/products/in-stock-a", { lang: "en" })).html, /name="quantity" value="1" inputmode="numeric"/)
  const r = await sf.post("/cart/add", { variant_id: "var_in-stock-a", quantity: "٣" })
  assert.equal(r.status, 303)
  const add = sf.backend.calls.find((c) => c.method === "POST" && c.path.includes("line-items"))
  assert.equal(add?.body?.quantity, 3)
  const { asciiDigits } = await load("i18n.ts")
  assert.equal(asciiDigits("٠١٢٣٤٥٦٧٨٩۰۱۲"), "0123456789012")
})
