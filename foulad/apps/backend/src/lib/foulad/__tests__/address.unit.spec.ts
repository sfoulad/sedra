jest.mock("../scope", () => ({ TenantScope: {}, assertScopedOrder: jest.fn() }))
const policy = { delivery_address_enforcement: "enforce" as string }
jest.mock("../onboarding/policy", () => ({ getPolicy: jest.fn(async () => policy) }))
jest.mock("../onboarding/commercial-gate", () => ({ assertCartCommercial: jest.fn(), assertCartSandboxAllowed: jest.fn(async () => undefined), isSandboxTestCart: jest.fn(), cartPaidBeforeLock: jest.fn(async () => false), completedCartHasOrder: jest.fn(async () => false), tenantsOfCart: jest.fn(async () => []) }))
const hookHandlers: any[] = []
jest.mock("@medusajs/medusa/core-flows", () => ({ updateCartWorkflow: jest.fn(), completeCartWorkflow: { hooks: { validate: (fn: any) => hookHandlers.push(fn) } } }))
jest.mock("../pipeline", () => ({ resolveTenant: jest.fn(async () => ({ id: "ten_1" })) }))
import { ContainerRegistrationKeys, MedusaError, Modules } from "@medusajs/framework/utils"
import { assertScopedOrder } from "../scope"
import { assertCartCommercial, cartPaidBeforeLock, isSandboxTestCart } from "../onboarding/commercial-gate"
import { DEFAULT_SCHEMAS } from "../address/schema"
import { COMMUNITY_ATTRIBUTION, addressSignature, contributeBuildingFromOrder, resolveAddress, storedDeliveryStatus, toMedusaAddress, type SedraAddress } from "../address/core"
import {
  contributeFromFulfilledOrder, createLocationShare, deliveryAddressCheck, deliveryView, listLocationShares, orderDeliveryLocation, revokeLocationShare, revokeOrderShares, sharedLocation,
} from "../address/delivery"
import { assertCartMayComplete } from "../address/checkout-guard"
import { FouladError } from "../errors"
import { tenantFor } from "../tenant-access"
import { ADDRESS_MODULE } from "../../../modules/address"
import { TENANT_MODULE } from "../../../modules/tenant"

const BH = DEFAULT_SCHEMAS.bh
const complete: SedraAddress = {
  v: 1, country_code: "bh", recipient_name: "Layla QA", phone: "+97336000002", area: "Adliya", region: "CAPITAL", region_ar: null, block: "322", road: "2832", building: "9",
  flat: "3", floor: null, instructions: "Ring twice", address_1: null, address_2: null, city: null, province: null, postal_code: null, address_text: "Building 9, Road 2832, Block 322",
  location: { lat: 26.21234, lng: 50.60567, source: "pin", accuracy_m: 20, confirmed: true, confirmed_at: "2026-11-29T00:00:00Z" },
  verification: "pin_confirmed", lookup: { source: null, attribution: null, checked_at: null },
}
const rowOf = (a: SedraAddress, extra: Record<string, any> = {}) => ({ ...toMedusaAddress(a, extra) })
const BLOCK_322 = { code: "322", lat: 26.21, lng: 50.6, radius_m: 600, region: "CAPITAL", region_ar: null }
const deliveryMethods = [{ shipping_option: { data: {}, type: { code: "delivery" } } }]

