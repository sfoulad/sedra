// D14: mobile LCP on the page level. Offline: node --test test/unit/lcp.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { ENV, load, product, storefront, tags } from "../helpers/harness.mjs"

const CSS = readFileSync(new URL("../fixtures/google-fonts-figtree-tajawal.css", import.meta.url), "utf8")
const MEDIA = "https://media.sedra.one/media/qa-shop"
const cat = (n) => `${MEDIA}/products/${n}.png`
const withPhotos = async (env = {}) => {
  const sf = await storefront({ env: { ...ENV, CATALOG_IMAGE_SIZES: "1", ...env } })
  sf.backend.products = ["a", "b", "c", "d", "e", "f"].map((n) => product(n, 5, 3, { thumbnail: cat(n) }))
  return sf
}
const imgs = (html) => tags(html, /<img[^>]*products\//)

test("home (default layout): the first card is eager with high priority, the next three eager (two phone rows), the rest lazy", async () => {
  const { html } = await (await withPhotos()).get("/")
  const i = imgs(html)
  assert.equal(i.length, 6)
  assert.match(i[0], /loading="eager"/); assert.match(i[0], /fetchpriority="high"/)
  for (const t of i.slice(1, 4)) { assert.match(t, /loading="eager"/); assert.doesNotMatch(t, /fetchpriority/) }
  for (const t of i.slice(4)) { assert.match(t, /loading="lazy"/); assert.doesNotMatch(t, /fetchpriority/) }
})

test("product list: same priority rules", async () => {
  const { html } = await (await withPhotos()).get("/products")
  const i = imgs(html)
  assert.match(i[0], /loading="eager"[^>]*fetchpriority="high"/)
  assert.match(i[3], /loading="eager"/)
  assert.match(i[4], /loading="lazy"/)
})

test("responsive sources: every card offers 480/960/1600 and a sizes that matches its layout", async () => {
  const { html } = await (await withPhotos()).get("/products")
  assert.match(imgs(html)[0], /srcset="[^"]*-w480\.webp 480w, [^"]*-w960\.webp 960w, [^"]*-w1600\.webp 1600w" sizes="\(max-width: 760px\) calc\(50vw - 22px\), 300px"/)
})

test("editorial layout: one phone column as wide as the page, then 2, then 3 columns", async () => {
  const sf = await withPhotos()
  sf.backend.tenant.theme = { layout: "editorial" }
  const { html } = await sf.get("/products")
  const sizes = /sizes="([^"]+)"/.exec(imgs(html)[0])[1]
  assert.match(html, /<body class="layout-editorial/)
  assert.match(sizes, /^\(max-width: 579px\) calc\(100vw - 32px\)/)
  assert.match(sizes, /344px$/)
})

test("carousel: card sizes follow the rail columns, not half the screen", async () => {
  const sf = await withPhotos()
  sf.backend.site = { mode: "published", config: { home: { sections: [{ type: "product_collection", layout: "carousel", title: { en: "Picks" } }] } } }
  const { html } = await sf.get("/")
  assert.match(html, /<div class="rail">/)
  const i = imgs(html)
  assert.match(i[0], /sizes="\(max-width: 760px\) 220px, 240px"/)
  assert.match(i[0], /loading="eager"[^>]*fetchpriority="high"/, "the first carousel card is the likely LCP image")
})

test("Theme Store variants size cards to their own columns", async () => {
  const sf = await withPhotos()
  sf.backend.site = { mode: "published", theme: { id: "essential", version: 1, manifest: { variants: { product_collection: "dense_grid" } } }, config: { home: { sections: [{ type: "product_collection" }] } } }
  assert.match(imgs((await sf.get("/")).html)[0], /sizes="\(max-width: 599px\) calc\(50vw - 20px\), \(max-width: 760px\) calc\(\(100vw - 48px\) \/ 3\), \(max-width: 1120px\) calc\(\(100vw - 80px\) \/ 5\), 208px"/)
})

const HERO = { type: "hero", title: { en: "Welcome" }, image_url: "https://media.sedra.one/media/qa-shop/uploads/0123456789abcdef0123456789abcdef-o.jpg", layout: "overlay" }
const homeWith = async (hero, extra = []) => {
  const sf = await withPhotos()
  sf.backend.site = { mode: "published", config: { home: { sections: [hero, ...extra] } } }
  return sf.get("/")
}

test("overlay hero: a real image with responsive sources and high priority, preloaded in the head with the same sources", async () => {
  const { html } = await homeWith(HERO)
  const img = tags(html, /<img class="hero-bg"/)[0]
  assert.match(img, /loading="eager"/); assert.match(img, /fetchpriority="high"/)
  assert.match(img, /srcset="[^"]*-w480\.webp 480w, [^"]*-w960\.webp 960w, [^"]*-w1600\.webp 1600w" sizes="\(max-width: 1120px\) 100vw, 1120px"/)
  const link = tags(html, /<link rel="preload" as="image"/)[0]
  assert.ok(link, "preload link")
  assert.match(link, /imagesrcset="[^"]*-w960\.webp 960w/); assert.match(link, /imagesizes="\(max-width: 1120px\) 100vw, 1120px"/); assert.match(link, /fetchpriority="high"/)
  assert.ok(html.indexOf('rel="preload" as="image"') < html.indexOf("<style>"), "preload comes before the styles")
  assert.doesNotMatch(html, /--hero:url/, "no CSS background copy")
  assert.match(html, /<section class="hero with-image has-img/)
})

test("overlay hero: the first product photo is not also made high priority (one LCP candidate)", async () => {
  const { html } = await homeWith(HERO, [{ type: "product_collection" }])
  assert.doesNotMatch(imgs(html)[0], /fetchpriority/)
})

