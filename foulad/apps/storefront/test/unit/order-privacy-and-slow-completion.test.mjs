/** #116 review: the confirmation page is the buyer's only, and a slow completion never reports a placed order as failed. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, cartFixture } from "../helpers/harness.mjs"

const withOrder = async () => {
  const sf = await storefront()
  sf.backend.orders.order_1 = { ...cartFixture({ withShipping: true, shipping: 1 }), id: "order_1", display_id: 42, customer_id: "cus_owner", email: "owner@example.test" }
  return sf
}
const orderReads = (sf) => sf.backend.calls.filter((c) => c.path.startsWith("/store/orders/"))

test("signed in without the buyer's cookie: sent to the account order page (Core checks ownership); the order is never read here", async () => {
  const sf = await withOrder()
  const r = await sf.get("/order/order_1", { cookie: "fos_ct=tok_other_customer" })
  assert.equal(r.status, 303)
  assert.equal(r.location, "/account/orders/order_1")
  assert.deepEqual(orderReads(sf), [])
})

test("signed out without the cookie, or with another order's cookie: 404 and no order read", async () => {
  const sf = await withOrder()
  for (const cookie of [undefined, "fos_last_order=order_2"]) {
    const r = await sf.get("/order/order_1", cookie ? { cookie } : {})
    assert.equal(r.status, 404, String(cookie))
    assert.doesNotMatch(r.text, /owner@example\.test|#42/)
  }
  assert.deepEqual(orderReads(sf), [])
  // A crafted id is never put in a redirect.
  const r = await sf.get("/order/..%2Fx", { cookie: "fos_ct=tok" })
  assert.equal(r.status, 404)
})

test("the buyer's browser (fos_last_order cookie) still sees its confirmation", async () => {
  const sf = await withOrder()
  const r = await sf.get("/order/order_1", { cookie: "fos_last_order=order_1" })
  assert.equal(r.status, 200)
  assert.ok(r.text.includes("Order #42"))
})

/** A cart ready to complete with the sandbox (the fixture tenant is a test business). */
const readyCart = (sf) => {
  sf.backend.carts.cart_1 = Object.assign(cartFixture(), { metadata: { sedra_checkout: { mode: "delivery", name: "Sara A", option_id: "so_standard", provider: "sandbox:success" } } })
  sf.backend.fail["/store/payment-collections"] = { status: 200, body: { payment_collection: { id: "pc_1" } } }
}
/** /complete fails the first time (Core finished after the Worker gave up), then answers with the order. */
const slowComplete = (sf, first, then) => {
  let n = 0
  Object.defineProperty(sf.backend.fail, "/store/carts/cart_1/complete", { enumerable: true, configurable: true, get: () => (n++ === 0 ? first : then) })
}

for (const [label, failure] of [["a network failure or timeout", "network"], ["a 503", { status: 503 }]]) {
  test(`completion: after ${label}, a cart Core completed shows the confirmation, never "payment failed"`, async () => {
    const sf = await storefront()
    readyCart(sf)
    sf.backend.carts.cart_1.completed_at = "2026-12-01T10:00:00Z"
    slowComplete(sf, failure, { status: 200, body: { type: "order", order: { id: "order_9" } } })
    const r = await sf.post("/checkout/complete", { provider: "sandbox:success" }, { cookie: "fos_cart=cart_1" })
    assert.equal(r.location, "/order/order_9")
    const set = r.headers.getSetCookie().join("\n")
    assert.match(set, /fos_last_order=order_9;[^\n]*Max-Age=900/)
    assert.match(set, /fos_cart=;/, "the completed cart is forgotten")
  })
}

test("completion: after a 503 on a cart Core did not complete, the shopper may retry (no false confirmation)", async () => {
  const sf = await storefront()
  readyCart(sf)
  slowComplete(sf, { status: 503 }, { status: 503 })
  const r = await sf.post("/checkout/complete", { provider: "sandbox:success" }, { cookie: "fos_cart=cart_1" })
  assert.equal(r.location, "/checkout?edit=3&error=unavailable")
})

test("completion: when Core cannot say whether the order exists, the shopper is told it may be placed, not that payment failed", async () => {
  const sf = await storefront()
  readyCart(sf)
  sf.backend.fail["/store/carts/cart_1/complete"] = { status: 503 }
  // Core goes down once the payment step starts writing: every later cart call, including the re-read after the
  // failure, gets a 503.
  Object.defineProperty(sf.backend.fail, "/store/carts/cart_1", { enumerable: true, configurable: true, get: () => (sf.backend.calls.some((c) => c.method === "POST") ? { status: 503 } : undefined) })
  const r = await sf.post("/checkout/complete", { provider: "sandbox:success" }, { cookie: "fos_cart=cart_1" })
  assert.equal(r.location, "/checkout?edit=3&error=pending")
  const page = await (async () => { delete sf.backend.fail["/store/carts/cart_1"]; return sf.get("/checkout?edit=3&error=pending", { cookie: "fos_cart=cart_1" }) })()
  assert.ok(page.text.includes("Your order may already be placed"))
  assert.doesNotMatch(page.text, /payment (failed|was declined)/i)
})

test("a declined payment (4xx) still reopens the payment step with the payment message", async () => {
  const sf = await storefront()
  readyCart(sf)
  sf.backend.fail["/store/carts/cart_1/complete"] = { status: 400, body: { message: "Payment declined" } }
  const r = await sf.post("/checkout/complete", { provider: "sandbox:decline" }, { cookie: "fos_cart=cart_1" })
  assert.equal(r.location, "/checkout?edit=3&error=payment")
})

test("gateway return: a timeout on complete for a cart Core completed shows the confirmation", async () => {
  const sf = await storefront()
  readyCart(sf)
  sf.backend.carts.cart_1.completed_at = "2026-12-01T10:00:00Z"
  slowComplete(sf, "network", { status: 200, body: { type: "order", order: { id: "order_7" } } })
  const r = await sf.get("/checkout/return", { cookie: "fos_cart=cart_1" })
  assert.equal(r.location, "/order/order_7")
})

test("CSP form-action lists no unconfirmed Tap host; unknown error codes (even inherited names) show the generic text", async () => {
  const sf = await storefront()
  const r = await sf.get("/cart")
  assert.doesNotMatch(r.headers.get("content-security-policy") ?? "", /tap\.company/)
  sf.backend.carts.cart_1 = cartFixture()
  for (const code of ["toString", "constructor", "__proto__"]) {
    const p = await sf.get(`/cart?error=${code}`, { cookie: "fos_cart=cart_1" })
    assert.equal(p.status, 200, code)
    assert.ok(p.text.includes("Something went wrong"), code)
  }
})
