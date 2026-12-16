import test from "node:test"
import assert from "node:assert/strict"
import { prepLabel } from "../src/order-prep.ts"

const t = { prep: { accepted: "Accepted by the store", preparing: "The store is preparing your order", ready: "Ready", ready_pickup: "Ready for pickup", ready_dispatch: "Ready, about to be sent out" } }

test("shows the store's preparation step while the order is received", () => {
  assert.equal(prepLabel(t, { delivery_status: "received", preparation_status: "accepted" }), "Accepted by the store")
  assert.equal(prepLabel(t, { delivery_status: "received", preparation_status: "preparing" }), "The store is preparing your order")
  assert.equal(prepLabel(t, { delivery_status: "received", preparation_status: "ready", preparation: { ready_for: "pickup" } }), "Ready for pickup")
  assert.equal(prepLabel(t, { delivery_status: "received", preparation_status: "ready", preparation: { ready_for: "dispatch" } }), "Ready, about to be sent out")
  assert.equal(prepLabel(t, { delivery_status: "received", preparation_status: "ready", preparation: { ready_for: null } }), "Ready")
})

test("nothing extra for placed, canceled, handed-over orders or older responses", () => {
  assert.equal(prepLabel(t, { delivery_status: "received", preparation_status: "placed" }), null)
  assert.equal(prepLabel(t, { delivery_status: "canceled", preparation_status: "canceled" }), null)
  assert.equal(prepLabel(t, { delivery_status: "shipped", preparation_status: "ready" }), null)
  assert.equal(prepLabel(t, { delivery_status: "received" }), null)
})
