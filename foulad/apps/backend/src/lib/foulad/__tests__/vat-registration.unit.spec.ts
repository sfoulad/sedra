/**
 * VAT by registration status (owner directive 2026-12-01): the setting (default not registered, owner-set, validated
 * number) and the Sedra tax provider's decision (only registered businesses' lines get VAT, per line on marketplace
 * carts, shipping follows the storefront's business, no VAT when the business can't be read).
 */
import { chargesVat, normalizeVatNumber, registeredLines, setVatRegistration, vatAuditOf, vatRegistrationOf, vatTaxLines } from "../vat"
import SedraVatTaxProvider, { VAT_LOOKUP_FAILED } from "../../../modules/tax-sedra/service"
import { TENANT_MODULE } from "../../../modules/tenant"
import { ROUTE_COVERAGE } from "../mcp-coverage"

const rate = { id: "txr_bh", rate: 10, name: "Bahrain VAT", code: "VAT" }
const item = (id: string, product_id: string | null) => ({ line_item: { id, product_id }, rates: [rate] })
const ship = (id: string) => ({ shipping_line: { id }, rates: [rate] })

describe("VAT registration setting", () => {
  it("defaults to not registered", () => {
    for (const t of [{}, { settings: null }, { settings: {} }, { settings: { vat: null } }, { settings: { vat: {} } }, { settings: { vat: { registered: "true" } } }, { settings: { vat: { registered: 1 } } }, { settings: "not json" }, null]) {
      expect(vatRegistrationOf(t)).toEqual({ registered: false, number: null })
    }
  })

  it("is registered only when settings.vat.registered === true", () => {
    expect(vatRegistrationOf({ settings: { vat: { registered: true, number: "200000000000003" } } })).toEqual({ registered: true, number: "200000000000003" })
    expect(vatRegistrationOf({ settings: JSON.stringify({ vat: { registered: true } }) })).toEqual({ registered: true, number: null })
    expect(vatRegistrationOf({ settings: { vat: { registered: false, number: "200000000000003" } } }).registered).toBe(false)
  })

  it("validates the 15-digit VAT number (spaces and hyphens ignored)", () => {
    expect(normalizeVatNumber("200 0000-0000 0003")).toBe("200000000000003")
    expect(normalizeVatNumber(null)).toBeNull()
    expect(normalizeVatNumber(undefined)).toBeNull()
    expect(normalizeVatNumber("  ")).toBeNull()
    for (const bad of ["12345", "2000000000000031", "20000000000000A", "VAT200000000000003"]) {
      expect(() => normalizeVatNumber(bad)).toThrow(expect.objectContaining({ code: "invalid_input" }))
    }
  })

  it("registering without a VAT number is refused", async () => {
    const c = { resolve: () => ({ retrieveTenant: async () => ({ id: "ten_1", settings: {} }), updateTenants: jest.fn() }) }
    await expect(setVatRegistration(c, "ten_1", { registered: true }, "user:u1")).rejects.toMatchObject({ details: { reason: "vat_number_required" } })
    await expect(setVatRegistration(c, "ten_1", { registered: true, number: " " }, "user:u1")).rejects.toMatchObject({ details: { reason: "vat_number_required" } })
  })

  it("setVatRegistration writes only settings.vat, atomically (jsonb_set), and returns the new status (N3)", async () => {
    const tenant = { id: "ten_1", settings: { checkout: { guest_checkout: false }, name_ar: "س" } }
    const raws: any[] = []
    const svc = { retrieveTenant: jest.fn(async () => tenant), updateTenants: jest.fn() }
    const pg = { raw: jest.fn(async (sql: string, b: any[]) => (raws.push({ sql, b }), { rows: [{ id: "ten_1" }] })) }
    const c = { resolve: (k: string) => (k === TENANT_MODULE ? svc : k === "__pg_connection__" ? pg : null) }
    const r = await setVatRegistration(c, "ten_1", { registered: true, number: "200-000-000-000-003" }, "user:u1")
    expect(r).toEqual({ previous: { registered: false, number: null }, vat: { registered: true, number: "200000000000003" }, window: { effective_from: null, effective_to: null }, changed: true })
    // One statement that touches only the vat key, so it can't revert another key. The other settings writers write only
    // their own keys too (writeTenantSettingKeys, tenant-settings.unit.spec.ts), so none of them can revert vat.
    expect(svc.updateTenants).not.toHaveBeenCalled()
    expect(raws).toHaveLength(1)
    expect(raws[0].sql).toMatch(/jsonb_set\(.*'\{vat\}'/s)
    expect(JSON.parse(raws[0].b[0])).toEqual({ registered: true, number: "200000000000003", effective_from: null, effective_to: null, updated_at: expect.any(String), updated_by: "user:u1" })
    expect(raws[0].b[1]).toBe("ten_1")
    await expect(setVatRegistration(c, "ten_1", { registered: true, number: "123" }, "user:u1")).rejects.toMatchObject({ code: "invalid_input" })
    expect(raws).toHaveLength(1)
    pg.raw.mockResolvedValueOnce({ rows: [] } as any)
    await expect(setVatRegistration(c, "ten_1", { registered: false }, "user:u1")).rejects.toMatchObject({ code: "not_found" })
  })

  it("the audit keeps whether a number is set, never the number (O1)", () => {
    expect(vatAuditOf({ registered: true, number: "200000000000003" })).toEqual({ registered: true, number_set: true })
    expect(vatAuditOf({ registered: false, number: null })).toEqual({ registered: false, number_set: false })
    expect(JSON.stringify(vatAuditOf({ registered: true, number: "200000000000003" }))).not.toContain("2000")
  })

  it("charges_vat: by registration once the region uses tp_sedra_vat, always while it is on tp_system", async () => {
    const reg = { settings: { vat: { registered: true, number: "200000000000003" } } }
    const c = (provider_id: string | null) => ({ resolve: () => ({ listTaxRegions: async () => (provider_id ? [{ id: "r", provider_id }] : []) }) })
    expect(await chargesVat(c("tp_system"), {})).toBe(true)
    expect(await chargesVat(c("tp_sedra_vat"), {})).toBe(false)
    expect(await chargesVat(c("tp_sedra_vat"), reg)).toBe(true)
    expect(await chargesVat(c(null), reg)).toBe(false)
    // Unknown provider (lookup error): VAT may be charged, so say so, registered or not.
    expect(await chargesVat({ resolve: () => { throw new Error("x") } }, reg)).toBe(true)
    expect(await chargesVat({ resolve: () => { throw new Error("x") } }, {})).toBe(true)
  })

  it("the app route is mapped: GET readable through checkout.settings.get, POST owner-only (not an AI tool)", () => {
    expect(ROUTE_COVERAGE["GET vat"]).toEqual({ capability: "checkout.settings.get" })
    expect(ROUTE_COVERAGE["POST vat"]).toHaveProperty("exempt")
  })
})

describe("VAT tax lines (decision)", () => {
  it("only lines of registered businesses get VAT; shipping follows the storefront's business", () => {
    const lines = vatTaxLines(
      [item("li_a", "prod_registered"), item("li_b", "prod_unregistered"), item("li_c", null)],
      [ship("sm_1"), ship("sm_2")],
      { products: new Set(["prod_registered"]), shipping: new Set(["sm_2"]) },
      "sedra"
    )
    expect(lines).toEqual([
      { rate_id: "txr_bh", rate: 10, name: "Bahrain VAT", code: "VAT", line_item_id: "li_a", provider_id: "sedra" },
      { rate_id: "txr_bh", rate: 10, name: "Bahrain VAT", code: "VAT", shipping_line_id: "sm_2", provider_id: "sedra" },
    ])
  })

  it("nobody registered: no tax lines at all", () => {
    expect(vatTaxLines([item("li_a", "p1")], [ship("sm_1")], { products: new Set(), shipping: new Set() }, "sedra")).toEqual([])
  })
})

describe("registeredLines (lookup)", () => {
  it("decides items by product owner and shipping by the cart or order's storefront business", async () => {
    const calls: any[] = []
    const pg = {
      raw: jest.fn(async (sql: string, b: any[]) => {
        calls.push({ sql, b })
        if (sql.includes("foulad_tenant_foulad_tenant_product_product")) {
          return { rows: [{ id: "p_reg", settings: { vat: { registered: true } } }, { id: "p_unreg", settings: {} }] }
        }
        return { rows: [{ id: "sm_reg", settings: JSON.stringify({ vat: { registered: true } }) }, { id: "sm_unreg", settings: { vat: { registered: false } } }] }
      }),
    }
    const r = await registeredLines(pg, ["p_reg", "p_unreg", "p_orphan", "p_reg", ""], ["sm_reg", "sm_unreg"])
    expect([...r.products]).toEqual(["p_reg"])
    expect([...r.shipping]).toEqual(["sm_reg"])
    expect(calls[0].b).toEqual(["p_reg", "p_unreg", "p_orphan"])
    expect(calls[1].sql).toMatch(/cart_shipping_method/)
    expect(calls[1].sql).toMatch(/order_shipping/)
    expect(calls[1].b).toEqual(["sm_reg", "sm_unreg", "sm_reg", "sm_unreg"])
  })

  it("no lines: no queries", async () => {
    const pg = { raw: jest.fn() }
    expect(await registeredLines(pg, [], [])).toEqual({ products: new Set(), shipping: new Set() })
    expect(pg.raw).not.toHaveBeenCalled()
  })
})

describe("Sedra VAT tax provider", () => {
  const ctx: any = { address: { country_code: "bh" } }
  const logger = { error: jest.fn() }

  it("registered as tp_sedra_vat's provider with Medusa's system arithmetic for registered businesses", async () => {
    const lookup = jest.fn(async () => ({ products: new Set(["p1"]), shipping: new Set(["sm_1"]) }))
    const p = new SedraVatTaxProvider({ __pg_connection__: {}, logger }, {}, lookup as any)
    expect(SedraVatTaxProvider.identifier).toBe("sedra")
    const lines = await p.getTaxLines([item("li_1", "p1"), item("li_2", "p2")] as any, [ship("sm_1")] as any, ctx)
    expect(lookup).toHaveBeenCalledWith({}, ["p1", "p2"], ["sm_1"])
    expect(lines.map((l: any) => l.line_item_id ?? l.shipping_line_id)).toEqual(["li_1", "sm_1"])
    expect(lines.every((l: any) => l.rate === 10 && l.code === "VAT")).toBe(true)
  })

  it("fails closed: when the business can't be read, no VAT is added", async () => {
    const lookup = jest.fn(async () => {
      throw Object.assign(new Error("relation for p1 customer ali@example.com"), { code: "57P01" })
    })
    const p = new SedraVatTaxProvider({ __pg_connection__: {}, logger }, {}, lookup as any)
    expect(await p.getTaxLines([item("li_1", "p1"), item("li_2", "p2")] as any, [ship("sm_1")] as any, ctx)).toEqual([])
    // N2: a stable tag and counts only, for alerting; no ids, names or error text that could carry personal data.
    const msg = logger.error.mock.calls.at(-1)[0] as string
    expect(VAT_LOOKUP_FAILED).toBe("[sedra] vat_lookup_failed")
    expect(msg.startsWith("[sedra] vat_lookup_failed items=2 shipping=1")).toBe(true)
    expect(msg).toContain("57P01")
    expect(msg).not.toMatch(/p1|li_1|sm_1|ali@|customer/)
  })

  it("no lines: no lookup", async () => {
    const lookup = jest.fn()
    expect(await new SedraVatTaxProvider({}, {}, lookup as any).getTaxLines([], [], ctx)).toEqual([])
    expect(lookup).not.toHaveBeenCalled()
  })
})

/* ---------------- Release 2: the tax region switch, open carts, ensurePlatformBase ---------------- */
jest.mock("@medusajs/medusa/core-flows", () => {
  const wf = (name: string) => jest.fn(() => ({ run: jest.fn(async (a: any) => (mockRuns.push({ name, input: a?.input }), { result: [{ id: `${name}_1` }] })) }))
  return {
    createApiKeysWorkflow: wf("createApiKeys"), createRegionsWorkflow: wf("createRegions"), createSalesChannelsWorkflow: wf("createSalesChannels"),
    createShippingOptionsWorkflow: wf("createShippingOptions"), createShippingProfilesWorkflow: wf("createShippingProfiles"),
    createStockLocationsWorkflow: wf("createStockLocations"), createTaxRegionsWorkflow: wf("createTaxRegions"),
    linkSalesChannelsToApiKeyWorkflow: wf("linkSalesChannelsToApiKey"), linkSalesChannelsToStockLocationWorkflow: wf("linkSalesChannelsToStockLocation"),
    updateStoresWorkflow: wf("updateStores"), updateTaxRegionsWorkflow: wf("updateTaxRegions"), updateTaxLinesWorkflow: wf("updateTaxLines"),
  }
})
const mockRuns: any[] = []
import { ensurePlatformBase, switchBahrainToSedraVat } from "../provision"
import { openCartsFor, recalcAfterVatChange, recalcOpenCarts, OPEN_CART_BATCH } from "../vat"
import switchBahrainTaxRegionToSedraVat from "../../../migration-scripts/switch-bahrain-tax-region-to-sedra-vat"
import { Modules } from "@medusajs/framework/utils"

describe("ensurePlatformBase", () => {
  const container = (taxRegions: any[]) => ({
    resolve: (k: string) =>
      ({
        [Modules.STORE]: { listStores: async () => [{ id: "store_1" }] },
        [Modules.REGION]: { listRegions: async () => [{ id: "reg_bh" }] },
        [Modules.TAX]: { listTaxRegions: async () => taxRegions },
        [Modules.FULFILLMENT]: { listShippingProfiles: async () => [{ id: "sp_1" }] },
      } as any)[k],
  })
  beforeEach(() => mockRuns.splice(0))

  it("creates a missing Bahrain tax region on the Sedra VAT provider", async () => {
    await ensurePlatformBase(container([]))
    const created = mockRuns.find((r) => r.name === "createTaxRegions")
    expect(created.input[0]).toMatchObject({ country_code: "bh", provider_id: "tp_sedra_vat", default_tax_rate: { rate: 10, code: "VAT" } })
  })

  it("never changes an existing region's provider, so a manual revert to tp_system sticks (B1.3)", async () => {
    for (const provider_id of ["tp_system", "tp_sedra_vat"]) {
      await ensurePlatformBase(container([{ id: "txreg_bh", country_code: "bh", provider_id }]))
      expect(mockRuns.some((r) => r.name === "updateTaxRegions" || r.name === "createTaxRegions")).toBe(false)
    }
  })
})

describe("tax region switch (migration script)", () => {
  const logs: string[] = []
  const logger = { info: (m: string) => logs.push(m), error: (m: string) => logs.push(m) }
  const container = (regions: any[], pgRows: any[] = []) => ({
    resolve: (k: string) =>
      ({ [Modules.TAX]: { listTaxRegions: async () => regions }, logger, __pg_connection__: { raw: async () => ({ rows: pgRows }) } } as any)[k],
  })
  beforeEach(() => {
    mockRuns.splice(0)
    logs.splice(0)
  })

  it("switches the Bahrain region from tp_system, idempotently", async () => {
    expect(await switchBahrainToSedraVat(container([{ id: "txreg_bh", provider_id: "tp_system" }]))).toEqual([{ id: "txreg_bh", from: "tp_system" }])
    expect(mockRuns.filter((r) => r.name === "updateTaxRegions").map((r) => r.input)).toEqual([[{ id: "txreg_bh", provider_id: "tp_sedra_vat" }]])
    mockRuns.splice(0)
    expect(await switchBahrainToSedraVat(container([{ id: "txreg_bh", provider_id: "tp_sedra_vat" }]))).toEqual([])
    expect(mockRuns.some((r) => r.name === "updateTaxRegions")).toBe(false)
  })

  it("then recalculates open carts and logs counts only", async () => {
    await switchBahrainTaxRegionToSedraVat({ container: container([{ id: "txreg_bh", provider_id: "tp_system" }], [{ id: "cart_1" }, { id: "cart_2" }]) } as any)
    expect(mockRuns.filter((r) => r.name === "updateTaxLines").map((r) => r.input)).toEqual([{ cart_id: "cart_1", force_refresh_payment_collection: true }, { cart_id: "cart_2", force_refresh_payment_collection: true }])
    expect(logs).toEqual([
      "[sedra] vat_tax_region_switched regions=1 provider=tp_sedra_vat",
      "[sedra] vat_open_carts_recalculated scope=all found=2 recalculated=2 failed=0 capped=false",
    ])
  })

  it("throws when the switch fails, so the script is retried (N4)", async () => {
    const broken = { resolve: (k: string) => (k === Modules.TAX ? { listTaxRegions: async () => { throw new Error("db down") } } : logger) }
    await expect(switchBahrainTaxRegionToSedraVat({ container: broken } as any)).rejects.toThrow("db down")
  })
})

describe("open carts after a VAT change (N1)", () => {
  it("selects open Bahrain carts with a shipping address, all or a business's, capped", async () => {
    const calls: any[] = []
    const pg = { raw: jest.fn(async (sql: string, b: any[]) => (calls.push({ sql, b }), { rows: [{ id: "c1" }, { id: "c2" }, { id: "c3" }] })) }
    expect(await openCartsFor(pg, "all", 2)).toEqual({ ids: ["c1", "c2"], capped: true })
    expect(calls[0].sql).toMatch(/completed_at is null/)
    expect(calls[0].sql).toMatch(/shipping_address_id/)
    expect(calls[0].sql).toMatch(/'bh'/)
    expect(calls[0].b).toEqual([3])
    // Carts with a live payment session are excluded: completion charges the session's amount, so its tax stays.
    expect(calls[0].sql).toMatch(/not exists \(select 1 from cart_payment_collection cpc\s+join payment_session ps/)
    expect(calls[0].sql).toMatch(/ps\.status <> 'canceled'/)
    expect(calls[0].sql).toMatch(/ps\.deleted_at is null/)
    expect(await openCartsFor(pg, { tenantId: "ten_1" }, 5)).toEqual({ ids: ["c1", "c2", "c3"], capped: false })
    expect(calls[1].sql).toMatch(/foulad_tenant_foulad_tenant_sales_channel_sales_channel/)
    expect(calls[1].sql).toMatch(/foulad_tenant_foulad_tenant_product_product/)
    expect(calls[1].b).toEqual(["ten_1", "ten_1", 6])
    expect(OPEN_CART_BATCH).toBeLessThanOrEqual(500)
  })

  it("a failing cart is counted and never stops the others", async () => {
    mockRuns.splice(0)
    const { updateTaxLinesWorkflow } = require("@medusajs/medusa/core-flows")
    updateTaxLinesWorkflow.mockImplementationOnce(() => ({ run: async () => { throw new Error("locked") } }))
    const logs: string[] = []
    const c = { resolve: (k: string) => ({ logger: { info: (m: string) => logs.push(m) }, __pg_connection__: { raw: async () => ({ rows: [{ id: "c1" }, { id: "c2" }] }) } } as any)[k] }
    expect(await recalcOpenCarts(c, { tenantId: "ten_1" })).toEqual({ found: 2, recalculated: 1, failed: 1, capped: false })
    expect(logs).toEqual(["[sedra] vat_open_carts_recalculated scope=business found=2 recalculated=1 failed=1 capped=false"])
  })

  it("setVatRegistration reports a status change; recalcAfterVatChange runs only when VAT follows registration", async () => {
    const run = async (provider: string, before: any, input: any) => {
      mockRuns.splice(0)
      const pg = { raw: jest.fn(async (sql: string) => ({ rows: sql.startsWith("update") ? [{ id: "ten_1" }] : [{ id: "c1" }] })) }
      const c = { resolve: (k: string) => ({ [TENANT_MODULE]: { retrieveTenant: async () => ({ id: "ten_1", settings: before }) }, __pg_connection__: pg, logger: { info: () => {}, error: () => {} }, [Modules.TAX]: { listTaxRegions: async () => [{ id: "r", provider_id: provider }] } } as any)[k] }
      const r = await setVatRegistration(c, "ten_1", input, "user:u1")
      // setVatRegistration itself never recalculates (the route starts it after the audit, in the background).
      expect(mockRuns.filter((x) => x.name === "updateTaxLines")).toHaveLength(0)
      if (r.changed) await recalcAfterVatChange(c, "ten_1")
      return mockRuns.filter((x) => x.name === "updateTaxLines").map((x) => x.input)
    }
    const on = { registered: true, number: "200000000000003" }
    expect(await run("tp_sedra_vat", {}, on)).toEqual([{ cart_id: "c1", force_refresh_payment_collection: true }])
    expect(await run("tp_sedra_vat", { vat: { registered: true } }, { registered: false })).toHaveLength(1)
    expect(await run("tp_sedra_vat", { vat: { registered: true } }, on)).toHaveLength(0) // number only: unchanged status
    expect(await run("tp_system", {}, on)).toHaveLength(0) // VAT does not follow registration yet
  })

  it("recalcAfterVatChange never throws; failures are logged with a stable tag and no data", async () => {
    const errors: string[] = []
    const c = { resolve: (k: string) => (k === "logger" ? { error: (m: string) => errors.push(m) } : { listTaxRegions: async () => { throw Object.assign(new Error("ten_1 secret"), { code: "ECONNREFUSED" }) } }) }
    await expect(recalcAfterVatChange(c, "ten_1")).resolves.toBeUndefined()
    expect(errors).toEqual(["[sedra] vat_open_carts_recalc_failed scope=business: ECONNREFUSED"])
  })

  it("the owner's POST /vat records and audits first, then starts the recalculation without awaiting it", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "../../../api/foulad/app/businesses/[tenant]/vat/route.ts"), "utf8")
    const write = src.indexOf("await setVatRegistration("), auditAt = src.indexOf("await audit("), recalc = src.indexOf("void recalcAfterVatChange(")
    expect(write).toBeGreaterThan(0)
    expect(auditAt).toBeGreaterThan(write)
    expect(recalc).toBeGreaterThan(auditAt)
    expect(src).not.toMatch(/await recalcAfterVatChange/)
  })
})
