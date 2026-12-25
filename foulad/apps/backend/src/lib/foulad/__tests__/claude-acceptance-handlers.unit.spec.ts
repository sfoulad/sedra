/**
 * Capability-level checks for the connector acceptance defects: reports.daily_briefing (one low-stock entry per variant) and
 * devices.vends.list (order reference with an explicit reason). Both the app route and the MCP tool call these handlers.
 */
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
const inventoryRows: any[] = []
jest.mock("../capabilities/inventory", () => ({ ...jest.requireActual("../capabilities/inventory"), tenantInventory: async () => inventoryRows }))
jest.mock("../capabilities/orders", () => ({ ...jest.requireActual("../capabilities/orders"), listTenantOrders: async () => ({ rows: [], count: 0 }) }))
jest.mock("../qa-visibility", () => ({ ...jest.requireActual("../qa-visibility"), testActivityHiddenFrom: async () => false }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import "../capabilities"
import { getCapability } from "../registry"
import { TENANT_MODULE } from "../../../modules/tenant"
import { DEVICE_MODULE } from "../../../modules/device"

const person = { type: "user", id: "user_1", scopes: "*", memberships: { ten_1: "manager" }, platformAdmin: false }
const row = (variant_id: string, location_id: string, stocked: number, reserved = 0) => ({ product_id: "p1", product: "Tea", variant_id, variant: `V-${variant_id}`, sku: `SKU-${variant_id}`, inventory_item_id: `ii_${variant_id}`, location_id, stocked_quantity: stocked, reserved_quantity: reserved, available_quantity: stocked - reserved })

describe("reports.daily_briefing low stock", () => {
  const container = {
    resolve: (k: string) => {
      if (k === TENANT_MODULE) return { retrieveTenant: async () => ({ id: "ten_1", name: "Shop", default_currency_code: "bhd" }) }
      if (k === "foulad_agent_governance") return { listAndCountApprovalRequests: async () => [[], 0] }
      return {}
    },
  }
  const brief = (input: any = {}) => {
    const cap = getCapability("reports.daily_briefing")!
    return cap.handler({ container, tenantId: "ten_1", vendorId: null, actor: person } as any, cap.input.parse(input)) as Promise<any>
  }

  it("lists a variant stocked in three locations once, with its total and a labelled per-location breakdown", async () => {
    inventoryRows.splice(0, inventoryRows.length, row("a", "l1", 1), row("a", "l2", 2), row("a", "l3", 0), row("b", "l1", 40))
    const r = await brief()
    expect(r.low_stock).toHaveLength(1)
    expect(r.low_stock[0]).toMatchObject({ product: "Tea", variant: "V-a", sku: "SKU-a", available: 3, variant_id: "a" })
    expect(r.low_stock[0].available_by_location).toHaveLength(3)
    expect(r.low_stock_count).toBe(1)
  })

  it("does not list a variant that is low in one location but fine in total", async () => {
    inventoryRows.splice(0, inventoryRows.length, row("a", "l1", 0), row("a", "l2", 30))
    expect((await brief()).low_stock).toEqual([])
  })

  it("honours the threshold and keeps a single-location variant free of the breakdown", async () => {
    inventoryRows.splice(0, inventoryRows.length, row("a", "l1", 8), row("b", "l1", 2))
    const r = await brief({ low_stock_threshold: 9 })
    expect(r.low_stock.map((x: any) => x.variant_id)).toEqual(["b", "a"])
    expect(r.low_stock[0]).not.toHaveProperty("available_by_location")
  })
})

describe("devices.vends.list order reference", () => {
  const vends = [
    { id: "vend_1", device_id: "dev_1", tenant_id: "ten_1", cart_id: "cart_1", order_id: "order_1", status: "dispensed", amount: "1.5", currency_code: "bhd", failure_reason: null, created_at: "2026-12-01" },
    { id: "vend_2", device_id: "dev_1", tenant_id: "ten_1", cart_id: "cart_2", order_id: null, status: "created", amount: "2", currency_code: "bhd", failure_reason: null, created_at: "2026-12-02" },
    { id: "vend_3", device_id: "dev_1", tenant_id: "ten_1", cart_id: "cart_3", order_id: null, status: "paid", amount: "3", currency_code: "bhd", failure_reason: null, created_at: "2026-12-03" },
  ]
  const container = {
    resolve: (k: string) => {
      if (k === DEVICE_MODULE) return { listVendTransactions: async () => vends }
      if (k === ContainerRegistrationKeys.QUERY) {
        return { graph: async ({ entity, filters }: any) => ({ data: entity === "order_cart" ? [{ cart_id: "cart_3", order_id: "order_3" }].filter((l) => ([] as any[]).concat(filters.cart_id).includes(l.cart_id)) : [{ id: "order_1", display_id: 41 }, { id: "order_3", display_id: 43 }] }) }
      }
      return {}
    },
  }
  it("returns the order number, recovers a lost order id and says why an unpaid vend has no order", async () => {
    const cap = getCapability("devices.vends.list")!
    const r = (await cap.handler({ container, tenantId: "ten_1", vendorId: null, actor: person } as any, cap.input.parse({}))) as any[]
    expect(r.map((v) => [v.id, v.order_id, v.order_display_id, v.order_reference_reason])).toEqual([
      ["vend_1", "order_1", 41, null], ["vend_2", null, null, "not_paid_yet"], ["vend_3", "order_3", 43, null],
    ])
    expect(r[0]).toMatchObject({ device_id: "dev_1", status: "dispensed", amount: 1.5, currency_code: "bhd" })
  })
})
