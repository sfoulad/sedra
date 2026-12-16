// Link definitions need a booted module registry; the helpers under test only read entryPoint.
jest.mock("../../../links/tenant-product", () => ({ __esModule: true, default: { entryPoint: "link_tenant_product" } }))
jest.mock("../../../links/tenant-sales-channel", () => ({ __esModule: true, default: { entryPoint: "link_tenant_sales_channel" } }))
jest.mock("../../../links/tenant-stock-location", () => ({ __esModule: true, default: { entryPoint: "link_tenant_stock_location" } }))
jest.mock("../../../links/tenant-customer", () => ({ __esModule: true, default: { entryPoint: "link_tenant_customer" } }))
jest.mock("../../../links/tenant-api-key", () => ({ __esModule: true, default: { entryPoint: "link_tenant_api_key" } }))
jest.mock("../../../links/tenant-promotion", () => ({ __esModule: true, default: { entryPoint: "link_tenant_promotion" } }))
jest.mock("../../../links/tenant-product-category", () => ({ __esModule: true, default: { entryPoint: "link_tenant_product_category" } }))
jest.mock("../../../links/vendor-product", () => ({ __esModule: true, default: { entryPoint: "link_vendor_product" } }))
jest.mock("../../../api/store/foulad/_tenant", () => ({ storeTenant: jest.fn() }))
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import TenantCustomerLink from "../../../links/tenant-customer"
import VendorProductLink from "../../../links/vendor-product"
import { TENANT_MODULE } from "../../../modules/tenant"
import { WEBSITE_MODULE } from "../../../modules/website"
import { MARKETPLACE_MODULE } from "../../../modules/marketplace"
import { TenantScope, vendorsOfProducts } from "../scope"
import { websiteUrl } from "../website-address"
import { listOptions } from "../capabilities/delivery"
import { legacyUsage, MAX_KEYS, recordLegacyUse, resetLegacyUsage } from "../legacy"
import { storeTenant } from "../../../api/store/foulad/_tenant"
import { GET as storeTenantRoute } from "../../../api/store/foulad/tenant/route"
import orderPlacedTenant from "../../../subscribers/order-placed-tenant"
import marketplaceOrders from "../../../subscribers/marketplace-orders"

/** Hot-path changes: same results with fewer and smaller queries. */

function containerWith(services: Record<string, any>) {
  return { resolve: (k: string) => { if (!(k in services)) throw new Error(`unexpected resolve ${k}`); return services[k] } }
}

afterEach(() => jest.restoreAllMocks())

describe("TenantScope.hasCustomer", () => {
  const links = [
    { foulad_tenant_id: "ten_1", customer_id: "cus_a" },
    { foulad_tenant_id: "ten_1", customer_id: "cus_b" },
    { foulad_tenant_id: "ten_2", customer_id: "cus_c" },
  ]
  function setup() {
    const graph = jest.fn(async ({ filters }: any) => ({ data: links.filter((l) => Object.entries(filters).every(([k, v]) => (l as any)[k] === v)) }))
    return { graph, c: containerWith({ [ContainerRegistrationKeys.QUERY]: { graph } }) }
  }

  it("asks the link for exactly the (tenant, customer) pair", async () => {
    const { graph, c } = setup()
    expect(await TenantScope.hasCustomer(c, "ten_1", "cus_b")).toBe(true)
    expect(graph).toHaveBeenCalledTimes(1)
    expect(graph.mock.calls[0][0]).toMatchObject({ entity: TenantCustomerLink.entryPoint, filters: { foulad_tenant_id: "ten_1", customer_id: "cus_b" } })
  })

  it("agrees with customerIds().includes() for members, non-members and other tenants' customers", async () => {
    const { c } = setup()
    for (const t of ["ten_1", "ten_2", "ten_3"]) {
      for (const cu of ["cus_a", "cus_b", "cus_c", "cus_x"]) {
        expect(await TenantScope.hasCustomer(c, t, cu)).toBe((await TenantScope.customerIds(c, t)).includes(cu))
      }
    }
  })

  it("is false without a customer or tenant id, and never runs an unfiltered query", async () => {
    const { graph, c } = setup()
    expect(await TenantScope.hasCustomer(c, "ten_1", undefined as any)).toBe(false)
    expect(await TenantScope.hasCustomer(c, "ten_1", "")).toBe(false)
    expect(await TenantScope.hasCustomer(c, "", "cus_a")).toBe(false)
    expect(graph).not.toHaveBeenCalled()
  })

  it("ignores rows that do not match both ids (defensive against a dropped filter)", async () => {
    const graph = jest.fn(async () => ({ data: links }))
    const c = containerWith({ [ContainerRegistrationKeys.QUERY]: { graph } })
    expect(await TenantScope.hasCustomer(c, "ten_2", "cus_a")).toBe(false)
    expect(await TenantScope.hasCustomer(c, "ten_2", "cus_c")).toBe(true)
  })
})

