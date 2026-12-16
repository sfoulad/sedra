/** Central business profile (Core `site.business`): seller identity in the footer. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "../helpers/harness.mjs"

const BUSINESS = { trading_name: { en: "QA Shop" }, legal_name: { en: "QA Trading W.L.L.", ar: "كيو إيه للتجارة" }, cr_number: "12345", cr_branch: "1", registered_address: { en: "Building 1, Manama" }, legal_identity_verified: false, contact: { whatsapp: "+973 3300 0000" }, logo_url: null, favicon_url: null, social: [] }

test("the footer shows the seller's legal name and CR from the business profile", async () => {
  const sf = await storefront()
  sf.backend.site = { mode: "published", config: { contact: {} }, business: BUSINESS }
  assert.match((await sf.get("/")).html, /<footer class="site">[\s\S]*class="small seller-identity"><bdi>QA Trading W\.L\.L\. · CR 12345-1<\/bdi>/)
  assert.match((await sf.get("/", { lang: "ar" })).text, /كيو إيه للتجارة · س\.ت 12345-1/)
})

test("no profile legal identity: no seller line (unchanged storefront)", async () => {
  const sf = await storefront()
  sf.backend.site = { mode: "published", config: { contact: {} }, business: { ...BUSINESS, legal_name: null, cr_number: null } }
  assert.doesNotMatch((await sf.get("/")).html, /seller-identity/)
  const sf2 = await storefront()
  sf2.backend.site = { mode: "published", config: { contact: {} } }
  assert.doesNotMatch((await sf2.get("/")).html, /seller-identity/)
})

test("names, logo and favicon come from the business profile, also on an unpublished store", async () => {
  const sf = await storefront()
  const business = { ...BUSINESS, trading_name: { en: "Profile Name", ar: "اسم الملف" }, logo_url: "https://media.sedra.one/l.png", favicon_url: "https://media.sedra.one/f.png" }
  sf.backend.site = { mode: "unpublished", config: null, business }
  const { html } = await sf.get("/")
  assert.match(html, /Profile Name/)
  assert.match(html, /<link rel="icon" href="https:\/\/media\.sedra\.one\/f\.png"/)
  assert.match(html, /© \d{4} Profile Name/)
  assert.match((await sf.get("/", { lang: "ar" })).text, /اسم الملف/)
})
