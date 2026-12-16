jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: jest.fn(async (_c: any, sc: string) => ({ sc_shop: "ten_shop", sc_device: "ten_shop", sc_market: "ten_market" } as any)[sc] ?? null) } }))

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { assertCartStoreOnline, assertWebsiteTakingOrders, availabilityView, publishedStateOf } from "../website-availability"
import { approvalPresentation } from "../approval-kinds"
import { targetOf } from "../notification-meta"
import { ROUTE_COVERAGE } from "../mcp-coverage"
import { getCapability } from "../capabilities"
import { WEBSITE_MODULE } from "../../../modules/website"
import { DEVICE_MODULE } from "../../../modules/device"

/** Websites by tenant, carts by id, vend transactions by cart. */
function fake(o: { offline: string[]; carts: Record<string, any>; vends?: string[] }) {
  const sites: Record<string, any> = { ten_shop: { id: "s1", published_version: 2, unpublished_at: o.offline.includes("ten_shop") ? new Date() : null }, ten_market: { id: "s2", published_version: 1, unpublished_at: o.offline.includes("ten_market") ? new Date() : null } }
  return {
    resolve: (k: string) => ({
      [WEBSITE_MODULE]: { listWebsites: async (f: any) => (sites[f.tenant_id] ? [sites[f.tenant_id]] : []) },
      [DEVICE_MODULE]: { listVendTransactions: async (f: any) => ((o.vends ?? []).includes(f.cart_id) ? [{ id: "v1" }] : []) },
      [ContainerRegistrationKeys.QUERY]: { graph: async ({ filters }: any) => ({ data: o.carts[filters.id] ? [o.carts[filters.id]] : [] }) },
    } as any)[k],
  }
}
const cart = (id: string, sc: string, status?: string, provider = "pp_tap_sedra") => ({ id, sales_channel_id: sc, completed_at: null, payment_collection: status ? { payment_sessions: [{ status, provider_id: provider }] } : null })

describe("website availability: published_state", () => {
  it("live, unpublished (version kept) and never_published", () => {
    expect(publishedStateOf({ published: { a: 1 }, unpublished_at: null })).toBe("live")
    expect(publishedStateOf({ published: { a: 1 }, unpublished_at: new Date() })).toBe("unpublished")
    expect(publishedStateOf({ published: null, unpublished_at: null })).toBe("never_published")
    expect(availabilityView({ published: { a: 1 }, unpublished_at: new Date("2026-12-01T10:00:00Z"), unpublished_by: "user:u1" })).toEqual({ published_state: "unpublished", unpublished_at: "2026-12-01T10:00:00.000Z", unpublished_by: "user:u1" })
  })
})

describe("website availability: checkout gate", () => {
  const carts = { c_shop: cart("c_shop", "sc_shop"), c_paid: cart("c_paid", "sc_shop", "authorized"), c_pending: cart("c_pending", "sc_shop", "pending"), c_cash: cart("c_cash", "sc_shop", "authorized", "pp_offline_sedra"), c_sys: cart("c_sys", "sc_shop", "authorized", "pp_system_default"), c_cap_cash: cart("c_cap_cash", "sc_shop", "captured", "pp_offline_sedra"), c_vend: cart("c_vend", "sc_device"), c_market: cart("c_market", "sc_market") }
  it("refuses a cart of an offline store (payment start and completion) with reason website_unpublished", async () => {
    const c = fake({ offline: ["ten_shop"], carts })
    await expect(assertCartStoreOnline(c, "c_shop")).rejects.toMatchObject({ code: "forbidden", details: { reason: "website_unpublished", code: "store_unavailable" } })
    await expect(assertCartStoreOnline(c, "c_pending", { allowPaid: true })).rejects.toMatchObject({ details: { reason: "website_unpublished" } })
    await expect(assertWebsiteTakingOrders(c, "ten_shop", "booking")).rejects.toMatchObject({ details: { reason: "website_unpublished", channel: "booking" } })
  })
  it("completes a cart already paid before the store went offline (never a charge without an order), but no new payment starts", async () => {
    const c = fake({ offline: ["ten_shop"], carts })
    await expect(assertCartStoreOnline(c, "c_paid", { allowPaid: true })).resolves.toBeUndefined()
    await expect(assertCartStoreOnline(c, "c_paid")).rejects.toMatchObject({ details: { reason: "website_unpublished" } })
  })
  it("authorized on the offline or system-default provider is not money (refused); captured still completes", async () => {
    const c = fake({ offline: ["ten_shop"], carts })
    await expect(assertCartStoreOnline(c, "c_cash", { allowPaid: true })).rejects.toMatchObject({ details: { reason: "website_unpublished" } })
    await expect(assertCartStoreOnline(c, "c_sys", { allowPaid: true })).rejects.toMatchObject({ details: { reason: "website_unpublished" } })
    await expect(assertCartStoreOnline(c, "c_cap_cash", { allowPaid: true })).resolves.toBeUndefined()
  })
  it("vending machines and other businesses are not affected; a live store passes", async () => {
    await expect(assertCartStoreOnline(fake({ offline: ["ten_shop"], carts, vends: ["c_vend"] }), "c_vend")).resolves.toBeUndefined()
    await expect(assertCartStoreOnline(fake({ offline: ["ten_shop"], carts }), "c_market")).resolves.toBeUndefined()
    await expect(assertCartStoreOnline(fake({ offline: [], carts }), "c_shop")).resolves.toBeUndefined()
    await expect(assertCartStoreOnline(fake({ offline: ["ten_shop"], carts }), "missing")).resolves.toBeUndefined()
  })
})

describe("website.unpublish / website.republish capabilities", () => {
  it("are sensitive (approval for AI), manager role like website.publish, storefront:write, with a dry-run preview", () => {
    const pub = getCapability("website.publish")!
    for (const name of ["website.unpublish", "website.republish"]) {
      const cap = getCapability(name)!
      expect(cap).toMatchObject({ action: "sensitive", scope: pub.scope, minRole: pub.minRole, tenantScoped: true })
      expect(typeof cap.preview).toBe("function")
      expect(cap.humanOnly).toBeFalsy()
    }
  })
  it("reuse the website_publish review with their own summaries (en, ar)", () => {
    const off = approvalPresentation({ capability: "website.unpublish", tenant_id: "ten_shop", input: {} })
    expect(off).toMatchObject({ kind: "website_publish", target: { type: "website", id: "ten_shop" } })
    expect(off.summary.en).toMatch(/offline/)
    expect(off.summary.ar.length).toBeGreaterThan(0)
    expect(approvalPresentation({ capability: "website.republish", tenant_id: "t", input: {} }).kind).toBe("website_publish")
  })
  it("app routes are covered by the same capabilities; the notification opens the website", () => {
    expect(ROUTE_COVERAGE["POST website/unpublish"]).toEqual({ capability: "website.unpublish" })
    expect(ROUTE_COVERAGE["POST website/republish"]).toEqual({ capability: "website.republish" })
    expect(targetOf({ type: "website_status", tenant_id: "ten_shop" })).toEqual({ kind: "website", id: "ten_shop" })
  })
})
