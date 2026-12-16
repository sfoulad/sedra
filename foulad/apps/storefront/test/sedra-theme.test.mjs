/**
 * The Sedra default theme: design layer, Website Studio hooks (data-sedra-id / data-sedra-path), industry presets,
 * artwork, accessibility tokens, brand rule, and byte-identical goldens (English and Arabic).
 *   node --test test/sedra-theme.test.mjs
 * Regenerate goldens only for an intended, reviewed change: UPDATE_GOLDEN=1 node --test test/sedra-theme.test.mjs
 * Sample products and names come from test/fixtures/sedra-preview.mjs: preview-only fictional content.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderFixtures } from "./fixtures/bundle.mjs"
import { sedraSite } from "./evidence/sedra-store.mjs"
import { load } from "./helpers/harness.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const r = await renderFixtures()
const contrast = await load("contrast.ts")
const norm = (html) => html.replace(/© [^ <]+ /, "© YEAR ")
const THEME = { id: "sedra", layout: "grid", defaults: { colors: {}, radius: "12px", font_latin: "Inter", font_arabic: "IBM Plex Sans Arabic" } }
const PRESETS = ["retail", "cafe", "beauty", "services", "fashion"]

async function html(preset, locale, edit) {
  const s = await sedraSite(preset, { reservations: true })
  const site = JSON.parse(JSON.stringify(s.site))
  edit?.(site)
  const t = { ...THEME, defaults: { ...THEME.defaults, colors: site.config.branding.colors } }
  return { s, site, out: r.renderHome(t, locale, site) }
}

for (const locale of ["en", "ar"]) {
  test(`Sedra theme home (${locale}) renders byte-identically`, async () => {
    const file = path.join(here, "golden", `sedra.${locale}.html`)
    const { out } = await html("retail", locale)
    const got = norm(out)
    if (process.env.UPDATE_GOLDEN === "1") fs.writeFileSync(file, got)
    assert.equal(got, fs.readFileSync(file, "utf8"))
  })
}

test("the design layer is applied to the Sedra theme only", async () => {
  const { out } = await html("retail", "en")
  assert.match(out, /<body class="[^"]*\bds-sedra\b[^"]*\bart-retail\b/)
  assert.match(out, /--r-xl:/)
  const legacy = JSON.parse(fs.readFileSync(path.join(here, "fixtures/legacy-themes.json"), "utf8"))[0]
  const other = r.renderHome(legacy, "en")
  assert.doesNotMatch(other, /ds-sedra|data-sedra-/)
})

test("every editable region has a stable, unique data-sedra-id and a schema path that resolves", async () => {
  for (const preset of PRESETS) {
    const { site, out } = await html(preset, "en")
    const attrs = [...out.matchAll(/data-sedra-id="([^"]+)" data-sedra-path="([^"]+)"/g)].map((m) => ({ id: m[1], path: m[2] }))
    assert.ok(attrs.length >= 6, `${preset}: has hooks`)
    assert.equal(new Set(attrs.map((a) => a.id)).size, attrs.length, `${preset}: ids are unique`)
    // Sections with no data to show (an empty service list) render nothing, so they have no region to address.
    for (const sec of site.config.home.sections.filter((x) => x.type !== "service_list")) {
      assert.ok(attrs.some((a) => a.id === sec.id && a.path === `/home/sections/@${sec.id}`), `${preset}: section ${sec.id} (${sec.type}) is addressable`)
    }
    // Every path resolves in the configuration (a segment @id selects the array item with that id).
    for (const a of attrs) {
      let cur = site.config
      // The value itself may be unset (an optional field such as the logo); the place it lives in must exist.
      for (const seg of a.path.split("/").slice(1, a.path.split("/").length - (["header.logo"].includes(a.id) ? 1 : 0))) {
        cur = Array.isArray(cur) ? (seg.startsWith("@") ? cur.find((x) => x.id === seg.slice(1)) : cur[Number(seg)]) : cur?.[seg]
        if (cur === undefined) break
      }
      assert.notEqual(cur, undefined, `${preset}: ${a.id} -> ${a.path} resolves`)
    }
  }
})

test("a hidden section stays in the configuration and is not rendered; ids survive reordering", async () => {
  const base = await html("retail", "en")
  const feat = base.site.config.home.sections.find((s) => s.type === "features")
  const hidden = await html("retail", "en", (site) => { site.config.home.sections.find((s) => s.type === "features").hidden = true })
  assert.ok(base.out.includes(`data-sedra-id="${feat.id}"`))
  assert.ok(!hidden.out.includes(`data-sedra-id="${feat.id}"`))
  const reordered = await html("retail", "en", (site) => { site.config.home.sections.reverse() })
  assert.ok(reordered.out.includes(`data-sedra-path="/home/sections/@${feat.id}"`), "the path follows the id, not the position")
})

test("each industry preset starts with its own photograph (separate mobile and desktop crops) and real sections only", async () => {
  const seen = new Set()
  for (const preset of PRESETS) {
    const { s, out } = await html(preset, "en")
    const hero = s.site.config.home.sections[0]
    seen.add(s.preset.accent)
    // Art direction: portrait crop for phones, wide crop for desktop, WebP at the D14 widths, preloaded (LCP).
    assert.match(hero.image_url, new RegExp(`/media/platform/sedra-theme/${preset}-hero-d-w1600\\.webp$`))
    assert.match(hero.image_mobile_url, new RegExp(`/media/platform/sedra-theme/${preset}-hero-m-w960\\.webp$`))
    assert.match(out, /<section[^>]*class="[^"]*hero hero-photo/)
    assert.match(out, new RegExp(`<picture class="photo"><source media="\\(max-width: 760px\\)" srcset="[^"]*${preset}-hero-m-w480\\.webp 480w, [^"]*${preset}-hero-m-w960\\.webp 960w" sizes="100vw"/><img src="[^"]*${preset}-hero-d-w1600\\.webp"[^>]*srcset="[^"]*-d-w480\\.webp 480w, [^"]*-d-w960\\.webp 960w, [^"]*-d-w1600\\.webp 1600w"`))
    assert.match(out, /<link rel="preload" as="image" href="[^"]*hero-d-w1600\.webp" imagesrcset="[^"]+" imagesizes="[^"]+" media="\(min-width: 761px\)" fetchpriority="high"\/>/)
    assert.match(out, /<link rel="preload" as="image" href="[^"]*hero-m-w960\.webp"[^>]*media="\(max-width: 760px\)"/)
    assert.match(out, /<img src="[^"]*" alt="" loading="eager"/, "the hero photo is decorative and eager")
    const banners = s.site.config.home.sections.filter((x) => x.type === "image_banner")
    assert.equal(banners.length, 2, `${preset}: two banners`)
    for (const b of banners) { assert.ok(b.image_mobile_url && b.title.en && b.title.ar, "banner crops and editable text"); assert.ok(out.includes(`data-sedra-id="${b.id}"`)) }
    const types = s.site.config.home.sections.map((x) => x.type)
    assert.equal(types[0], "hero")
    assert.ok(types.includes("contact"))
    for (const t of ["testimonials", "gallery", "faq"]) assert.ok(!types.includes(t), `${preset}: no ${t}`)
    // Every default image is a platform-owned file (no third-party host) and a replaceable media reference.
    const urls = JSON.stringify(s.site.config.home.sections).match(/https:\/\/[^"]+/g) ?? []
    for (const u of urls) if (/\.(webp|jpe?g|png)$/.test(u)) assert.match(u, /^https:\/\/media\.sedra\.one\/media\/platform\/sedra-theme\/[a-z0-9-]+-(m|d)-w\d+\.webp$/, u)
  }
  assert.equal(seen.size, PRESETS.length, "five distinct accents")
  // The merchant replaces the photo: then the merchant's image wins, and without any image the in-house artwork shows.
  const own = (await html("cafe", "en", (site) => { const h = site.config.home.sections[0]; h.image_url = "https://media.sedra.one/media/own/uploads/0123456789abcdef-o.jpg"; delete h.image_mobile_url })).out
  assert.match(own, /uploads\/0123456789abcdef-w480\.webp 480w/)
  const none = (await html("cafe", "en", (site) => { const h = site.config.home.sections[0]; delete h.image_url; delete h.image_mobile_url })).out
  assert.match(none, /<svg class="art-svg art-cafe"/)
  const optedOut = (await html("cafe", "en", (site) => { site.config.home.sections[0].layout = "center"; delete site.config.home.sections[0].image_url; delete site.config.home.sections[0].image_mobile_url })).out
  assert.doesNotMatch(optedOut.split("</header>")[1].split("</section>")[0], /art-svg/, "layout center opts out of the artwork")
})

test("the default photographs ship with the platform: every referenced file exists, as WebP, small", async () => {
  const dir = path.join(here, "../../media/platform/sedra-theme")
  const core = (await sedraSite("retail")).core
  for (const id of PRESETS) {
    const p = core.SEDRA_PRESETS[id]
    for (const name of [p.images.hero, ...p.images.banners.map((b) => b.name)]) {
      for (const [crop, widths] of [["d", [480, 960, 1600]], ["m", [480, 960]]]) for (const w of widths) {
        const f = path.join(dir, `${name}-${crop}-w${w}.webp`)
        assert.ok(fs.existsSync(f), `${path.basename(f)} exists`)
        const buf = fs.readFileSync(f)
        assert.equal(buf.subarray(0, 4).toString(), "RIFF"); assert.equal(buf.subarray(8, 12).toString(), "WEBP")
        assert.ok(buf.length < 200 * 1024, `${path.basename(f)} is ${buf.length} bytes`)
      }
    }
  }
  assert.ok(fs.existsSync(path.join(here, "../../../docs/evidence/sedra-theme/LICENSES.md")), "licences are recorded")
})

test("accessibility: preset accents read on the page and surface colours; default photographs are decorative", async () => {
  for (const preset of PRESETS) {
    const { s, out } = await html(preset, "en")
    const c = s.site.config.branding.colors
    for (const [name, bg] of [["background", c.background], ["surface", c.surface]]) {
      const ratio = contrast.contrast(contrast.parseColor(c.accent), contrast.parseColor(bg))
      assert.ok(ratio >= 4.5, `${preset}: accent on ${name} is ${ratio.toFixed(2)}`)
    }
    assert.ok(contrast.contrast(contrast.parseColor(c.muted), contrast.parseColor(c.surface)) >= 4.5, `${preset}: muted on surface`)
    assert.doesNotMatch(out.match(/<picture[\s\S]*?<\/picture>/)[0], /<img[^>]* alt="[^"]+"/, "default photographs are decorative (empty alt) until the merchant describes them")
  }
})

test("motion: animation exists only under prefers-reduced-motion: no-preference and the artwork carries no script", async () => {
  const { out } = await html("retail", "en")
  const css = out.match(/<style>([\s\S]*?)<\/style>/)[1]
  const sedra = css.slice(css.indexOf(".ds-sedra{--r-sm"))
  for (const line of sedra.split("\n").filter((l) => /animation:/.test(l))) {
    assert.ok(line.startsWith("@media (prefers-reduced-motion:no-preference)") || line.startsWith("@keyframes") || /animation:none/.test(line) || /\.menu-panel\{[^}]*animation:ds-drawer|\.menu\[open\]>summary::before\{[^}]*animation:ds-fade/.test(line), `animation only in the no-preference block: ${line.slice(0, 80)}`)
  }
  assert.match(sedra, /@media \(prefers-reduced-motion:reduce\)\{\.ds-sedra \.menu-panel,\.ds-sedra \.menu\[open\]>summary::before\{animation:none\}\}/)
  assert.doesNotMatch(out, /<script(?![^>]*ld\+json)/)
})

test("brand rule: Arabic pages say «سيدرا», never Latin Sedra in Arabic copy; Arabic numbers use ASCII separators", async () => {
  const { out } = await html("retail", "ar")
  assert.match(out, /سيدرا/)
  assert.doesNotMatch(out, /٫|٬/, "no Arabic decimal or thousands separator glyphs")
  const core = (await sedraSite("retail")).core
  for (const p of Object.values(core.SEDRA_PRESETS)) {
    const strings = JSON.stringify([p.name.ar, p.hero.subtitle.ar, p.hero.cta.ar, p.featured.title.ar, p.categories.title.ar])
    assert.doesNotMatch(strings, /[A-Za-z]/, `${p.id}: Arabic preset copy has no Latin text`)
    assert.doesNotMatch(strings.normalize("NFKD").replace(/[ً-ٟـ]/g, ""), /سدر[ةه]/)
  }
})

test("theme switching preserves content: the same configuration renders the same text under another theme", async () => {
  const { site } = await html("cafe", "en")
  const legacy = JSON.parse(fs.readFileSync(path.join(here, "fixtures/legacy-themes.json"), "utf8"))[0]
  const switched = { ...site, theme: { id: legacy.id, version: 1, layout: legacy.layout, manifest: site.theme.manifest }, config: { ...site.config, branding: { ...site.config.branding, colors: legacy.defaults.colors } } }
  const out = r.renderHome({ ...legacy, defaults: { ...legacy.defaults } }, "en", switched)
  assert.match(out, /Our menu/)
  assert.match(out, /Qahwa House/)
  assert.doesNotMatch(out, /ds-sedra|data-sedra-/)
})
