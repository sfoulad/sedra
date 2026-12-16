jest.mock("../scope", () => ({
  TenantScope: { salesChannelIds: jest.fn(async () => ["sc_1"]), assertOrder: jest.fn(async () => undefined), stockLocationIds: jest.fn(async () => []) },
  tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(async () => ["prod_1"]), assertScopedProduct: jest.fn(async () => undefined), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(async () => null), vendorProductIds: jest.fn(),
}))
const mockOrder = { id: "ord_1", display_id: 7, total: 10, currency_code: "bhd", payment_collections: [] }
jest.mock("@medusajs/medusa/core-flows", () => ({
  ...jest.requireActual("@medusajs/medusa/core-flows"),
  getOrdersListWorkflow: () => ({ run: async () => ({ result: { rows: [mockOrder] } }) }),
}))
import { getCapability } from "../capabilities"
import { assertServiceMoney } from "../capabilities/bookings"
import { CURRENCY_DECIMALS, assertChangedCurrencyPrecision, assertCurrencyPrecision, currencyDecimals } from "../money-precision"

/** Owner rule: every money input respects the currency's ISO 4217 precision; only values being written are checked. */

const ctxFor = (currency: string, variantPrices: any[] = [], storedService: any = null) => ({
  tenantId: "ten_1",
  actor: { type: "user", id: "u1", memberships: { ten_1: "owner" } },
  container: {
    resolve: () => ({
      retrieveTenant: async () => ({ id: "ten_1", handle: "shop", default_currency_code: currency }),
      graph: async () => ({ data: [{ id: "var_1", product_id: "prod_1", title: "Default", manage_inventory: true, prices: variantPrices }] }),
      listBookingServices: async () => (storedService ? [storedService] : []),
    }),
  },
}) as any

const reason = async (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ code: e.code, reason: e.details?.reason }))
const run = (name: string, ctx: any, input: any) => (getCapability(name) as any).preview(ctx, (getCapability(name) as any).input.parse(input))

describe("currency precision table (ISO 4217)", () => {
  it.each([["bhd", 3], ["kwd", 3], ["omr", 3], ["jod", 3], ["tnd", 3], ["lyd", 3], ["iqd", 3], ["sar", 2], ["aed", 2], ["qar", 2], ["usd", 2], ["eur", 2], ["jpy", 0], ["krw", 0], ["clf", 4]])("%s has %d decimals", (c, d) => {
    expect(currencyDecimals(c)).toBe(d)
    expect(currencyDecimals(c.toUpperCase())).toBe(d)
  })
  it("a currency not listed has 2", () => { expect(currencyDecimals("xyz")).toBe(2); expect(CURRENCY_DECIMALS.sar).toBeUndefined() })
})

describe("assertCurrencyPrecision", () => {
  it("accepts valid amounts, zero and undefined", () => {
    for (const [n, c] of [[1.005, "bhd"], [4.03, "bhd"], [0.001, "kwd"], [0, "bhd"], [12.34, "sar"], [500, "jpy"], [undefined, "sar"]] as const) expect(() => assertCurrencyPrecision(n as any, c)).not.toThrow()
  })
  it("rejects extra digits with invalid_input and details.reason too_many_decimals", () => {
    for (const [n, c, d] of [[1.0005, "bhd", 3], [1.005, "sar", 2], [0.001, "usd", 2], [0.5, "jpy", 0]] as const) {
      try { assertCurrencyPrecision(n, c, "price"); throw new Error("not thrown") } catch (e: any) {
        expect(e.code).toBe("invalid_input")
        expect(e.message).toBe(`At most ${d} decimals`)
        expect(e.details).toMatchObject({ reason: "too_many_decimals", decimals: d, currency_code: c, field: "price" })
      }
    }
  })
  it("negative values follow the digit rule (sign is the schema's job)", () => {
    expect(() => assertCurrencyPrecision(-1.005, "bhd")).not.toThrow()
    expect(() => assertCurrencyPrecision(-1.0005, "bhd")).toThrow()
  })
})

