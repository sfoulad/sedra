import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { withOrderCreditLock } from "./order-credit-lock"
import { refundLockKey } from "./refund-lock"
import { sendError } from "./http"

/**
 * The canonical per-order credit lock (order-credit-lock.ts) for MEDUSA's own order mutation routes.
 *
 * Sedra's capabilities, the ERP emitters and the held-event release already take `withOrderCreditLock`. Medusa's stock admin and
 * store routes (and the workflows behind them) did not: a platform administrator could cancel an order, refund or capture a payment,
 * mark a payment collection paid, or confirm an order edit, a claim, an exchange or a return, at the same moment as a Sedra refund of the
 * same order. `POST /store/returns` (public) is here too, for EVERY request: it refuses `receive_now` first (store-return-guard.ts, so it
 * never receives a return), but a plain request still commits an order change (items, shipping method, the order's total that the credit
 * cap reads), so concurrent plain requests must not interleave with each other or with a refund. `POST /admin/workflows-executions/...`
 * (Medusa's generic "run any workflow" API) is not lockable by route and is refused instead, see workflow-execution-guard.ts.
 * This module closes those routes with the SAME helper, the SAME key and the SAME acquisition order, with no second mechanism:
 *
 *   order credit lock of the order (tenant of the order's sales channel), then the payment's refund key for a payment route
 *   (`sedra:refund:<payment id>`), both in ONE call on one connection: exactly what `orders.refund` takes.
 *
 * Mechanism: a route middleware (api/middlewares.ts) resolves the order of the request, takes the lock and calls `next()` INSIDE it. The
 * lock is held until the response has been written (the wrapped `res.end` runs after the handler finished and its workflow committed),
 * so the whole stock handler runs under the lock and a nested Sedra helper call of the same async chain joins it. A wait over the
 * 4 s bound ends in the retryable 409 `refund_in_progress` and the stock handler is never reached (nothing was changed). Authentication,
 * the platform-administrator guard and the stock validators are not touched: this middleware only adds the lock and never answers
 * for them (an id that resolves to no order, or an order of no business, is passed on and the stock route answers it).
 *
 * Limit (plainly): this covers the HTTP routes of this application. It does not cover a credit made outside this process's code:
 * a provider portal (recorded through `external-refunds.ts`, which does take the lock), direct database writes, or another service.
 */

export type LockTarget = "order" | "payment" | "payment_collection" | "return" | "claim" | "exchange" | "store_return"

export type LockedRoute = { matcher: string; methods: string[]; target: LockTarget; why: string }

/** Every Medusa route that moves an order's money state or commits an order change, and what its `:id` names. The drift test walks the installed Medusa routes against this table. */
export const ORDER_MUTATION_LOCKS: LockedRoute[] = [
  { matcher: "/admin/orders/:id/cancel", methods: ["POST"], target: "order", why: "cancelOrderWorkflow refunds what is captured" },
  { matcher: "/admin/orders/:id/credit-lines", methods: ["POST"], target: "order", why: "writes credit lines against the order's pending difference" },
  { matcher: "/admin/orders/:id/payment-sessions/authorize", methods: ["POST"], target: "order", why: "authorizes (and for an auto-capture provider captures) an order payment" },
  { matcher: "/admin/order-edits/:id/confirm", methods: ["POST"], target: "order", why: "commits an order edit (changes the order's totals and its payment collection)" },
  { matcher: "/admin/payments/:id/refund", methods: ["POST"], target: "payment", why: "refundPaymentWorkflow (provider refund)" },
  { matcher: "/admin/payments/:id/capture", methods: ["POST"], target: "payment", why: "capturePaymentWorkflow (money in; raises what a later refund or cancel sees)" },
  { matcher: "/admin/payment-collections/:id/mark-as-paid", methods: ["POST"], target: "payment_collection", why: "creates the payment and captures it" },
  { matcher: "/admin/returns/:id/receive/confirm", methods: ["POST"], target: "return", why: "receives a return (raises order.return_received: the ERP credit event)" },
  { matcher: "/admin/returns/:id/request", methods: ["POST"], target: "return", why: "commits a return request (order change and payment collection)" },
  { matcher: "/admin/claims/:id/request", methods: ["POST"], target: "claim", why: "commits a claim (order change and payment collection)" },
  { matcher: "/admin/exchanges/:id/request", methods: ["POST"], target: "exchange", why: "commits an exchange (order change and payment collection)" },
  // The order is named by the BODY (`order_id`), not by the path. receive_now is refused before this entry (store-return-guard.ts), so it only ever sees plain requests.
  { matcher: "/store/returns", methods: ["POST"], target: "store_return", why: "a plain return request commits an order change (items, return shipping method, the order total the credit cap reads)" },
]

