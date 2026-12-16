/**
 * D16 criterion 7 in a real browser: 10 Arabic page types on an iPhone 13 checked against a written RTL checklist
 * (below), with a screenshot of each saved when SHOT_DIR is set (evidence under foulad/docs/evidence/d16/rtl/).
 *
 * Checklist, per page: 1 html lang="ar" dir="rtl"; 2 no horizontal scroll; 3 the logo sits at the start (right) edge
 * and the menu button right of it; 4 headings and paragraphs are start-aligned (right) unless the section centres them;
 * 5 prices show a "." and no U+066B; 6 photo frames are filled (the image covers its frame); 7 feature icons are
 * SVG line icons; 8 a chevron or arrow in a list row points left (the row's end) or is a mirrored glyph; 9 no text
 * overflows its box horizontally; 10 one digit system (no Western digit next to an Arabic-Indic one).
 *
 *   CHROME_PATH=/usr/bin/google-chrome npm run test:browser
 */
import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { chromium, devices } from "playwright"
import { storefront, cartFixture, product } from "../helpers/harness.mjs"

const ORIGIN = "https://store.test"
const SHOTS = process.env.SHOT_DIR
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")
const PAGES = [
  ["home", "/"], ["list", "/products"], ["category", "/products?category=pcat_a"], ["product", "/products/tea"], ["sold out", "/products/gone"],
  ["search", "/search"], ["no results", "/products?q=zzz"], ["cart", "/cart", "fos_cart=cart_1"], ["content page", "/pages/about"], ["404", "/nope"],
]
let browser, sf
before(async () => {
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {})
  sf = await storefront()
  sf.backend.categories = [{ id: "pcat_a", name: "Pantry", name_ar: "المؤن" }]
  const img = (h, t, price, stock) => product(h, price, stock, { title: t, thumbnail: `https://media.test/${h}.png`, metadata: { title_ar: t }, categories: [{ id: "pcat_a" }] })
  sf.backend.products = [img("tea", "شاي", 12.5, 3), img("gone", "نفد", 4, 0), img("big", "كبير", 1234.5, 40)]
  sf.backend.site = { mode: "published", config: { branding: { logo_url: "https://media.test/logo.png" }, contact: {}, navigation: { header: [{ label: { en: "Story", ar: "قصتنا" }, href: "/pages/about" }] },
    pages: [{ slug: "about", title: { en: "About", ar: "من نحن" }, sections: [{ type: "text", id: "t", body: { en: "Text", ar: "نص" } }] }],
    home: { sections: [{ type: "hero", id: "h", title: { en: "Welcome", ar: "أهلا بكم" } }, { type: "features", id: "f", items: [{ icon: "delivery", title: { en: "D", ar: "توصيل" } }, { icon: "payment", title: { en: "P", ar: "الدفع" } }] }, { type: "product_collection", id: "p", title: { en: "New", ar: "جديد" } }] } } }
  sf.backend.carts.cart_1 = cartFixture({ withShipping: true, shipping: 1.8 })
})
after(() => browser?.close())

test("10 Arabic page types pass the RTL checklist on an iPhone 13", async () => {
  if (SHOTS) mkdirSync(SHOTS, { recursive: true })
  const ctx = await browser.newContext({ ...devices["iPhone 13"] })
  const page = await ctx.newPage()
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  await page.route("https://fonts.*/**", (r) => r.abort())
  await page.route("https://media.test/**", (r) => r.fulfill({ contentType: "image/png", body: PNG }))
  await page.route(`${ORIGIN}/**`, async (r) => {
    const u = new URL(r.request().url())
    const res = await sf.get(u.pathname + u.search, { lang: "ar", cookie: PAGES.find((p) => p[1] === u.pathname + u.search)?.[2] })
    await r.fulfill({ status: res.status, contentType: "text/html; charset=utf-8", body: res.html })
  })
  const defects = []
  for (const [name, path] of PAGES) {
    await page.goto(ORIGIN + path)
    await page.evaluate(() => document.fonts.ready)
    const r = await page.evaluate(() => {
      const out = []
      const w = window.innerWidth
      const html = document.documentElement
      if (html.lang !== "ar" || html.dir !== "rtl") out.push("1 html lang/dir")
      if (html.scrollWidth > w + 1) out.push(`2 horizontal scroll ${html.scrollWidth} > ${w}`)
      const logo = document.querySelector("header.site .logo"), menu = document.querySelector("header.site .menu > summary")
      if (logo && logo.getBoundingClientRect().right < w * 0.5) out.push("3 logo not at the start edge")
      if (menu && logo && menu.getBoundingClientRect().left < logo.getBoundingClientRect().left) out.push("3 menu button left of the logo")
      for (const el of document.querySelectorAll("main h1, main h2, main p")) {
        if (el.closest(".state, .sec.al-center, .coming-soon, .layout-editorial, .al-center")) continue
        const ta = getComputedStyle(el).textAlign
        if (!["start", "right"].includes(ta) && el.getBoundingClientRect().width > 0) out.push(`4 ${el.tagName.toLowerCase()} text-align ${ta}`)
      }
      for (const el of document.querySelectorAll(".price")) if (/[٫٬]/.test(el.textContent || "")) out.push("5 Arabic separator in a price")
      for (const img of document.querySelectorAll(".pgallery img, .card .img img")) {
        const f = img.parentElement.getBoundingClientRect(), i = img.getBoundingClientRect()
        const fit = getComputedStyle(img).objectFit
        if (f.width && (i.width < f.width - 1 || i.height < f.height - 1 || fit !== "cover")) out.push(`6 photo frame not filled (${Math.round(i.width)}x${Math.round(i.height)} in ${Math.round(f.width)}x${Math.round(f.height)}, ${fit})`)
      }
      for (const ico of document.querySelectorAll(".feature .ico")) if (!ico.querySelector("svg") || ico.textContent.trim()) out.push("7 feature icon is not a plain SVG")
      for (const a of document.querySelectorAll(".list-nav a span[aria-hidden]")) {
        const r = a.getBoundingClientRect(), row = a.parentElement.getBoundingClientRect()
        if (r.left > row.left + row.width / 2) out.push("8 row arrow at the start edge")
      }
      for (const el of document.querySelectorAll("main *")) {
        if (el.children.length === 0 && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && getComputedStyle(el).overflow === "visible" && el.getBoundingClientRect().right > w + 1) out.push(`9 text overflows ${el.tagName.toLowerCase()}`)
      }
      for (const t of document.body.innerText.split("\n")) if (/[0-9]/.test(t) && /[٠-٩]/.test(t)) out.push(`10 mixed digits "${t.trim().slice(0, 40)}"`)
      return out
    })
    for (const d of r) defects.push(`${name}: ${d}`)
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name.replace(/ /g, "-")}.png`, fullPage: false })
  }
  await ctx.close()
  assert.deepEqual(errors, [])
  assert.deepEqual(defects, [], "RTL defects")
})