function container(opts: { cart?: any; orders?: any[]; options?: any[]; shares?: any[]; buildings?: any[]; members?: any[]; admins?: any[]; viewRows?: any[]; links?: any[] } = {}) {
  const address = {
    listLocationShares: jest.fn(async () => opts.shares ?? []),
    updateLocationShares: jest.fn(async (x: any) => x),
    createLocationShares: jest.fn(async (x: any) => ({ id: "lshr_1", ...x })),
    listGeoAreas: jest.fn(async (f: any) => (typeof f.code === "string" && f.code === "322" ? [BLOCK_322] : [])),
    listGeoBuildings: jest.fn(async () => opts.buildings ?? []),
    createGeoBuildings: jest.fn(async (x: any) => x),
    updateGeoBuildings: jest.fn(async (x: any) => x),
    listAddressSchemaConfigs: jest.fn(async () => []),
  }
  const graph = jest.fn(async (q: any) => {
    if (q.entity === "cart") return { data: opts.cart ? [opts.cart] : [] }
    if (q.entity === "shipping_option") return { data: opts.options ?? [] }
    if (q.entity === "order_fulfillment") return { data: opts.links ?? [] }
    if (q.entity === "order") {
      const all = opts.orders ?? []
      if (q.filters.id) return { data: all.filter((o) => o.id === q.filters.id) }
      if (q.filters.customer_id) return { data: all.filter((o) => o.customer_id === q.filters.customer_id) }
    }
    return { data: [] }
  })
  const order = { updateOrders: jest.fn(async (_id: string, x: any) => x) }
  const tenant = {
    listTenantMembers: jest.fn(async () => opts.members ?? []),
    listPlatformAdmins: jest.fn(async () => opts.admins ?? []),
    retrieveTenant: jest.fn(async () => ({ id: "ten_1", name: "QA Shop" })),
  }
  const pg = { raw: jest.fn(async () => ({ rows: opts.viewRows ?? [{ views: 1 }] })) }
  const map: Record<string, any> = { [ADDRESS_MODULE]: address, [ContainerRegistrationKeys.QUERY]: { graph }, [Modules.ORDER]: order, [TENANT_MODULE]: tenant, [ContainerRegistrationKeys.PG_CONNECTION]: pg }
  const c = { resolve: (k: string) => map[k] ?? {} }
  return { c, address, graph, order, tenant, pg }
}

beforeEach(() => {
  policy.delivery_address_enforcement = "enforce"
  delete process.env.SEDRA_BH_LOCATOR
  delete process.env.BH_LOCATOR_TOKEN
  ;(assertScopedOrder as jest.Mock).mockReset()
  ;(assertCartCommercial as jest.Mock).mockReset()
  ;(isSandboxTestCart as jest.Mock).mockReset()
})

describe("stored delivery address (A2)", () => {
  it("accepts a complete, server-signed Bahrain address with a confirmed pin", () => {
    expect(storedDeliveryStatus(BH, rowOf(complete))).toMatchObject({ complete: true, reason: null })
  })

  it("refuses unsigned or edited structured metadata and forged flags", () => {
    const forged = { country_code: "bh", address_1: "somewhere", metadata: { sedra_address_complete: true } }
    expect(storedDeliveryStatus(BH, forged)).toMatchObject({ complete: false, reason: "delivery_address_incomplete" })
    const unsigned = rowOf(complete)
    delete (unsigned.metadata as any).sedra_address_sig
    expect(storedDeliveryStatus(BH, unsigned).reason).toBe("delivery_address_unsigned")
    const edited = rowOf(complete)
    edited.metadata.sedra_address = { ...complete, location: { ...complete.location!, lat: 26.3 } }
    expect(storedDeliveryStatus(BH, edited).reason).toBe("delivery_address_unsigned")
  })

  it("the signature survives key reordering (Postgres jsonb)", () => {
    const row = rowOf(complete)
    const reordered = Object.fromEntries(Object.entries(complete).reverse())
    expect(storedDeliveryStatus(BH, { ...row, metadata: { ...row.metadata, sedra_address: reordered } }).complete).toBe(true)
  })

  it("requires a confirmed point from a source the server can issue, inside the country", () => {
    for (const location of [null, { ...complete.location!, confirmed: false }, { ...complete.location!, source: "block_centre" }, { ...complete.location!, source: "legacy" }, { ...complete.location!, lat: 10 }, { ...complete.location!, source: "official_locator" }]) {
      expect(storedDeliveryStatus(BH, rowOf({ ...complete, location } as any)).complete).toBe(false)
    }
  })

  it("accepts official points only while the official locator is authorized", () => {
    const official = { ...complete, verification: "verified_official", location: { ...complete.location!, source: "official_locator" } } as SedraAddress
    expect(storedDeliveryStatus(BH, rowOf(official)).complete).toBe(false)
    process.env.SEDRA_BH_LOCATOR = "authorized"
    process.env.BH_LOCATOR_TOKEN = "t"
    expect(storedDeliveryStatus(BH, rowOf(official)).complete).toBe(true)
  })

  it("re-validates fields and the contact number", () => {
    expect(storedDeliveryStatus(BH, rowOf({ ...complete, block: "32x" })).complete).toBe(false)
    expect(storedDeliveryStatus(BH, rowOf({ ...complete, phone: "12" })).complete).toBe(false)
    expect(storedDeliveryStatus(BH, rowOf({ ...complete, recipient_name: null })).complete).toBe(false)
  })

  it("reports a change to any column toMedusaAddress writes as stale", () => {
    const row = rowOf(complete)
    for (const patch of [{ address_1: "x" }, { address_2: "Flat 4" }, { city: "Riffa" }, { province: "SOUTHERN" }, { postal_code: "1" }, { phone: "+97339999999" }, { first_name: "Someone" }, { last_name: "Else" }, { country_code: "sa" }]) {
      expect(storedDeliveryStatus(BH, { ...row, ...patch }).reason).toBe("delivery_address_stale")
    }
  })

  it("keeps unstructured international addresses valid; missing addresses fail", () => {
    const intl = { ...DEFAULT_SCHEMAS.default, country_code: "gb" }
    expect(storedDeliveryStatus(intl, { country_code: "gb", address_1: "1 High St", city: "London", metadata: {} }).complete).toBe(true)
    expect(storedDeliveryStatus(BH, { country_code: "bh", address_1: "Somewhere in Manama", city: "Manama", metadata: {} }).complete).toBe(false)
    expect(storedDeliveryStatus(BH, null)).toMatchObject({ complete: false, reason: "delivery_address_missing" })
  })
})