test("a hero with a section background keeps the old CSS background (the image sits under the colour as before)", async () => {
  const { html } = await homeWith({ ...HERO, style: { background: "gradient" } })
  assert.match(html, /--hero:url\(/)
  assert.equal(tags(html, /<img class="hero-bg"/).length, 0)
  assert.equal(tags(html, /<link rel="preload" as="image"/).length, 0)
})

test("a split hero image stays eager and high priority; a text-only hero preloads nothing", async () => {
  const split = await homeWith({ ...HERO, layout: "split" })
  assert.match(tags(split.html, /<img[^>]*uploads\//)[0], /loading="eager"[^>]*fetchpriority="high"/)
  assert.equal(tags(split.html, /<link rel="preload" as="image"/).length, 0)
  const text = await homeWith({ type: "hero", title: { en: "Hi" } })
  assert.equal(tags(text.html, /<link rel="preload" as="image"/).length, 0)
})

test("a banner or split image as the first section is the lead image", async () => {
  const { html } = await homeWith({ type: "image_banner", image_url: HERO.image_url, alt: { en: "Sale" } })
  assert.match(tags(html, /<img[^>]*uploads\//)[0], /loading="eager"[^>]*fetchpriority="high"/)
})

test("below the first three sections nothing is made eager", async () => {
  const text = { type: "text", title: { en: "T" }, body: { en: "b" } }
  const sf = await withPhotos()
  sf.backend.site = { mode: "published", config: { home: { sections: [text, text, text, { type: "product_collection" }] } } }
  for (const t of imgs((await sf.get("/")).html)) assert.match(t, /loading="lazy"/)
})

test("a product page keeps its first photo eager with high priority and the other photos low", async () => {
  const sf = await withPhotos()
  sf.backend.products[0] = product("a", 5, 3, { thumbnail: cat("a"), images: [{ url: cat("a2") }, { url: cat("a3") }] })
  const { html } = await sf.get("/products/a")
  const g = tags(html, /<img[^>]*products\/a/)
  assert.match(g[0], /loading="eager"[^>]*fetchpriority="high"/)
  assert.match(g[1], /fetchpriority="low"/)
})

const withFonts = async (theme, css = CSS) => {
  // css === null: the stylesheet service is down.
  const sf = await storefront({ env: { ...ENV, INLINE_FONTS: "1" } })
  sf.backend.tenant.theme = theme
  sf.backend.fontCss = css ?? undefined
  return sf
}

test("fonts: with INLINE_FONTS the page has no render-blocking stylesheet, inlines swap rules and preloads one file", async () => {
  const sf = await withFonts({ font_latin: "Figtree", font_arabic: "Tajawal" })
  const { html, headers } = await sf.get("/")
  assert.equal(tags(html, /<link rel="stylesheet"/).length, 0)
  assert.doesNotMatch(html, /fonts\.googleapis\.com/)
  assert.match(html, /<style>@font-face\{font-family:'Figtree';/)
  assert.match(html, /font-display:swap/)
  const pre = tags(html, /<link rel="preload" as="font"/)
  assert.equal(pre.length, 1)
  assert.match(pre[0], /type="font\/woff2" href="https:\/\/fonts\.gstatic\.com\/s\/figtree\/[^"]+" crossorigin=""/)
  assert.match(html, /<link rel="preconnect" href="https:\/\/fonts\.gstatic\.com" crossorigin=""/)
  assert.ok(html.indexOf('rel="preload" as="font"') < html.indexOf("@font-face"), "the preload is found before the rules")
  // ADR 0006 and the CSP: no script, and the policy still allows only what the page uses.
  assert.equal(tags(html, /<script(?![^>]*ld\+json)/).length, 0)
  const csp = headers.get("content-security-policy")
  assert.match(csp, /script-src 'none'/); assert.match(csp, /font-src https:\/\/fonts\.gstatic\.com/); assert.match(csp, /style-src 'self' 'unsafe-inline' https:\/\/fonts\.googleapis\.com/)
})

test("fonts: Arabic pages preload the Arabic face", async () => {
  const sf = await withFonts({ font_latin: "Figtree", font_arabic: "Tajawal" })
  const { html } = await sf.get("/", { lang: "ar" })
  assert.match(tags(html, /<link rel="preload" as="font"/)[0], /\/tajawal\//)
})

test("fonts: when the stylesheet cannot be read, the page links it as before and still renders", async () => {
  const sf = await withFonts({ font_latin: "Montserrat", font_arabic: "Cairo" }, null)
  const { status, html } = await sf.get("/")
  assert.equal(status, 200)
  assert.match(html, /<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com\/css2\?family=Montserrat:wght@400;600;700&amp;family=Cairo:wght@400;600;700&amp;display=swap"/)
  assert.equal(tags(html, /rel="preload" as="font"/).length, 0)
})

test("fonts: a reply for other families than the page asked for is not inlined", async () => {
  const sf = await withFonts({ font_latin: "Lora", font_arabic: "Amiri" })
  const { html } = await sf.get("/")
  assert.doesNotMatch(html, /@font-face/)
  assert.match(html, /<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com\/css2\?family=Lora/)
})

test("fonts: off by default (no INLINE_FONTS), the page is unchanged and makes no request to Google", async () => {
  const sf = await storefront()
  sf.backend.fontCss = CSS
  const { html } = await sf.get("/")
  assert.match(html, /<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com\/css2\?/)
  assert.equal(sf.backend.calls.filter((c) => c.path.startsWith("/css2")).length, 0)
})

test("no JavaScript was added to the storefront (ADR 0006)", async () => {
  const { html } = await homeWith(HERO)
  assert.equal(tags(html, /<script(?![^>]*ld\+json)/).length, 0)
  assert.doesNotMatch(html, /\sonload=|\sonerror=|javascript:/i)
})
