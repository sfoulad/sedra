/** VAT display: offline, pure. A VAT line only when the cart or order carries VAT; VAT wording only for registered businesses. */
import test from "node:test"
import assert from "node:assert/strict"
import { load } from "./helpers/harness.mjs"

// Bundled (totals.ts imports the shared currency table), so extensionless imports resolve.
const { cartTotalsNote, showsVat, totalsLines } = await load("totals.ts")

test("a VAT line only when tax_total > 0", () => {
  assert.equal(showsVat({ tax_total: 0.55 }), true)
  assert.equal(showsVat({ tax_total: "1.2" }), true)
  for (const o of [{ tax_total: 0 }, { tax_total: "0" }, { tax_total: null }, {}, null, undefined, { tax_total: "x" }, { tax_total: -1 }]) assert.equal(showsVat(o), false, JSON.stringify(o))
})

test("cart note: no VAT wording for a business that is not VAT registered", () => {
  assert.equal(cartTotalsNote("en", false), "Delivery is calculated at checkout.")
  assert.doesNotMatch(cartTotalsNote("en", false), /VAT|tax/i)
  assert.doesNotMatch(cartTotalsNote("ar", false), /ضريبة/)
})

test("cart note: VAT mentioned for a registered business, in English and Arabic", () => {
  assert.match(cartTotalsNote("en", true), /VAT/)
  assert.match(cartTotalsNote("ar", true), /ضريبة القيمة المضافة/)
})

/** Shown lines (all but the total) in minor units must add up to the total exactly. */
const check = (o, expectKeys) => {
  const lines = totalsLines(o)
  assert.deepEqual(lines.map((l) => l.key), expectKeys)
  const sum = lines.filter((l) => l.key !== "total").reduce((s, l) => s + Math.round(l.amount * 1000), 0)
  assert.equal(sum, Math.round(lines.at(-1).amount * 1000), JSON.stringify(lines))
  assert.equal(lines.at(-1).amount, Number(o.total))
  return Object.fromEntries(lines.map((l) => [l.key, l.amount]))
}
// Medusa's own field semantics: item_total and shipping_total include tax, subtotal includes shipping.
const order = ({ items, ship = 0, vat = 0, disc = 0 }) => {
  const itemTax = Math.round((items - disc) * vat * 1000) / 1000
  const shipTax = Math.round(ship * vat * 1000) / 1000
  return {
    currency_code: "bhd", item_subtotal: items, shipping_subtotal: ship, discount_subtotal: disc, tax_total: itemTax + shipTax,
    item_total: items - disc + itemTax, shipping_total: ship + shipTax, subtotal: items + ship, discount_total: disc * (1 + vat),
    total: Math.round((items - disc + ship + itemTax + shipTax) * 1000) / 1000,
  }
}

test("QA case: items 6.500 + VAT 0.650, delivery 1.500 + VAT 0.150 = 8.800 (no double VAT, no double shipping)", () => {
  const l = check(order({ items: 6.5, ship: 1.5, vat: 0.1 }), ["subtotal", "shipping", "tax", "total"])
  assert.deepEqual(l, { subtotal: 6.5, shipping: 1.5, tax: 0.8, total: 8.8 })
})

test("lines add up to the total with and without VAT, with and without shipping, with discounts", () => {
  check(order({ items: 6.5, ship: 1.5 }), ["subtotal", "shipping", "total"])
  check(order({ items: 6.5 }), ["subtotal", "shipping", "total"])
  check(order({ items: 6.5, vat: 0.1 }), ["subtotal", "shipping", "tax", "total"])
  check(order({ items: 12, ship: 1.5, vat: 0.1, disc: 1.2 }), ["subtotal", "discount", "shipping", "tax", "total"])
  check(order({ items: 6.555, ship: 1.5, disc: 0.6555 }), ["subtotal", "discount", "shipping", "total"])
  check(order({ items: 3.333, ship: 0.777, vat: 0.1, disc: 0.3333 }), ["subtotal", "discount", "shipping", "tax", "total"])
})

test("no VAT line when the order carries none", () => {
  assert.ok(!totalsLines(order({ items: 5, ship: 1 })).some((l) => l.key === "tax"))
})

test("VAT consistency (owner report 2026-12-03): never 'No VAT is charged' next to a VAT line", async () => {
  const { priceBasis } = await load("totals.ts")
  const none = { vat_registered: false, charges_vat: false }
  assert.equal(priceBasis("en", none), "No VAT is charged.")
  assert.equal(priceBasis("en", none, { tax_total: 0 }), "No VAT is charged.")
  assert.equal(priceBasis("en", none, { tax_total: 0.18 }), null)
  assert.equal(priceBasis("ar", none, { tax_total: 0.18 }), null)
  assert.match(priceBasis("en", { vat_registered: true, charges_vat: true }, { tax_total: 0.18 }), /exclude VAT/)
})

test("VAT consistency: a cart with VAT for a business that charges none is stale and must be recalculated", async () => {
  const { vatStale } = await load("totals.ts")
  const none = { vat_registered: false, charges_vat: false }
  assert.equal(vatStale({ tax_total: 0.18 }, none), true)
  assert.equal(vatStale({ tax_total: 0 }, none), false)
  assert.equal(vatStale({ tax_total: 0.18 }, { vat_registered: true, charges_vat: true }), false)
  // A marketplace's vendors may be registered: VAT on its carts is not a contradiction.
  assert.equal(vatStale({ tax_total: 0.18 }, { ...none, is_sedra_marketplace: true }), false)
  // Unknown VAT status (older Core): no claim, no recalculation.
  assert.equal(vatStale({ tax_total: 0.18 }, {}), false)
  assert.equal(vatStale(null, none), false)
})

test("placing an order with stale VAT: recalculated means review the new total; a failed or ineffective refresh never loops", async () => {
  const { storefront, cartFixture } = await import("./helpers/harness.mjs")
  const run = async (refresh) => {
    const sf = await storefront()
    Object.assign(sf.backend.tenant, { vat_registered: false, charges_vat: false, demo_data: false, is_test_business: false })
    sf.backend.payment = { payment_providers: [], offline_methods: [{ id: "om_1", provider_id: "pp_offline_sedra", method: "cash_on_delivery", applies_to: "any", name: "Cash on delivery", name_en: "Cash on delivery", name_ar: "الدفع عند الاستلام", instructions_en: null, instructions_ar: null, bank: null }] }
    const cart = cartFixture({ withShipping: true, shipping: 1 })
    Object.assign(cart, { tax_total: 0.18, email: "s@x.test", shipping_address: { address_1: "Road 1" }, metadata: { sedra_checkout: { mode: "delivery", name: "S", option_id: "so_standard", provider: "offline:cash_on_delivery" } } })
    sf.backend.carts.cart_1 = cart
    sf.backend.handle = (m, p) => (m === "POST" && /\/taxes$/.test(p) ? refresh(cart) : undefined)
    const r = await sf.post("/checkout/complete", { option_id: "so_standard", provider: "offline:cash_on_delivery" }, { cookie: "fos_cart=cart_1" })
    return { r, completed: sf.backend.calls.some((c) => c.method === "POST" && /\/complete$/.test(c.path)) }
  }
  const ok = await run((cart) => ({ cart: { ...cart, tax_total: 0 } }))
  assert.equal(ok.r.status, 303); assert.equal(ok.r.location, "/checkout?error=changed"); assert.equal(ok.completed, false)
  const still = await run((cart) => ({ cart }))
  assert.equal(still.r.location, "/checkout?error=unavailable"); assert.equal(still.completed, false)
})
