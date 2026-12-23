jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: jest.fn(), stockLocationIds: jest.fn() } }))
jest.mock("../delivery-option-guard", () => ({ ownedOptions: jest.fn() }))
import { judgeReturnRequest, stripCallerPrice, storeReturnRequestGuard, wantedQuantities, type ReturnRequestFacts } from "../store-return-request-guard"
import middlewares from "../../../api/middlewares"
import type { StoreOrderRow } from "../store-return-guard"

/**
 * The content of a public return request (store-return-request-guard.ts). Real PostgreSQL, real HTTP and the parallel race are in
 * integration-tests/http/store-return-request-guard.spec.ts.
 */
const res = () => {
  const r: any = { statusCode: 200, body: undefined, headersSent: false }
  r.status = (n: number) => { r.statusCode = n; return r }
  r.json = (b: any) => { r.body = b; r.headersSent = true; return r }
  r.once = jest.fn()
  return r
}
const FACTS: ReturnRequestFacts = { ownedOptions: new Map([["so_own", { vending: false }], ["so_vend", { vending: true }]]), locationIds: ["sloc_own"], available: new Map([["li_1", 2]]) }
const body = (over: any = {}) => ({ order_id: "order_1", items: [{ id: "li_1", quantity: 1 }], return_shipping: { option_id: "so_own" }, ...over })
const reason = (e: any) => e?.details?.reason ?? null

describe("judgeReturnRequest", () => {
  it("the order's own option and location with a returnable quantity passes", () => {
    expect(judgeReturnRequest(body(), FACTS)).toBeNull()
    expect(judgeReturnRequest(body({ location_id: "sloc_own" }), FACTS)).toBeNull()
    expect(judgeReturnRequest(body({ location_id: null }), FACTS)).toBeNull()
  })
  it("another business's, unknown and vending-machine options are the same refusal", () => {
    const a = judgeReturnRequest(body({ return_shipping: { option_id: "so_other_business" } }), FACTS)
    const b = judgeReturnRequest(body({ return_shipping: { option_id: "so_does_not_exist" } }), FACTS)
    const c = judgeReturnRequest(body({ return_shipping: { option_id: "so_vend" } }), FACTS)
    const d = judgeReturnRequest(body({ return_shipping: {} }), FACTS)
    for (const e of [a, b, c, d]) expect(reason(e)).toBe("return_shipping_option_invalid")
    expect(a!.message).toBe(b!.message)
  })
  it("a location of another business, an unknown one and a non-string are refused", () => {
    for (const loc of ["sloc_other", "sloc_missing", 5, {}, ["sloc_own"]]) expect([loc, reason(judgeReturnRequest(body({ location_id: loc }), FACTS))]).toEqual([loc, "return_location_invalid"])
  })
  it("quantities: over the returnable units, summed over repeated lines, and unknown lines are refused; no items is refused", () => {
    expect(reason(judgeReturnRequest(body({ items: [{ id: "li_1", quantity: 3 }] }), FACTS))).toBe("return_quantity_exceeded")
    expect(reason(judgeReturnRequest(body({ items: [{ id: "li_1", quantity: 1 }, { id: "li_1", quantity: 2 }] }), FACTS))).toBe("return_quantity_exceeded")
    expect(judgeReturnRequest(body({ items: [{ id: "li_1", quantity: 1 }, { id: "li_1", quantity: 1 }] }), FACTS)).toBeNull()
    expect(reason(judgeReturnRequest(body({ items: [{ id: "li_other", quantity: 1 }] }), FACTS))).toBe("return_item_not_in_order")
    expect(reason(judgeReturnRequest(body({ items: [] }), FACTS))).toBe("return_items_required")
    expect(reason(judgeReturnRequest(body({ items: [{ id: "li_1", quantity: 1 }] }), { ...FACTS, available: new Map([["li_1", 0]]) }))).toBe("return_quantity_exceeded")
  })
  it("wantedQuantities ignores malformed entries", () => {
    expect([...wantedQuantities([{ id: "a", quantity: 1 }, { id: "a", quantity: 2 }, { quantity: 1 }, { id: "b", quantity: "x" }, null, "z"])]).toEqual([["a", 3]])
  })
})

describe("stripCallerPrice", () => {
  it("removes the caller's price from the raw and the validated body and keeps the rest", () => {
    const req: any = { body: body({ return_shipping: { option_id: "so_own", price: 5000 } }), validatedBody: body({ return_shipping: { option_id: "so_own", price: 0 } }) }
    stripCallerPrice(req)
    expect(req.body.return_shipping).toEqual({ option_id: "so_own" })
    expect(req.validatedBody.return_shipping).toEqual({ option_id: "so_own" })
    expect(req.validatedBody.items).toHaveLength(1)
  })
  it("a request without a price or without bodies is left alone", () => {
    const req: any = { body: body() }
    stripCallerPrice(req)
    expect(req.body).toEqual(body())
    expect(() => stripCallerPrice({})).not.toThrow()
  })
})

