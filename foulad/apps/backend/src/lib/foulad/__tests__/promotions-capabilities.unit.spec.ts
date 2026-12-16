const G: any = globalThis
G.__promoIds = jest.fn()

jest.mock("../scope", () => ({ TenantScope: { promotionIds: (...a: any[]) => (globalThis as any).__promoIds(...a) }, scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn(), tenantCategoryIds: jest.fn() }))
G.__usage = jest.fn(async (_c: any, codes: string[]) => new Map(codes.map((x: string) => [x, 0])))
G.__delWf = jest.fn(async () => ({ result: undefined }))
jest.mock("../promotion-usage", () => ({ promotionUsage: (...a: any[]) => (globalThis as any).__usage(...a) }))
jest.mock("../../../workflows/delete-tenant-promotion", () => ({ deleteTenantPromotionWorkflow: () => ({ run: (...a: any[]) => (globalThis as any).__delWf(...a) }) }))
jest.mock("@medusajs/medusa/core-flows", () => {
  const wf = (name: string) => {
    const run = jest.fn(async () => ({ result: [{ id: "camp_new", status: "draft" }] }))
    ;((globalThis as any).__wf ??= {})[name] = { run }
    return () => ({ run })
  }
  return {
    ...jest.requireActual("@medusajs/medusa/core-flows"),
    createPromotionsWorkflow: wf("createPromotions"), updatePromotionsWorkflow: wf("updatePromotions"), deletePromotionsWorkflow: wf("deletePromotions"),
    createCampaignsWorkflow: wf("createCampaigns"), updateCampaignsWorkflow: wf("updateCampaigns"), deleteCampaignsWorkflow: wf("deleteCampaigns"), updatePromotionsStatusWorkflow: wf("status"),
  }
})
const mockScope = { promotionIds: (...a: any[]) => G.__promoIds(...a) } as any
import { Modules, ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { getCapability } from "../capabilities"
import { TENANT_MODULE } from "../../../modules/tenant"

const FUTURE = "2099-01-01T00:00:00Z"
function ctxWith(promo: any) {
  const dismiss = jest.fn(), create = jest.fn()
  const store: Record<string, any> = {
    [Modules.PROMOTION]: { listPromotions: jest.fn(async () => (promo ? [promo] : [])) },
    [TENANT_MODULE]: { retrieveTenant: async () => ({ id: "ten_1", handle: "shop-a", default_currency_code: "bhd" }) },
    [ContainerRegistrationKeys.LINK]: { dismiss, create },
  }
  G.__promoIds.mockResolvedValue(promo ? [promo.id] : [])
  return { ctx: { container: { resolve: (k: string) => store[k] }, tenantId: "ten_1", actor: { type: "user", id: "u1" } } as any, dismiss, create }
}
const promo = (o: any = {}) => ({ id: "promo_1", code: "SHOPA-SUMMER", status: "draft", used: 0, application_method: { type: "percentage", value: 10 }, campaign: null, ...o })
const run = (n: string) => G.__wf[n].run as jest.Mock

beforeEach(() => { for (const k of Object.keys(G.__wf)) G.__wf[k].run.mockReset().mockResolvedValue({ result: [{ id: "camp_new", status: "draft" }] }) })

describe("promotions.create with a validity window", () => {
  it("creates a native campaign named after the tenant-prefixed code", async () => {
    getCapability("promotions.create") // registers
    const { ctx, create } = ctxWith(null)
    run("createPromotions").mockResolvedValueOnce({ result: [{ id: "promo_9", status: "draft" }] })
    const out: any = await getCapability("promotions.create")!.handler(ctx, { code: "SUMMER", type: "percentage", value: 10, activate: false, starts_at: "2099-01-01T00:00:00Z", ends_at: "2099-02-01T00:00:00Z" } as any)
    const data = run("createPromotions").mock.calls[0][0].input.promotionsData[0]
    expect(data.code).toBe("SHOPA-SUMMER")
    expect(data.campaign).toMatchObject({ name: "SHOPA-SUMMER", campaign_identifier: "SHOPA-SUMMER" })
    expect(data.campaign.starts_at.toISOString()).toBe("2099-01-01T00:00:00.000Z")
    expect(out.ends_at).toBe("2099-02-01T00:00:00.000Z")
    expect(create).toHaveBeenCalled()
  })
  it("creates no campaign without dates and refuses an end in the past", async () => {
    const { ctx } = ctxWith(null)
    run("createPromotions").mockResolvedValueOnce({ result: [{ id: "promo_9", status: "draft" }] })
    await getCapability("promotions.create")!.handler(ctx, { code: "PLAIN", type: "percentage", value: 10, activate: false } as any)
    expect(run("createPromotions").mock.calls[0][0].input.promotionsData[0].campaign).toBeUndefined()
    await expect(getCapability("promotions.create")!.handler(ctx, { code: "OLD", type: "percentage", value: 10, activate: false, ends_at: "2020-01-01T00:00:00Z" } as any)).rejects.toThrow(/future/)
  })
})

describe("promotions.update", () => {
  it("moves the dates of the existing campaign and the value of the promotion", async () => {
    const { ctx } = ctxWith(promo({ campaign: { id: "camp_1", starts_at: null, ends_at: null } }))
    const out: any = await getCapability("promotions.update")!.handler(ctx, { id: "promo_1", value: 15, ends_at: FUTURE })
    expect(run("updateCampaigns").mock.calls[0][0].input.campaignsData[0]).toMatchObject({ id: "camp_1" })
    expect(run("updatePromotions").mock.calls[0][0].input.promotionsData[0]).toEqual({ id: "promo_1", application_method: { value: 15 } })
    expect(out.schedule_state).toBe("running")
  })
  it("creates and links a campaign when the promotion had none", async () => {
    const { ctx } = ctxWith(promo())
    await getCapability("promotions.update")!.handler(ctx, { id: "promo_1", starts_at: FUTURE })
    expect(run("createCampaigns").mock.calls[0][0].input.campaignsData[0]).toMatchObject({ campaign_identifier: "SHOPA-SUMMER" })
    expect(run("updatePromotions").mock.calls[0][0].input.promotionsData[0]).toEqual({ id: "promo_1", campaign_id: "camp_new" })
  })
  it("refuses another business's promotion and an over-cap percentage", async () => {
    const { ctx } = ctxWith(promo())
    G.__promoIds.mockResolvedValue([])
    await expect(getCapability("promotions.update")!.handler(ctx, { id: "promo_1", value: 5 })).rejects.toThrow(/not found/)
    G.__promoIds.mockResolvedValue(["promo_1"])
    await expect(getCapability("promotions.update")!.handler(ctx, { id: "promo_1", value: 95 })).rejects.toThrow(/capped/)
    expect(run("updatePromotions")).not.toHaveBeenCalled()
  })
  it("needs approval for an API client only when an active promotion is widened", async () => {
    const cap: any = getCapability("promotions.update")
    const active = ctxWith(promo({ status: "active" }))
    expect(await cap.apiClientApproval.when(active.ctx, { id: "promo_1", value: 20 })).toBe(true)
    expect(await cap.apiClientApproval.when(active.ctx, { id: "promo_1", value: 5 })).toBe(false)
    const draft = ctxWith(promo({ status: "draft" }))
    expect(await cap.apiClientApproval.when(draft.ctx, { id: "promo_1", value: 20 })).toBe(false)
  })
  it("rejects an empty update", () => {
    expect(getCapability("promotions.update")!.input.safeParse({ id: "promo_1" }).success).toBe(false)
  })
})

describe("promotions.delete", () => {
  it("deletes an inactive unused promotion through the single compensating workflow", async () => {
    const { ctx } = ctxWith(promo({ status: "inactive", campaign: { id: "camp_1" } }))
    const out: any = await getCapability("promotions.delete")!.handler(ctx, { id: "promo_1" })
    expect(G.__delWf.mock.calls[0][0].input).toEqual({ tenant_id: "ten_1", promotion_id: "promo_1", campaign_id: "camp_1" })
    expect(out.deleted).toBe("promo_1")
  })
  it("refuses an active or used promotion and another business's", async () => {
    G.__delWf.mockClear()
    const a = ctxWith(promo({ status: "active" }))
    await expect(getCapability("promotions.delete")!.handler(a.ctx, { id: "promo_1" })).rejects.toThrow(/inactive/)
    const u = ctxWith(promo({ status: "inactive" }))
    G.__usage.mockResolvedValueOnce(new Map([["SHOPA-SUMMER", 3]]))
    await expect(getCapability("promotions.delete")!.handler(u.ctx, { id: "promo_1" })).rejects.toThrow(/already used/)
    G.__promoIds.mockResolvedValue([])
    await expect(getCapability("promotions.delete")!.handler(u.ctx, { id: "promo_1" })).rejects.toThrow(/not found/)
    expect(G.__delWf).not.toHaveBeenCalled()
  })
})

describe("promotions.list", () => {
  it("returns the window and state", async () => {
    const { ctx } = ctxWith(promo({ campaign: { starts_at: "2099-01-01T00:00:00Z", ends_at: null }, application_method: { type: "fixed", value: 2 } }))
    G.__usage.mockResolvedValueOnce(new Map([["SHOPA-SUMMER", 2]]))
    const rows: any = await getCapability("promotions.list")!.handler(ctx, {})
    expect(rows[0]).toMatchObject({ starts_at: "2099-01-01T00:00:00.000Z", ends_at: null, schedule_state: "scheduled", used: 2 })
  })
})