export type Resolved = { tenantId: string; orderId: string; extraKeys: string[] }

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
const one = async (c: any, sql: string, args: any[]) => (await pg(c).raw(sql, args)).rows?.[0]

/**
 * Resolves what a request is about to the order's owning business, the order and the extra keys, or null when there is nothing to lock
 * (unknown id, or an order of no business: no Sedra credit path can act on such an order). Reads only.
 */
export async function resolveOrderLock(c: any, target: LockTarget, id: string, body?: any): Promise<Resolved | null> {
  if (typeof id !== "string" || !id) return null
  let orderId: string | undefined
  let extraKeys: string[] = []
  switch (target) {
    case "order": orderId = id; break
    case "payment": {
      const r = await one(c, `select opc.order_id from payment p join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null where p.id = ? and p.deleted_at is null limit 1`, [id])
      orderId = r?.order_id
      extraKeys = [refundLockKey(id)]
      break
    }
    case "payment_collection": orderId = (await one(c, `select order_id from order_payment_collection where payment_collection_id = ? and deleted_at is null limit 1`, [id]))?.order_id; break
    case "return": orderId = (await one(c, `select order_id from "return" where id = ? and deleted_at is null limit 1`, [id]))?.order_id; break
    case "claim": orderId = (await one(c, `select order_id from order_claim where id = ? and deleted_at is null limit 1`, [id]))?.order_id; break
    case "exchange": orderId = (await one(c, `select order_id from order_exchange where id = ? and deleted_at is null limit 1`, [id]))?.order_id; break
    case "store_return": orderId = id; break // `id` is the body's order_id (see the middleware)
  }
  if (!orderId) return null
  const o = await one(c, `select sales_channel_id from "order" where id = ? and deleted_at is null limit 1`, [orderId])
  if (!o?.sales_channel_id) return null
  const { TenantScope } = require("./scope") // loaded on use: scope.ts pulls in the module links (unit tests of the pure parts do not need them)
  const tenantId: string | null = await TenantScope.tenantOfSalesChannel(c, o.sales_channel_id)
  return tenantId ? { tenantId, orderId, extraKeys } : null
}

/** How long a response that never ends (a handler that hangs after its client left) keeps the lock after the connection closed. */
export const LOCK_GRACE_MS = 60_000

/**
 * Express middleware: runs the rest of the route chain inside the order's credit lock and holds the lock until the response is written.
 * `deps` is for the unit tests only.
 */
export function orderMutationLock(target: LockTarget, deps: { resolve?: typeof resolveOrderLock; lock?: typeof withOrderCreditLock; graceMs?: number } = {}) {
  const resolve = deps.resolve ?? resolveOrderLock
  const lock = deps.lock ?? withOrderCreditLock
  return async function orderMutationLockMiddleware(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
    let r: Resolved | null
    try {
      const id = target === "store_return" ? (req.body as any)?.order_id : (req.params as any)?.id
      r = await resolve(req.scope, target, id, req.body)
    } catch (e) {
      // Fails closed: the lock could not even be located, so the stock handler does not run unlocked.
      return sendError(res, e)
    }
    if (!r) return next()
    let enteredRoute = false
    try {
      await lock(req.scope, r.tenantId, r.orderId, () => new Promise<void>((done) => {
        enteredRoute = true
        let released = false
        const release = () => { if (!released) { released = true; done() } }
        const end = res.end.bind(res) as any
        // Released after the handler wrote its answer (its workflow committed before that). The original `end` runs first.
        ;(res as any).end = (...args: any[]) => { try { return end(...args) } finally { release() } }
        // A client that left does not stop the handler; keep the lock for a bounded grace for it to finish, then release.
        res.once("close", () => { setTimeout(release, deps.graceMs ?? LOCK_GRACE_MS).unref?.() })
        try { next() } catch (e) { release(); throw e }
      }), { extraKeys: r.extraKeys })
    } catch (e) {
      // The lock was not obtained (retryable 409 refund_in_progress, nothing changed) or the chain threw before any answer.
      if (!enteredRoute && !res.headersSent) return sendError(res, e)
      if (!res.headersSent) return next(e)
    }
  }
}