describe("order.placed: customer link subscriber", () => {
  function setup(member: boolean) {
    const create = jest.fn()
    const graph = jest.fn(async () => ({ data: [{ id: "order_1", customer_id: "cus_a", sales_channel_id: "sc_1" }] }))
    const c = containerWith({ [ContainerRegistrationKeys.QUERY]: { graph }, [ContainerRegistrationKeys.LINK]: { create }, logger: { info: jest.fn() } })
    jest.spyOn(TenantScope, "tenantOfSalesChannel").mockResolvedValue("ten_1")
    const has = jest.spyOn(TenantScope, "hasCustomer").mockResolvedValue(member)
    const all = jest.spyOn(TenantScope, "customerIds").mockRejectedValue(new Error("must not load every customer"))
    return { c, create, has, all }
  }
  it("checks membership with one filtered lookup and does not relink a member", async () => {
    const { c, create, has, all } = setup(true)
    await orderPlacedTenant({ event: { data: { id: "order_1" } }, container: c } as any)
    expect(has).toHaveBeenCalledWith(c, "ten_1", "cus_a")
    expect(all).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })
  it("links a customer that is not yet a member", async () => {
    const { c, create } = setup(false)
    await orderPlacedTenant({ event: { data: { id: "order_1" } }, container: c } as any)
    expect(create).toHaveBeenCalledWith({ foulad_tenant: { foulad_tenant_id: "ten_1" }, [Modules.CUSTOMER]: { customer_id: "cus_a" } })
  })
})