describe("checkout guard (A1, A2)", () => {
  it("deliveryAddressCheck refuses a forged completeness flag and accepts a signed complete address after server re-validation", async () => {
    let { c } = container({ cart: { id: "cart_1", shipping_address: { country_code: "bh", address_1: "x", metadata: { sedra_address_complete: true } }, shipping_methods: deliveryMethods } })
    await expect(deliveryAddressCheck(c, "cart_1")).resolves.toMatchObject({ ok: false, reason: "delivery_address_incomplete" })
    ;({ c } = container({ cart: { id: "cart_1", shipping_address: rowOf(complete), shipping_methods: deliveryMethods } }))
    await expect(deliveryAddressCheck(c, "cart_1")).resolves.toMatchObject({ ok: true })
  })

  it("pickup carts are exempt", async () => {
    const { c } = container({ cart: { id: "cart_1", shipping_address: { country_code: "bh", address_1: "Branch" }, shipping_methods: [{ shipping_option: { data: { pickup: true } } }] } })
    await expect(deliveryAddressCheck(c, "cart_1")).resolves.toMatchObject({ ok: true, pickup: true })
  })

  it("is registered on completeCartWorkflow.hooks.validate, so webhook completions are checked too", async () => {
    require("../../../workflows/hooks/complete-cart-guards")
    expect(hookHandlers).toHaveLength(1)
    const { c } = container({ cart: { id: "cart_1", shipping_address: { country_code: "bh", address_1: "x", metadata: {} }, shipping_methods: deliveryMethods } })
    ;(isSandboxTestCart as jest.Mock).mockResolvedValue(false)
    await expect(hookHandlers[0]({ input: { id: "cart_1" }, cart: { id: "cart_1" } }, { container: c })).rejects.toMatchObject({ type: MedusaError.Types.INVALID_DATA })
    expect(assertCartCommercial).toHaveBeenCalledWith(c, "cart_1", "checkout")
  })

  it("commercial lock: enforced unless the sandbox test-checkout exception applies (same helpers as the middleware)", async () => {
    const { c } = container({ cart: { id: "cart_1", shipping_address: rowOf(complete), shipping_methods: deliveryMethods } })
    ;(isSandboxTestCart as jest.Mock).mockResolvedValue(false)
    ;(assertCartCommercial as jest.Mock).mockRejectedValue(new FouladError("forbidden", "This business cannot take orders yet"))
    await expect(assertCartMayComplete(c, "cart_1")).rejects.toMatchObject({ type: MedusaError.Types.NOT_ALLOWED })
    // Already paid (authorized or captured): the lock is not applied at completion (owner decision, PR 365).
    ;(cartPaidBeforeLock as jest.Mock).mockResolvedValueOnce(true)
    ;(assertCartCommercial as jest.Mock).mockClear()
    await expect(assertCartMayComplete(c, "cart_1")).resolves.toBeUndefined()
    expect(assertCartCommercial).not.toHaveBeenCalled()
    ;(isSandboxTestCart as jest.Mock).mockResolvedValue(true)
    await expect(assertCartMayComplete(c, "cart_1")).resolves.toBeUndefined()
    expect(assertCartCommercial).not.toHaveBeenCalled()
  })

  it("warn mode lets an incomplete address through", async () => {
    policy.delivery_address_enforcement = "warn"
    ;(isSandboxTestCart as jest.Mock).mockResolvedValue(false)
    const { c } = container({ cart: { id: "cart_1", shipping_address: { country_code: "bh", address_1: "x", metadata: {} }, shipping_methods: deliveryMethods } })
    await expect(assertCartMayComplete(c, "cart_1")).resolves.toBeUndefined()
  })
})

