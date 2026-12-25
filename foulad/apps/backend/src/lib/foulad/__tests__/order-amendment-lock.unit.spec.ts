jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../order-credit-lock", () => ({ withOrderCreditLock: jest.fn() }))
jest.mock("../http", () => ({ sendError: jest.fn() }))
import { ORDER_MUTATION_LOCKS } from "../order-mutation-lock"
import { ADDITIONAL_AMENDMENT_ROUTES, amendmentRoutes } from "../order-amendment-lock"

describe("order amendment routes (added to order-mutation-lock.ts)", () => {
  const key = (r: { matcher: string; methods: string[] }) => r.methods.map((m) => `${m} ${r.matcher}`)
  it("never repeats a route the base table locks (no double wrapper)", () => {
    const base = new Set(ORDER_MUTATION_LOCKS.flatMap(key))
    for (const k of amendmentRoutes().flatMap(key)) expect(base.has(k)).toBe(false)
  })
  it("covers the order edit, draft edit, cancel and abandon steps the base table lacks", () => {
    const all = new Set(amendmentRoutes().flatMap(key))
    for (const k of ["POST /admin/order-edits/:id/request", "DELETE /admin/order-edits/:id", "POST /admin/draft-orders/:id/edit/confirm", "POST /admin/returns/:id/cancel", "POST /admin/claims/:id/cancel", "POST /admin/exchanges/:id/cancel", "DELETE /admin/returns/:id/request", "POST /admin/payment-collections", "POST /admin/orders/:id/fulfillments"]) expect(all.has(k)).toBe(true)
  })
  it("each route has a reason, only POST or DELETE, and no duplicates", () => {
    const keys = ADDITIONAL_AMENDMENT_ROUTES.flatMap(key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const r of ADDITIONAL_AMENDMENT_ROUTES) { expect(r.why.length).toBeGreaterThan(5); expect(r.methods.every((m) => m === "POST" || m === "DELETE")).toBe(true) }
  })
})
