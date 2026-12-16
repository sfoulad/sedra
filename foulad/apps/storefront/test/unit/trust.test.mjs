/** SFX-21 (S1 part): the verification badge when Core reports the business verified; contact in every footer. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "../helpers/harness.mjs"

const VERIFIED = { verified: true, status: "verified", badge: { label: { en: "Sedra Verified Business", ar: "نشاط تجاري موثق من سيدرا" } }, legal_name: { en: "QA Trading W.L.L.", ar: "كيو إيه للتجارة" }, licence: { reference: "12345-1" }, official_registry_url: "https://www.sijilat.bh/" }

test("a verified business shows the badge with legal name, licence reference and registry link on every page", async () => {
  const sf = await storefront()
  sf.backend.verification = VERIFIED
  for (const path of ["/", "/products", "/products/in-stock-a", "/cart"]) {
    const { html, text } = await sf.get(path, { lang: "ar" })
    assert.match(html, /<p class="verified-badge"><a href="https:\/\/www\.sijilat\.bh\/" rel="noopener">/, path)
    assert.ok(text.includes("نشاط تجاري موثق من سيدرا") && text.includes("كيو إيه للتجارة") && text.includes("12345-1"), path)
  }
})

test("not verified, expired or unavailable: no badge", async () => {
  for (const v of [{ verified: false, status: "not_verified", badge: null }, { verified: false, status: "expired", badge: null }]) {
    const sf = await storefront()
    sf.backend.verification = v
    assert.doesNotMatch((await sf.get("/")).html, /class="verified-badge"/)
  }
  const sf = await storefront()
  sf.backend.fail["/store/sedra/verification"] = { status: 500 }
  const r = await sf.get("/")
  assert.equal(r.status, 200)
  assert.doesNotMatch(r.html, /class="verified-badge"/)
})

test("a registry link that is not https is not linked", async () => {
  const sf = await storefront()
  sf.backend.verification = { ...VERIFIED, official_registry_url: "javascript:alert(1)" }
  const { html } = await sf.get("/")
  assert.match(html, /<p class="verified-badge"><span class="vb-mark"/)
  assert.doesNotMatch(html, /javascript:/)
})

test("the store's contact details appear in the footer of every page", async () => {
  const sf = await storefront()
  sf.backend.site = { mode: "published", config: { contact: { phone: "+973 1700 0000", whatsapp: "+973 3300 0000" } } }
  for (const path of ["/", "/products", "/cart"]) assert.match((await sf.get(path)).html, /<footer class="site">[\s\S]*tel:\+97317000000[\s\S]*wa\.me\/97333000000/, path)
})