describe("AI view of a delivery location (A4)", () => {
  it("assistants get area/block-level data, readiness and has_* only; people get everything, unchanged from v1", async () => {
    const order = { id: "order_1", display_id: 7, status: "pending", metadata: { sedra_delivery: { address: complete, captured_at: "x", hash: "h" } } }
    const { c } = container({ orders: [order] })
    const ai = await orderDeliveryLocation(c, { tenantId: "ten_1", actor: { type: "api_key" } }, "order_1")
    const d: any = ai.delivery_address
    expect(d).toMatchObject({
      redacted: true, recipient_name: null, has_recipient_name: true, phone: null, has_phone: true, road: null, building: null, flat: null, floor: null, instructions: null, has_instructions: true,
      postal_code: null, block: "322", area: "Adliya", location: { lat: 26.21, lng: 50.61, precision: "area", rounded: true }, directions: null, ready_for_delivery: true, missing_for_delivery: [],
    })
    expect(JSON.stringify(d)).not.toMatch(/Layla|Ring twice|26\.212|2832|0002|\*/)
    const incomplete = await orderDeliveryLocation(container({ orders: [{ ...order, metadata: { sedra_delivery: { address: { ...complete, building: null, location: null } } } }] }).c, { tenantId: "ten_1", actor: { type: "api_client" } }, "order_1")
    expect(incomplete.delivery_address).toMatchObject({ ready_for_delivery: false, missing_for_delivery: ["building", "location"] })
    const person: any = (await orderDeliveryLocation(c, { tenantId: "ten_1", actor: { type: "user" } }, "order_1")).delivery_address
    // Byte-identical to the v1 person view: same keys in the same order, full values.
    expect(Object.keys(person)).toEqual(["recipient_name", "phone", "country_code", "area", "region", "block", "road", "building", "flat", "floor", "instructions", "address_1", "address_2", "city", "postal_code", "address_text", "location", "verification", "directions"])
    expect(Object.keys(person.location)).toEqual(["lat", "lng", "accuracy_m", "source", "confirmed"])
    expect(person).toMatchObject({ recipient_name: "Layla QA", phone: "+97336000002", building: "9", location: { lat: 26.21234 } })
    expect(Object.keys(await orderDeliveryLocation(c, { tenantId: "ten_1", actor: { type: "user" } }, "order_1"))).toEqual(["order_id", "display_id", "method", "snapshot", "delivery_address", "delivery"])
  })

  it("courier view keeps the exact point; contact only when chosen", () => {
    expect(deliveryView(complete, "courier", { contact: false })).toMatchObject({ phone: expect.not.stringContaining("36000002"), location: { lat: 26.21234 } })
    expect(deliveryView(complete, "courier", { contact: true })).toMatchObject({ phone: "+97336000002" })
  })
})

