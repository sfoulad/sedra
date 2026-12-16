// Unit test (no server): node --test test/theme.test.mjs (Node 22.6+ strips the TypeScript types).
import test from "node:test"
import assert from "node:assert/strict"
import { resolveRender, variantClasses } from "../src/theme.ts"

const tenant = { theme: { layout: "grid", colors: { primary: "#000000" }, logo_text: { en: "Shop" } } }
const config = { branding: { colors: { primary: "#111111", accent: "#C9A227" }, radius: "8px", font_latin: "Figtree", font_arabic: "Tajawal" } }

test("legacy sites: tokens from the configuration over the tenant record, no variants, no campaign", () => {
  const r = resolveRender(tenant, { mode: "published", theme: { id: "retail", version: 1, layout: "grid" }, config })
  assert.equal(r.theme.layout, "grid")
  assert.deepEqual(r.theme.colors, config.branding.colors)
  assert.deepEqual(r.variants, {})
  assert.equal(r.campaign, null)
  assert.equal(variantClasses(r.variants), "")
})
test("no website: the tenant record alone", () => {
  assert.deepEqual(resolveRender(tenant, null).theme, tenant.theme)
})
test("manifest variants become body classes; classic and unsafe values are ignored", () => {
  const r = resolveRender(tenant, { mode: "published", theme: { id: "market", version: 1, manifest: { variants: { header: "search", hero: "classic", product_card: "dense", features: "x y\"", nope: "z" } } }, config })
  assert.deepEqual(r.variants, { header: "search", product_card: "dense" })
  assert.equal(variantClasses(r.variants), " tsv v-header-search v-product-card-dense")
})
test("the campaign overlay slot passes through", () => {
  const campaign = { id: "cmp_1", overlay: { announcement: { en: "Hi" } }, starts_at: "2026-12-10T00:00:00.000Z", ends_at: "2026-12-12T00:00:00.000Z" }
  assert.deepEqual(resolveRender(tenant, { mode: "published", config, campaign }).campaign, campaign)
})
