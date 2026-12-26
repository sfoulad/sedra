/**
 * The Website Studio preview shows the storefront's own HTML (Core: website-preview.ts). This proves what that relies on:
 * the draft preview of a configuration is the same page publishing it produces, in English and Arabic. The only
 * differences are the preview banner, the noindex tag and the browser status-bar colour hint.
 *   node --test test/preview-parity.test.mjs
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "./helpers/harness.mjs"
import { sedraSite } from "./evidence/sedra-store.mjs"

const fixture = await sedraSite("retail", { reservations: true })
const SITE = { ...JSON.parse(JSON.stringify(fixture.site)), theme: { id: "sedra", layout: "grid", defaults: { colors: fixture.site.config.branding.colors, radius: "12px", font_latin: "Figtree", font_arabic: "Tajawal" } } }
SITE.config.announcement = SITE.config.announcement ?? { en: "Open today", ar: "مفتوح اليوم" }
SITE.config.pages = [{ slug: "about", title: { en: "About us", ar: "من نحن" }, sections: [{ id: "about_text", type: "text", title: { en: "Our story", ar: "قصتنا" }, body: { en: "Made in Bahrain.", ar: "صنع في البحرين." } }] }]

const normalise = (html) => html
  .replace(/<div class="bar preview">[\s\S]*?<\/div>/, "")
  .replace(/<meta name="robots" content="noindex"\/>/, "")
  .replace(/<meta name="theme-color"[^>]*>/, "")

async function render(mode, path, lang) {
  const sf = await storefront()
  sf.backend.site = { ...SITE, mode }
  const r = await sf.get(`${path}?lang=${lang}${mode === "preview" ? "&preview=rp_abc123-token0000" : ""}`)
  assert.equal(r.status, 200, `${mode} ${path} ${lang}`)
  return r
}

for (const lang of ["en", "ar"]) {
  for (const path of ["/", "/pages/about"]) {
    test(`preview of ${path} (${lang}) is the page publishing produces`, async () => {
      const [published, preview] = [await render("published", path, lang), await render("preview", path, lang)]
      assert.match(preview.html, /class="bar preview"/)
      assert.doesNotMatch(published.html, /class="bar preview"/)
      assert.match(published.html, lang === "ar" ? /<html[^>]*dir="rtl"/ : /<html[^>]*dir="ltr"/)
      assert.equal(normalise(preview.html), normalise(published.html))
    })
  }
}
