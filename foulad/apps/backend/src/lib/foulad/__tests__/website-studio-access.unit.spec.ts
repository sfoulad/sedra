jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { studioAllowlist, studioEnabled, studioEnabledForAll } from "../website-studio-access"

const TENANTS: Record<string, any> = {
  ten_qa: { id: "ten_qa", handle: "qa-shop", settings: {} },
  ten_flag: { id: "ten_flag", handle: "synthetic", settings: { test_business: true } },
  ten_real: { id: "ten_real", handle: "real-shop", settings: {} },
}
const container = { resolve: () => ({ retrieveTenant: async (id: string) => { if (!TENANTS[id]) throw new Error("not found"); return TENANTS[id] } }) }

describe("Website Studio access", () => {
  afterEach(() => { delete process.env.WEBSITE_STUDIO_QA_BUSINESSES })

  it("is off for everyone by default", async () => {
    expect(studioAllowlist(undefined).size).toBe(0)
    for (const id of Object.keys(TENANTS)) expect(await studioEnabled(container, id)).toBe(false)
    expect(await studioEnabledForAll(container, ["ten_qa"])).toBe(false)
  })

  it("is on only for a listed business that is a test business", async () => {
    process.env.WEBSITE_STUDIO_QA_BUSINESSES = " qa-shop, ten_flag ,real-shop,,ten_missing"
    expect(await studioEnabled(container, "ten_qa")).toBe(true)
    expect(await studioEnabled(container, "ten_flag")).toBe(true)
    expect(await studioEnabled(container, "ten_real")).toBe(false)
    expect(await studioEnabled(container, "ten_missing")).toBe(false)
  })

  it("offers the view only when every business of the credential has it", async () => {
    process.env.WEBSITE_STUDIO_QA_BUSINESSES = "qa-shop,synthetic"
    expect(await studioEnabledForAll(container, ["ten_qa", "ten_flag"])).toBe(true)
    expect(await studioEnabledForAll(container, ["ten_qa", "ten_real"])).toBe(false)
    expect(await studioEnabledForAll(container, [])).toBe(false)
  })
})

describe("website.preview_render", () => {
  it("is refused while the Studio is off, before anything is read", async () => {
    require("../capabilities")
    const { getCapability } = require("../registry")
    const ctx: any = { container, tenantId: "ten_qa" }
    await expect(getCapability("website.preview_render").handler(ctx, { source: "draft", path: "/", locale: "en" })).rejects.toMatchObject({ code: "forbidden", details: { reason: "website_studio_disabled" } })
  })
})
