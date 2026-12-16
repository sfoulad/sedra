/**
 * Theme Store themes (Essential, Editorial, Market) render through the same Layout and Sections, with variant classes
 * and no per-theme code. Offline: node --test test/theme-store.test.mjs. Manifests are read from the backend repo data.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderFixtures } from "./fixtures/bundle.mjs"
import { contrast, parseColor } from "../src/contrast.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const manifest = (id) => JSON.parse(fs.readFileSync(path.join(here, `../../backend/src/lib/foulad/themes/manifests/${id}/1.json`), "utf8"))
const r = await renderFixtures()

function siteOf(id) {
  const m = manifest(id)
  const theme = { id, layout: m.layout, defaults: m.defaults }
  const config = r.siteFor(theme)
  config.branding = { ...config.branding, heading_font: m.defaults.heading_font, button_style: m.defaults.button_style, type_scale: m.defaults.type_scale, motion: m.defaults.motion, gradient: undefined }
  const render = { version: 1, variants: m.variants, limits: { banner_max_height_mobile_px: 140, announcement_max_chars: 90, featured_max_products: 8 }, min_storefront_variants: 2, ...(m.defaults.heading_font_arabic ? { fonts: { heading_arabic: m.defaults.heading_font_arabic } } : {}) }
  return { theme, site: { mode: "published", theme: { id, version: 1, layout: m.layout, manifest: render }, config } }
}
const body = (html) => /<body class="([^"]*)"/.exec(html)[1]

for (const id of ["essential", "editorial", "market"]) for (const locale of ["en", "ar"]) {
  test(`${id} (${locale}): variant classes, variant CSS, fonts, no client script`, () => {
    const { theme, site } = siteOf(id)
    const html = r.renderHome(theme, locale, site)
    const m = manifest(id)
    const cls = body(html)
    assert.match(cls, /(^| )tsv( |$)/)
    for (const [slot, v] of Object.entries(m.variants)) assert.ok(cls.includes(`v-${slot.replace(/_/g, "-")}-${v.replace(/_/g, "-")}`), `${slot}=${v}`)
    assert.match(html, /\.v-product-collection-grid-2 \.grid/)
    assert.match(html, /--on-accent:#[0-9a-f]{6};--accent-ink:#[0-9a-f]{6}/)
    assert.match(html, new RegExp(`family=${m.defaults.font_latin.replace(/ /g, "\\+")}`))
    if (m.defaults.heading_font_arabic) assert.match(html, new RegExp(`--head:"${m.defaults.heading_font}","${m.defaults.heading_font_arabic}"`))
    assert.equal((html.match(/<script(?![^>]*application\/ld\+json)/g) ?? []).length, 0)
    assert.match(html, locale === "ar" ? /<html lang="ar" dir="rtl"/ : /<html lang="en" dir="ltr"/)
    assert.equal(html.includes(`layout-${m.layout}`), true)
  })
}
test("the three themes render visibly different pages (distinct classes and tokens)", () => {
  const pages = ["essential", "editorial", "market"].map((id) => { const { theme, site } = siteOf(id); return r.renderHome(theme, "en", site) })
  const bodies = pages.map(body)
  assert.equal(new Set(bodies).size, 3)
  const primary = pages.map((h) => /--primary:(#[0-9A-Fa-f]{6})/.exec(h)[1])
  assert.equal(new Set(primary).size, 3)
})
test("the default palettes reach AA as designed: text, muted text and text on primary need no render-time correction", () => {
  const c = (a, b) => contrast(parseColor(a), parseColor(b))
  for (const id of ["essential", "editorial", "market"]) {
    const k = manifest(id).defaults.colors
    assert.ok(c(k.text, k.background) >= 4.5, `${id} text`)
    assert.ok(c(k.muted, k.background) >= 4.5, `${id} muted`)
    assert.ok(Math.max(c("#ffffff", k.primary), c("#111111", k.primary)) >= 4.5, `${id} on primary`)
    assert.ok(Math.max(c("#ffffff", k.accent), c("#111111", k.accent)) >= 4.5, `${id} on accent`)
  }
})
test("text is readable on the page and on --surface (cards, chips, panels), whatever the merchant picked", () => {
  // #6B6B6B passes on white (5.3:1) but not on a mid-grey surface; the rendered text colour must pass on both.
  const k = r.themeTokens({ colors: { background: "#FFFFFF", surface: "#D0D0D0", text: "#6B6B6B", muted: "#6B6B6B", primary: "#0F4C3A", accent: "#F2B705" } })
  for (const bg of ["#FFFFFF", "#D0D0D0"]) {
    assert.ok(contrast(parseColor(k.text), parseColor(bg)) >= 4.5, `text on ${bg}`)
    assert.ok(contrast(parseColor(k.muted), parseColor(bg)) >= 4.5, `muted on ${bg}`)
  }
})
test("the compact hero never clips its title or button (no max-height or overflow on the hero itself)", () => {
  const rules = r.VARIANT_CSS.match(/\.v-hero-compact[^{]*\{[^}]*\}/g).join("")
  assert.doesNotMatch(rules.replace(/\.lead\{[^}]*\}/g, ""), /max-height|overflow:hidden/)
})
test("a D5 campaign renders through the resolver on a Theme Store theme (bar, accent, variants kept)", () => {
  const { theme, site } = siteOf("market")
  const now = Date.now()
  const campaign = { id: "camp_bh", starts_at: new Date(now - 3600e3).toISOString(), ends_at: new Date(now + 3600e3).toISOString(), on_accent: "#FFFFFF", overlay: { announcement: { en: "Celebrating Bahrain National Day with you", ar: "نحتفل معكم بالعيد الوطني البحريني" }, accent: "#CE1126" } }
  for (const locale of ["en", "ar"]) {
    const html = r.renderHome(theme, locale, { ...site, campaign })
    assert.match(html, /<div class="bar cmp-bar" role="note">/)
    assert.match(html, locale === "ar" ? /نحتفل معكم/ : /Celebrating Bahrain National Day/)
    assert.match(html, /--accent:#CE1126;--on-accent:#ffffff/)
    assert.match(body(html), /tsv v-header-search .*v-product-card-dense/)
  }
  // Outside its window the overlay is not rendered and the theme renders as without a campaign.
  const ended = { ...campaign, starts_at: new Date(now - 7200e3).toISOString(), ends_at: new Date(now - 3600e3).toISOString() }
  assert.doesNotMatch(r.renderHome(theme, "en", { ...site, campaign: ended }), /cmp-bar/)
})