describe("location shares (A6 and isolation)", () => {
  it("list and revoke check the order belongs to the business, and revoke is bound to the order", async () => {
    const { c, address } = container({ shares: [{ id: "lshr_1" }] })
    await listLocationShares(c, "ten_1", "order_1")
    expect(assertScopedOrder).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "ten_1", vendorId: null }), "order_1")
    await revokeLocationShare(c, "ten_1", "order_1", "lshr_1")
    expect(address.listLocationShares).toHaveBeenLastCalledWith({ id: "lshr_1", tenant_id: "ten_1", order_id: "order_1" }, { take: 1 })
  })

  it("marketplace vendor seats cannot reach the share routes (tenantFor refuses them above viewer)", async () => {
    const actor: any = { type: "user", id: "user_v", context: "merchant", memberships: { ten_1: "manager" }, vendorScopes: { ten_1: "ven_1" }, scopes: "*" }
    await expect(tenantFor({}, actor, "qa-shop", "manager")).rejects.toThrow(/vendor/i)
  })

  it("AI assistants cannot create links, and canceled orders cannot be shared", async () => {
    const { c } = container({ orders: [{ id: "order_1", status: "canceled", metadata: { sedra_delivery: { address: complete } } }] })
    await expect(createLocationShare(c, { type: "api_key", id: "key_1" }, "ten_1", "order_1", {})).rejects.toThrow(/person/)
    await expect(createLocationShare(c, { type: "user", id: "user_1" }, "ten_1", "order_1", {})).rejects.toThrow(/canceled/)
  })

  it("canceled or delivered orders revoke their links", async () => {
    const { c, address } = container({ shares: [{ id: "lshr_1" }, { id: "lshr_2" }] })
    expect(await revokeOrderShares(c, "order_1")).toBe(2)
    expect(address.updateLocationShares).toHaveBeenCalledWith([expect.objectContaining({ id: "lshr_1", revoked_at: expect.any(Date) }), expect.objectContaining({ id: "lshr_2" })])
  })

  const live = { id: "lshr_1", tenant_id: "ten_1", order_id: "order_1", created_by: "user_1", include_contact: false, views: 0, expires_at: new Date(Date.now() + 3600e3), revoked_at: null }
  const order = { id: "order_1", display_id: 7, status: "pending", metadata: { sedra_delivery: { address: complete } } }

  it("a link stops working when its creator is no longer a manager of the business", async () => {
    const { c, address, pg } = container({ shares: [live], members: [], orders: [order] })
    await expect(sharedLocation(c, "sdr_loc_x")).rejects.toThrow(/expired/)
    expect(address.updateLocationShares).toHaveBeenCalledWith({ id: "lshr_1", revoked_at: expect.any(Date) })
    expect(pg.raw).not.toHaveBeenCalled()
  })

  it("counts views atomically in the statement that also checks revocation and expiry", async () => {
    let { c, pg } = container({ shares: [live], members: [{ role: "manager" }], orders: [order] })
    const v = await sharedLocation(c, "sdr_loc_x")
    expect(v.destination).toMatchObject({ block: "322", phone: null, recipient_name: "Layla", location: { lat: 26.21234 } })
    expect((pg.raw.mock.calls[0] as any[])[0]).toMatch(/"views" = "views" \+ 1[\s\S]*"revoked_at" is null[\s\S]*"expires_at" > now\(\)/)
    ;({ c } = container({ shares: [live], members: [{ role: "owner" }], orders: [order], viewRows: [] }))
    await expect(sharedLocation(c, "sdr_loc_x")).rejects.toThrow(/expired/)
  })
})

