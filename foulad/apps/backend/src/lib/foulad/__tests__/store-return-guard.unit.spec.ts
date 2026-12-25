import fs from "fs"
import path from "path"

import { asksToReceive, forbiddenReturnField, mayRequestReturn, quantityRefusal, returnableQuantity, returnOptionRefusal, storeReturnInLockGuard, storeReturnOwnerGuard, storeReturnRefuseReceiveNow, storeReturnRequestShape, type ReturnLineFacts, type StoreOrderRow } from "../store-return-guard"
import middlewares from "../../../api/middlewares"
import { PHONE_GATED } from "../../../api/middlewares"

/**
 * Storefront return requests (store-return-guard.ts): receive_now is refused on every public route that can accept it, only the
 * signed-in owner of an order at the storefront's own business can request a return, and every other case is the same opaque 404.
 * The real HTTP behaviour (real PostgreSQL) is in integration-tests/http/store-return-security.spec.ts.
 */

const res = () => {
  const r: any = { statusCode: 200, body: undefined }
  r.status = (n: number) => { r.statusCode = n; return r }
  r.json = (b: any) => { r.body = b; return r }
  return r
}
const ORDER: StoreOrderRow = { customer_id: "cus_1", sales_channel_id: "sc_a", status: "pending", is_draft_order: false, canceled_at: null }

