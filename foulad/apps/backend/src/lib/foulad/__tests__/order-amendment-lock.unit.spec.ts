jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../order-credit-lock", () => ({ withOrderCreditLock: jest.fn() }))
jest.mock("../http", () => ({ sendError: jest.fn() }))
import { EventEmitter } from "node:events"
import { ORDER_AMENDMENT_ROUTES, holdUntilResponseEnds } from "../order-amendment-lock"

const fakeRes = () => Object.assign(new EventEmitter(), { writableFinished: false, writableEnded: false })

describe("holdUntilResponseEnds", () => {
  it("holds until the response finishes, after the downstream chain started", async () => {
    const res = fakeRes()
    const start = jest.fn()
    let done = false
    const p = holdUntilResponseEnds(res, start).then(() => { done = true })
    await new Promise((r) => setTimeout(r, 20))
    expect(start).toHaveBeenCalledTimes(1)
    expect(done).toBe(false)
    res.emit("finish")
    await p
    expect(done).toBe(true)
  })

  it("a client that went away mid-request releases after the grace, not at once", async () => {
    const res = fakeRes()
    let done = false
    const p = holdUntilResponseEnds(res, () => undefined, { closeGraceMs: 80, maxHoldMs: 5000 }).then(() => { done = true })
    res.emit("close")
    await new Promise((r) => setTimeout(r, 30))
    expect(done).toBe(false)
    await p
    expect(done).toBe(true)
  })

  it("a close of a finished response releases at once", async () => {
    const res = Object.assign(fakeRes(), { writableEnded: true })
    const p = holdUntilResponseEnds(res, () => undefined, { closeGraceMs: 60_000, maxHoldMs: 60_000 })
    res.emit("close")
    await p
  })

  it("never holds longer than the maximum", async () => {
    await holdUntilResponseEnds(fakeRes(), () => undefined, { closeGraceMs: 60_000, maxHoldMs: 50 })
  })

  it("a throwing chain releases the hold and surfaces an error", async () => {
    await expect(holdUntilResponseEnds(fakeRes(), () => { throw new Error("x") })).rejects.toThrow("amendment_chain_failed")
  })
})

describe("ORDER_AMENDMENT_ROUTES", () => {
  it("covers the order-changing Admin routes, only unsafe methods, each with a reason", () => {
    const keys = ORDER_AMENDMENT_ROUTES.flatMap((r) => r.methods.map((m) => `${m} ${r.matcher}`))
    for (const k of ["POST /admin/order-edits/:id/confirm", "POST /admin/orders/:id/cancel", "POST /admin/returns/:id/receive/confirm", "POST /admin/payments/:id/refund", "POST /admin/draft-orders/:id/edit/confirm", "POST /admin/payment-collections"]) expect(keys).toContain(k)
    expect(new Set(keys).size).toBe(keys.length)
    for (const r of ORDER_AMENDMENT_ROUTES) { expect(r.why.length).toBeGreaterThan(5); expect(r.methods.every((m) => m === "POST" || m === "DELETE")).toBe(true) }
  })
})
