import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "../helpers/harness.mjs"

// The first add to cart can be refused (stock gone since the page was read): the cart is still empty, and the shopper
// must be told why instead of only seeing an empty cart.
for (const [lang, said] of [["en", /not enough stock|in stock|quantity/i], ["ar", /المخزون|الكمية|متوفر/]]) {
  test(`a refused first add explains itself on the empty cart (${lang})`, async () => {
    const sf = await storefront()
    sf.backend.payment = { payment_providers: [], offline_methods: [{ method: "cash_on_delivery", name_en: "Cash", name_ar: "نقد", applies_to: "any" }] }
    sf.backend.fail["/store/carts/cart_1/line-items"] = { status: 400, body: { message: "Some variant does not have the required inventory" } }
    const added = await sf.post("/cart/add", { variant_id: "var_in-stock-a", quantity: "20" }, { lang })
    assert.equal(added.location, "/cart?error=stock")
    const page = await sf.get(added.location, { lang, cookie: "fos_cart=cart_1" })
    const alert = /<div class="alert" role="alert">([^<]+)<\/div>/.exec(page.html)
    assert.ok(alert, "no error shown on the empty cart")
    assert.match(alert[1], said)
  })
}

test("an ordinary empty cart shows no error", async () => {
  const sf = await storefront()
  const page = await sf.get("/cart")
  assert.doesNotMatch(page.html, /role="alert"/)
})