describe("catalog prices", () => {
  const product = (price: number) => ({ title: "Tea", variants: [{ title: "Default", price }] })
  it("catalog.products.create checks each variant price against the business currency", async () => {
    expect(await reason(run("catalog.products.create", ctxFor("sar"), product(1.005)))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
    expect(await reason(run("catalog.products.create", ctxFor("bhd"), product(1.0005)))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
    expect(await reason(run("catalog.products.create", ctxFor("bhd"), product(1.005)))).toBeNull()
    expect(await reason(run("catalog.products.create", ctxFor("sar"), product(12.5)))).toBeNull()
    expect(await reason(run("catalog.products.create", ctxFor("jpy"), product(12.5)))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
  })
  it("catalog.variants.create checks the price", async () => {
    expect(await reason(run("catalog.variants.create", ctxFor("sar"), { product_id: "prod_1", title: "L", price: 3.005 }))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
    expect(await reason(run("catalog.variants.create", ctxFor("bhd"), { product_id: "prod_1", title: "L", price: 3.005 }))).toBeNull()
  })
  it("catalog.variants.update: an unchanged legacy price passes, a changed over-precise price fails", async () => {
    const legacy = [{ amount: 1.2345, currency_code: "sar" }]
    expect(await reason(run("catalog.variants.update", ctxFor("sar", legacy), { id: "var_1", title: "New title" }))).toBeNull()
    expect(await reason(run("catalog.variants.update", ctxFor("sar", legacy), { id: "var_1", price: 1.2345 }))).toBeNull() // same as stored
    expect(await reason(run("catalog.variants.update", ctxFor("sar", legacy), { id: "var_1", price: 1.2346 }))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
    expect(await reason(run("catalog.variants.update", ctxFor("sar", legacy), { id: "var_1", price: 1.25 }))).toBeNull()
  })
  it("catalog.prices.bulk_update: unchanged legacy amounts pass, changed over-precise ones fail", async () => {
    const legacy = [{ amount: 2.0045, currency_code: "qar" }]
    const changes = (amount: number) => ({ changes: [{ variant_id: "var_1", amount }] })
    expect(await reason(run("catalog.prices.bulk_update", ctxFor("qar", legacy), changes(2.0045)))).toBeNull()
    expect(await reason(run("catalog.prices.bulk_update", ctxFor("qar", legacy), changes(2.005)))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
    expect(await reason(run("catalog.prices.bulk_update", ctxFor("qar", legacy), changes(2.5)))).toBeNull()
    expect(await reason(run("catalog.prices.bulk_update", ctxFor("bhd", []), changes(2.0005)))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
  })
})

describe("assertChangedCurrencyPrecision (delivery update and every update path)", () => {
  it("an unchanged stored value passes; a changed over-precise value fails; a new value is checked", () => {
    expect(() => assertChangedCurrencyPrecision(1.0045, 1.0045, "sar")).not.toThrow()
    expect(() => assertChangedCurrencyPrecision(1.0045, "1.0045", "sar")).not.toThrow()
    expect(() => assertChangedCurrencyPrecision(1.0046, 1.0045, "sar")).toThrow(/At most 2 decimals/)
    expect(() => assertChangedCurrencyPrecision(1.005, null, "sar")).toThrow(/At most 2 decimals/)
    expect(() => assertChangedCurrencyPrecision(1.005, null, "bhd")).not.toThrow()
    expect(() => assertChangedCurrencyPrecision(undefined, 1.0045, "sar")).not.toThrow()
  })
})

describe("booking service money", () => {
  const base = { price: 10, currency_code: "sar" }
  it("create: price, fixed deposit and fixed cancellation fee follow the service currency; percentages are not money", () => {
    expect(() => assertServiceMoney({ ...base })).not.toThrow()
    expect(() => assertServiceMoney({ ...base, price: "10.005" })).toThrow(/At most 2 decimals/)
    expect(() => assertServiceMoney({ ...base, currency_code: "bhd", price: "10.005" })).not.toThrow()
    expect(() => assertServiceMoney({ ...base, deposit: { type: "fixed", value: 2.505 } })).toThrow(/At most 2/)
    expect(() => assertServiceMoney({ ...base, deposit: { type: "percent", value: 12.345 } })).not.toThrow()
    expect(() => assertServiceMoney({ ...base, cancellation_policy: { fee_type: "fixed", fee_value: 1.005 } })).toThrow(/At most 2/)
    expect(() => assertServiceMoney({ ...base, cancellation_policy: { fee_type: "percent", fee_value: 12.5 } })).not.toThrow()
    expect(() => assertServiceMoney({ ...base, currency_code: "bhd", deposit: { type: "fixed", value: 2.505 }, cancellation_policy: { fee_type: "fixed", fee_value: 1.005 } })).not.toThrow()
  })
  const stored = { id: "bsvc_X", currency_code: "sar", price: "12.505", deposit: { type: "fixed", value: 3.005 }, cancellation_policy: { fee_type: "fixed", fee_value: 1.005 } }
  it("update: values equal to the stored ones pass, changed over-precise values fail", () => {
    expect(() => assertServiceMoney({ price: 12.505, currency_code: "sar", deposit: { type: "fixed", value: 3.005 }, cancellation_policy: { fee_type: "fixed", fee_value: 1.005 } }, stored)).not.toThrow()
    expect(() => assertServiceMoney({ price: 12.505 }, stored)).not.toThrow() // no currency sent: the stored one (SAR) applies
    expect(() => assertServiceMoney({ price: 12.506 }, stored)).toThrow(/At most 2/)
    expect(() => assertServiceMoney({ price: 12.5, deposit: { type: "fixed", value: 3.006 } }, stored)).toThrow(/At most 2/)
    expect(() => assertServiceMoney({ price: 12.5, cancellation_policy: { fee_type: "fixed", fee_value: 1.006 } }, stored)).toThrow(/At most 2/)
  })
  it("update: changing the currency re-validates every amount", () => {
    expect(() => assertServiceMoney({ price: 12.505, currency_code: "usd" }, stored)).toThrow(/At most 2/)
    expect(() => assertServiceMoney({ price: 12.505, currency_code: "bhd" }, { ...stored, currency_code: "bhd" })).not.toThrow()
  })
  const sarInput = { id: "bsvc_" + "0".repeat(26), name: "Cut", duration_min: 30, location_ids: ["bloc_" + "0".repeat(26)] }
  it("bookings.services.upsert on a SAR service without currency_code is validated as SAR and the schema leaves currency unset", async () => {
    const cap = getCapability("bookings.services.upsert") as any
    expect(cap.input.parse({ ...sarInput, price: 10 }).currency_code).toBeUndefined()
    const svc = { id: sarInput.id, currency_code: "sar", price: "12.505", status: "active" }
    expect(await reason(cap.preview(ctxFor("sar", [], svc), cap.input.parse({ ...sarInput, price: 12.505 })))).toBeNull() // unchanged legacy
    expect(await reason(cap.preview(ctxFor("sar", [], svc), cap.input.parse({ ...sarInput, price: 12.506 })))).toEqual({ code: "invalid_input", reason: "too_many_decimals" }) // SAR, not bhd
    expect(await reason(cap.preview(ctxFor("sar", [], svc), cap.input.parse({ ...sarInput, price: 12.5 })))).toBeNull()
  })
})

describe("manual refund and promotions", () => {
  it("orders.refund checks the amount against the order currency", async () => {
    const ctx = ctxFor("bhd")
    mockOrder.currency_code = "sar"
    expect(await reason(run("orders.refund", ctx, { order_id: "ord_1", amount: 1.005 }))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
    expect(await reason(run("orders.refund", ctx, { order_id: "ord_1", amount: 1.5 }))).toBeNull()
    expect(await reason(run("orders.refund", ctx, { order_id: "ord_1" }))).toBeNull()
    mockOrder.currency_code = "bhd"
    expect(await reason(run("orders.refund", ctx, { order_id: "ord_1", amount: 1.005 }))).toBeNull()
    expect(await reason(run("orders.refund", ctx, { order_id: "ord_1", amount: 1.0005 }))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
  })
  it("promotions.create checks a fixed discount, not a percentage", async () => {
    expect(await reason(run("promotions.create", ctxFor("sar"), { code: "SAVE", type: "fixed", value: 1.005 }))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
    expect(await reason(run("promotions.create", ctxFor("bhd"), { code: "SAVE", type: "fixed", value: 1.005 }))).toBeNull()
    expect(await reason(run("promotions.create", ctxFor("sar"), { code: "SAVE", type: "percentage", value: 12.345 }))).toBeNull()
  })
})

describe("decimal strings on refunds, promotions and bulk prices (Apple)", () => {
  it("orders.refund accepts an exact decimal string and refuses extra digits", async () => {
    const ctx = ctxFor("bhd")
    mockOrder.currency_code = "bhd"
    expect(await reason(run("orders.refund", ctx, { order_id: "ord_1", amount: "1.500" }))).toBeNull()
    expect(await reason(run("orders.refund", ctx, { order_id: "ord_1", amount: "1.5" }))).toBeNull()
    expect(await reason(run("orders.refund", ctx, { order_id: "ord_1", amount: "1.0005" }))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
    expect(await reason(run("orders.refund", ctx, { order_id: "ord_1", amount: "1e3" }))).toEqual({ code: "invalid_input", reason: "invalid_amount" })
    expect(await reason(run("orders.refund", ctx, { order_id: "ord_1", amount: "0" }))).toEqual({ code: "invalid_input", reason: "invalid_amount" })
  })
  it("promotions.create accepts a decimal string value", async () => {
    expect(await reason(run("promotions.create", ctxFor("bhd"), { code: "SAVE", type: "fixed", value: "1.250" }))).toBeNull()
    expect(await reason(run("promotions.create", ctxFor("bhd"), { code: "SAVE", type: "fixed", value: "1.2505" }))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
    expect(await reason(run("promotions.create", ctxFor("sar"), { code: "SAVE", type: "fixed", value: "1.005" }))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
    expect(await reason(run("promotions.create", ctxFor("sar"), { code: "SAVE", type: "percentage", value: "12.5" }))).toBeNull()
  })
  it("catalog.prices.bulk_update accepts decimal strings", async () => {
    const legacy = [{ currency_code: "bhd", amount: 2 }]
    const ch = (amount: string) => ({ changes: [{ variant_id: "var_1", amount }] })
    expect(await reason(run("catalog.prices.bulk_update", ctxFor("bhd", legacy), ch("2.125")))).toBeNull()
    expect(await reason(run("catalog.prices.bulk_update", ctxFor("bhd", legacy), ch("0")))).toBeNull()
    expect(await reason(run("catalog.prices.bulk_update", ctxFor("bhd", legacy), ch("2.1255")))).toEqual({ code: "invalid_input", reason: "too_many_decimals" })
  })
})

describe("apple contract: tenant.config.get and tenants.list", () => {
  it("adds currency_decimals (the business currency) and currency_precision (the table) without changing existing fields", async () => {
    const cap = getCapability("tenant.config.get") as any
    const r = await cap.handler(ctxFor("bhd"), {})
    expect(r.default_currency_code).toBe("bhd")
    expect(r.currency_decimals).toBe(3)
    expect(r.currency_precision.default_decimals).toBe(2)
    expect(r.currency_precision.decimals).toMatchObject({ bhd: 3, kwd: 3, omr: 3, jpy: 0, krw: 0 })
    expect((await cap.handler(ctxFor("sar"), {})).currency_decimals).toBe(2)
  })
})
