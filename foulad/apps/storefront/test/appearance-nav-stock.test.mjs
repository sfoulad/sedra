/**
 * Appearance and logo (branding.appearance, branding.logo_dark), the header menu and Account entry, the footer groups and
 * catalog.unavailable_products. Offline: Core is the fixture backend. Every setting is optional; absent = the previous behaviour
 * (apart from appearance, whose absent value is now LIGHT by owner decision 2026-12-02).
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, product } from "./helpers/harness.mjs"
import { load } from "./helpers/harness.mjs"

const A = await load("appearance.ts")
const N = await load("nav.ts")
const L = await load("listing.ts")
const C = await load("contrast.ts")
const CN = await load("checkout-notice.ts")

/** A fresh storefront per site payload (the Worker caches the published site for a moment). */
async function sfFor(payload, extra = {}) {
  const sf = await storefront()
  sf.backend.site = payload
  Object.assign(sf.backend, extra)
  return sf
}
const handles = (html) => [...html.matchAll(/<a class="card[^"]*" href="\/products\/([^"]+)"/g)].map((m) => m[1])
const site = (config) => ({ mode: "published", config })
const CATS = [
  { id: "c_tea", name: "Tea", name_ar: "شاي", parent_category_id: null },
  { id: "c_green", name: "Green tea", name_ar: "شاي أخضر", parent_category_id: "c_tea" },
  { id: "c_coffee", name: "Coffee", name_ar: "قهوة", parent_category_id: null },
]

/* ------------------------------------------------------------------ appearance */

test("appearance: absent renders LIGHT (data-theme=light), dark and system are set on the root; no toggle control", async () => {
  let sf
  for (const [value, want] of [[undefined, "light"], ["light", "light"], ["dark", "dark"], ["system", "system"], ["bogus", "light"]]) {
    sf = await sfFor(site({ branding: value === undefined ? {} : { appearance: value }, home: { sections: [{ type: "hero", title: { en: "Hi" } }] } }))
    const r = await sf.get("/")
    assert.match(r.html, new RegExp(`<html lang="en" dir="ltr" data-theme="${want}">`), String(value))
    assert.doesNotMatch(r.html, /theme-toggle|data-appearance|name="appearance"/i, "no shopper-facing toggle")
    assert.doesNotMatch(r.html, /<script(?![^>]*ld\+json)/i)
  }
  // The earlier automatic dark palette is only reachable through the hook that "light" switches off.
  const css = (await sf.get("/")).html
  assert.match(css, /@media \(prefers-color-scheme:dark\)\{:root:not\(\[data-theme=light\]\)\{/)
  assert.match(css, /:root\[data-theme=dark\]\{--bg:/)
})

test("appearance: a store with no website configuration (legacy) is light too", async () => {
  const sf = await storefront()
  sf.backend.site = null
  assert.match((await sf.get("/")).html, /data-theme="light"/)
})

test("logo plan: light uses the logo; dark uses logo_dark when set, else the logo on a plate (only where the header follows the page); system uses a <picture>", () => {
  const { logoPlan } = A
  const logo = "https://m.test/logo.png", dark = "https://m.test/logo-dark.png"
  assert.deepEqual(logoPlan({ appearance: "light", logo, logoDark: dark, followsBg: true }), { kind: "single", src: logo, plate: false })
  assert.deepEqual(logoPlan({ appearance: "dark", logo, logoDark: dark, followsBg: true }), { kind: "single", src: dark, plate: false })
  assert.deepEqual(logoPlan({ appearance: "dark", logo, followsBg: true }), { kind: "single", src: logo, plate: true })
  assert.deepEqual(logoPlan({ appearance: "dark", logo, followsBg: false }), { kind: "single", src: logo, plate: false }, "a solid header keeps the merchant's primary colour")
  assert.deepEqual(logoPlan({ appearance: "system", logo, logoDark: dark, followsBg: true }), { kind: "picture", src: logo, dark })
  assert.deepEqual(logoPlan({ appearance: "system", logo, followsBg: true }), { kind: "single", src: logo, plate: true })
  assert.deepEqual(logoPlan({ appearance: "dark", followsBg: true }), { kind: "none" })
})

test("logo in the page: dark uses logo_dark; system emits a prefers-color-scheme source; dark without logo_dark plates the logo; text store name stays text", async () => {
  const base = { home: { sections: [{ type: "hero", title: { en: "Hi" } }] } }
  const page = async (b) => (await (await sfFor(site({ ...base, branding: branding(b) }))).get("/")).html
  const branding = (b) => ({ store_name: { en: "Tea House" }, ...b })
  const logo = "https://m.test/logo.png", dark = "https://m.test/logo-dark.png"
  let h = await page({ logo_url: logo, logo_dark: dark, appearance: "dark" })
  assert.match(h, /<a class="logo"[^>]*><img src="https:\/\/m\.test\/logo-dark\.png"/)
  h = await page({ logo_url: logo, logo_dark: dark, appearance: "system" })
  assert.match(h, /<picture><source media="\(prefers-color-scheme: dark\)" srcset="https:\/\/m\.test\/logo-dark\.png"[^>]*\/?><img src="https:\/\/m\.test\/logo\.png"/)
  h = await page({ logo_url: logo, appearance: "dark" })
  assert.doesNotMatch(h, /class="logo-plate"/, "a solid header keeps the primary colour, so the logo is left as it is")
  h = await page({ logo_url: logo, appearance: "dark", header: { style: "light" } })
  assert.match(h, /<img src="https:\/\/m\.test\/logo\.png"[^>]*class="logo-plate"/)
  h = await page({ appearance: "dark" })
  assert.match(h, /<a class="logo"[^>]*><bdi class="logo-name">Tea House<\/bdi><\/a>/)
  // Light: the regular logo, no plate, whatever logo_dark says.
  h = await page({ logo_url: logo, logo_dark: dark })
  assert.match(h, /<img src="https:\/\/m\.test\/logo\.png"/); assert.doesNotMatch(h, /class="logo-plate"|logo-dark\.png/)
})

test("contrast: the plate and the store-name text stay legible against the dark page and the primary header, for dark and light primaries", () => {
  for (const primary of ["#111827", "#0b5fff", "#f5f0e6", "#7a1f2b", "#ffffff", "#000000"]) {
    assert.ok(A.plateContrast(primary) >= 3, `plate on dark page for ${primary}: ${A.plateContrast(primary).toFixed(2)}`)
    // Text on the dark page (CSS --text #ece8e1) and text on a solid header (the engine's own on-colour).
    const bg = A.darkBackground(primary)
    assert.ok(C.contrast(C.parseColor("#ece8e1"), C.parseColor(bg)) >= 4.5, `store name on the dark page for ${primary}`)
    const on = C.onColor(primary, "#111827")
    assert.ok(C.contrast(C.parseColor(on.text), C.parseColor(on.fill)) >= 4.5, `store name on the primary header for ${primary}`)
  }
})

/* ------------------------------------------------------------------ navigation */

test("header menu: no custom links -> the catalogue's categories, nested; the starter Contact item stays last; no duplicates", () => {
  const starter = { navigation: { header: [{ label: { en: "Contact", ar: "تواصل" }, href: "/#contact" }] } }
  for (const s of [null, {}, { navigation: { header: [] } }, starter]) {
    const { items, auto } = N.headerNav(s, CATS, "en")
    assert.equal(auto, true)
    assert.deepEqual(items.slice(0, 2).map((i) => i.label), ["Tea", "Coffee"])
    assert.deepEqual(items[0].children.map((c) => c.label), ["Green tea"])
    assert.equal(new Set(items.map((i) => i.href)).size, items.length)
  }
  assert.equal(N.headerNav(starter, CATS, "en").items.at(-1).href, "/#contact")
  assert.deepEqual(N.headerNav(null, CATS, "ar").items.map((i) => i.label), ["شاي", "قهوة"])
  // A merchant's own links win and categories are not added.
  const own = { navigation: { header: [{ label: { en: "Story" }, href: "/pages/story" }, { label: { en: "Shop" }, href: "/products" }] } }
  const r = N.headerNav(own, CATS, "en")
  assert.equal(r.auto, false); assert.deepEqual(r.items.map((i) => i.label), ["Story"], "Shop is never repeated")
  // No categories -> nothing invented.
  assert.deepEqual(N.headerNav(null, [], "en").items, [])
})

test("category tree: orphan parents are top level, cycles cannot loop, descendants include the category itself", () => {
  const cyc = [{ id: "a", name: "A", parent_category_id: "b" }, { id: "b", name: "B", parent_category_id: "a" }, { id: "o", name: "Orphan", parent_category_id: "gone" }]
  const t = N.categoryTree(cyc, "en")
  assert.deepEqual(t.map((n) => n.label), ["Orphan"])
  assert.deepEqual(N.descendantIds(CATS, "c_tea").sort(), ["c_green", "c_tea"])
  assert.deepEqual(N.descendantIds(cyc, "a").sort(), ["a", "b"])
})

for (const lang of ["en", "ar"]) {
  test(`header (${lang}): a visible Account entry on desktop and in the phone menu, categories listed once, nested ones in a dropdown and the menu`, async () => {
    const sf = await storefront()
    sf.backend.categories = CATS
    sf.backend.site = site({ branding: {}, home: { sections: [] } })
    const r = await sf.get("/", { lang })
    const account = lang === "ar" ? "حسابي" : "Account"
    const header = /<header[\s\S]*?<\/header>/.exec(r.html)[0]
    assert.match(header, new RegExp(`class="icon desk acct-entry" href="/account/login"><svg[\\s\\S]*?</svg><span class="lbl">${account}</span>`))
    const menu = /<details class="menu narrow">([\s\S]*?)<\/details>/.exec(header)[1]
    assert.match(menu, new RegExp(`class="acct-link" href="/account/login">[\\s\\S]*?<span>${account}</span>`))
    const tea = lang === "ar" ? "شاي" : "Tea", green = lang === "ar" ? "شاي أخضر" : "Green tea"
    // Phone menu: the parent, then its sub-category indented; each address once.
    assert.match(menu, new RegExp(`href="/products\\?category=c_tea">${tea}</a><a href="/products\\?category=c_green" class="d1">${green}</a>`))
    const hrefs = [...menu.matchAll(/href="([^"]+)"/g)].map((m) => m[1])
    assert.equal(new Set(hrefs).size, hrefs.length, "no duplicate links in the phone menu")
    // Desktop: the parent opens a dropdown ("All Tea" + Green tea); a plain category is a link.
    assert.match(header, /<details class="dd"><summary>/)
    assert.match(header, new RegExp(`<div class="dd-panel"><a href="/products\\?category=c_tea" class="d0">${lang === "ar" ? "كل شاي" : "All Tea"}</a>`))
    assert.doesNotMatch(r.html, /<script(?![^>]*ld\+json)/i)
  })
}

test("header: a signed-in shopper's Account entry goes to /account; a merchant's own menu is kept as it is", async () => {
  const sf = await storefront()
  sf.backend.categories = CATS
  sf.backend.site = site({ navigation: { header: [{ label: { en: "Our story" }, href: "/pages/about" }] }, home: { sections: [] } })
  const r = await sf.get("/", { cookie: "fos_ct=tok_test" })
  assert.match(r.html, /class="icon desk acct-entry" href="\/account">/)
  const header = /<header[\s\S]*?<\/header>/.exec(r.html)[0]
  assert.ok(header.includes(">Our story</span></a>") && !header.includes("category=c_tea"), "own links only, no categories added")
})

test("visibleCount: fits by estimated width; long names leave fewer inline; never more than the items", () => {
  assert.equal(N.visibleCount([], "Shop", "More"), 0)
  assert.equal(N.visibleCount(["A", "B"], "Shop", "More"), 2)
  const short = Array.from({ length: 12 }, (_, i) => `Cat ${i}`)
  const long = Array.from({ length: 12 }, (_, i) => `Outdoor living ${i}`)
  assert.ok(N.visibleCount(short, "Shop", "More") > N.visibleCount(long, "Shop", "More"))
  assert.ok(N.visibleCount(long, "Shop", "More") >= 3, "worst case keeps three")
  assert.ok(N.visibleCount(short, "Shop", "More") < 12)
})

test("header: items that do not fit go under More (no horizontal overflow)", async () => {
  const sf = await storefront()
  sf.backend.categories = Array.from({ length: 9 }, (_, i) => ({ id: `c${i}`, name: `Cat ${i}`, name_ar: `فئة ${i}` }))
  sf.backend.site = site({ home: { sections: [] } })
  const header = /<header[\s\S]*?<\/header>/.exec((await sf.get("/")).html)[0]
  const desk = /<nav class="nav wide"[\s\S]*?<\/nav>/.exec(header)[0]
  const n = N.visibleCount(Array.from({ length: 9 }, (_, i) => `Cat ${i}`), "Shop", "More")
  assert.ok(n >= 3 && n < 9)
  assert.equal([...desk.split('<summary><span class="nm">More')[0].matchAll(/<a href="\/products\?category=c\d"/g)].length, n)
  assert.ok(desk.includes(`<summary><span class="nm">More</span></summary><div class="dd-panel"><a href="/products?category=c${n}" class="d0">Cat ${n}</a>`))
  const menu = /<details class="menu narrow">[\s\S]*?<\/details>/.exec(header)[0]
  assert.equal([...menu.matchAll(/category=c\d/g)].length, 9, "the phone menu lists them all")
})

/* ------------------------------------------------------------------ footer */

test("footer: compact groups under headings; empty groups are omitted; legal details from the business profile; contact and social kept", async () => {
  const sf = await storefront()
  sf.backend.categories = CATS
  sf.backend.site = {
    mode: "published",
    config: { contact: { phone: "+973 1700 0000", whatsapp: "+973 3300 0000", email: "hi@x.test" }, social: [{ network: "instagram", url: "https://instagram.com/x" }], navigation: { header: [], footer: [{ label: { en: "Terms" }, href: "/pages/terms" }, { label: { en: "Our story" }, href: "/pages/about" }] }, home: { sections: [] } },
    business: { legal_name: { en: "QA Trading W.L.L." }, cr_number: "12345", cr_branch: "1" },
  }
  const f = /<footer class="site"[\s\S]*?<\/footer>/.exec((await sf.get("/")).html)[0]
  for (const h of ["Shop", "Help", "Policies", "Business details"]) assert.match(f, new RegExp(`<h2>${h}</h2>`))
  assert.match(f, /<h2>Policies<\/h2><ul><li><a href="\/pages\/terms">Terms<\/a>/)
  assert.match(f, /<h2>Help<\/h2><ul><li><a href="\/pages\/about">Our story<\/a><\/li><li><a href="\/account\/login">Account<\/a>/)
  assert.match(f, /<h2>Shop<\/h2><ul><li><a href="\/products">All products<\/a><\/li><li><a href="\/products\?category=c_tea">Tea<\/a>/)
  assert.match(f, /class="small seller-identity"><bdi>QA Trading W\.L\.L\. · CR 12345-1<\/bdi>/)
  assert.match(f, /tel:\+97317000000[\s\S]*wa\.me\/97333000000[\s\S]*mailto:hi@x\.test[\s\S]*instagram\.com\/x/)
  // Nothing to say -> no Business details, no empty social or contact lists. The Policies group is never empty: the platform's terms
  // and privacy pages are always linked, even from a configuration that lacks them (website security review WS-05).
  const g = /<footer class="site"[\s\S]*?<\/footer>/.exec((await (await sfFor(site({ home: { sections: [] } }))).get("/")).html)[0]
  assert.doesNotMatch(g, /Business details|class="plain (contact|social)"/)
  assert.match(g, /<h2>Policies<\/h2><ul><li><a href="https:\/\/sedra\.one\/terms">Terms of service<\/a><\/li><li><a href="https:\/\/sedra\.one\/privacy">Privacy policy<\/a>/)
  assert.match(g, /<h2>Shop<\/h2>/)
})

test("footer (ar): headings in Arabic", async () => {
  const sf = await storefront()
  sf.backend.site = site({ contact: { email: "hi@x.test" }, home: { sections: [] } })
  const f = /<footer class="site"[\s\S]*?<\/footer>/.exec((await sf.get("/", { lang: "ar" })).html)[0]
  for (const h of ["تسوق", "المساعدة", "بيانات النشاط التجاري"]) assert.ok(f.includes(`<h2>${h}</h2>`), h)
})

/* ------------------------------------------------------------------ unavailable products */

const stock = () => [product("sold-1", 1, 0), product("ok-1", 9, 4), product("sold-2", 3, 0), product("ok-2", 2, 50)]

test("unavailable_products policy: absent or unknown = show; hide drops; end moves last", () => {
  const sold = (p) => p.s
  const list = [{ n: 1, s: true }, { n: 2, s: false }, { n: 3, s: true }, { n: 4, s: false }]
  for (const v of [undefined, "show", "nonsense", null]) {
    assert.equal(L.unavailablePolicy({ catalog: { unavailable_products: v } }), "show")
    assert.equal(L.applyUnavailable(list, L.unavailablePolicy({ catalog: { unavailable_products: v } }), sold), list)
  }
  assert.equal(L.unavailablePolicy(null), "show")
  assert.deepEqual(L.applyUnavailable(list, "hide", sold).map((x) => x.n), [2, 4])
  assert.deepEqual(L.applyUnavailable(list, "end", sold).map((x) => x.n), [2, 4, 1, 3])
})

test("listing and search: show (absent) is unchanged; end keeps sold-out last; hide leaves them out and the count agrees", async () => {
  const cfg = (catalog) => site({ ...(catalog ? { catalog } : {}), home: { sections: [] } })
  const open = (catalog) => sfFor(cfg(catalog), { products: stock() })
  const before = await (await open()).get("/products")
  assert.deepEqual(handles(before.html), ["ok-1", "ok-2", "sold-1", "sold-2"])
  assert.equal((await (await open({ unavailable_products: "show" })).get("/products")).html, before.html, "an explicit show is the same page")
  assert.deepEqual(handles((await (await open({ unavailable_products: "end" })).get("/products")).html), ["ok-1", "ok-2", "sold-1", "sold-2"])
  const hide = { unavailable_products: "hide" }
  const hidden = await (await open(hide)).get("/products")
  assert.deepEqual(handles(hidden.html), ["ok-1", "ok-2"])
  assert.match(hidden.text, /\b2\b/)
  assert.deepEqual(handles((await (await open(hide)).get("/products?q=sold")).html), [], "search leaves them out too")
  assert.deepEqual(handles((await (await open(hide)).get("/products?sort=price_low")).html), ["ok-2", "ok-1"])
})

test("rails: hide leaves sold-out products out of a hand-picked collection and omits a rail that ends up empty; end puts them last; show keeps the merchant's order", async () => {
  const ids = ["prod_sold-1", "prod_ok-1", "prod_sold-2"]
  const rail = async (policy, productIds = ids, more = []) => (await sfFor(site({ ...(policy ? { catalog: { unavailable_products: policy } } : {}), home: { sections: [...more, { type: "product_collection", title: { en: "Picks" }, product_ids: productIds }] } }), { products: stock() })).get("/")
  assert.deepEqual(handles((await rail()).html), ["sold-1", "ok-1", "sold-2"], "show (absent): merchant order")
  assert.deepEqual(handles((await rail("show")).html), ["sold-1", "ok-1", "sold-2"])
  assert.deepEqual(handles((await rail("end")).html), ["ok-1", "sold-1", "sold-2"])
  assert.deepEqual(handles((await rail("hide")).html), ["ok-1"])
  const r = await rail("hide", ["prod_sold-1", "prod_sold-2"], [{ type: "hero", title: { en: "Hi" } }])
  assert.ok(!r.text.includes("Picks"), "an empty rail is omitted, heading included")
  assert.deepEqual(handles(r.html), [])
})

test("recommendations: related products never show a sold-out product with hide", async () => {
  const cat = [{ id: "c_tea" }]
  const sf = await sfFor(site({ catalog: { unavailable_products: "hide" }, home: { sections: [] } }), { products: [product("main", 5, 5, { categories: cat }), product("sold-1", 1, 0, { categories: cat }), product("ok-1", 9, 4, { categories: cat })] })
  const r = await sf.get("/products/main")
  const related = /<section class="related"[\s\S]*?<\/section>/.exec(r.html)?.[0] ?? ""
  assert.deepEqual(handles(related), ["ok-1"])
})

test("direct product URL keeps working for a sold-out product and shows the unavailable state, whatever the policy", async () => {
  for (const policy of ["hide", "end", "show"]) {
    const sf = await sfFor(site({ catalog: { unavailable_products: policy }, home: { sections: [] } }), { products: stock() })
    const r = await sf.get("/products/sold-1")
    assert.equal(r.status, 200, policy)
    assert.match(r.text, /Sold out/i, policy)
  }
})

test("a parent category page lists its sub-categories' products too", async () => {
  const sf = await storefront()
  sf.backend.categories = CATS
  sf.backend.products = [product("tea-a", 1, 5, { categories: [{ id: "c_tea" }] }), product("green-a", 1, 5, { categories: [{ id: "c_green" }] }), product("coffee-a", 1, 5, { categories: [{ id: "c_coffee" }] })]
  sf.backend.site = site({ home: { sections: [] } })
  assert.deepEqual(handles((await sf.get("/products?category=c_tea")).html).sort(), ["green-a", "tea-a"])
  assert.deepEqual(handles((await sf.get("/products?category=c_green")).html), ["green-a"])
})

/* ------------------------------------------------------------------ sign-in (v2) */

test("checkout notice with customer auth v2: no Create account link and no password note", () => {
  const policy = { sign_in_required: true, sign_in_available: true, reason: "business_policy", businesses: [], password_registration: true, customer_auth_v2: true, may_checkout: false, refusal_reason: "sign_in_required", registration_note: { en: "A password account must verify an email.", ar: "x" } }
  const v2 = CN.checkoutNotice(policy, "en", false)
  assert.equal(v2.register, false); assert.equal(v2.signIn, true); assert.doesNotMatch(v2.message, /password/i)
  const v1 = CN.checkoutNotice({ ...policy, customer_auth_v2: false }, "en", false)
  assert.equal(v1.register, true, "flag off: unchanged")
  assert.match(v1.message, /password/i)
})

/* ------------------------------------------------------------------ website security review (WS-05, T5, T7) */

test("WS-05: an empty footer configuration still shows the platform terms and privacy links, in English and Arabic, and a redesign cannot remove the account, cart, search and checkout entry points", async () => {
  for (const lang of ["en", "ar"]) {
    const sf = await sfFor(site({ navigation: { header: [], footer: [] }, footer: { show_locations: false }, home: { sections: [] } }))
    const html = (await sf.get("/", lang === "ar" ? { lang: "ar" } : undefined)).html
    const f = /<footer class="site"[\s\S]*?<\/footer>/.exec(html)[0]
    assert.match(f, /href="https:\/\/sedra\.one\/terms"/, lang)
    assert.match(f, /href="https:\/\/sedra\.one\/privacy"/, lang)
    // Header anchors that code renders, whatever the draft says: account, cart, search.
    assert.match(html, /href="\/account\/login"/)
    assert.match(html, /href="\/cart"/)
    assert.match(html, /name="q" type="search"/)
    // Checkout and the customer forms are routes of the storefront, not of the draft.
    assert.equal((await sf.get("/cart")).status, 200)
    assert.equal((await sf.get("/account/login")).status, 200)
  }
})

test("WS-05: configured legal links are not duplicated, and a merchant's own terms link keeps its place", async () => {
  const sf = await sfFor(site({ navigation: { header: [], footer: [{ label: { en: "Terms" }, href: "https://sedra.one/terms" }, { label: { en: "Returns" }, href: "/pages/returns" }] }, home: { sections: [] } }))
  const f = /<footer class="site"[\s\S]*?<\/footer>/.exec((await sf.get("/")).html)[0]
  assert.equal((f.match(/sedra\.one\/terms/g) ?? []).length, 1)
  assert.match(f, /<a href="\/pages\/returns">Returns<\/a>/)
  assert.match(f, /sedra\.one\/privacy/)
})

test("T7: a hostile stored draft renders escaped: no script, no event handler, no CSS breakout, security headers kept", async () => {
  const evil = '<img src=x onerror=alert(1)>'
  const sf = await sfFor(site({
    branding: { font_latin: 'x"};body{display:none}/*', font_arabic: "Tajawal\r\n;}", colors: { primary: "#0B3D2E", accent: "#C8A24A", background: "#ffffff", surface: "#f6f6f6", text: "#111111", muted: "#555555" } },
    announcement: { en: evil },
    navigation: { header: [{ label: { en: evil }, href: "javascript:alert(1)" }], footer: [{ label: { en: '"><script>x</script>' }, href: "/pages/returns" }] },
    home: { sections: [{ type: "text", title: { en: "\u202Ebidi" }, body: { en: "</script><script>alert(1)</script>" } }, { type: "image_banner", image_url: "https://m.test/a.png", alt: { en: '" onload="x' } }] },
  }))
  const r = await sf.get("/")
  assert.doesNotMatch(r.html, /<script(?![^>]*ld\+json)/i)
  assert.doesNotMatch(r.html, /<img src=x onerror/i)
  for (const re of [/<[a-z][^>]*\sonerror=/i, /" onload="x/, /href="javascript:/i]) assert.doesNotMatch(r.html.replace(/<style>[\s\S]*?<\/style>/g, ""), re, String(re))
  assert.doesNotMatch(r.html, /body\{display:none\}/)
  const csp = r.headers?.get?.("content-security-policy") ?? r.res?.headers?.get?.("content-security-policy")
  if (csp) assert.match(csp, /script-src 'none'/)
})

test("T7: a control character in a font name never reaches the stylesheet (a newline inside a CSS string would drop the font variables)", async () => {
  const sf = await sfFor(site({ branding: { font_latin: "Inter\r\nx", font_arabic: "Tajawal" }, home: { sections: [] } }))
  const css = /<style>([\s\S]*?)<\/style>/.exec((await sf.get("/")).html)[1]
  assert.match(css, /--font:"Interx"/)
  assert.doesNotMatch(css, /--font:"[^"]*[\r\n]/)
})
