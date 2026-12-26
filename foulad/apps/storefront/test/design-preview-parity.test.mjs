/**
 * Website design controls: a draft preview draws exactly what publishing will draw. Same design in preview and
 * published mode, English and Arabic; the only differences are the preview banner, noindex and the status bar colour.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "./helpers/harness.mjs"

const config = {
  branding: {
    store_name: { en: "Tea House", ar: "بيت الشاي" },
    colors: { primary: "#1E4E8C", accent: "#8A4B2A", background: "#FFFFFF", surface: "#F4F4F5", text: "#09090B", muted: "#52525B" },
    radius: "4px", font_latin: "Lora", font_arabic: "Cairo", heading_font: "Fraunces", button_style: "pill", type_scale: "large",
    spacing: "spacious", motion: "expressive", header: { style: "solid", sticky: false }, art: "cafe",
  },
  footer: { show_locations: false },
  home: { sections: [{ type: "hero", title: { en: "Hello", ar: "أهلًا" } }] },
}
const comparable = (html) => html
  .replace(/<div class="bar preview">[^<]*<\/div>/, "")
  .replace(/<meta name="robots" content="noindex"\s*\/?>/, "")
  .replace(/<meta name="theme-color" content="[^"]*"\s*\/?>/, "")

for (const lang of ["en", "ar"]) {
  test(`design preview matches the published page (${lang})`, async () => {
    const page = async (mode) => {
      const sf = await storefront()
      sf.backend.site = { mode, theme: { id: "sedra", version: 1, layout: "grid" }, config }
      return (await sf.get("/", { lang })).html
    }
    const [draft, live] = [await page("preview"), await page("published")]
    assert.match(draft, /class="bar preview"/)
    assert.doesNotMatch(live, /class="bar preview"/)
    for (const token of ["--primary:#1e4e8c", "--accent:#8a4b2a", "--radius:4px", "--btn-radius:999px", "--scale:1.12", "ds-sp-spacious", "motion-expressive"]) assert.ok(live.includes(token), token)
    assert.equal(comparable(draft), comparable(live))
    // Buttons and the cart link are drawn for this design.
    assert.match(draft, /href="\/cart"/)
  })
}
