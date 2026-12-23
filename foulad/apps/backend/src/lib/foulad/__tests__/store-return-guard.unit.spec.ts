import fs from "fs"
import path from "path"

import { asksToReceive, mayRequestReturn, storeReturnOwnerGuard, storeReturnRefuseReceiveNow, type StoreOrderRow } from "../store-return-guard"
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

describe("receive_now is refused on the public route", () => {
  it("any value other than absent, null or false asks to receive", () => {
    for (const v of [true, "true", 1, "false", 0, "", {}, []]) expect([v, asksToReceive({ receive_now: v })]).toEqual([v, true])
    for (const body of [undefined, null, {}, { receive_now: false }, { receive_now: null }]) expect([body, asksToReceive(body)]).toEqual([body, false])
  })
  it("answers 403 receive_not_allowed and never calls next", () => {
    const r = res()
    const next = jest.fn()
    storeReturnRefuseReceiveNow({ body: { order_id: "order_1", receive_now: true } } as any, r, next)
    expect([r.statusCode, r.body.error.details.reason, next.mock.calls.length]).toEqual([403, "receive_not_allowed", 0])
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
  it("POST /store/returns: refuse receive_now, authenticate, revoked-token guard, owner guard, in that order, before the phone-session gate", () => {
    const i = routes.findIndex((r) => r.matcher === "/store/returns" && r.methods?.includes("POST") && r.middlewares?.some((m: any) => m.name === "storeReturnRefuseReceiveNow"))
    expect(i).toBeGreaterThanOrEqual(0)
    const names = routes[i].middlewares.map((m: any) => m.name)
    expect(names[0]).toBe("storeReturnRefuseReceiveNow")
    expect(names[names.length - 1]).toBe("storeReturnOwnerGuardMiddleware")
    expect(names).toHaveLength(4)
    const others = routes.map((r, j) => (j !== i && r.matcher === "/store/returns" ? j : -1)).filter((j) => j >= 0)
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

describe("store return guard: receive_now", () => {
  it.each([true, "true", "false", "", 1, 0, [], [true], [false], {}])("refuses receive_now = %p", (v) => {
    expect(asksToReceive({ receive_now: v })).toBe(true)
  })

  it.each([{}, { receive_now: false }, { receive_now: null }, { receive_now: undefined }, undefined, null, "receive_now=true"])(
    "leaves %p to Medusa",
    (body) => {
      expect(asksToReceive(body)).toBe(false)
    }
  )

  it("answers 403 receive_not_allowed without calling the next handler or resolving anything", () => {
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), setHeader: jest.fn() }
    const next = jest.fn()
    const scope = { resolve: jest.fn() }
    storeReturnRefuseReceiveNow({ body: { receive_now: true }, scope } as any, res, next)
    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json.mock.calls[0][0].error.details.reason).toBe("receive_not_allowed")
    expect(next).not.toHaveBeenCalled()
    expect(scope.resolve).not.toHaveBeenCalled()
  })
})
