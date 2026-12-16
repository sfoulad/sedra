/** SFX-01: a business that cannot take payment shows "ordering opens soon" and never collects personal data. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, cartFixture, tags } from "../helpers/harness.mjs"

const CONTACT = { whatsapp: "+973 3300 0000", phone: "+973 1700 0000", email: "hello@shop.example", opening_hours: { en: "Sat-Thu 9-9", ar: "السبت-الخميس ٩-٩" } }
/** A real merchant (not a test or demo business) with no offline method and no live gateway. */
const closedStore = async ({ contact = CONTACT } = {}) => {
  const sf = await storefront()
  Object.assign(sf.backend.tenant, { demo_data: false, is_test_business: false })
  sf.backend.payment = { payment_providers: [{ id: "pp_sedra_sandbox", provider: "sedra_sandbox", name: "Sandbox", mode: "sandbox" }], offline_methods: [] }
  sf.backend.site = { mode: "published", config: { contact } }
  sf.backend.carts.cart_1 = cartFixture()
  return sf
}

test("product page: no buy form or enabled buy button; ordering-soon block with contact actions in both languages", async () => {
  const sf = await closedStore()
  for (const [lang, title, wa] of [["en", "Ordering opens soon", "Message on WhatsApp"], ["ar", "الطلب عبر الموقع يبدأ قريبًا", "راسلنا على واتساب"]]) {
    const r = await sf.get("/products/in-stock-a", { lang })
    assert.equal(tags(r.html, /<form[^>]*action="\/cart\/add"/).length, 0, lang)
    assert.equal(tags(r.html, /<button[^>]*type="submit"/).filter((t) => !/heart/.test(t)).length, 0, `${lang}: only the wishlist button remains`)
    assert.ok(r.text.includes(title), lang)
    assert.ok(r.text.includes(wa), lang)
    assert.match(r.html, /href="https:\/\/wa\.me\/97333000000\?text=/)
    assert.match(r.html, /href="tel:\+97317000000"/)
  }
})

test("cart: items stay visible, no checkout link; checkout redirects to the cart before any form is shown", async () => {
  const sf = await closedStore()
  const cart = await sf.get("/cart", { cookie: "fos_cart=cart_1" })
  assert.equal(tags(cart.html, /href="\/checkout"/).length, 0)
  assert.ok(cart.text.includes("Ordering opens soon"))
  const co = await sf.get("/checkout", { cookie: "fos_cart=cart_1" })
  assert.equal(co.status, 303)
  assert.equal(co.location, "/cart")
})

test("posted forms never add items or store personal data", async () => {
  const sf = await closedStore()
  const before = sf.backend.calls.length
  const add = await sf.post("/cart/add", { variant_id: "var_in-stock-a", quantity: "1" }, { cookie: "fos_cart=cart_1" })
  const det = await sf.post("/checkout/details", { name: "Sara", email: "s@x.test", phone: "+973", mode: "delivery" }, { cookie: "fos_cart=cart_1" })
  const adr = await sf.post("/checkout/address", { option_id: "so_standard", building: "1" }, { cookie: "fos_cart=cart_1" })
  const done = await sf.post("/checkout/complete", { provider: "sandbox:success", option_id: "so_standard" }, { cookie: "fos_cart=cart_1" })
  for (const r of [add, det, adr, done]) assert.equal(r.location, "/cart")
  const writes = sf.backend.calls.slice(before).filter((c) => c.method === "POST" && c.path.startsWith("/store/"))
  assert.deepEqual(writes, [], "no cart, line item, address or payment write")
})

test("without contact details the block says to check back, without dead links", async () => {
  const sf = await closedStore({ contact: {} })
  const r = await sf.get("/products/in-stock-a")
  assert.ok(r.text.includes("Please check back soon"))
  assert.doesNotMatch(r.html, /wa\.me|tel:/)
})

test("a store that can take payment still sells: offline method, live gateway, or a test business", async () => {
  for (const setup of [
    (b) => { b.payment.offline_methods = [{ method: "cash_on_delivery", applies_to: "any", name_en: "Cash on delivery", name_ar: "الدفع عند الاستلام" }] },
    (b) => { b.payment.payment_providers = [{ id: "pp_live", provider: "benefit", name: "BENEFIT", mode: "live" }] },
    (b) => { b.tenant.is_test_business = true },
  ]) {
    const sf = await closedStore()
    setup(sf.backend)
    const r = await sf.get("/products/in-stock-a")
    assert.equal(tags(r.html, /<form[^>]*action="\/cart\/add"/).length, 1)
    assert.ok(!r.text.includes("Ordering opens soon"))
  }
})

test("#100: sandbox counts only on a test business (never a real one, not in demo data or a preview session)", async () => {
  for (const setup of [
    (b) => { b.payment.payment_providers.push({ id: "pp_benefit_test", provider: "benefit", name: "BENEFIT", mode: "sandbox" }) },
    (b) => { b.tenant.demo_data = true },
    (b) => { delete b.tenant.demo_data },
  ]) {
    const sf = await closedStore()
    setup(sf.backend)
    const r = await sf.get("/products/in-stock-a")
    assert.equal(tags(r.html, /<form[^>]*action="\/cart\/add"/).length, 0)
    assert.ok(r.text.includes("Ordering opens soon"))
  }
})
