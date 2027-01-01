import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ORDER_MUTATION_LOCKS, orderMutationLock, resolveOrderLock, type LockTarget, type Resolved } from "./order-mutation-lock"

/**
 * Order amendment routes that order-mutation-lock.ts (ORDER_MUTATION_LOCKS) does not list.
 *
 * The seam, the lock key, the acquisition order, the hold-until-the-response-is-written mechanism and the bounded 409 `refund_in_progress` are
 * those of `orderMutationLock`; this file adds no second mechanism, only routes: the steps before a confirmation that already change what a
 * credit is judged against or the state a cancellation refuses on (order-edit request and cancellation, draft-order edits, the DELETE and cancel
 * routes of returns, claims and exchanges, an order fulfilment, opening a payment collection by order id). docs/contracts/order-credit-lock.md
 * lists each decision. A route in ORDER_MUTATION_LOCKS is never repeated here (`amendmentRoutes` filters on matcher and method).
 */
export type AmendmentTarget = LockTarget | "body_order_id"
export type AmendmentRoute = { matcher: string; methods: string[]; target: AmendmentTarget; why: string }

export const ADDITIONAL_AMENDMENT_ROUTES: AmendmentRoute[] = [
  { matcher: "/admin/orders/:id/fulfillments", methods: ["POST"], target: "order", why: "a fulfilment is the state orders.cancel refuses on" },
  { matcher: "/admin/order-edits/:id/request", methods: ["POST"], target: "order", why: "an order edit request opens the payment difference" },
  { matcher: "/admin/order-edits/:id", methods: ["DELETE"], target: "order", why: "cancels an edit (may remove its payment collection)" },
  { matcher: "/admin/draft-orders/:id/edit/request", methods: ["POST"], target: "order", why: "a draft order edit request" },
  { matcher: "/admin/draft-orders/:id/edit/confirm", methods: ["POST"], target: "order", why: "confirms a draft order edit: items and the order total change" },
  { matcher: "/admin/draft-orders/:id/convert-to-order", methods: ["POST"], target: "order", why: "turns a draft into an order" },
  { matcher: "/admin/exchanges/:id/request", methods: ["DELETE"], target: "exchange", why: "abandons an exchange request" },
  { matcher: "/admin/exchanges/:id/cancel", methods: ["POST"], target: "exchange", why: "cancels a confirmed exchange" },
  { matcher: "/admin/claims/:id/request", methods: ["DELETE"], target: "claim", why: "abandons a claim request" },
  { matcher: "/admin/claims/:id/cancel", methods: ["POST"], target: "claim", why: "cancels a confirmed claim" },
  { matcher: "/admin/returns/:id/request", methods: ["DELETE"], target: "return", why: "abandons a return request" },
  { matcher: "/admin/returns/:id/cancel", methods: ["POST"], target: "return", why: "cancels a return" },
  { matcher: "/admin/payment-collections", methods: ["POST"], target: "body_order_id", why: "opens a collection for the order's outstanding amount (the order id is in the body)" },
]

/** The additional routes minus any (matcher, method) that ORDER_MUTATION_LOCKS already covers. */
export function amendmentRoutes(base: { matcher: string; methods: string[] }[] = ORDER_MUTATION_LOCKS): AmendmentRoute[] {
  const taken = new Set(base.flatMap((r) => r.methods.map((m) => `${m} ${r.matcher}`)))
  return ADDITIONAL_AMENDMENT_ROUTES.map((r) => ({ ...r, methods: r.methods.filter((m) => !taken.has(`${m} ${r.matcher}`)) })).filter((r) => r.methods.length > 0)
}

/** The order id of a request that carries it in the body (`POST /admin/payment-collections`): the same resolution as the `order` target. */
const resolveBodyOrder = (c: any, _t: LockTarget, _id: string, body?: any): Promise<Resolved | null> => resolveOrderLock(c, "order", body?.order_id)

export const orderAmendmentLock = (target: AmendmentTarget) =>
  target === "body_order_id" ? orderMutationLock("order", { resolve: resolveBodyOrder as any }) : orderMutationLock(target)

export type { MedusaNextFunction, MedusaRequest, MedusaResponse }
