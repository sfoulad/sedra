const stockLocationIds = jest.fn()
jest.mock("../scope", () => ({ TenantScope: { stockLocationIds: (...a: any[]) => stockLocationIds(...a) } }))

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { listOptions } from "../capabilities/delivery"
import { getCapability } from "../registry"
import { deliveryFeature } from "../website-claims"
import { TENANT_MODULE } from "../../../modules/tenant"

/**
 * A delivery option reports the currency of the amount it returns: the business currency when the option has a
 * price in it, otherwise the currency of the price actually used.
 */
const rules = [{ attribute: "enabled_in_store", value: "true" }, { attribute: "is_return", value: "false" }]
const price = (amount: number, currency_code: string, price_rules: any[] = []) => ({ amount, currency_code, price_rules })

function ctxWith(options: { id: string; prices: any[] }[], tenantCurrency = "bhd") {
  const graph = jest.fn(async ({ entity }: any) => {
    if (entity === "stock_location") return { data: [{ id: "sloc_1", metadata: {}, fulfillment_sets: [{ id: "fs_1", service_zones: [{ id: "sz_1", shipping_options: options.map((o) => ({ id: o.id })) }] }] }] }
    return { data: options.map((o) => ({ id: o.id, name: o.id, data: null, type: { code: "courier", description: null }, rules, prices: o.prices })) }
  })
  const container = {
    resolve: (k: string) => {
      if (k === ContainerRegistrationKeys.QUERY) return { graph }
      if (k === TENANT_MODULE) return { retrieveTenant: async () => ({ id: "ten_1", default_currency_code: tenantCurrency }) }
      throw new Error(`unexpected ${k}`)
    },
  }
  return { container, tenantId: "ten_1" }
}
const listWith = (prices: any[]) => listOptions(ctxWith([{ id: "so_1", prices }]))

describe("delivery option currency", () => {
  beforeEach(() => stockLocationIds.mockResolvedValue(["sloc_1"]))

  it("a price in the business currency is returned with the business currency", async () => {
    const [o] = await listWith([price(5, "usd"), price(2, "bhd")])
    expect([o.amount, o.currency_code]).toEqual([2, "bhd"])
  })

  it("only another currency present: the amount is returned with that price's own currency", async () => {
    const [o] = await listWith([price(5, "usd")])
    expect([o.amount, o.currency_code]).toEqual([5, "usd"])
  })

  it("no price at all: no amount, and the business currency", async () => {
    const [o] = await listWith([])
    expect([o.amount, o.currency_code]).toEqual([null, "bhd"])
  })

  it("website delivery text never takes a minimum across currencies", () => {
    const f = deliveryFeature([{ amount: 0.5, currency_code: "usd" }, { amount: 2, currency_code: "bhd" }], "bhd")
    expect(f.text.en).toBe("Delivery from 2.000 BHD")
    expect(deliveryFeature([{ amount: 0.5, currency_code: "usd" }], "bhd").text.en).toBe("Delivery to your address")
  })

  it("hiding a paid option is not blocked by a cheaper option priced in another currency, but is by one in the same currency", async () => {
    const needsApproval = (cheaper: any[]) => (getCapability("delivery.options.delete") as any).apiClientApproval.when(
      ctxWith([{ id: "so_paid", prices: [price(3, "bhd")] }, { id: "so_other", prices: cheaper }]), { id: "so_paid" })
    expect(await needsApproval([price(1, "usd")])).toBe(false)
    expect(await needsApproval([price(1, "bhd")])).toBe(true)
  })
})