describe("storeReturnRequestGuard (fakes)", () => {
  const ORDER: StoreOrderRow = { customer_id: "cus_1", sales_channel_id: "sc_a", status: "pending", is_draft_order: false, canceled_at: null }
  const mk = (over: any = {}) => {
    const calls: string[] = []
    const lock = jest.fn(async (_c: any, tenant: string, orderId: string, fn: () => Promise<any>) => { calls.push(`lock:${tenant}:${orderId}`); return fn() })
    const hold = jest.fn(async () => { calls.push("handler") })
    const find = jest.fn(async () => { calls.push("find"); return over.row === undefined ? ORDER : over.row })
    const facts = jest.fn(async () => { calls.push("facts"); return over.facts ?? FACTS })
    const tenantOf = jest.fn(async () => (over.tenant === undefined ? "ten_a" : over.tenant))
    const mw = storeReturnRequestGuard({ find, tenantOf, facts, lock: (over.lock ?? lock) as any, hold: hold as any })
    return { mw, calls, lock, hold, find, facts }
  }
  const req = (over: any = {}) => ({ scope: {}, auth_context: { actor_type: "customer", actor_id: "cus_1" }, publishable_key_context: { sales_channel_ids: ["sc_a"] }, body: body(), ...over })

  it("takes the canonical lock of the order's tenant, re-reads inside it, then lets Medusa's handler run", async () => {
    const t = mk()
    const next = jest.fn()
    const r = res()
    await t.mw(req() as any, r, next)
    expect(t.calls).toEqual(["find", "lock:ten_a:order_1", "find", "facts", "handler"])
    expect(t.hold).toHaveBeenCalledWith(r, next)
  })
  it("a refusal inside the lock never calls the handler and answers 400 with the reason", async () => {
    const t = mk()
    const r = res()
    await t.mw(req({ body: body({ items: [{ id: "li_1", quantity: 5 }] }) }) as any, r, jest.fn())
    expect([r.statusCode, r.body.error.details.reason, t.hold.mock.calls.length]).toEqual([400, "return_quantity_exceeded", 0])
  })
  it("another customer's, missing, cancelled order and no tenant: the same 404 and no lock", async () => {
    for (const over of [{ row: { ...ORDER, customer_id: "cus_2" } }, { row: null }, { row: { ...ORDER, canceled_at: "2026-12-01" } }, { tenant: null }]) {
      const t = mk(over)
      const r = res()
      await t.mw(req() as any, r, jest.fn())
      expect([r.statusCode, t.lock.mock.calls.length, t.hold.mock.calls.length]).toEqual([404, 0, 0])
    }
  })
  it("an order that was cancelled while the request waited for the lock is refused 404 and the handler never runs", async () => {
    let n = 0
    const t = mk()
    t.find.mockImplementation(async () => (++n === 1 ? ORDER : { ...ORDER, canceled_at: "2026-12-23", status: "canceled" }))
    const r = res()
    await t.mw(req() as any, r, jest.fn())
    expect([r.statusCode, t.hold.mock.calls.length]).toEqual([404, 0])
  })
  it("a lock timeout is passed through as the retryable error and the handler never runs", async () => {
    const { FouladError } = require("../errors")
    const t = mk({ lock: jest.fn(async () => { throw new FouladError("conflict", "Another refund of this payment is in progress. Try again in a moment", { reason: "refund_in_progress", retryable: true }) }) })
    const r = res()
    await t.mw(req() as any, r, jest.fn())
    expect([r.statusCode, r.body.error.details.reason, t.hold.mock.calls.length]).toEqual([409, "refund_in_progress", 0])
  })
  it("the caller's price is gone when the handler runs", async () => {
    const t = mk()
    const rq: any = req({ body: body({ return_shipping: { option_id: "so_own", price: 5000 } }) })
    rq.validatedBody = { ...rq.body }
    await t.mw(rq, res(), jest.fn())
    expect(rq.body.return_shipping.price).toBeUndefined()
    expect(rq.validatedBody.return_shipping.price).toBeUndefined()
  })
  it("anonymous or a non-customer actor is refused before any read", async () => {
    const t = mk()
    const r = res()
    await t.mw(req({ auth_context: undefined }) as any, r, jest.fn())
    expect([r.statusCode, t.find.mock.calls.length]).toEqual([404, 0])
  })
})

describe("registration", () => {
  it("the request guard is its own route entry after the owner guard entry and before the phone-session gate", () => {
    const routes: any[] = (middlewares as any).routes
    const owner = routes.findIndex((r) => r.matcher === "/store/returns" && r.middlewares?.some((m: any) => m.name === "storeReturnOwnerGuardMiddleware"))
    const reqIdx = routes.findIndex((r) => r.matcher === "/store/returns" && r.middlewares?.some((m: any) => m.name === "storeReturnRequestGuardMiddleware"))
    const phone = routes.findIndex((r, i) => i > reqIdx && r.matcher === "/store/returns" && r.middlewares?.some((m: any) => m.name !== "storeReturnRequestGuardMiddleware" && m.name !== "storeReturnOwnerGuardMiddleware"))
    expect(owner).toBeGreaterThanOrEqual(0)
    expect(reqIdx).toBe(owner + 1)
    expect(phone).toBeGreaterThan(reqIdx)
  })
})