describe("tenant row is loaded once per request", () => {
  const tenant = { id: "ten_1", handle: "shop", name: "Shop", status: "active", mode: "single", default_currency_code: "bhd", default_locale: "en", supported_locales: { locales: ["en"] }, timezone: "Asia/Bahrain", settings: {}, theme: {}, content: {} }
  const market = { ...tenant, id: "ten_m", handle: "market", mode: "marketplace", settings: { sedra_marketplace: true } }

  function websiteServices(t: any, domains: any[] = []) {
    const retrieveTenant = jest.fn(async () => t)
    const website = { listDomains: jest.fn(async () => domains), listWebsites: jest.fn(async () => [{ address: "shop" }]) }
    return { retrieveTenant, website, services: { [TENANT_MODULE]: { retrieveTenant }, [WEBSITE_MODULE]: website } }
  }

  it("websiteUrl uses the tenant row it is given, with the same result as loading it", async () => {
    for (const t of [tenant, market]) {
      const a = websiteServices(t)
      const loaded = await websiteUrl(containerWith(a.services), t.id)
      expect(a.retrieveTenant).toHaveBeenCalledTimes(1)
      const b = websiteServices(t)
      expect(await websiteUrl(containerWith(b.services), t.id, t)).toBe(loaded)
      expect(b.retrieveTenant).not.toHaveBeenCalled()
    }
  })

  it("websiteUrl ignores a row for a different tenant", async () => {
    const a = websiteServices(tenant)
    await websiteUrl(containerWith(a.services), "ten_1", market)
    expect(a.retrieveTenant).toHaveBeenCalledTimes(1)
  })

  it("GET /store/sedra/tenant reads the tenant once (in storeTenant) and returns the same body", async () => {
    const a = websiteServices(tenant)
    ;(storeTenant as jest.Mock).mockResolvedValue({ tenant, salesChannelIds: ["sc_1"] })
    const c = containerWith({ ...a.services, [Modules.REGION]: { listRegions: jest.fn(async () => [{ id: "reg_1" }]) } })
    const json = jest.fn()
    await storeTenantRoute({ scope: c } as any, { setHeader: jest.fn(), json, status: jest.fn().mockReturnThis() } as any)
    expect(a.retrieveTenant).not.toHaveBeenCalled()
    expect(json.mock.calls[0][0].tenant).toMatchObject({ handle: "shop", region_id: "reg_1", website_url: "https://sedra.one/shop" })
  })

  it("listOptions takes the currency from a passed tenant row, else loads it", async () => {
    function setup(t: any) {
      const retrieveTenant = jest.fn(async () => t)
      const graph = jest.fn(async ({ entity }: any) => {
        if (entity === "stock_location") return { data: [{ id: "sloc_1", fulfillment_sets: [{ service_zones: [{ id: "serzo_1", shipping_options: [{ id: "so_1" }] }] }] }] }
        return { data: [{ id: "so_1", name: "Delivery", rules: [{ attribute: "enabled_in_store", value: "true" }], prices: [{ amount: 1, currency_code: "usd", price_rules: [] }, { amount: 2, currency_code: "bhd", price_rules: [] }] }] }
      })
      jest.spyOn(TenantScope, "stockLocationIds").mockResolvedValue(["sloc_1"])
      return { retrieveTenant, ctx: { container: containerWith({ [TENANT_MODULE]: { retrieveTenant }, [ContainerRegistrationKeys.QUERY]: { graph } }), tenantId: t.id } }
    }
    const a = setup(tenant)
    const loaded = await listOptions(a.ctx)
    expect(a.retrieveTenant).toHaveBeenCalledTimes(1)
    const b = setup(tenant)
    expect(await listOptions(b.ctx, tenant)).toEqual(loaded)
    expect(b.retrieveTenant).not.toHaveBeenCalled()
    expect(loaded[0]).toMatchObject({ amount: 2, currency_code: "bhd" })
  })
})

describe("legacy usage counters are bounded", () => {
  beforeEach(() => resetLegacyUsage())

  it("keeps per-client rows up to the cap and folds new clients into 'other'", () => {
    for (let i = 0; i < MAX_KEYS + 300; i++) recordLegacyUse("/foulad/products", `client-${i}`)
    const rows = legacyUsage()
    expect(rows.length).toBe(MAX_KEYS + 1)
    expect(rows.find((r) => r.client === "other")).toMatchObject({ area: "/foulad/products", count: 300 })
    expect(rows.reduce((s, r) => s + r.count, 0)).toBe(MAX_KEYS + 300)
  })

  it("still counts clients it already tracks after the cap is reached", () => {
    for (let i = 0; i < MAX_KEYS; i++) recordLegacyUse("/foulad/products", `client-${i}`)
    recordLegacyUse("/foulad/products/abc", "client-7")
    expect(legacyUsage().find((r) => r.client === "client-7")!.count).toBe(2)
  })

  it("stays bounded when the area (path) varies too", () => {
    for (let i = 0; i < MAX_KEYS * 3; i++) recordLegacyUse(`/foulad/x${i}`, `client-${i}`)
    const rows = legacyUsage()
    expect(rows.length).toBeLessThanOrEqual(MAX_KEYS + 51)
    expect(rows.reduce((s, r) => s + r.count, 0)).toBe(MAX_KEYS * 3)
    expect(rows.find((r) => r.area === "other" && r.client === "other")).toBeTruthy()
  })

  it("logs folded clients as 'other', not the raw user agent", () => {
    for (let i = 0; i < MAX_KEYS; i++) recordLegacyUse("/foulad/products", `client-${i}`)
    const warn = jest.fn()
    recordLegacyUse("/foulad/products", "new-client", { warn })
    expect(warn.mock.calls[0][0]).toBe('[sedra-legacy] /foulad/products used by "other" (count 1 since start)')
  })
})

