/**
 * Visual self-check loop for the Sedra default theme: renders the local fixture store (English and Arabic; home, list,
 * product, cart and empty states) in Chromium at 390x844 and 1440x900 and writes screenshots.
 *
 *   node test/evidence/sedra-shots.mjs <out-dir> [preset ...]        (default: retail, then the other presets' home pages)
 *
 * Chromium: CHROME_PATH=/opt/pw-browsers/chromium-1243/chrome-linux/chrome (or any Chromium). Web fonts (Inter, IBM Plex
 * Sans Arabic) are fetched through curl once into the OS temp folder when the network allows it; otherwise the system
 * fonts are used.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { chromium } from "playwright"
import { startSedraStore } from "./sedra-store.mjs"

const out = path.resolve(process.argv[2] ?? "sedra-shots")
const only = process.argv.slice(3)
fs.mkdirSync(out, { recursive: true })

/** Google Fonts CSS with every font file downloaded next to it (cache in tmp), served to the page by route(). */
function fontCache() {
  const dir = path.join(os.tmpdir(), "sedra-fontcache")
  fs.mkdirSync(dir, { recursive: true })
  const cssFile = path.join(dir, "fonts.css")
  if (fs.existsSync(cssFile)) return { dir, css: fs.readFileSync(cssFile, "utf8") }
  try {
    const ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36"
    let css = execFileSync("curl", ["-s", "-m", "20", "-A", ua, "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=IBM+Plex+Sans+Arabic:wght@400;500;600;700&display=swap"], { encoding: "utf8" })
    const urls = [...new Set([...css.matchAll(/url\((https:[^)]+)\)/g)].map((m) => m[1]))]
    urls.forEach((u, i) => { const f = `f${i}.woff2`; execFileSync("curl", ["-s", "-m", "30", "-o", path.join(dir, f), u]); css = css.split(u).join(`https://fonts.local/${f}`) })
    fs.writeFileSync(cssFile, css)
    return { dir, css }
  } catch { return null }
}
const fonts = fontCache()

const VIEWS = { mobile: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 } }
const FULL = [["home", "/"], ["list", "/products"], ["product", "/products/item-1"], ["cart", "/cart", "fos_cart=cart_1"], ["empty-cart", "/cart"], ["no-results", "/products?q=zzzz"], ["empty-category", "/products?category=pcat_3&q="]]
const presets = only.length ? only : ["retail", "cafe", "beauty", "services", "fashion"]

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] })
let port = 4420
for (const preset of presets) {
  const store = await startSedraStore(port++, preset)
  if (preset === "retail") { store.backend.categories = store.backend.categories }
  for (const [vname, v] of Object.entries(VIEWS)) {
    for (const lang of ["en", "ar"]) {
      const ctx = await browser.newContext({ ...v, locale: lang === "ar" ? "ar-BH" : "en-US", reducedMotion: "reduce" })
      await ctx.addCookies([{ name: "fos_lang", value: lang, url: store.base }])
      const page = await ctx.newPage()
      await page.route(/fonts\.(googleapis|gstatic)\.com|fonts\.local/, async (r) => {
        const u = r.request().url()
        if (!fonts) return r.abort()
        if (u.includes("fonts.googleapis.com")) return r.fulfill({ contentType: "text/css", body: fonts.css })
        if (u.includes("fonts.local")) return r.fulfill({ contentType: "font/woff2", body: fs.readFileSync(path.join(fonts.dir, new URL(u).pathname.slice(1))) })
        return r.abort()
      })
      const pages = preset === "retail" ? FULL : [FULL[0]]
      for (const [name, p, cookie] of pages) {
        if (cookie) await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=")[1], url: store.base }])
        else await ctx.clearCookies({ name: "fos_cart" })
        await page.goto(store.base + p, { waitUntil: "networkidle" })
        await page.evaluate(() => document.fonts.ready)
        // Lazy images below the fold load as the shopper scrolls: do the same before capturing.
        await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 500) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 60)) } window.scrollTo(0, 0) })
        await page.waitForLoadState("networkidle")
        if (preset !== "retail" && vname === "desktop" && lang === "ar") continue
        await page.screenshot({ path: path.join(out, `${preset}-${name}-${vname}-${lang}.jpg`), fullPage: true, type: "jpeg", quality: 84 })
        // The first screen as a shopper sees it (the sticky bars sit where they really are).
        if (vname === "mobile" && ["home", "product", "cart"].includes(name)) await page.screenshot({ path: path.join(out, `${preset}-${name}-mobile-${lang}-first-screen.jpg`), type: "jpeg", quality: 86 })
      }
      await ctx.close()
    }
  }
  await store.close()
}
await browser.close()
console.log("screenshots in", out)
