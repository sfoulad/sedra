jest.mock("../../../links/tenant-product", () => ({ __esModule: true, default: {} }))
jest.mock("../../../links/tenant-sales-channel", () => ({ __esModule: true, default: {} }))
jest.mock("../../../links/tenant-stock-location", () => ({ __esModule: true, default: {} }))
jest.mock("../../../links/tenant-customer", () => ({ __esModule: true, default: {} }))
jest.mock("../../../links/tenant-api-key", () => ({ __esModule: true, default: {} }))
jest.mock("../../../links/tenant-promotion", () => ({ __esModule: true, default: {} }))
jest.mock("../../../links/tenant-product-category", () => ({ __esModule: true, default: {} }))
jest.mock("../../../links/vendor-product", () => ({ __esModule: true, default: {} }))
import { vendorOrderShares } from "../scope"
import { MARKETPLACE_MODULE } from "../../../modules/marketplace"

/** S1/S3: a vendor's order shares are read in capped, de-duplicated pages; the map says when the cap was reached. */
const ctxWith = (listVendorOrders: jest.Mock) => ({ tenantId: "ten_1", vendorId: "ven_1", container: { resolve: (k: string) => (k === MARKETPLACE_MODULE ? { listVendorOrders } : {}) } as any })

describe("vendorOrderShares", () => {
  it("is null for a caller without a vendor seat and reads nothing", async () => {
    const f = jest.fn()
    expect(await vendorOrderShares({ ...ctxWith(f), vendorId: null })).toBeNull()
    expect(f).not.toHaveBeenCalled()
  })
  it("pages in 1000s, de-duplicates a share returned twice while new shares arrive, and is not truncated", async () => {
    const f = jest.fn()
      .mockResolvedValueOnce(Array.from({ length: 1000 }, (_, i) => ({ id: `s${i}`, order_id: `o${i}` })))
      .mockResolvedValueOnce([{ id: "s999", order_id: "o999" }, { id: "s1000", order_id: "o1000" }])
    const m = await vendorOrderShares(ctxWith(f))
    expect(m!.size).toBe(1001)
    expect(m!.truncated).toBe(false)
    expect(f.mock.calls.map((c) => [c[1].skip, c[1].take])).toEqual([[0, 1000], [1000, 1000]])
    expect(f.mock.calls[0][1].order).toEqual({ created_at: "DESC", id: "DESC" })
  })
  it("stops at the row cap and says so", async () => {
    let n = 0
    const f = jest.fn(async (_f: any, o: any) => Array.from({ length: o.take }, () => ({ id: `s${n}`, order_id: `o${n++}` })))
    const m = await vendorOrderShares(ctxWith(f as any))
    expect(m!.truncated).toBe(true)
    expect(f.mock.calls.length).toBeLessThanOrEqual(21)
  })
})
