/**
 * Browser check (Chromium, iPhone 13 emulation): on Arabic pages the price separator is drawn, by the page's own
 * Arabic webfont (Tajawal), with a non-zero width, so 1.800 BHD is never read as 1800.
 *
 * Pages are the real Worker output (offline fixtures, test/helpers/harness.mjs) served at https://store.test; the
 * Google Fonts stylesheet and font file are answered from test/fixtures/fonts, so no network is used.
 *
 *   npm run test:browser          (needs: npx playwright install chromium)
 *   CHROME_PATH=/usr/bin/google-chrome npm run test:browser   (use an installed Chrome instead)
 */
import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, mkdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { chromium, devices } from "playwright"
import { storefront, cartFixture } from "../helpers/harness.mjs"

const TTF = readFileSync(fileURLToPath(new URL("../fixtures/fonts/Tajawal-Regular.ttf", import.meta.url)))
const SHOTS = process.env.SHOT_DIR
const ORIGIN = "https://store.test"
const PAGES = ["/", "/products", "/products/in-stock-c", "/cart", "/checkout"]

let browser, sf
before(async () => {
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {})
  sf = await storefront()
  const t = sf.backend.tenant
  t.default_locale = "ar"
  t.theme = { font_arabic: "Tajawal", font_latin: "Tajawal" } // the Midad family: Tajawal for Arabic
  for (const p of sf.backend.products) p.metadata = { title_ar: "منتج", description_ar: "وصف" }
  const cart = cartFixture({ withShipping: true, shipping: 1.8 })
  cart.items[0].quantity = 2
  sf.backend.carts.cart_1 = cart
  sf.backend.delivery = sf.backend.delivery.map((o) => ({ ...o, amount: 1.8 }))
})
after(() => browser?.close())

async function open(path) {
  const ctx = await browser.newContext({ ...devices["iPhone 13"] })
  const page = await ctx.newPage()
  await page.route("https://fonts.googleapis.com/**", (r) => r.fulfill({ contentType: "text/css", body: `@font-face{font-family:'Tajawal';font-weight:400 700;font-display:block;src:url(https://fonts.gstatic.com/tajawal.ttf) format('truetype')}` }))
  await page.route("https://fonts.gstatic.com/**", (r) => r.fulfill({ contentType: "font/ttf", body: TTF }))
  await page.route(`${ORIGIN}/**`, async (r) => {
    const u = new URL(r.request().url())
    const res = await sf.get(u.pathname + u.search, { lang: "ar", cookie: "fos_cart=cart_1" })
    await r.fulfill({ status: res.status, contentType: "text/html; charset=utf-8", body: res.html })
  })
  await page.goto(ORIGIN + path)
  await page.evaluate(() => document.fonts.load("16px Tajawal", "١.٢"))
  await page.evaluate(() => document.fonts.ready)
  const cdp = await ctx.newCDPSession(page)
  await cdp.send("DOM.enable"); await cdp.send("CSS.enable")
  return { ctx, page, cdp }
}

/** Families that drew the text of every node matching the selector, with glyph counts. */
async function fontsOf(cdp, selector) {
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 })
  const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector })
  const out = []
  for (const nodeId of nodeIds) out.push((await cdp.send("CSS.getPlatformFontsForNode", { nodeId })).fonts)
  return out
}

/** Width in CSS px of the first U+002E or U+066B in each price, measured on the rendered text. */
const separatorWidths = (page) => page.evaluate(() => {
  const widths = []
  for (const el of document.querySelectorAll(".price")) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      for (const [i, ch] of [...n.data].entries()) {
        if (ch !== "." && ch !== "٫") continue
        const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 1)
        widths.push({ ch, width: r.getBoundingClientRect().width, text: n.data.trim() })
      }
    }
  }
  return widths
})

for (const path of PAGES) {
  test(`iPhone 13, ${path}: every Arabic price shows a separator with width, drawn by Tajawal`, async () => {
    const { ctx, page, cdp } = await open(path)
    try {
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: `${SHOTS}/page-${path.replace(/\W+/g, "_") || "home"}.png` }) }
      const text = await page.evaluate(() => document.body.innerText)
      assert.doesNotMatch(text, /[٫٬]/, "no Arabic decimal or thousands separator in the page")
      const widths = await separatorWidths(page)
      if (path !== "/checkout") assert.ok(widths.length > 0, "the page shows prices with a decimal point")
      for (const w of widths) { assert.equal(w.ch, "."); assert.ok(w.width > 0.5, `separator width ${w.width} in "${w.text}"`) }
      for (const fonts of await fontsOf(cdp, ".price, .badge, output, .co-n")) {
        for (const f of fonts) assert.ok(f.isCustomFont && f.familyName === "Tajawal", `drawn by ${f.familyName} (${f.glyphCount} glyphs), not by Tajawal`)
      }
    } finally { await ctx.close() }
  })
}

test("the old Arabic separator is not drawn by Tajawal (the cause), the ASCII point is", async () => {
  const ctx = await browser.newContext({ ...devices["iPhone 13"] })
  const page = await ctx.newPage()
  await page.route("https://fonts.test/t.ttf", (r) => r.fulfill({ contentType: "font/ttf", body: TTF }))
  await page.route(`${ORIGIN}/x`, (r) => r.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><style>@font-face{font-family:Tajawal;src:url(https://fonts.test/t.ttf)}body{font:32px Tajawal}</style><p id=old>‏١٫٨٠٠ د.ب.</p><p id=new class=price>‏١.٨٠٠ د.ب.</p>` }))
  await page.goto(`${ORIGIN}/x`)
  await page.evaluate(() => document.fonts.load("32px Tajawal", "١"))
  const cdp = await ctx.newCDPSession(page)
  await cdp.send("DOM.enable"); await cdp.send("CSS.enable")
  const [old] = await fontsOf(cdp, "#old"), [fresh] = await fontsOf(cdp, "#new")
  assert.ok(old.some((f) => f.familyName !== "Tajawal"), "U+066B needed a fallback font (none on a phone that lacks one)")
  assert.deepEqual(fresh.map((f) => f.familyName), ["Tajawal"], "1.800 is drawn entirely by Tajawal")
  if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: `${SHOTS}/before-after-glyphs.png` }) }
  await ctx.close()
})