describe("building cache (A3, A5, A8)", () => {
  it("resolve never reveals single-report entries; confirmed entries carry the Sedra attribution", async () => {
    let { c } = container({ buildings: [{ lat: 26.2, lng: 50.6, status: "single" }] })
    expect(await resolveAddress(c, { country_code: "bh", block: "322", road: "2832", building: "9" })).toMatchObject({ status: "area_match", source: "block_centre" })
    ;({ c } = container({ buildings: [{ lat: 26.2, lng: 50.6, status: "confirmed" }] }))
    expect(await resolveAddress(c, { country_code: "bh", block: "322", road: "2832", building: "9" })).toMatchObject({ status: "building_match", source: "building_cache", attribution: COMMUNITY_ATTRIBUTION, requires_pin_confirmation: true })
  })

  it("contributions need a confirmed person pin, inside the country, for a known block", async () => {
    const { c, address } = container()
    await contributeBuildingFromOrder(c, { ...complete, location: { ...complete.location!, confirmed: false } })
    await contributeBuildingFromOrder(c, { ...complete, location: { ...complete.location!, source: "legacy" } })
    await contributeBuildingFromOrder(c, { ...complete, block: "9999" })
    await contributeBuildingFromOrder(c, { ...complete, location: { ...complete.location!, lat: 0, lng: 0 } })
    await contributeBuildingFromOrder(c, null)
    expect(address.createGeoBuildings).not.toHaveBeenCalled()
    await contributeBuildingFromOrder(c, complete)
    expect(address.createGeoBuildings).toHaveBeenCalledWith(expect.objectContaining({ country_code: "bh", key: "322|2832|9", status: "single" }))
  })

  const fulfilled = (id: string, extra: any = {}) => ({ id, customer_id: "cus_1", metadata: {}, shipping_address: rowOf(complete), shipping_methods: [{ shipping_option_id: "so_1" }], ...extra })

  it("fulfilled delivery orders contribute once; pickup, unsigned and repeat customers do not", async () => {
    let env = container({ orders: [fulfilled("order_1")], options: [{ id: "so_1", data: { pickup: true }, type: { code: "pickup" } }] })
    expect(await contributeFromFulfilledOrder(env.c, "order_1")).toMatchObject({ contributed: false, reason: "pickup" })

    const unsigned = rowOf(complete)
    delete (unsigned.metadata as any).sedra_address_sig
    env = container({ orders: [fulfilled("order_1", { shipping_address: unsigned })], options: [{ id: "so_1", data: {}, type: { code: "delivery" } }] })
    expect(await contributeFromFulfilledOrder(env.c, "order_1")).toMatchObject({ contributed: false })
    expect(env.address.createGeoBuildings).not.toHaveBeenCalled()

    const before = fulfilled("order_0", { metadata: { sedra_building_contribution: { key: "322|2832|9", applied: true } } })
    env = container({ orders: [fulfilled("order_1"), before], options: [{ id: "so_1", data: {}, type: { code: "delivery" } }] })
    expect(await contributeFromFulfilledOrder(env.c, "order_1")).toMatchObject({ contributed: false, reason: "customer_already_contributed" })
    expect(env.address.createGeoBuildings).not.toHaveBeenCalled()

    env = container({ orders: [fulfilled("order_1")], options: [{ id: "so_1", data: {}, type: { code: "delivery" } }] })
    expect(await contributeFromFulfilledOrder(env.c, "order_1")).toMatchObject({ contributed: true })
    expect(env.address.createGeoBuildings).toHaveBeenCalledTimes(1)
    // Only metadata.sedra_building_contribution is written (one jsonb_set UPDATE), never the whole metadata.
    expect(env.order.updateOrders).not.toHaveBeenCalled()
    const write = env.pg.raw.mock.calls.find((x: any[]) => /update "order" set metadata = jsonb_set/.test(x[0])) as any[]
    expect(write[1][0]).toBe("sedra_building_contribution")
    expect(JSON.parse(write[1][1])).toMatchObject({ key: "322|2832|9", applied: true })
    expect(write[1][2]).toBe("order_1")

    env = container({ orders: [fulfilled("order_1", { metadata: { sedra_building_contribution: { key: "322|2832|9", applied: true } } })] })
    expect(await contributeFromFulfilledOrder(env.c, "order_1")).toMatchObject({ contributed: false, reason: "already_done" })
  })

  it("signatures are deterministic for the same address", () => {
    expect(addressSignature(complete)).toBe(addressSignature({ ...complete }))
  })
})