describe("order.placed: marketplace split looks vendors up in one query", () => {
  function setup(links: { product_id: string; foulad_vendor_id: string }[]) {
    const graph = jest.fn(async ({ entity, filters }: any) => {
      if (entity === "order") {
        return { data: [{ id: "order_1", currency_code: "bhd", sales_channel_id: "sc_1", items: [
          { id: "i1", product_id: "p1", quantity: 2, unit_price: 5 },
          { id: "i2", product_id: "p_op", quantity: 1, unit_price: 3 },
          { id: "i3", product_id: "p2", quantity: 1, unit_price: 10 },
          { id: "i4", product_id: "p1", quantity: 1, unit_price: 5 },
          { id: "i5", product_id: null, quantity: 1, unit_price: 1 },
        ] }] }
      }
      if (entity === VendorProductLink.entryPoint) {
        const ids: string[] = Array.isArray(filters.product_id) ? filters.product_id : [filters.product_id]
        return { data: links.filter((l) => ids.includes(l.product_id)) }
      }
      throw new Error(`unexpected entity ${entity}`)
    })
    const mk = {
      listVendorOrders: jest.fn(async () => []),
      listVendors: jest.fn(async ({ id }: any) => [{ id, commission_rate: 10 }]),
      createVendorOrders: jest.fn(),
    }
    jest.spyOn(TenantScope, "tenantOfSalesChannel").mockResolvedValue("ten_m")
    const c = containerWith({
      [ContainerRegistrationKeys.QUERY]: { graph },
      [MARKETPLACE_MODULE]: mk,
      [TENANT_MODULE]: { retrieveTenant: jest.fn(async () => ({ id: "ten_m", handle: "m", mode: "marketplace", settings: {} })) },
    })
    return { c, graph, mk }
  }

  it("creates the same vendor shares with a single vendor-link query", async () => {
    const { c, graph, mk } = setup([{ product_id: "p1", foulad_vendor_id: "ven_a" }, { product_id: "p2", foulad_vendor_id: "ven_b" }])
    await marketplaceOrders({ event: { name: "order.placed", data: { id: "order_1" } }, container: c } as any)
    const linkCalls = graph.mock.calls.filter(([a]: any) => a.entity === VendorProductLink.entryPoint)
    expect(linkCalls).toHaveLength(1)
    expect((linkCalls[0][0] as any).filters.product_id.sort()).toEqual(["p1", "p2", "p_op"])
    const created = mk.createVendorOrders.mock.calls.map(([x]: any) => ({ vendor: x.vendor_id, items: x.item_ids, subtotal: Number(x.subtotal), commission: Number(x.commission) }))
    expect(created).toEqual([
      { vendor: "ven_a", items: ["i1", "i4"], subtotal: 15, commission: 1.5 },
      { vendor: "ven_b", items: ["i3"], subtotal: 10, commission: 1 },
    ])
  })

  it("creates nothing when no product has a vendor", async () => {
    const { c, mk } = setup([])
    await marketplaceOrders({ event: { name: "order.placed", data: { id: "order_1" } }, container: c } as any)
    expect(mk.createVendorOrders).not.toHaveBeenCalled()
  })

  it("vendorsOfProducts skips the query for an empty list", async () => {
    const graph = jest.fn()
    expect((await vendorsOfProducts(containerWith({ [ContainerRegistrationKeys.QUERY]: { graph } }), [null as any, ""])).size).toBe(0)
    expect(graph).not.toHaveBeenCalled()
  })
})
