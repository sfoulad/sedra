import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "./http"
import { withOrderCreditLock } from "./order-credit-lock"
import { refundLockKey } from "./refund-lock"
import { TenantScope } from "./scope"

/**
 * The Sedra boundary for Medusa's own order mutations (docs/contracts/order-credit-lock.md, "Order amendments").
 *
 * Medusa's Admin API (reserved for platform administrators by `platformAdminGuard`) can change what an order's credits are judged against:
 * order-edit and draft-order confirmation, exchanges, claims and returns, order credit lines, payment capture and refund, marking a payment
 * collection as paid, cancellation. Those workflows live in node_modules and cannot be edited, and a workflow hook cannot hold a lock across
 * the workflow's own transactions. The one place Sedra controls is the request: a route middleware that takes the canonical order credit
 * lock (`withOrderCreditLock`: the same key, the same order, the same acquisition order, the payment key after the order key) BEFORE the
 * route handler runs and keeps it until the response has been sent (the workflow has committed by then). While it is held, every other
 * Sedra credit path of that order (an emitter judging a credit, `orders.refund`, an offline refund, a reversal, a cancellation, a release of
 * held events, an offline payment record) waits for it, and the other way round.
 *
 * Fail-closed on contention: a wait over 4 s ends in the retryable 409 `refund_in_progress` and the handler never ran (nothing changed).
 * A request whose order cannot be resolved (unknown id, an order of no business) is passed through untouched: the route itself answers it.
 * The lock is bounded: released when the response finished; after a client abort (`close` without `finish`) the handler may still be
 * running, so the release waits a grace period; and never later than MAX_HOLD_MS.
 *
 * This is the first guard. The credit side does not rely on it: `erp/credit-cap.ts` re-validates every credit event against the RECORDED
 * invoice total inside the same lock, so a mutation that reaches the database by another route (a script, a future workflow) still cannot
 * make a credit exceed the invoice.
 */

export const AMENDMENT_CLOSE_GRACE_MS = 20_000
export const AMENDMENT_MAX_HOLD_MS = 120_000

export type AmendmentTarget =
  | "order"             // :id is the order id (also for order edits and draft orders: Medusa keys them by order id)
  | "exchange" | "claim" | "return"
  | "payment"           // :id is a payment; the payment key follows the order key (orders.refund's order)
  | "payment_collection"
  | "body_order_id"     // the order id is in the JSON body

export type AmendmentRoute = { matcher: string; methods: ("POST" | "DELETE")[]; target: AmendmentTarget; why: string }

/**
 * Every Medusa Admin route that writes money, totals, items, returns or the cancellation state of an EXISTING order. Reads, drafts of an
 * edit (adding or removing an action before the request/confirm) and routes that write no amount (transfer, archive, metadata update,
 * fulfilment cancel, shipments) are not listed; see the table in docs/contracts/order-credit-lock.md for each decision.
 */
export const ORDER_AMENDMENT_ROUTES: AmendmentRoute[] = [
  { matcher: "/admin/orders/:id/cancel", methods: ["POST"], target: "order", why: "cancels the order; Medusa refunds what is captured" },
  { matcher: "/admin/orders/:id/credit-lines", methods: ["POST"], target: "order", why: "a credit line lowers what the order owes" },
  { matcher: "/admin/orders/:id/payment-sessions/authorize", methods: ["POST"], target: "order", why: "authorizes (and may capture) a payment of the order" },
  { matcher: "/admin/orders/:id/fulfillments", methods: ["POST"], target: "order", why: "a fulfilment is the state orders.cancel refuses on" },
  { matcher: "/admin/order-edits/:id/request", methods: ["POST"], target: "order", why: "an order edit request opens the payment difference" },
  { matcher: "/admin/order-edits/:id/confirm", methods: ["POST"], target: "order", why: "confirms the edit: items, shipping and the order total change" },
  { matcher: "/admin/order-edits/:id", methods: ["DELETE"], target: "order", why: "cancels an edit (may remove its payment collection)" },
  { matcher: "/admin/draft-orders/:id/edit/request", methods: ["POST"], target: "order", why: "a draft order edit request" },
  { matcher: "/admin/draft-orders/:id/edit/confirm", methods: ["POST"], target: "order", why: "confirms a draft order edit: items and the order total change" },
  { matcher: "/admin/draft-orders/:id/convert-to-order", methods: ["POST"], target: "order", why: "turns a draft into an order" },
  { matcher: "/admin/exchanges/:id/request", methods: ["POST", "DELETE"], target: "exchange", why: "confirms an exchange: items in and out, the order total changes" },
  { matcher: "/admin/exchanges/:id/cancel", methods: ["POST"], target: "exchange", why: "cancels a confirmed exchange" },
  { matcher: "/admin/claims/:id/request", methods: ["POST", "DELETE"], target: "claim", why: "confirms a claim: items in and out, refund amount" },
  { matcher: "/admin/claims/:id/cancel", methods: ["POST"], target: "claim", why: "cancels a confirmed claim" },
  { matcher: "/admin/returns/:id/request", methods: ["POST", "DELETE"], target: "return", why: "confirms a return request (a return is a credit once received)" },
  { matcher: "/admin/returns/:id/receive/confirm", methods: ["POST"], target: "return", why: "receives a return: order.return_received, the credit of order.returned" },
  { matcher: "/admin/returns/:id/cancel", methods: ["POST"], target: "return", why: "cancels a return" },
  { matcher: "/admin/payments/:id/capture", methods: ["POST"], target: "payment", why: "raises the captured amount every refund is capped by" },
  { matcher: "/admin/payments/:id/refund", methods: ["POST"], target: "payment", why: "a refund: a credit of the order" },
  { matcher: "/admin/payment-collections", methods: ["POST"], target: "body_order_id", why: "opens a collection for the order's outstanding amount" },
  { matcher: "/admin/payment-collections/:id/mark-as-paid", methods: ["POST"], target: "payment_collection", why: "records a payment of the order as captured" },
]

