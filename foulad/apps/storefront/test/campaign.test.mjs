/**
 * D5 campaign overlay (offline, no server): node --test test/campaign.test.mjs
 * The resolver's campaign slot renders a light overlay (announcement bar, accent with readable text, compact banner
 * and featured products after the hero) only inside its window; without a campaign every legacy theme is unchanged.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderFixtures } from "./fixtures/bundle.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const THEMES = JSON.parse(fs.readFileSync(path.join(here, "fixtures/legacy-themes.json"), "utf8"))
const r = await renderFixtures()
const now = Date.now()
const iso = (ms) => new Date(now + ms).toISOString()
const bh = {
  id: "camp_bh", starts_at: iso(-3600e3), ends_at: iso(3600e3), on_accent: "#FFFFFF",
  overlay: {
    announcement: { ar: "نحتفل معكم بالعيد الوطني البحريني", en: "Celebrating Bahrain National Day with you" },
    banner: { title: { ar: "عيد وطني سعيد", en: "Happy National Day" }, subtitle: { ar: "مختاراتنا لأيام الاحتفال", en: "Our picks for the celebration" }, cta: { label: { ar: "تسوّق المختارات", en: "Shop the picks" }, href: "/products" } },
    accent: "#CE1126", featured: { title: { ar: "مختارات العيد الوطني", en: "National Day picks" }, source: "merchant_pick", product_ids: ["prod_1", "prod_2"] },
  },
}
const retail = THEMES.find((t) => t.id === "retail")

test("a live campaign: announcement bar replaces the site bar, accent overridden with readable text", () => {
  const html = r.renderCampaignHome(retail, "ar", bh)
  assert.match(html, /<div class="bar cmp-bar" role="note">نحتفل معكم بالعيد الوطني البحريني<\/div>/)
  assert.doesNotMatch(html, /اطلب قبل الثانية/) // the site announcement is not shown while the campaign runs
  assert.match(html, /--accent:#CE1126;--on-accent:#ffffff;--accent-ink:var\(--text\);--cmp-on:#ffffff/)
  assert.match(html, /<html lang="ar" dir="rtl" data-theme="light">/)
  assert.doesNotMatch(html, /<script(?! type="application\/ld\+json")/)
})

test("the after_hero slot sits right after the hero: compact banner, then featured products", () => {
  const html = r.renderCampaignHome(retail, "en", bh)
  const hero = html.indexOf("class=\"hero")
  const slot = html.indexOf("class=\"cmp-slot\"")
  const firstOther = html.indexOf("class=\"alert info")
  assert.ok(hero > 0 && slot > hero && slot < firstOther, "slot between the hero and the next section")
  assert.match(html, /max-height:140px/)
  assert.match(html, /<a class="btn" href="\/products">Shop the picks<\/a>/)
  assert.match(html, /National Day picks/)
})

test("outside the window, or with no campaign, nothing is rendered and no CSS is added", () => {
  const past = { ...bh, starts_at: iso(-7200e3), ends_at: iso(-1) }
  const html = r.renderCampaignHome(retail, "en", past, { products: [] })
  assert.doesNotMatch(html, /cmp-bar|--cmp-on/)
  assert.equal(r.liveCampaign({ ...bh, starts_at: iso(60e3) }, now), null)
  assert.ok(r.liveCampaign({ ...bh, starts_at: iso(60e3) }, now, true), "a campaign preview ignores the window")
})

test("a low-contrast accent is never applied; on-accent text is chosen for contrast", () => {
  assert.equal(r.textOn("#777777"), null)
  assert.equal(r.textOn("#C9A227"), "#111111")
  const html = r.renderCampaignHome(retail, "en", { ...bh, overlay: { ...bh.overlay, accent: "#777777" } })
  assert.doesNotMatch(html, /--accent:#777777/)
})

test("featured products: the merchant's pick, a category, or newest in stock; sold-out items never shown; max 8", () => {
  assert.deepEqual(r.featuredQuery(bh), { ids: ["prod_1", "prod_2"], limit: 8 })
  assert.deepEqual(r.featuredQuery({ overlay: { featured: { source: "category", category_id: "pcat_1" } } }), { category_id: "pcat_1", limit: 8, order: "-created_at" })
  const ps = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, variants: [{ manage_inventory: true, inventory_quantity: i === 0 ? 0 : 5 }] }))
  const kept = r.inStock(ps)
  assert.equal(kept.length, 8)
  assert.ok(!kept.some((p) => p.id === "p0"))
})

test("a preview link that brings back no campaign is forgotten (cookie cleared)", () => {
  assert.equal(r.campaignPreviewCookieStale("cp_x", { campaign: null }), true)
  assert.equal(r.campaignPreviewCookieStale("cp_x", null), true)
  assert.equal(r.campaignPreviewCookieStale("cp_x", { campaign: { id: "c" } }), false)
  assert.equal(r.campaignPreviewCookieStale(undefined, { campaign: null }), false)
})

test("banner images only from the Sedra media library; links stay in the store", () => {
  const html = r.renderCampaignHome(retail, "en", { ...bh, overlay: { ...bh.overlay, banner: { ...bh.overlay.banner, image_url: "https://evil.example/x.jpg", cta: { label: { en: "Go" }, href: "https://evil.example" } } } })
  assert.doesNotMatch(html, /evil\.example/)
})

for (const theme of THEMES) {
  test(`legacy theme ${theme.id} with no campaign or an ended one stays byte-identical`, () => {
    for (const locale of ["en", "ar"]) {
      const golden = fs.readFileSync(path.join(here, "golden", `${theme.id}.${locale}.html`), "utf8")
      const site = { mode: "published", version: 3, theme: { id: theme.id, version: 1, layout: theme.layout }, config: r.siteFor(theme), campaign: null }
      assert.equal(r.renderHome(theme, locale, site).replace(/© \d{4}/, "© YEAR"), golden)
      const ended = { ...site, campaign: { ...bh, starts_at: iso(-7200e3), ends_at: iso(-1000) } }
      assert.equal(r.renderHome(theme, locale, ended).replace(/© \d{4}/, "© YEAR"), golden)
    }
  })
}