describe("receive_now is refused on the public route (main's #433 cases and this PR's)", () => {
  it.each([true, "true", "false", "", 1, 0, [], [true], [false], {}])("refuses receive_now = %p", (v) => {
    expect(asksToReceive({ receive_now: v })).toBe(true)
  })

  it.each([{}, { receive_now: false }, { receive_now: null }, { receive_now: undefined }, undefined, null, "receive_now=true"])("leaves %p to Medusa", (body) => {
    expect(asksToReceive(body)).toBe(false)
  })

  it("answers 403 receive_not_allowed without calling the next handler or resolving anything", () => {
    const r = res()
    const next = jest.fn()
    const scope = { resolve: jest.fn() }
    storeReturnRefuseReceiveNow({ body: { order_id: "order_1", receive_now: true }, scope } as any, r, next)
    expect([r.statusCode, r.body.error.details.reason, next.mock.calls.length]).toEqual([403, "receive_not_allowed", 0])
    expect(scope.resolve).not.toHaveBeenCalled()
  })
  it("a request without receive_now goes on", () => {
    const next = jest.fn()
    storeReturnRefuseReceiveNow({ body: { order_id: "order_1" } } as any, res(), next)
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe("mayRequestReturn: owner, storefront business, placed order", () => {
  it("the owner's placed order at the key's channel", () => expect(mayRequestReturn(ORDER, "cus_1", ["sc_x", "sc_a"])).toBe(true))
  it("another customer's order, a guest order, a missing order", () => {
    expect(mayRequestReturn(ORDER, "cus_2", ["sc_a"])).toBe(false)
    expect(mayRequestReturn({ ...ORDER, customer_id: null }, "cus_1", ["sc_a"])).toBe(false)
    expect(mayRequestReturn(null, "cus_1", ["sc_a"])).toBe(false)
    expect(mayRequestReturn(ORDER, "", ["sc_a"])).toBe(false)
  })
  it("another business's order (not in the key's channels), no channel, no key channels", () => {
    expect(mayRequestReturn({ ...ORDER, sales_channel_id: "sc_b" }, "cus_1", ["sc_a"])).toBe(false)
    expect(mayRequestReturn({ ...ORDER, sales_channel_id: null }, "cus_1", ["sc_a"])).toBe(false)
    expect(mayRequestReturn(ORDER, "cus_1", [])).toBe(false)
  })
  it("cancelled and draft orders", () => {
    expect(mayRequestReturn({ ...ORDER, status: "canceled" }, "cus_1", ["sc_a"])).toBe(false)
    expect(mayRequestReturn({ ...ORDER, canceled_at: "2026-12-01" }, "cus_1", ["sc_a"])).toBe(false)
    expect(mayRequestReturn({ ...ORDER, is_draft_order: true }, "cus_1", ["sc_a"])).toBe(false)
    expect(mayRequestReturn({ ...ORDER, status: "draft" }, "cus_1", ["sc_a"])).toBe(false)
  })
})

describe("storeReturnOwnerGuard (fakes)", () => {
  const run = async (req: any, row: StoreOrderRow | null = ORDER) => {
    const r = res()
    const next = jest.fn()
    const find = jest.fn(async () => row)
    await storeReturnOwnerGuard({ find })(req, r, next)
    return { r, next, find }
  }
  const base = (over: any = {}) => ({ scope: {}, auth_context: { actor_type: "customer", actor_id: "cus_1" }, publishable_key_context: { sales_channel_ids: ["sc_a"] }, body: { order_id: "order_1" }, ...over })

  it("the owner passes", async () => expect((await run(base())).next).toHaveBeenCalledTimes(1))
  it("anonymous, a non-customer actor and a missing actor id are refused 401 before any lookup", async () => {
    for (const ac of [undefined, { actor_type: "user", actor_id: "user_1" }, { actor_type: "customer" }]) {
      const { r, next, find } = await run(base({ auth_context: ac }))
      expect([r.statusCode, next.mock.calls.length, find.mock.calls.length]).toEqual([401, 0, 0])
    }
  })
  it("another customer's order, another business's order and a missing order are the SAME 404 body", async () => {
    const bodies: any[] = []
    for (const row of [{ ...ORDER, customer_id: "cus_2" }, { ...ORDER, sales_channel_id: "sc_b" }, null]) {
      const { r, next } = await run(base(), row)
      expect([r.statusCode, next.mock.calls.length]).toEqual([404, 0])
      bodies.push(r.body)
    }
    expect(bodies[1]).toEqual(bodies[0])
    expect(bodies[2]).toEqual(bodies[0])
  })
  it("no key channel or no usable order id: the same 404, no lookup", async () => {
    for (const over of [{ publishable_key_context: undefined }, { publishable_key_context: { sales_channel_ids: [] } }, { body: {} }, { body: { order_id: 5 } }, { body: undefined }]) {
      const { r, next, find } = await run(base(over))
      expect([JSON.stringify(over), r.statusCode, next.mock.calls.length, find.mock.calls.length]).toEqual([JSON.stringify(over), 404, 0, 0])
    }
  })
})

describe("registration and route coverage", () => {
  const routes: any[] = (middlewares as any).routes
  it("POST /store/returns: refuse receive_now (main, #433), then authenticate, revoked-token guard, owner guard, in that order, before the phone-session gate", () => {
    const refuse = routes.findIndex((r) => r.matcher === "/store/returns" && r.methods?.includes("POST") && r.middlewares?.some((m: any) => m.name === "storeReturnRefuseReceiveNow"))
    expect(refuse).toBeGreaterThanOrEqual(0)
    expect(routes[refuse].middlewares.map((m: any) => m.name)).toEqual(["storeReturnRefuseReceiveNow"]) // one refusal, one entry
    expect(routes.filter((r) => r.middlewares?.some((m: any) => m.name === "storeReturnRefuseReceiveNow"))).toHaveLength(1)
    const i = routes.findIndex((r) => r.matcher === "/store/returns" && r.methods?.includes("POST") && r.middlewares?.some((m: any) => m.name === "storeReturnOwnerGuardMiddleware"))
    expect(i).toBeGreaterThan(refuse) // the refusal runs before authentication
    const names = routes[i].middlewares.map((m: any) => m.name)
    expect(names[names.length - 1]).toBe("storeReturnOwnerGuardMiddleware")
    expect(names).toHaveLength(3)
    const others = routes.map((r, j) => (j !== i && j !== refuse && r.matcher === "/store/returns" ? j : -1)).filter((j) => j >= 0)
    expect(others.length).toBeGreaterThan(0) // the phone-session gate entry
    expect(others.every((j) => j > i)).toBe(true)
    expect(PHONE_GATED.some(([m, methods]) => m === "/store/returns" && methods.includes("POST"))).toBe(true)
  })

  /** Guard for Medusa upgrades: every installed Medusa route that accepts `receive_now` must be one this application closes. */
  it("the only installed Medusa store route that accepts receive_now is POST /store/returns, and no admin route is reachable by a customer", () => {
    const API = path.join(path.dirname(require.resolve("@medusajs/medusa/package.json")), "dist/api")
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]))
    const store = walk(path.join(API, "store")).filter((f) => f.endsWith(".js") && fs.readFileSync(f, "utf8").includes("receive_now")).map((f) => path.relative(path.join(API, "store"), f).split(path.sep)[0])
    expect([...new Set(store)]).toEqual(["returns"])
    // Receipt routes live under /admin (platformAdminGuard on "/admin*"); the guard is registered ahead of everything else for them.
    const guard = routes.findIndex((r) => r.matcher === "/admin*")
    expect(guard).toBeGreaterThanOrEqual(0)
    expect(routes.slice(0, guard).every((r) => !String(r.matcher).startsWith("/admin"))).toBe(true)
  })
})

describe("caller-controlled money and location are refused, never ignored (storeReturnRequestShape)", () => {
  const ok = { order_id: "order_1", items: [{ id: "item_1", quantity: 1, reason_id: "rr_1", note: "x" }], return_shipping: { option_id: "so_1" }, note: "n" }
  it("the documented customer input is accepted (receive_now false/null/absent are handled by the earlier refusal)", () => {
    for (const b of [ok, { ...ok, receive_now: false }, { ...ok, location_id: null }, { ...ok, location_id: undefined }]) expect(forbiddenReturnField(b)).toBeNull()
  })
  it.each([
    ["return_shipping.price", { ...ok, return_shipping: { option_id: "so_1", price: 5000 } }],
    ["return_shipping.price (zero waives the fee)", { ...ok, return_shipping: { option_id: "so_1", price: 0 } }],
    ["return_shipping.price (negative)", { ...ok, return_shipping: { option_id: "so_1", price: -5 } }],
    ["location_id", { ...ok, location_id: "sloc_other_business" }],
    ["location_id (empty string)", { ...ok, location_id: "" }],
    ["refund_amount", { ...ok, refund_amount: 9999 }],
    ["created_by", { ...ok, created_by: "user_x" }],
    ["additional_data", { ...ok, additional_data: {} }],
    ["return_shipping.custom_amount", { ...ok, return_shipping: { option_id: "so_1", custom_amount: 0 } }],
    ["return_shipping.labels", { ...ok, return_shipping: { option_id: "so_1", labels: [] } }],
    ["items[0].unit_price", { ...ok, items: [{ id: "i", quantity: 1, unit_price: 0 }] }],
    ["items[0].custom_price", { ...ok, items: [{ id: "i", quantity: 1, custom_price: 0 }] }],
    ["metadata", { ...ok, metadata: { a: 1 } }],
  ])("%s is refused", (field, body) => {
    expect(forbiddenReturnField(body)).toBe(field.split(" ")[0])
    const r = res(); const next = jest.fn()
    storeReturnRequestShape({ body } as any, r, next)
    expect([r.statusCode, r.body.error.details.reason, r.body.error.details.field, next.mock.calls.length]).toEqual([400, "return_field_not_allowed", field.split(" ")[0], 0])
    expect(JSON.stringify(r.body)).not.toContain("5000")
  })
  it("a body that is not an object is left to Medusa's validator", () => {
    for (const b of [undefined, null, "x", [], 5]) expect(forbiddenReturnField(b)).toBeNull()
  })
})

describe("the return shipping option must be the ORDER'S business's own return option (returnOptionRefusal)", () => {
  const opt = { exists: true, is_return: true, enabled: true, location_id: "sloc_a" }
  const loc = { in_business: true, in_order_channel: true }
  it("the business's own, enabled return option on a location of the order's channel", () => expect(returnOptionRefusal(opt, loc)).toBeNull())
  it("a missing option, another business's, another channel's, a delivery option, a disabled option, an option with no location", () => {
    expect(returnOptionRefusal({ ...opt, exists: false }, loc)).toBe("not_found")
    expect(returnOptionRefusal(opt, { ...loc, in_business: false })).toBe("other_business")
    expect(returnOptionRefusal(opt, { ...loc, in_order_channel: false })).toBe("other_channel")
    expect(returnOptionRefusal({ ...opt, is_return: false }, loc)).toBe("not_return_option")
    expect(returnOptionRefusal({ ...opt, enabled: false }, loc)).toBe("disabled")
    expect(returnOptionRefusal({ ...opt, location_id: null }, null)).toBe("no_location")
    expect(returnOptionRefusal(opt, null)).toBe("no_location")
  })
  it("a vending machine location's option is not for a storefront return", () => expect(returnOptionRefusal(opt, { ...loc, vending: true })).toBe("vending_machine"))
})

describe("returnable quantity (Medusa's own rule, re-read inside the lock)", () => {
  const line = (over: Partial<ReturnLineFacts> = {}): ReturnLineFacts => ({ id: "item_1", fulfilled: "2", requested: "0", received: "0", dismissed: "0", ...over })
  it("fulfilled - (requested + received + dismissed)", () => {
    expect(returnableQuantity(line())).toBe("2")
    expect(returnableQuantity(line({ requested: "1" }))).toBe("1")
    expect(returnableQuantity(line({ requested: "1", received: "0.5", dismissed: "0.5" }))).toBe("0")
  })
  it("within, equal to and over the returnable quantity; duplicates are summed; unknown and malformed lines", () => {
    expect(quantityRefusal([{ id: "item_1", quantity: 2 }], [line()])).toBeNull()
    expect(quantityRefusal([{ id: "item_1", quantity: 3 }], [line()])).toMatchObject({ cause: "quantity_exceeds_returnable", requested: "3", returnable: "2" })
    expect(quantityRefusal([{ id: "item_1", quantity: 1 }], [line({ requested: "2" })])).toMatchObject({ cause: "quantity_exceeds_returnable", returnable: "0" })
    expect(quantityRefusal([{ id: "item_1", quantity: 1 }, { id: "item_1", quantity: 2 }], [line()])).toMatchObject({ cause: "quantity_exceeds_returnable", requested: "3" })
    expect(quantityRefusal([{ id: "nope", quantity: 1 }], [line()])).toMatchObject({ cause: "item_not_in_order" })
    for (const q of [0, -1, NaN, "1", null]) expect(quantityRefusal([{ id: "item_1", quantity: q }], [line()])).toMatchObject({ cause: "invalid_quantity" })
    expect(quantityRefusal([], [line()])).toMatchObject({ cause: "no_items" })
    expect(quantityRefusal(undefined, [line()])).toBeNull() // a malformed list is Medusa's validator's answer
  })
})

describe("storeReturnInLockGuard (fakes): everything is checked before Medusa's handler, a late refusal is compensated before it is sent", () => {
  const ORDER_ROW = { customer_id: "cus_1", sales_channel_id: "sc_a", status: "pending", is_draft_order: false, canceled_at: null }
  const GOOD_OPT = { option: { exists: true, is_return: true, enabled: true, location_id: "sloc_a" }, loc: { in_business: true, in_order_channel: true } }
  const lineOf = (over: any = {}) => ({ id: "item_1", fulfilled: "1", requested: "0", received: "0", dismissed: "0", ...over })
  const mkRes = () => {
    const r: any = { statusCode: 200, body: undefined, ended: false, log: [] as string[] }
    r.end = jest.fn((..._a: any[]) => { r.ended = true; r.log.push("end") })
    r.status = (n: number) => { r.statusCode = n; return r }
    r.json = (b: any) => { r.body = b; r.end(); return r }
    return r
  }
  const mk = (over: any = {}) => {
    const compensate = jest.fn(async () => ["ordsm_orphan"])
    const mw = storeReturnInLockGuard({ orderFacts: async () => over.order === undefined ? ORDER_ROW : over.order, tenantOf: async () => (over.tenant === undefined ? "ten_a" : over.tenant), optionFacts: async () => over.option ?? GOOD_OPT, lines: async () => over.lines ?? [lineOf()], compensate })
    return { mw, compensate }
  }
  const body = (over: any = {}) => ({ order_id: "order_1", items: [{ id: "item_1", quantity: 1 }], return_shipping: { option_id: "so_1" }, ...over })
  const run = async (m: ReturnType<typeof mk>, b: any = body()) => { const r = mkRes(); const next = jest.fn(); await m.mw({ scope: {}, body: b } as any, r, next); return { r, next } }

  it("the valid request goes on to Medusa's handler", async () => { const { r, next } = await run(mk()); expect([next.mock.calls.length, r.statusCode]).toEqual([1, 200]) })

  it.each([
    ["another business's / another channel's / non-return / disabled option (one answer)", { option: { option: GOOD_OPT.option, loc: { in_business: false, in_order_channel: true } } }, body(), 400, "return_shipping_option_unavailable"],
    ["a missing option", { option: { option: { ...GOOD_OPT.option, exists: false }, loc: null } }, body(), 400, "return_shipping_option_unavailable"],
    ["no option id", {}, body({ return_shipping: {} }), 400, "return_shipping_option_unavailable"],
    ["more than is returnable", { lines: [lineOf({ requested: "1" })] }, body(), 409, "return_quantity_exceeds_returnable"],
    ["an item that is not on the order", { lines: [lineOf({ id: "other" })] }, body(), 400, "return_item_not_in_order"],
    ["an order of no business", { tenant: null }, body(), 404, undefined],
    ["a missing order", { order: null }, body(), 404, undefined],
  ])("%s is refused before the handler", async (_n, over, b, status, reason) => {
    const m = mk(over as any)
    const { r, next } = await run(m, b as any)
    expect([r.statusCode, r.body.error.details?.reason, next.mock.calls.length, m.compensate.mock.calls.length]).toEqual([status, reason, 0, 0])
  })

  it("a refusal after Medusa wrote its shipping method (a 4xx/5xx answer) is held until the orphan shipping method is removed", async () => {
    const m = mk()
    const r = mkRes()
    const order: string[] = []
    m.compensate.mockImplementation(async () => { order.push("compensate"); await new Promise((x) => setTimeout(x, 20)); order.push("compensated"); return [] })
    r.end = jest.fn(() => { order.push("end") })
    await m.mw({ scope: {}, body: body() } as any, r, () => { r.status(400); r.end() })
    await new Promise((x) => setTimeout(x, 60))
    expect(order).toEqual(["compensate", "compensated", "end"])
  })
  it("a successful answer is not delayed and nothing is compensated", async () => {
    const m = mk()
    const r = mkRes()
    await m.mw({ scope: {}, body: body() } as any, r, () => { r.status(200); r.end() })
    expect([r.ended, m.compensate.mock.calls.length]).toEqual([true, 0])
  })
  it("a failing compensation does not swallow the answer", async () => {
    const m = mk()
    m.compensate.mockRejectedValue(new Error("db"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    const r = mkRes()
    await m.mw({ scope: {}, body: body() } as any, r, () => { r.status(500); r.end() })
    await new Promise((x) => setTimeout(x, 20))
    spy.mockRestore()
    expect(r.ended).toBe(true)
  })
})

describe("registration: the order of the whole POST /store/returns chain", () => {
  it("refuse receive_now -> authenticate + revoked + ownership (404) -> caller fields -> order lock -> in-lock checks -> Medusa's handler", () => {
    const routes: any[] = (middlewares as any).routes
    const at = (name: string) => routes.findIndex((r) => r.matcher === "/store/returns" && r.methods?.includes("POST") && r.middlewares?.some((m: any) => m.name === name))
    const refuse = at("storeReturnRefuseReceiveNow"), owner = at("storeReturnOwnerGuardMiddleware"), lock = at("orderMutationLockMiddleware")
    expect(refuse).toBeGreaterThanOrEqual(0)
    expect(owner).toBeGreaterThan(refuse)
    expect(lock).toBeGreaterThan(owner)
    expect(routes[lock].middlewares.map((m: any) => m.name)).toEqual(["storeReturnRequestShape", "orderMutationLockMiddleware", "storeReturnInLockGuardMiddleware"])
    expect(routes.filter((r) => r.middlewares?.some((m: any) => m.name === "orderMutationLockMiddleware") && r.matcher === "/store/returns")).toHaveLength(1)
  })
})