export type AmendmentScope = { tenantId: string; orderId: string; extraKeys: string[] }

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const one = async (c: any, sql: string, id: string): Promise<string | null> => {
  const { rows } = await pg(c).raw(sql, [id])
  return rows?.[0]?.order_id ?? null
}

/** The order an amendment request is about (null when it names none that exists). Reads only. */
export async function orderIdOfAmendment(c: any, target: AmendmentTarget, ref: string | undefined): Promise<string | null> {
  if (!ref || typeof ref !== "string") return null
  switch (target) {
    case "order": return one(c, `select id as order_id from "order" where id = ? and deleted_at is null`, ref)
    case "exchange": return one(c, `select order_id from order_exchange where id = ? and deleted_at is null`, ref)
    case "claim": return one(c, `select order_id from order_claim where id = ? and deleted_at is null`, ref)
    case "return": return one(c, `select order_id from "return" where id = ? and deleted_at is null`, ref)
    case "payment": return one(c, `select opc.order_id from payment p join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null where p.id = ? and p.deleted_at is null limit 1`, ref)
    case "payment_collection": return one(c, `select order_id from order_payment_collection where payment_collection_id = ? and deleted_at is null limit 1`, ref)
    case "body_order_id": return one(c, `select id as order_id from "order" where id = ? and deleted_at is null`, ref)
  }
}

/** The owning business of an order (from its sales channel), or null for an order no business owns. */
export async function tenantOfOrder(c: any, orderId: string): Promise<string | null> {
  const { rows } = await pg(c).raw(`select sales_channel_id from "order" where id = ? and deleted_at is null`, [orderId])
  const sc = rows?.[0]?.sales_channel_id
  return sc ? TenantScope.tenantOfSalesChannel(c, sc) : null
}

export async function amendmentScope(c: any, target: AmendmentTarget, ref: string | undefined): Promise<AmendmentScope | null> {
  const orderId = await orderIdOfAmendment(c, target, ref)
  if (!orderId) return null
  const tenantId = await tenantOfOrder(c, orderId)
  if (!tenantId) return null
  // A payment's own refund key follows the order key (the order of orders.refund and the offline refunds: order lock, then payment key).
  return { tenantId, orderId, extraKeys: target === "payment" && ref ? [refundLockKey(ref)] : [] }
}

/**
 * Resolves when the response has finished (the route handler and its workflow committed), or after a bounded wait when the client went away
 * mid-request. `fn` runs the downstream chain (`next()`); the promise it returns is the hold.
 */
export function holdUntilResponseEnds(res: any, start: () => void, opts: { closeGraceMs?: number; maxHoldMs?: number } = {}): Promise<void> {
  const closeGrace = opts.closeGraceMs ?? AMENDMENT_CLOSE_GRACE_MS
  const maxHold = opts.maxHoldMs ?? AMENDMENT_MAX_HOLD_MS
  return new Promise<void>((resolve, reject) => {
    const timers: ReturnType<typeof setTimeout>[] = []
    let done = false
    const end = () => { if (done) return; done = true; timers.forEach(clearTimeout); resolve() }
    const later = (ms: number) => { const t = setTimeout(end, ms); t.unref?.(); timers.push(t) }
    res.once("finish", end)
    res.once("close", () => { if (res.writableFinished || res.writableEnded) end(); else later(closeGrace) })
    later(maxHold)
    try { start() } catch { if (!done) { done = true; timers.forEach(clearTimeout); reject(new Error("amendment_chain_failed")) } }
  })
}

/** Route middleware: holds the canonical order credit lock around the downstream handler. */
export function orderAmendmentCreditLock(target: AmendmentTarget) {
  return async (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => {
    let scope: AmendmentScope | null
    try {
      const ref = target === "body_order_id" ? (req.body as any)?.order_id : (req.params as any)?.id
      scope = await amendmentScope(req.scope, target, ref)
    } catch (e) {
      return sendError(res, e)
    }
    if (!scope) return next()
    try {
      await withOrderCreditLock(req.scope, scope.tenantId, scope.orderId, () => holdUntilResponseEnds(res, () => next()), { extraKeys: scope.extraKeys })
    } catch (e: any) {
      // The lock was not obtained (the handler never ran): the stable retryable refusal. Anything else once the handler started cannot be answered here.
      if (!res.headersSent) return sendError(res, e)
    }
  }
}
