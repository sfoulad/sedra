/** SFX-08 (storefront part): a confirmation with next steps, payment state, delivery details, contact and "save to account". */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, cartFixture, tags } from "../helpers/harness.mjs"

const withOrder = async ({ payment_status = "authorized", option = "so_standard", contact = { whatsapp: "+973 3300 0000", phone: "+973 1700 0000" } } = {}) => {
  const sf = await storefront()
  const o = { ...cartFixture({ withShipping: true, shipping: 1 }), id: "order_1", display_id: 42, payment_status }
  o.shipping_methods[0].shipping_option_id = option
  o.items[0].product_id = "prod_in-stock-a"
  o.shipping_address = { address_1: "Building 12, Road 3803, Block 338", city: "Manama" }
  sf.backend.orders.order_1 = o
  sf.backend.products[0].metadata = { title_ar: "منتج أ" }
  sf.backend.site = { mode: "published", config: { contact } }
  return sf
}

test("guest confirmation: timeline, payment state, delivery details, contact and a sign-in to save the order", async () => {
  const sf = await withOrder()
  const r = await sf.get("/order/order_1", { cookie: "fos_last_order=order_1" })
  assert.equal(r.status, 200)
  for (const s of ["Order received", "Order #42", "Received", "Being prepared", "On the way", "Delivered", "Payment approved", "Standard", "Building 12, Road 3803, Block 338, Manama", "Questions about your order?", "Message on WhatsApp", "Print or save this page as your receipt.", "Save this order to your account"]) {
    assert.ok(r.text.includes(s), s)
  }
  assert.match(r.html, /href="\/account\/login\?next=%2Faccount%2Forders%3Fclaim%3D1"/)
  assert.match(r.html, /<meta name="robots" content="noindex"\/>/)
  assert.match(r.html, /@media print\{/)
})

test("Arabic confirmation: Arabic steps, Arabic delivery name and Arabic product title", async () => {
  const sf = await withOrder({ option: "so_pickup" })
  const r = await sf.get("/order/order_1", { cookie: "fos_last_order=order_1", lang: "ar" })
  for (const s of ["تم استلام طلبك", "جاهز للاستلام", "استلام", "منتج أ", "تمت الموافقة على الدفع", "راسلنا على واتساب"]) assert.ok(r.text.includes(s), s)
})

test("offline payment: pending, with the method's instructions", async () => {
  const sf = await withOrder({ payment_status: "not_paid" })
  sf.backend.payment.offline_methods = [{ method: "bank_transfer", applies_to: "any", name_en: "Bank transfer", name_ar: "تحويل بنكي", instructions_en: "Transfer within 2 days", instructions_ar: null, bank: { bank_name: "NBB", account_name: "QA", iban: "BH00" } }]
  const r = await sf.get("/order/order_1", { cookie: "fos_last_order=order_1; fos_last_method=bank_transfer" })
  for (const s of ["Payment pending", "How to pay: Bank transfer", "Transfer within 2 days", "BH00"]) assert.ok(r.text.includes(s), s)
})

test("signed-in shopper: 'Save to my account' posts to the claim route, which calls the existing claim endpoint", async () => {
  const sf = await withOrder()
  const r = await sf.get("/order/order_1", { cookie: "fos_ct=tok_test; fos_last_order=order_1" })
  assert.equal(tags(r.html, /<form method="post" action="\/account\/claim"/).length, 1)
  const post = await sf.post("/account/claim", {}, { cookie: "fos_ct=tok_test" })
  assert.equal(post.location, "/account/orders?claimed=2")
  assert.ok(sf.backend.calls.some((c) => c.method === "POST" && c.path === "/sedra/customer/account/claim-orders"))
  const orders = await sf.get("/account/orders?claimed=2", { cookie: "fos_ct=tok_test" })
  assert.ok(orders.text.includes("2 orders added"))
  const none = await sf.get("/account/orders?claimed=0", { cookie: "fos_ct=tok_test" })
  assert.ok(none.text.includes("Sign in with an email code"))
})

test("claim without a session goes to sign-in and comes back to the claim", async () => {
  const sf = await withOrder()
  const post = await sf.post("/account/claim", {})
  assert.equal(post.location, "/account/login?next=%2Faccount%2Forders%3Fclaim%3D1")
})

test("without contact details the page says to keep the order number", async () => {
  const sf = await withOrder({ contact: {} })
  const r = await sf.get("/order/order_1", { cookie: "fos_last_order=order_1" })
  assert.ok(r.text.includes("Keep your order number"))
  assert.doesNotMatch(r.html, /wa\.me/)
})
