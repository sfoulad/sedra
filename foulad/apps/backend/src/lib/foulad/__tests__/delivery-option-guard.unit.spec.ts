const stockLocationIds = jest.fn()
jest.mock("../scope", () => ({ TenantScope: { stockLocationIds: (...a: any[]) => stockLocationIds(...a) } }))
const tenantsOfCart = jest.fn()
jest.mock("../onboarding/commercial-gate", () => ({ tenantsOfCart: (...a: any[]) => tenantsOfCart(...a) }))

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { assertDeliveryOptionsUsable, deliveryOptionRefusalBody, judgeDeliveryOption, type OptionFacts } from "../delivery-option-guard"
import { FouladError } from "../errors"

/**
 * Core enforces that a cart's delivery option may still be used (independent review: only the storefront Worker
 * checked, so a disabled option could be added through the Store API directly).
 */
const OK: OptionFacts = { id: "so_1", exists: true, enabled: true, is_return: false, kind: "delivery", owned: true, device_only: false, device_channel: false, countries: ["bh"] }
const NO_CART = { mode: null, country_code: null }

describe("judgeDeliveryOption", () => {
  it("an enabled option of the cart's business is usable", () => {
    expect(judgeDeliveryOption(OK, NO_CART)).toBeNull()
    expect(judgeDeliveryOption(OK, { mode: "delivery", country_code: "bh" })).toBeNull()
  })
  it("refuses a deleted, disabled or return option", () => {
    expect(judgeDeliveryOption({ ...OK, exists: false }, NO_CART)).toBe("not_found")
    expect(judgeDeliveryOption({ ...OK, enabled: false }, NO_CART)).toBe("disabled")
    expect(judgeDeliveryOption({ ...OK, is_return: true }, NO_CART)).toBe("return_option")
  })
  it("another business's option answers exactly like a missing one (no probing of ids, return or enabled state)", () => {
    expect(judgeDeliveryOption({ ...OK, owned: false }, NO_CART)).toBe("not_found")
    expect(judgeDeliveryOption({ ...OK, owned: false, is_return: true }, NO_CART)).toBe("not_found")
    expect(judgeDeliveryOption({ ...OK, owned: false, enabled: false }, NO_CART)).toBe("not_found")
  })
  it("a vending machine's option is only for that machine's own channel", () => {
    expect(judgeDeliveryOption({ ...OK, kind: "pickup", device_only: true, device_channel: false }, NO_CART)).toBe("device_only")
    expect(judgeDeliveryOption({ ...OK, kind: "pickup", device_only: true, device_channel: true }, NO_CART)).toBeNull()
  })
  it("pickup vs delivery follows the shopper's chosen mode when there is one", () => {
    expect(judgeDeliveryOption({ ...OK, kind: "pickup" }, { mode: "delivery", country_code: null })).toBe("kind_mismatch")
    expect(judgeDeliveryOption(OK, { mode: "pickup", country_code: null })).toBe("kind_mismatch")
    expect(judgeDeliveryOption({ ...OK, kind: "pickup" }, { mode: "pickup", country_code: null })).toBeNull()
  })
  it("a delivery option must cover the address country; pickup does not depend on the address", () => {
    expect(judgeDeliveryOption(OK, { mode: null, country_code: "sa" })).toBe("address_mismatch")
    expect(judgeDeliveryOption({ ...OK, kind: "pickup" }, { mode: null, country_code: "sa" })).toBeNull()
    expect(judgeDeliveryOption({ ...OK, countries: null }, { mode: null, country_code: "sa" })).toBeNull()
  })
})

function container(db: { cart: any; options: any[]; locations: any[]; order?: string }) {
  const graph = jest.fn(async (q: any) => {
    if (q.entity === "cart") return { data: db.cart ? [db.cart] : [] }
    if (q.entity === "order_cart") return { data: db.order ? [{ order_id: db.order }] : [] }
    if (q.entity === "stock_location") return { data: db.locations.filter((l) => q.filters.id.includes(l.id)) }
    if (q.entity === "shipping_option") return { data: db.options.filter((o) => q.filters.id.includes(o.id)) }
    throw new Error(`unexpected ${q.entity}`)
  })
  return { graph, c: { resolve: (k: string) => (k === ContainerRegistrationKeys.QUERY ? { graph } : {}) } }
}
const option = (id: string, enabled: boolean, extra: any = {}) => ({
  id, data: {}, type: { code: `shop-${id}` },
  rules: [{ attribute: "enabled_in_store", value: String(enabled) }, { attribute: "is_return", value: "false" }],
  service_zone: { geo_zones: [{ type: "country", country_code: "bh" }] }, ...extra,
})
const loc = (id: string, optionIds: string[], extra: any = {}) => ({ id, metadata: { kind: "warehouse" }, sales_channels: [{ id: "sc_shop" }], fulfillment_sets: [{ service_zones: [{ shipping_options: optionIds.map((o) => ({ id: o })) }] }], ...extra })
const cart = (methods: string[] = [], extra: any = {}) => ({ id: "cart_1", sales_channel_id: "sc_shop", metadata: {}, shipping_address: { country_code: "bh" }, shipping_methods: methods.map((m, i) => ({ id: `sm_${i}`, shipping_option_id: m })), ...extra })
const DB = () => ({
  locations: [loc("sloc_shop", ["so_on", "so_off"]), loc("sloc_other", ["so_other"]), loc("sloc_vend", ["so_vend"], { metadata: { kind: "vending_machine" }, sales_channels: [{ id: "sc_device" }] })],
  options: [option("so_on", true), option("so_off", false), option("so_other", true), option("so_vend", true)],
})

