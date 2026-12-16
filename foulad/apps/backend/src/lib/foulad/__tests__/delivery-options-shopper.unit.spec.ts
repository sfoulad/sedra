const stockLocationIds = jest.fn()
jest.mock("../scope", () => ({ TenantScope: { stockLocationIds: (...a: any[]) => stockLocationIds(...a) } }))

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { listOptions } from "../capabilities/delivery"
import { TENANT_MODULE } from "../../../modules/tenant"

/**
 * The storefront's delivery list (product pages and checkout) never offers a vending machine's own option: only the
 * machine's sales channel may use it, so a web shopper choosing "Vend at …" only got "no longer available" (QA
 * purchase journey, 2026-12-01). Merchant lists keep it.
 */
const opt = (id: string, name: string, code: string) => ({
  id, name, data: null, type: { code, description: null }, prices: [{ amount: id === "so_std" ? 1.5 : 0, currency_code: "bhd", price_rules: [] }],
  rules: [{ attribute: "enabled_in_store", value: "true" }, { attribute: "is_return", value: "false" }],
})
const OPTIONS: Record<string, any> = { so_std: opt("so_std", "Standard delivery", "standard"), so_vend: opt("so_vend", "Vend at QATM-001", "vend-qatm-001") }

function container() {
  const graph: jest.Mock = jest.fn(async ({ entity, filters }: any) => {
    if (entity === "stock_location") return { data: [
      { id: "sloc_shop", metadata: { foulad_tenant_id: "ten_1" }, fulfillment_sets: [{ id: "fs_1", service_zones: [{ id: "sz_1", shipping_options: [{ id: "so_std" }] }] }] },
      { id: "sloc_vend", metadata: { foulad_tenant_id: "ten_1", kind: "vending_machine" }, fulfillment_sets: [{ id: "fs_2", service_zones: [{ id: "sz_2", shipping_options: [{ id: "so_vend" }] }] }] },
    ] }
    if (entity === "shipping_option") return { data: (filters.id as string[]).map((i) => OPTIONS[i]) }
    throw new Error(`unexpected ${entity}`)
  })
  return {
    resolve: (k: string) => {
      if (k === ContainerRegistrationKeys.QUERY) return { graph }
      if (k === TENANT_MODULE) return { retrieveTenant: async () => ({ id: "ten_1", default_currency_code: "bhd" }) }
      throw new Error(`unexpected ${k}`)
    },
  }
}

describe("listOptions", () => {
  beforeEach(() => stockLocationIds.mockResolvedValue(["sloc_shop", "sloc_vend"]))

  it("the shopper list leaves out a vending machine's own option", async () => {
    const out = await listOptions({ container: container(), tenantId: "ten_1" }, undefined, { shopper: true })
    expect(out.map((o: any) => o.id)).toEqual(["so_std"])
  })

  it("an option shared by a shop location and a vending machine still counts as the machine's", async () => {
    const c: any = container()
    const graph = c.resolve(ContainerRegistrationKeys.QUERY).graph
    graph.mockImplementationOnce(async () => ({ data: [
      { id: "sloc_shop", metadata: {}, fulfillment_sets: [{ id: "fs_1", service_zones: [{ id: "sz_1", shipping_options: [{ id: "so_std" }, { id: "so_vend" }] }] }] },
      { id: "sloc_vend", metadata: { kind: "vending_machine" }, fulfillment_sets: [{ id: "fs_1", service_zones: [{ id: "sz_1", shipping_options: [{ id: "so_vend" }] }] }] },
    ] }))
    const out = await listOptions({ container: c, tenantId: "ten_1" }, undefined, { shopper: true })
    expect(out.map((o: any) => o.id)).toEqual(["so_std"])
  })

  it("the merchant list still includes it", async () => {
    const out = await listOptions({ container: container(), tenantId: "ten_1" })
    expect(out.map((o: any) => o.id).sort()).toEqual(["so_std", "so_vend"])
  })
})
