import fs from "fs"
import path from "path"
import { EventEmitter } from "events"

jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: async (_c: any, sc: string) => (sc === "sc_none" ? null : "ten_a") } }))
import { ORDER_MUTATION_LOCKS, orderMutationLock, resolveOrderLock } from "../order-mutation-lock"
import middlewares from "../../../api/middlewares"
import { WORKFLOW_EXECUTION_MATCHER, WORKFLOW_EXECUTION_REFUSED_METHODS, WORKFLOW_EXECUTION_ROUTE } from "../workflow-execution-guard"

/**
 * Medusa's own order mutation routes take the canonical per-order credit lock (order-mutation-lock.ts). These tests pin:
 *  - the route table against the INSTALLED Medusa routes (an upgrade that adds a money or commit route fails here until it is classified),
 *  - that api/middlewares.ts registers every locked route,
 *  - the middleware semantics with fakes (the real Postgres behaviour is in integration-tests/http/order-mutation-lock.spec.ts).
 */

const API = path.join(path.dirname(require.resolve("@medusajs/medusa/package.json")), "dist/api")
const DIRS = ["admin/orders", "admin/order-edits", "admin/returns", "admin/claims", "admin/exchanges", "admin/payments", "admin/payment-collections", "admin/draft-orders", "admin/order-changes", "admin/fulfillments", "store/orders", "store/returns", "store/payment-collections", "admin/workflows-executions"]
const routeFiles = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? routeFiles(path.join(dir, d.name)) : d.name === "route.js" ? [path.join(dir, d.name)] : [])) : [])
const toPath = (f: string) => "/" + path.relative(API, path.dirname(f)).split(path.sep).map((s) => s.replace(/^\[(.+)\]$/, ":$1")).join("/")
const methodsOf = (f: string) => [...new Set([...fs.readFileSync(f, "utf8").matchAll(/exports\.(GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]))].filter((m) => m !== "GET")

/** Routes that are REFUSED wholesale (workflow-execution-guard.ts): they can run any order or payment workflow, and the order is not in the path, so they cannot be locked. */
const isRefused = (p: string) => WORKFLOW_EXECUTION_ROUTE.test(p)

/** Mutating Medusa routes that are NOT locked, with the reason. A route must be locked or match one of these. */
const NOT_LOCKED: Array<[RegExp, string]> = [
  [/^\/admin\/(returns|claims|exchanges|order-edits|draft-orders)\/:id\/(.*\/)?(items|request-items|receive-items|dismiss-items|claim-items|shipping-method|shipping-methods|promotions)(\/.*)?$/, "builds an order change (nothing is committed or moved until the confirm route, which is locked)"],
  [/^\/admin\/draft-orders(\/|$)/, "draft orders have no invoice and no payment; converting one creates a new order"],
  [/^\/admin\/(returns|claims|exchanges)$/, "begins an order change (no commit)"],
  [/^\/admin\/order-edits$/, "begins an order edit (no commit)"],
  [/^\/admin\/order-edits\/:id(\/request)?$/, "cancels or requests an edit (no money, no commit)"],
  [/^\/admin\/(returns|claims|exchanges)\/:id\/(cancel|receive)$/, "cancels or begins an order change (no money, no commit)"],
  [/^\/admin\/(returns|claims|exchanges)\/:id$/, "updates a change's metadata"],
  [/^\/admin\/order-changes\/:id$/, "updates an order change's metadata or internal note"],
  [/^\/admin\/orders\/:id$/, "updates order fields (email, address, metadata); no money"],
  [/^\/admin\/orders\/:id\/(archive|complete)$/, "order status only; no money"],
  [/^\/admin\/orders\/:id\/transfer(\/cancel|\/guest)?$/, "changes the owning customer; no money"],
  [/^\/admin\/orders\/:id\/fulfillments(\/.*)?$/, "stock and shipment state; no money (fulfillment cancel releases stock, never money)"],
  [/^\/admin\/orders\/export$/, "read-only export"],
  [/^\/admin\/fulfillments(\/.*)?$/, "stock and shipment state; no money"],
  [/^\/admin\/payment-collections$/, "creates a pending order payment collection (no payment, no money)"],
  [/^\/admin\/payment-collections\/:id$/, "deletes a pending payment collection that holds no payment"],
  [/^\/admin\/payment-collections\/:id\/payment-sessions$/, "creates a payment session (no money until authorized or captured, both locked or at checkout)"],
  [/^\/store\/orders\/:id\/transfer\//, "changes the owning customer; no money"],
  [/^\/store\/payment-collections(\/.*)?$/, "cart checkout payment sessions: no order exists yet (the order is created by the cart completion)"],
]

describe("order mutation locks: the route table against the installed Medusa routes", () => {
  const found = DIRS.flatMap((d) => routeFiles(path.join(API, d)).map((f) => ({ path: toPath(f), methods: methodsOf(f) }))).filter((r) => r.methods.length)

  it("sees the installed routes (the walk is not empty)", () => {
    expect(found.length).toBeGreaterThan(60)
    for (const r of ORDER_MUTATION_LOCKS) expect(found.map((f) => f.path)).toContain(r.matcher)
  })

  it("every mutating order/payment route is locked or classified as not moving money or committing a change", () => {
    const locked = new Set(ORDER_MUTATION_LOCKS.map((r) => r.matcher))
    const unclassified = found.filter((r) => !locked.has(r.path) && !isRefused(r.path) && !NOT_LOCKED.some(([re]) => re.test(r.path))).map((r) => `${r.methods.join("|")} ${r.path}`)
    expect(unclassified).toEqual([])
  })

  it("POST /store/returns is locked (every plain request, not only receive_now) and is NOT classified as unlocked", () => {
    const e = ORDER_MUTATION_LOCKS.find((r) => r.matcher === "/store/returns")
    expect(e).toMatchObject({ methods: ["POST"], target: "store_return" })
    expect(NOT_LOCKED.some(([re]) => re.test("/store/returns"))).toBe(false)
    expect(found.some((f) => f.path === "/store/returns" && f.methods.includes("POST"))).toBe(true)
  })

  it("the route table has exactly 12 locked routes (11 admin order/payment routes and POST /store/returns)", () => {
    expect(ORDER_MUTATION_LOCKS).toHaveLength(12)
    expect(new Set(ORDER_MUTATION_LOCKS.map((r) => r.matcher)).size).toBe(12)
  })

  it("the /admin/workflows-executions directory is walked: every mutating route in it is refused wholesale, and a route in it that is GET only is not a mutation", () => {
    const wf = found.filter((r) => r.path.startsWith("/admin/workflows-executions"))
    expect(wf.map((r) => r.path).sort()).toEqual(["/admin/workflows-executions/:workflow_id/run", "/admin/workflows-executions/:workflow_id/steps/failure", "/admin/workflows-executions/:workflow_id/steps/success"])
    for (const r of wf) { expect(isRefused(r.path)).toBe(true); expect(r.methods.every((m) => WORKFLOW_EXECUTION_REFUSED_METHODS.includes(m))).toBe(true) }
    // The walk really sees the directory (a future mutating route there is unclassified only if the guard's pattern stopped matching it).
    expect(DIRS).toContain("admin/workflows-executions")
    expect(isRefused("/admin/workflows-executions/:workflow_id/anything/new")).toBe(true)
  })

  it("api/middlewares.ts registers the refusal for the workflow execution directory after the administrator guard, for every mutating verb", () => {
    const routes: any[] = (middlewares as any).routes
    const guard = routes.findIndex((r) => r.matcher === "/admin*")
    const i = routes.findIndex((r) => r.matcher === WORKFLOW_EXECUTION_MATCHER && r.middlewares?.some((m: any) => m.name === "refuseWorkflowExecution"))
    expect(i).toBeGreaterThan(guard)
    expect(routes[i].methods).toEqual(expect.arrayContaining(["POST", "PUT", "PATCH", "DELETE"]))
  })

  it("on /store/returns the receive_now refusal runs BEFORE the lock", () => {
    const routes: any[] = (middlewares as any).routes
    const refuse = routes.findIndex((r) => r.matcher === "/store/returns" && r.middlewares?.some((m: any) => m.name === "storeReturnRefuseReceiveNow"))
    const lock = routes.findIndex((r) => r.matcher === "/store/returns" && r.middlewares?.some((m: any) => m.name === "orderMutationLockMiddleware"))
    expect(refuse).toBeGreaterThanOrEqual(0)
    expect(lock).toBeGreaterThan(refuse)
  })

  it("a locked route is not also classified as unlocked, and every table entry has a reason and POST only", () => {
    for (const r of ORDER_MUTATION_LOCKS) {
      expect([r.matcher, NOT_LOCKED.some(([re]) => re.test(r.matcher))]).toEqual([r.matcher, false])
      expect(r.why.length).toBeGreaterThan(10)
      expect(r.methods).toEqual(["POST"])
    }
  })

  it("api/middlewares.ts registers the lock middleware for every locked route, after the administrator guard", () => {
    const routes: any[] = (middlewares as any).routes
    const guard = routes.findIndex((r) => r.matcher === "/admin*")
    expect(guard).toBeGreaterThanOrEqual(0)
    for (const l of ORDER_MUTATION_LOCKS) {
      const i = routes.findIndex((r) => r.matcher === l.matcher && r.middlewares?.some((m: any) => m.name === "orderMutationLockMiddleware"))
      expect([l.matcher, i >= 0]).toEqual([l.matcher, true])
      if (l.matcher.startsWith("/admin")) expect(i).toBeGreaterThan(guard)
    }
  })
})

describe("orderMutationLock middleware (fakes)", () => {
  const mkRes = () => {
    const res: any = new EventEmitter()
    res.headersSent = false
    res.statusCode = 200
    res.body = undefined
    res.end = jest.fn(() => { res.headersSent = true; res.emit("finish") })
    res.status = (n: number) => { res.statusCode = n; return res }
    res.json = (b: any) => { res.body = b; res.end() }
    return res
  }
  const R = { tenantId: "ten_a", orderId: "order_1", extraKeys: ["sedra:refund:pay_1"] }
  // A lock that records enter/exit and runs fn like withOrderCreditLock (the caller's promise settles only after fn's).
  const fakeLock = () => {
    const log: string[] = []
    const lock: any = async (_c: any, tenant: string, order: string, fn: () => Promise<any>, opts: any) => { log.push(`enter ${tenant}/${order}/${(opts?.extraKeys ?? []).join(",")}`); try { return await fn() } finally { log.push("exit") } }
    return { log, lock }
  }
  const req = (over: any = {}) => ({ scope: {}, params: { id: "pay_1" }, body: {}, ...over }) as any

  it("calls the stock chain INSIDE the lock and releases it only after the response is written", async () => {
    const { log, lock } = fakeLock()
    const res = mkRes()
    const mw = orderMutationLock("payment", { resolve: async () => R, lock })
    let nextRan = false
    const done = mw(req(), res, () => { nextRan = true; log.push("handler start") })
    await new Promise((r) => setTimeout(r, 20))
    expect(nextRan).toBe(true)
    expect(log).toEqual(["enter ten_a/order_1/sedra:refund:pay_1", "handler start"]) // still held: nothing written yet
    res.json({ ok: true })
    await done
    expect(log).toEqual(["enter ten_a/order_1/sedra:refund:pay_1", "handler start", "exit"])
    expect(res.body).toEqual({ ok: true })
  })

  it("a wait that ends in refund_in_progress answers 409 and never reaches the stock handler", async () => {
    const res = mkRes()
    const { FouladError } = require("../errors")
    const lock: any = async () => { throw new FouladError("conflict", "busy", { reason: "refund_in_progress", retryable: true }) }
    let nextRan = false
    await orderMutationLock("order", { resolve: async () => R, lock })(req({ params: { id: "order_1" } }), res, () => { nextRan = true })
    expect(nextRan).toBe(false)
    expect(res.statusCode).toBe(409)
    expect(res.body.error.details.reason).toBe("refund_in_progress")
  })

  it("POST /store/returns: the order is named by the BODY order_id (not the path), and the chain runs inside the lock", async () => {
    const { log, lock } = fakeLock()
    const res = mkRes()
    const seen: any[] = []
    const mw = orderMutationLock("store_return", { resolve: async (_c, target, id) => { seen.push([target, id]); return { tenantId: "ten_a", orderId: id as string, extraKeys: [] } }, lock })
    const done = mw(req({ params: {}, body: { order_id: "order_77", items: [] } }), res, () => { log.push("handler start") })
    await new Promise((r) => setTimeout(r, 20))
    expect(seen).toEqual([["store_return", "order_77"]])
    expect(log).toEqual(["enter ten_a/order_77/", "handler start"])
    res.json({ ok: true })
    await done
    expect(log[log.length - 1]).toBe("exit")
  })

  it("passes through (no lock) when nothing resolves, and fails closed (error answer, no handler) when resolution throws", async () => {
    const { log, lock } = fakeLock()
    let ran = 0
    await orderMutationLock("order", { resolve: async () => null, lock })(req(), mkRes(), () => { ran++ })
    expect([ran, log]).toEqual([1, []])
    const res = mkRes()
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    await orderMutationLock("order", { resolve: async () => { throw new Error("db down") }, lock })(req(), res, () => { ran++ })
    spy.mockRestore()
    expect(ran).toBe(1)
    expect(res.statusCode).toBe(500)
  })

  it("releases after a grace when the client left and the handler never answers; a late answer still releases once", async () => {
    const { log, lock } = fakeLock()
    const res = mkRes()
    const done = orderMutationLock("order", { resolve: async () => R, lock, graceMs: 30 })(req(), res, () => {})
    await new Promise((r) => setTimeout(r, 10))
    res.emit("close")
    await done
    expect(log[log.length - 1]).toBe("exit")
    res.end() // a late write after the release must not throw or release twice
    expect(log.filter((l) => l === "exit")).toHaveLength(1)
  })
})

describe("resolveOrderLock (SQL fakes)", () => {
  const c = (rows: Record<string, any>) => ({ resolve: () => ({ raw: async (sql: string) => ({ rows: Object.entries(rows).filter(([k]) => sql.includes(k)).map(([, v]) => v).slice(0, 1) }) }) }) as any
  it("payment: order of the payment's collection, the order's business, and the payment's refund key", async () => {
    const r = await resolveOrderLock(c({ "from payment p": { order_id: "order_1" }, 'from "order"': { sales_channel_id: "sc_1" } }), "payment", "pay_1")
    expect(r).toEqual({ tenantId: "ten_a", orderId: "order_1", extraKeys: ["sedra:refund:pay_1"] })
  })
  it("return, claim, exchange, payment collection resolve through their order", async () => {
    for (const [t, tbl] of [["return", 'from "return"'], ["claim", "from order_claim"], ["exchange", "from order_exchange"], ["payment_collection", "from order_payment_collection"]] as const) {
      expect((await resolveOrderLock(c({ [tbl]: { order_id: "order_9" }, 'from "order"': { sales_channel_id: "sc_1" } }), t, "x_1"))?.orderId).toBe("order_9")
    }
  })
  it("store_return: the body's order id is the order (no extra key); a missing or non-string order id locks nothing", async () => {
    expect(await resolveOrderLock(c({ 'from "order"': { sales_channel_id: "sc_1" } }), "store_return", "order_5")).toEqual({ tenantId: "ten_a", orderId: "order_5", extraKeys: [] })
    for (const bad of [undefined, null, 5, {}, [], ""] as any[]) expect(await resolveOrderLock(c({ 'from "order"': { sales_channel_id: "sc_1" } }), "store_return", bad)).toBeNull()
    expect(await resolveOrderLock(c({}), "store_return", "order_nope")).toBeNull()
  })
  it("unknown id, an order of no sales channel or of no business: nothing to lock", async () => {
    expect(await resolveOrderLock(c({}), "order", "order_x")).toBeNull()
    expect(await resolveOrderLock(c({ 'from "order"': { sales_channel_id: null } }), "order", "order_x")).toBeNull()
    expect(await resolveOrderLock(c({ 'from "order"': { sales_channel_id: "sc_none" } }), "order", "order_x")).toBeNull()
    expect(await resolveOrderLock(c({}), "order", "")).toBeNull()
  })
})
