/** D1: the shopper follows their cancellation or return request in My Account (EN and AR); never staff data. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "../helpers/harness.mjs"

const order = (requests) => ({
  id: "order_9", display_id: 9, created_at: "2026-11-30T10:00:00.000Z", currency_code: "bhd", status: "pending", merchant: null, items_count: 1, first_item: null,
  total: 5, paid: 0, refunded: 0, outstanding: 5, payment_state: "not_paid", delivery_status: "received", preparation_status: "placed", preparation: { status: "placed" },
  items: [{ id: "li_1", title: "Mug", quantity: 1, unit_price: 5, total: 5 }], totals: { subtotal: 5, shipping: 0, tax: 0, discount: 0, total: 5 },
  shipping_method: null, shipping_address: null, tracking: [], payment_method: null, requests, can_request_cancel: false, can_request_return: false,
})

test("request status is shown in English and Arabic with the last update, plus a short hint while open", async () => {
  const sf = await storefront()
  sf.backend.accountOrders.order_9 = order([{ id: "creq_a1", kind: "cancel", status: "in_review", reason: "Mistake", at: "2026-11-30T10:00:00.000Z", updated_at: "2026-12-01T08:00:00.000Z", open: true }])
  const en = await sf.get("/account/orders/order_9", { cookie: "fos_ct=tok_test" })
  assert.equal(en.status, 200)
  assert.match(en.text, /Request cancellation · In review · Dec 1, 2026/)
  assert.match(en.text, /The store reviews your request/)
  const ar = await sf.get("/account/orders/order_9", { cookie: "fos_ct=tok_test", lang: "ar" })
  assert.match(ar.text, /طلب إلغاء · قيد المراجعة/)
  assert.match(ar.text, /يراجع المتجر طلبك/)
})

test("closed requests show their outcome without the hint; older responses (no updated_at/open) still render", async () => {
  const sf = await storefront()
  sf.backend.accountOrders.order_9 = order([{ id: "creq_a2", kind: "return", status: "resolved", reason: "Size", at: "2026-11-30T10:00:00.000Z", updated_at: "2026-12-01T08:00:00.000Z", open: false }])
  const r = await sf.get("/account/orders/order_9", { cookie: "fos_ct=tok_test" })
  assert.match(r.text, /Request a return · Resolved · Dec 1, 2026/)
  assert.doesNotMatch(r.text, /The store reviews your request/)
  sf.backend.accountOrders.order_9 = order([{ id: "creq_a3", kind: "cancel", status: "requested", reason: "x", at: "2026-11-30T10:00:00.000Z" }])
  const old = await sf.get("/account/orders/order_9", { cookie: "fos_ct=tok_test" })
  assert.match(old.text, /Request cancellation · Received · Nov 30, 2026/)
  assert.match(old.text, /The store reviews your request/)
})