beforeEach(() => {
  tenantsOfCart.mockReset().mockResolvedValue(["shop"])
  stockLocationIds.mockReset().mockImplementation(async (_c: any, t: string) => (t === "shop" ? ["sloc_shop", "sloc_vend"] : t === "vendor" ? ["sloc_other"] : []))
})

const reason = (cause: string, option_id: string | null) => ({ code: "conflict", status: 409, details: { reason: "delivery_option_unavailable", cause, option_id } })

describe("assertDeliveryOptionsUsable", () => {
  it("adding an enabled option of the business passes", async () => {
    const { c } = container({ ...DB(), cart: cart() })
    await expect(assertDeliveryOptionsUsable(c, "cart_1", ["so_on"])).resolves.toBeUndefined()
  })
  it("adding a disabled option is refused (409 delivery_option_unavailable)", async () => {
    const { c } = container({ ...DB(), cart: cart() })
    await expect(assertDeliveryOptionsUsable(c, "cart_1", ["so_off"])).rejects.toMatchObject(reason("disabled", "so_off"))
  })
  it("adding an unknown or another business's option is refused", async () => {
    const { c } = container({ ...DB(), cart: cart() })
    await expect(assertDeliveryOptionsUsable(c, "cart_1", ["so_missing"])).rejects.toMatchObject(reason("not_found", "so_missing"))
    await expect(assertDeliveryOptionsUsable(c, "cart_1", ["so_other"])).rejects.toMatchObject(reason("not_found", "so_other"))
  })
  it("a marketplace vendor's option is the cart's business too", async () => {
    tenantsOfCart.mockResolvedValue(["shop", "vendor"])
    const { c } = container({ ...DB(), cart: cart() })
    await expect(assertDeliveryOptionsUsable(c, "cart_1", ["so_other"])).resolves.toBeUndefined()
  })
  it("a web cart cannot use the vending machine's option; the machine's own cart can", async () => {
    const { c } = container({ ...DB(), cart: cart() })
    await expect(assertDeliveryOptionsUsable(c, "cart_1", ["so_vend"])).rejects.toMatchObject(reason("device_only", "so_vend"))
    const d = container({ ...DB(), cart: cart([], { sales_channel_id: "sc_device" }) })
    await expect(assertDeliveryOptionsUsable(d.c, "cart_1", ["so_vend"])).resolves.toBeUndefined()
  })
  it("completion: a cart whose option was disabled after it was chosen is refused", async () => {
    const { c } = container({ ...DB(), cart: cart(["so_off"]) })
    await expect(assertDeliveryOptionsUsable(c, "cart_1")).rejects.toMatchObject(reason("disabled", "so_off"))
  })
  it("completion: a deleted option (its id stays on the method) is refused", async () => {
    const { c } = container({ ...DB(), cart: cart(["so_deleted"]) })
    await expect(assertDeliveryOptionsUsable(c, "cart_1")).rejects.toMatchObject(reason("not_found", "so_deleted"))
  })
  it("completion: a method without an option id (custom or manual method) is skipped and left to upstream", async () => {
    await expect(assertDeliveryOptionsUsable(container({ ...DB(), cart: cart([null as any]) }).c, "cart_1")).resolves.toBeUndefined()
    await expect(assertDeliveryOptionsUsable(container({ ...DB(), cart: cart([null as any, "so_off"]) }).c, "cart_1")).rejects.toMatchObject(reason("disabled", "so_off"))
  })
  it("a refusal carries the cart and businesses for the audit trail, never in the client details", async () => {
    const { c } = container({ ...DB(), cart: cart(["so_off"]) })
    const e: any = await assertDeliveryOptionsUsable(c, "cart_1").catch((x) => x)
    expect(e.audit).toEqual({ cart_id: "cart_1", tenant_ids: ["shop"], cause: "disabled", option_id: "so_off" })
    expect(JSON.stringify(e.toJSON())).not.toContain("tenant_ids")
  })
  it("completion: enabled option passes; no shipping method is left to the other checks", async () => {
    await expect(assertDeliveryOptionsUsable(container({ ...DB(), cart: cart(["so_on"]) }).c, "cart_1")).resolves.toBeUndefined()
    await expect(assertDeliveryOptionsUsable(container({ ...DB(), cart: cart() }).c, "cart_1")).resolves.toBeUndefined()
  })
  it("completion retry for a cart that already has its order is not re-checked", async () => {
    const { c, graph } = container({ ...DB(), cart: cart(["so_off"]), order: "order_1" })
    await expect(assertDeliveryOptionsUsable(c, "cart_1")).resolves.toBeUndefined()
    expect(graph.mock.calls.map((x) => x[0].entity)).not.toContain("shipping_option")
  })
  it("pickup vs delivery: the storefront's chosen mode must match the option", async () => {
    const db = DB()
    db.options.push(option("so_pick", true, { data: { pickup: { name: "Shop", address: "Road 1" } } }))
    db.locations[0].fulfillment_sets[0].service_zones[0].shipping_options.push({ id: "so_pick" })
    const { c } = container({ ...db, cart: cart(["so_pick"], { metadata: { sedra_checkout: { mode: "delivery" } } }) })
    await expect(assertDeliveryOptionsUsable(c, "cart_1")).rejects.toMatchObject(reason("kind_mismatch", "so_pick"))
  })
  it("refusal body carries the stable code and the en/ar message", () => {
    const body = deliveryOptionRefusalBody(new FouladError("conflict", "x", { reason: "delivery_option_unavailable", cause: "disabled" }))
    expect(body).toMatchObject({ code: "delivery_option_unavailable", message: "This delivery option is no longer available. Please choose another.", error: { code: "conflict", details: { reason: "delivery_option_unavailable" }, user_message: { en: "This delivery option is no longer available. Please choose another.", ar: expect.stringContaining("خيار التوصيل") } } })
  })
})
