/**
 * D16 criterion 4 in a real browser: on an iPhone 13 and a Pixel 7 (Chromium emulation), 10 page types x 2 languages:
 * the no-JavaScript menu opens and shows the header links, exactly one h1, and every primary interactive element is at
 * least 44 x 44 CSS px (inline links inside running text are exempt, as in WCAG 2.5.8).
 *
 *   CHROME_PATH=/usr/bin/google-chrome npm run test:browser      (or: npx playwright install chromium)
 */
import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { chromium, devices } from "playwright"
import { storefront, cartFixture } from "../helpers/harness.mjs"

const ORIGIN = "https://store.test"
const AUTH = "fos_ct=tok_test"
const PAGES = [
  ["home", "/"], ["list", "/products"], ["category", "/products?category=pcat_1"], ["search", "/search"], ["no results", "/products?q=zzz"],
  ["product", "/products/in-stock-a"], ["sold out", "/products/sold-out-b"], ["cart", "/cart", "fos_cart=cart_1"], ["content page", "/pages/about"], ["404", "/nope"],
]
let browser, sf
before(async () => {
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {})
  sf = await storefront()
  sf.backend.categories = [{ id: "pcat_1", name: "Tea", name_ar: "شاي" }]
  sf.backend.site = { mode: "published", config: { contact: {}, navigation: { header: [{ label: { en: "Our story", ar: "قصتنا" }, href: "/pages/about" }] }, pages: [{ slug: "about", title: { en: "About us", ar: "من نحن" }, sections: [{ type: "text", id: "t1", title: { en: "Hello", ar: "مرحبا" }, body: { en: "Text", ar: "نص" } }] }] } }
  sf.backend.carts.cart_1 = cartFixture()
})
after(() => browser?.close())

const SELECTOR = "header.site a, header.site summary, .tabbar a, main a.btn, main button, main .chip, main .opt-chip, main summary, main input:not([type=hidden]):not([type=radio]):not([type=checkbox]), main select, footer.site a"
const MIN = 43.5

for (const device of ["iPhone 13", "Pixel 7"]) {
  for (const lang of ["en", "ar"]) {
    test(`${device} (${lang}): menu, one h1, 44 px targets on 10 page types`, async () => {
      const ctx = await browser.newContext({ ...devices[device] })
      const page = await ctx.newPage()
      const errors = []
      page.on("pageerror", (e) => errors.push(e.message))
      await page.route("https://fonts.*/**", (r) => r.abort())
      await page.route(`${ORIGIN}/**`, async (r) => {
        const u = new URL(r.request().url())
        const res = await sf.get(u.pathname + u.search, { lang, cookie: PAGES.find((p) => p[1] === u.pathname + u.search)?.[2] })
        await r.fulfill({ status: res.status, contentType: "text/html; charset=utf-8", body: res.html })
      })
      const bad = []
      for (const [name, path] of PAGES) {
        await page.goto(ORIGIN + path)
        assert.equal(await page.locator("h1").count(), 1, `${name}: h1 count`)
        // The menu: closed at first, opens without script, lists the site's header link.
        const summary = page.locator("header.site details.menu > summary")
        assert.ok(await summary.isVisible(), `${name}: menu button visible on a phone`)
        assert.equal(await page.locator("header.site .menu-panel").isVisible(), false, `${name}: menu starts closed`)
        await summary.click()
        const link = page.locator(`header.site .menu-panel a[href="/pages/about"]`)
        assert.ok(await link.isVisible(), `${name}: header link reachable in the menu`)
        for (const b of await page.$$eval("header.site .menu-panel a", (els) => els.map((el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } }))) if (b.h < MIN || b.w < MIN) bad.push(`${name}: menu link ${b.w}x${b.h}`)
        await summary.click()
        const boxes = await page.$$eval(SELECTOR, (els) => els.flatMap((el) => {
          if (el.closest(".sr, .skip, [hidden]") || el.matches(".skip, .sr")) return []
          const d = el.closest("details")
          if (d && !d.open && !el.matches("summary")) return []
          const r = el.getBoundingClientRect()
          if (!r.width || !r.height) return []
          // Inline links inside running text are exempt.
          if (el.tagName === "A" && el.closest("p, li") && !el.matches(".btn, .chip, .icon") && getComputedStyle(el).display === "inline") return []
          return [{ el: el.tagName.toLowerCase() + (el.className ? "." + String(el.className).split(" ")[0] : "") + ":" + (el.textContent || el.getAttribute("aria-label") || el.getAttribute("name") || "").trim().slice(0, 24), w: Math.round(r.width), h: Math.round(r.height) }]
        }))
        for (const b of boxes) if (b.h < MIN || b.w < MIN) bad.push(`${name}: ${b.el} ${b.w}x${b.h}`)
      }
      await ctx.close()
      assert.deepEqual(errors, [])
      assert.deepEqual(bad, [], "targets under 44 px")
    })
  }
}
