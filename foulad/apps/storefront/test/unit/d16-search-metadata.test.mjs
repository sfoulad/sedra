/**
 * D16 criterion 1 (search and discovery: pagination of 24, in-stock filter, price sort across all pages, category 404,
 * ten Arabic queries returning the English set, on a 60-product fixture) and criterion 2 (metadata and structured
 * data: titles, descriptions, canonical, hreflang with x-default, og and Twitter tags, JSON-LD, breadcrumbs, sitemap).
 * Core's Arabic matching itself is unit-tested in the backend (product-search.unit.spec.ts); the harness stands in for it.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, product, load } from "../helpers/harness.mjs"

const ITEMS = [["Tea", "شاي"], ["Coffee", "قهوة"], ["Honey", "عسل"], ["Dates", "تمر"], ["Rice", "أرز"], ["Oud", "عود"], ["Candle", "شمعة"], ["Mug", "كوب"], ["Scarf", "وشاح"], ["Umbrella", "مظلة"],
  ["Saffron", "زعفران"], ["Soap", "صابون"], ["Pen", "قلم"], ["Bag", "حقيبة"], ["Incense", "بخور"], ["Perfume", "عطر"], ["Notebook", "دفتر"], ["Cardamom", "هيل"], ["Olive Oil", "زيت زيتون"], ["Book", "كتاب"]]
const CATS = [{ id: "pcat_a", name: "Pantry", name_ar: "المؤن" }, { id: "pcat_b", name: "Gifts", name_ar: "هدايا" }]
/** 60 products: distinct prices (1.000 .. 60.000 with a twist), every 4th sold out, two categories, Arabic titles. */
function fixture() {
  return Array.from({ length: 60 }, (_, i) => {
    const [en, ar] = ITEMS[i % ITEMS.length]
    const price = ((i * 37) % 60) + 1
    const p = product(`item-${String(i).padStart(2, "0")}`, price, i % 4 === 3 ? 0 : 5, {
      title: `${en} ${Math.floor(i / ITEMS.length) + 1}`, metadata: { title_ar: `${ar} ${Math.floor(i / ITEMS.length) + 1}`, description_ar: `وصف ${ar}` },
      categories: [CATS[i % 2]], thumbnail: `https://media.test/p/${i}.jpg`, updated_at: `2026-11-${String((i % 28) + 1).padStart(2, "0")}T10:00:00.000Z`, description: `About ${en}`,
    })
    p.variants[0].sku = `SKU-${i}`
    return p
  })
}
const store = async () => { const sf = await storefront(); sf.backend.products = fixture(); sf.backend.categories = CATS; return sf }
const handles = (html) => [...html.matchAll(/<a class="card[^"]*" href="\/products\/([^"]+)"/g)].map((m) => m[1])
const priceOf = (h) => ((Number(h.slice(5)) * 37) % 60) + 1
const soldOut = (h) => Number(h.slice(5)) % 4 === 3

// ---- criterion 1 ---------------------------------------------------------------------------------------------

test("pagination: 60 products reach the shopper in 3 pages of 24, 24 and 12, each product once", async () => {
  const sf = await store()
  const seen = []
  for (const [page, n] of [[1, 24], [2, 24], [3, 12]]) {
    const r = await sf.get(`/products${page > 1 ? `?page=${page}` : ""}`)
    assert.equal(r.status, 200)
    const hs = handles(r.html)
    assert.equal(hs.length, n, `page ${page}`)
    seen.push(...hs)
    assert.match(r.html, /<nav class="pager"/)
    assert.equal(r.html.includes('rel="next"'), page < 3, `next on ${page}`)
    assert.equal(r.html.includes('rel="prev"'), page > 1, `prev on ${page}`)
  }
  assert.equal(new Set(seen).size, 60)
  // A page past the end is the last page; junk is the first.
  assert.equal(handles((await sf.get("/products?page=99")).html).length, 12)
  assert.equal(handles((await sf.get("/products?page=abc")).html).length, 24)
  assert.ok((await sf.get("/products?page=2", { lang: "ar" })).text.includes("صفحة 2 من 3"))
})

test("in-stock filter returns exactly the in-stock products and keeps its state across pages", async () => {
  const sf = await store()
  const all = []
  for (const page of [1, 2]) all.push(...handles((await sf.get(`/products?in_stock=1&page=${page}`)).html))
  const expected = fixture().filter((p) => p.variants[0].inventory_quantity > 0).map((p) => p.handle)
  assert.equal(all.length, 45)
  assert.deepEqual([...all].sort(), [...expected].sort())
  const p1 = await sf.get("/products?in_stock=1")
  assert.match(p1.html, /name="in_stock" value="1" checked/)
  assert.match(p1.html, /rel="next" href="\/products\?in_stock=1&amp;page=2"/)
})

test("price sort is applied to the whole result, not to one page: in stock first, each group exactly by price", async () => {
  const sf = await store()
  for (const [sort, dir] of [["price_low", 1], ["price_high", -1]]) {
    const all = []
    for (const page of [1, 2, 3]) all.push(...handles((await sf.get(`/products?sort=${sort}&page=${page}`)).html))
    assert.equal(all.length, 60)
    const live = all.filter((h) => !soldOut(h)), gone = all.filter(soldOut)
    assert.deepEqual(all, [...live, ...gone], "in stock first")
    for (const g of [live, gone]) for (let i = 1; i < g.length; i++) assert.ok((priceOf(g[i]) - priceOf(g[i - 1])) * dir >= 0, `${sort} ${g[i - 1]} -> ${g[i]}`)
    // With the in-stock filter the whole list is one monotonic run.
    const only = []
    for (const page of [1, 2]) only.push(...handles((await sf.get(`/products?sort=${sort}&in_stock=1&page=${page}`)).html))
    for (let i = 1; i < only.length; i++) assert.ok((priceOf(only[i]) - priceOf(only[i - 1])) * dir >= 0)
  }
})

test("category pages: a known category lists its products, an unknown one is a 404 (EN and AR)", async () => {
  const sf = await store()
  for (const lang of ["en", "ar"]) {
    const ok = await sf.get("/products?category=pcat_a", { lang })
    assert.equal(ok.status, 200)
    assert.equal(handles(ok.html).length, 24)
    assert.ok((await sf.get("/products?category=pcat_a&page=2", { lang })).status === 200)
    const gone = await sf.get("/products?category=pcat_nope", { lang })
    assert.equal(gone.status, 404, lang)
    assert.match(gone.html, /<meta name="robots" content="noindex"\/>/)
  }
})

test("ten fixed Arabic queries return the same products as their English equivalents", async () => {
  const sf = await store()
  const PAIRS = [["tea", "شاي"], ["coffee", "قهوة"], ["honey", "عسل"], ["dates", "تمر"], ["rice", "ارز"], ["oud", "عود"], ["candle", "شمعه"], ["mug", "كوب"], ["scarf", "وشاح"], ["umbrella", "مظلة"]]
  const setOf = async (q, lang) => {
    const out = []
    for (const page of [1, 2, 3]) out.push(...handles((await sf.get(`/products?q=${encodeURIComponent(q)}&page=${page}`, { lang })).html))
    return new Set(out)
  }
  for (const [en, ar] of PAIRS) {
    const e = await setOf(en, "en"), a = await setOf(ar, "ar")
    assert.ok(e.size >= 3, en)
    assert.deepEqual([...a].sort(), [...e].sort(), `${en} / ${ar}`)
  }
  // Search, sort and filter views stay crawlable pages (criterion 3 scores them for SEO) and consolidate on the list's canonical.
  const html = (await sf.get("/products?q=tea&sort=price_low")).html
  assert.doesNotMatch(html, /name="robots"/)
  assert.match(html, /<link rel="canonical" href="https:\/\/store.test\/products"\/>/)
})

test("an older Core without the search route falls back to Medusa's own filter", async () => {
  const sf = await store()
  sf.backend.searchUnavailable = true
  const r = await sf.get("/products?q=Tea")
  assert.equal(r.status, 200)
  assert.ok(handles(r.html).length >= 3)
})

// ---- criterion 2 ---------------------------------------------------------------------------------------------

const attr = (html, re) => [...html.matchAll(re)].map((m) => m[1])
const meta = (html, name) => attr(html, new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`, "g"))
const links = (html, rel) => [...html.matchAll(new RegExp(`<link rel="${rel}"([^>]*)>`, "g"))].map((m) => ({ hreflang: /hreflang="([^"]*)"/.exec(m[1])?.[1], href: /href="([^"]*)"/.exec(m[1])?.[1] }))
const decode = (s) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
const SITE = { mode: "published", config: { branding: { logo_url: "https://media.test/logo.png" }, contact: { phone: "+973 1700 0000", email: "hi@shop.test", address: { en: "Road 1, Manama", ar: "طريق ١، المنامة" } }, pages: [{ slug: "about", title: { en: "About us", ar: "من نحن" }, sections: [{ type: "text", id: "t1", body: { en: "Text", ar: "نص" } }] }], home: { sections: [{ type: "hero", id: "h", title: { en: "Welcome", ar: "أهلًا" } }] } } }

const PAGES = [["home", "/"], ["list", "/products"], ["category", "/products?category=pcat_a"], ["product", "/products/item-00"], ["content page", "/pages/about"]]

test("every indexable page type, both languages: unique title, description, self-consistent canonical, reciprocal hreflang with x-default, og and Twitter tags", async () => {
  for (const defaultLocale of ["en", "ar"]) {
    const sf = await store()
    sf.backend.tenant.default_locale = defaultLocale
    sf.backend.site = SITE
    const titles = new Set(), descriptions = new Set()
    for (const [name, path] of PAGES) {
      const sets = {}
      for (const lang of ["en", "ar"]) {
        const r = await sf.get(path, { lang: undefined, headers: {}, cookie: `fos_lang=${lang}` })
        assert.equal(r.status, 200, `${name} ${lang}`)
        const h = r.html
        const title = decode(/<title>([^<]*)<\/title>/.exec(h)[1])
        assert.ok(title.includes("QA Shop") || title.includes("متجر الاختبار"), `${name} ${lang} title ${title}`)
        titles.add(`${lang}|${title}`)
        const desc = decode(meta(h, "description")[0] ?? "")
        assert.ok(desc.length >= 25, `${name} ${lang} description`)
        descriptions.add(`${lang}|${desc}`)
        const canon = links(h, "canonical")
        assert.equal(canon.length, 1, `${name} ${lang} one canonical`)
        const alts = links(h, "alternate")
        const byLang = Object.fromEntries(alts.map((a) => [a.hreflang, decode(a.href)]))
        assert.deepEqual(Object.keys(byLang).sort(), ["ar", "en", "x-default"], `${name} ${lang} hreflang set`)
        // Self-consistent: the canonical is this language's own alternate, and og:url says the same.
        assert.equal(decode(canon[0].href), byLang[lang], `${name} ${lang} canonical = own alternate`)
        assert.equal(decode(meta(h, "og:url")[0]), decode(canon[0].href))
        assert.equal(byLang["x-default"], byLang[defaultLocale], "x-default is the default-language address")
        assert.doesNotMatch(canon[0].href, /(lang=[^&]*){2}/)
        for (const href of Object.values(byLang)) assert.equal(new URL(href).searchParams.getAll("lang").length <= 1, true)
        sets[lang] = byLang
        for (const k of ["og:title", "og:description", "og:type", "og:url", "og:image", "twitter:card", "twitter:title", "twitter:description", "twitter:image"]) assert.equal(meta(h, k).length, 1, `${name} ${lang} ${k}`)
        assert.match(meta(h, "og:image")[0], /^https:\/\//)
        assert.equal(meta(h, "og:type")[0], name === "product" ? "product" : "website")
        assert.equal(meta(h, "twitter:card")[0], "summary_large_image")
      }
      // Reciprocal: both language variants list the same pairs.
      assert.deepEqual(sets.en, sets.ar, `${name} reciprocal`)
    }
    // Titles and descriptions are unique per page and language.
    assert.equal(titles.size, PAGES.length * 2, `unique titles (${defaultLocale})`)
    assert.equal(descriptions.size, PAGES.length * 2, `unique descriptions (${defaultLocale})`)
  }
})

test("the sharing image is the product photo, else the logo; a merchant description is kept, else one is generated", async () => {
  const sf = await store()
  sf.backend.site = SITE
  const prod = await sf.get("/products/item-00")
  assert.equal(meta(prod.html, "og:image")[0], "https://media.test/p/0.jpg")
  const home = await sf.get("/")
  assert.equal(meta(home.html, "og:image")[0], "https://media.test/logo.png")
  const sf2 = await store() // the site read is cached per storefront for a few seconds
  sf2.backend.site = { ...SITE, config: { ...SITE.config, seo: { description: { en: "Merchant's own words about the shop.", ar: "كلمات التاجر." } }, home: { seo: { description: { en: "Merchant's own words about the shop.", ar: "كلمات التاجر." } }, sections: SITE.config.home.sections } } }
  assert.equal(decode(meta((await sf2.get("/")).html, "description")[0]), "Merchant's own words about the shop.")
  const gen = await sf2.get("/pages/about")
  assert.match(decode(meta(gen.html, "description")[0]), /About us at QA Shop: order online for delivery or pickup\./)
})

test("a preview token is never echoed into canonical, hreflang, og:url or the language link", async () => {
  const sf = await store()
  sf.backend.site = { ...SITE, mode: "preview" }
  const token = "abcdefghij_KLMNOP12345"
  const r = await sf.get(`/products/item-00?preview=${token}&lang=ar`)
  assert.ok(!r.html.includes(token), "token appears nowhere in the page")
  assert.match(r.html, /<meta name="robots" content="noindex"\/>/)
})

test("listing parameters: sort, filter and search are not part of the canonical; category and page are", async () => {
  const sf = await store()
  const c = async (p) => decode(links((await sf.get(p)).html, "canonical")[0].href)
  assert.equal(await c("/products?sort=price_low&in_stock=1"), "https://store.test/products")
  assert.equal(await c("/products?category=pcat_a&page=2&sort=price_high"), "https://store.test/products?category=pcat_a&page=2")
  assert.equal(await c("/products?page=1"), "https://store.test/products")
  assert.equal(await c("/products/item-00?variant=var_x"), "https://store.test/products/item-00")
})

test("category pages have their own title, heading and breadcrumb", async () => {
  const sf = await store()
  const r = await sf.get("/products?category=pcat_a")
  assert.match(r.html, /<title>Pantry · QA Shop<\/title>/)
  assert.match(r.html, /<h1>Pantry<\/h1>/)
  const ld = ldOf(r.html)
  const crumbs = ld.find((x) => x["@type"] === "BreadcrumbList")
  assert.deepEqual(crumbs.itemListElement.map((x) => x.name), ["Home", "Shop", "Pantry"])
})

function ldOf(html) {
  return [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1].replace(/\\u003c/g, "<")))
}
const nulls = (v, path = "$") => {
  if (v === null || v === undefined || v === "" || (typeof v === "number" && !Number.isFinite(v))) return [path]
  if (Array.isArray(v)) return v.flatMap((x, i) => nulls(x, `${path}[${i}]`))
  if (typeof v === "object") return Object.entries(v).flatMap(([k, x]) => nulls(x, `${path}.${k}`))
  return []
}

test("Product JSON-LD on all 60 products: parses, no null or empty field, price, availability, url, image, breadcrumb", async () => {
  const sf = await store()
  for (const p of fixture()) {
    const r = await sf.get(`/products/${p.handle}`)
    assert.equal(r.status, 200, p.handle)
    const ld = ldOf(r.html)
    const prod = ld.find((x) => x["@type"] === "Product")
    assert.ok(prod, p.handle)
    assert.deepEqual(nulls(ld), [], p.handle)
    assert.equal(prod.sku, p.variants[0].sku)
    assert.equal(prod.offers[0].availability, soldOut(p.handle) ? "https://schema.org/OutOfStock" : "https://schema.org/InStock")
    assert.equal(prod.offers[0].shippingDetails.shippingRate.currency, "BHD", "cheapest real delivery option")
    assert.equal(prod.offers[0].shippingDetails.shippingRate.value, 1)
    assert.ok(prod.image.length >= 1 || p.thumbnail)
    const bc = ld.find((x) => x["@type"] === "BreadcrumbList")
    assert.deepEqual(bc.itemListElement.map((x) => x.position), [1, 2, 3])
  }
})

test("Product JSON-LD shipping rate: a cheaper option in another currency is never ranked against the business currency", async () => {
  const sf = await store()
  sf.backend.delivery = [
    { id: "so_usd", kind: "delivery", name: "Abroad", amount: 0.2, currency_code: "usd", pickup: null },
    { id: "so_bhd", kind: "delivery", name: "Standard", amount: 1, currency_code: "bhd", pickup: null },
  ]
  const r = await sf.get("/products/item-00")
  const prod = ldOf(r.html).find((x) => x["@type"] === "Product")
  assert.deepEqual([prod.offers[0].shippingDetails.shippingRate.currency, prod.offers[0].shippingDetails.shippingRate.value], ["BHD", 1])
})

test("a product without a SKU or photo has no sku and no image field, never null", async () => {
  const sf = await store()
  const p = product("bare", 3, 2, { thumbnail: null })
  p.variants[0].sku = null
  sf.backend.products = [p]
  const ld = ldOf((await sf.get("/products/bare")).html)
  assert.deepEqual(nulls(ld), [])
  const prod = ld.find((x) => x["@type"] === "Product")
  assert.ok(!("sku" in prod) || prod.sku, "no null sku")
  assert.ok(!("image" in prod))
})

test("Store JSON-LD on the home page carries the profile: logo, telephone, email and address", async () => {
  const sf = await store()
  sf.backend.site = SITE
  const ld = ldOf((await sf.get("/")).html)
  const st = ld.find((x) => x["@type"] === "Store")
  assert.equal(st.logo, "https://media.test/logo.png")
  assert.equal(st.telephone, "+973 1700 0000")
  assert.equal(st.address.streetAddress, "Road 1, Manama")
  assert.deepEqual(nulls(ld), [])
})

test("sitemap: home, list, categories, content pages and all 60 products with lastmod and language alternates", async () => {
  const sf = await store()
  sf.backend.site = SITE
  const r = await sf.get("/sitemap.xml")
  assert.equal(r.status, 200)
  const locs = attr(r.html, /<loc>([^<]*)<\/loc>/g).map(decode)
  const products = locs.filter((l) => l.includes("/products/"))
  assert.equal(products.length, 60)
  assert.equal(new Set(locs).size, locs.length, "no duplicates")
  for (const must of ["https://store.test/", "https://store.test/products", "https://store.test/products?category=pcat_a", "https://store.test/products?category=pcat_b", "https://store.test/pages/about"]) assert.ok(locs.includes(must), must)
  assert.equal((r.html.match(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/g) ?? []).length, 60)
  const first = /<url><loc>https:\/\/store.test\/products\/item-00<\/loc>.*?<\/url>/.exec(r.html)[0]
  assert.match(first, /hreflang="en" href="https:\/\/store.test\/products\/item-00"/)
  assert.match(first, /hreflang="ar" href="https:\/\/store.test\/products\/item-00\?lang=ar"/)
  assert.match(first, /hreflang="x-default"/)
  assert.doesNotMatch(r.html, /preview|\/cart|\/checkout|\/account/)
})

test("seo helpers: canonicalPath, variantUrl, clip and compact", async () => {
  const seo = await load("seo.ts"), ld = await load("jsonld.ts")
  assert.equal(seo.canonicalPath("/products?sort=price_low&category=c1&lang=ar&page=1"), "/products?category=c1")
  assert.equal(seo.canonicalPath("/pages/about?preview=x"), "/pages/about")
  assert.equal(seo.variantUrl("https://s.test/base", "/products?category=c1", "ar", "en"), "https://s.test/base/products?category=c1&lang=ar")
  assert.equal(seo.variantUrl("https://s.test", "/", "en", "en"), "https://s.test/")
  assert.equal(seo.clip("a  b\n c", 155), "a b c")
  assert.ok(seo.clip("word ".repeat(100), 50).length <= 50)
  assert.equal(seo.clip(null), "")
  assert.deepEqual(ld.compact({ a: null, b: "", c: [null, { d: undefined }], e: { f: 0 }, g: NaN }), { e: { f: 0 } })
})

test("a very large result is read in pages of 200, only the first 480 are used, and the page says so; price sort stays exact over what was read", async () => {
  const sf = await storefront()
  sf.backend.products = Array.from({ length: 600 }, (_, i) => product(`bulk-${String(i).padStart(3, "0")}`, ((i * 7) % 97) + 1, 5, { title: `Bulk ${i}` }))
  const r = await sf.get("/products?sort=price_low")
  assert.equal(sf.backend.searchCalls, 3, "three Core pages: 200, 200, 80")
  assert.ok(r.text.includes("600 products"), "the real total is shown")
  assert.ok(r.text.includes("Showing the first 480 results"))
  assert.ok(r.text.includes("Page 1 of 20"), "480 results, 24 per page")
  const prices = handles(r.html).map((h) => ((Number(h.slice(5)) * 7) % 97) + 1)
  assert.deepEqual(prices, [...prices].sort((a, b) => a - b))
  const small = await store()
  assert.ok(!(await small.get("/products")).text.includes("Showing the first"))
})

test("the bare /search landing page is noindex; results pages are not", async () => {
  const sf = await store()
  assert.match((await sf.get("/search")).html, /<meta name="robots" content="noindex"\/>/)
  assert.doesNotMatch((await sf.get("/products?q=tea")).html, /name="robots"/)
})
