/** Release review of the storefront S1 fixes: gateway redirect CSP, default payment method, delivery option source, fail-closed sandbox. */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront, cartFixture, tags } from "../helpers/harness.mjs"

const withState = (cart, state) => Object.assign(cart, { metadata: { sedra_checkout: state } })

test("form-action allows the API host and BENEFIT hosts, so the 303 to a gateway page is not blocked", async () => {
  const sf = await storefront()
  const r = await sf.get("/cart")
  const csp = r.headers.get("content-security-policy") ?? ""
  const fa = /form-action ([^;]*)/.exec(csp)?.[1] ?? ""
  for (const h of ["'self'", "http://backend.test", "https://www.test.benefit-gateway.bh", "https://www.benefit-gateway.bh"]) assert.ok(fa.split(" ").includes(h), `${h} in "${fa}"`)
  assert.doesNotMatch(fa, /(^| )https:( |$)|\*( |$)/, "no blanket https: or *")
  assert.match(csp, /script-src 'none'/)
})

test("payment step: with only gateways, the first is selected by default", async () => {
  const sf = await storefront()
  sf.backend.tenant.demo_data = false
  sf.backend.tenant.is_test_business = false
  sf.backend.payment = { payment_providers: [{ id: "pp_benefit-sandbox_sedra", provider: "benefit", name: "BENEFIT", mode: "live" }], offline_methods: [] }
  sf.backend.carts.cart_1 = withState(cartFixture({ withShipping: true, shipping: 1 }), { mode: "delivery", name: "Sara A", option_id: "so_standard" })
  Object.assign(sf.backend.carts.cart_1, { email: "s@x.test", shipping_address: { address_1: "Road 1" } })
  const r = await sf.get("/checkout?edit=3", { cookie: "fos_cart=cart_1" })
  const radios = tags(r.html, /name="provider"/)
  assert.equal(radios.length, 1)
  assert.match(radios[0], /checked/)
})

test("complete: the delivery option comes from the saved cart state, never from the posted field", async () => {
  const sf = await storefront()
  sf.backend.carts.cart_1 = withState(cartFixture(), { mode: "delivery", name: "Sara A", option_id: "so_standard", provider: "sandbox:success" })
  await sf.post("/checkout/complete", { provider: "sandbox:success", option_id: "so_pickup" }, { cookie: "fos_cart=cart_1" })
  const bodies = JSON.stringify(sf.backend.calls.filter((c) => c.method === "POST").map((c) => c.body))
  assert.doesNotMatch(bodies, /so_pickup/, "the swapped option never reaches the backend")
  assert.match(bodies, /so_standard/, "the validated option is used")
})

test("complete: no saved delivery option sends the shopper back to the delivery step without writes", async () => {
  const sf = await storefront()
  sf.backend.carts.cart_1 = cartFixture()
  const before = sf.backend.calls.length
  const r = await sf.post("/checkout/complete", { provider: "sandbox:success", option_id: "so_standard" }, { cookie: "fos_cart=cart_1" })
  assert.equal(r.location, "/checkout?edit=2&error=generic")
  assert.deepEqual(sf.backend.calls.slice(before).filter((c) => c.method === "POST"), [])
})

test("a tenant response without demo_data does not open sandbox checkout (fail closed)", async () => {
  const sf = await storefront()
  delete sf.backend.tenant.demo_data
  sf.backend.tenant.is_test_business = false
  sf.backend.payment = { payment_providers: [{ id: "pp_sedra_sandbox", provider: "sedra_sandbox", name: "Sandbox", mode: "sandbox" }], offline_methods: [] }
  sf.backend.carts.cart_1 = cartFixture()
  const r = await sf.get("/checkout", { cookie: "fos_cart=cart_1" })
  assert.equal(r.location, "/cart")
})
