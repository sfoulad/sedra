import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { sendError } from "./http"

/**
 * Storefront return requests (owner decision 2026-12-23).
 *
 * Medusa's stock `POST /store/returns` is unauthenticated by design (a publishable key and an order id are the only credentials) and its
 * body accepts `receive_now`, which creates AND receives the return in one call (`order.return_received`: stock and the ERP credit
 * event). Sedra's storefronts are multi-business, so the route is closed here, in front of Medusa's handler, with no second return path:
 *
 *  1. `receive_now` is refused on the public route, whoever calls (403 `receive_not_allowed`), before authentication, lookup, lock or any
 *     write. A customer can only REQUEST a return; physical receipt is confirmed by the merchant through Medusa's admin routes
 *     (`/admin/returns/:id/receive/confirm`), which are platform-administrator only (`platformAdminGuard`, api/middlewares.ts).
 *  2. The caller must be an authenticated customer (bearer token; 401 otherwise).
 *  3. The order must belong to that customer (`order.customer_id`) AND to a sales channel of the request's publishable key (the business
 *     of the storefront), and be a placed, not cancelled, non-draft order. Anything else answers the SAME opaque 404 `Order not found` as
 *     an order that does not exist: a caller cannot tell another customer's, another business's or a missing order apart.
 *
 * Nothing here takes a flag, a gate or a constant, and nothing is added to the public surface: the route only got stricter.
 */

/** `receive_now` is refused when it is present and not an explicit `false` (or null/absent). Strings, numbers and `true` are all refused. */
export function asksToReceive(body: unknown): boolean {
  const v = (body as any)?.receive_now
  return !(v === undefined || v === null || v === false)
}

/**
 * First middleware of `POST /store/returns`: no way to mark items received from a public route (#433 took this refusal from here). Runs before anything is
 * read or locked. Medusa's body validator runs first and answers 400 to a `receive_now` that is not a boolean.
 */
export function storeReturnRefuseReceiveNow(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  if (!asksToReceive(req.body)) return next()
  return sendError(res, new FouladError("forbidden", "A return cannot be marked as received from the storefront. Receipt is confirmed by the store.", { reason: "receive_not_allowed" }))
}

export type StoreOrderRow = { customer_id: string | null; sales_channel_id: string | null; status: string | null; is_draft_order: boolean | null; canceled_at: string | null }

export async function storeOrderRow(c: any, orderId: string): Promise<StoreOrderRow | null> {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const { rows } = await pg.raw(`select customer_id, sales_channel_id, status, is_draft_order, canceled_at from "order" where id = ? and deleted_at is null limit 1`, [orderId])
  return rows?.[0] ?? null
}

/** True when the order may take a return REQUEST from this customer at this storefront. Pure, so the unit spec can pin every refusal. */
export function mayRequestReturn(o: StoreOrderRow | null, customerId: string, channelIds: string[]): boolean {
  if (!o || !customerId || !o.customer_id || o.customer_id !== customerId) return false
  if (!o.sales_channel_id || !channelIds.includes(o.sales_channel_id)) return false
  return !(o.is_draft_order || o.canceled_at || o.status === "canceled" || o.status === "draft")
}

const NOT_FOUND = () => new FouladError("not_found", "Order not found")

/** Second middleware (after `authenticate("customer")`): the caller's own order, at this storefront's business. `deps` is for the unit spec only. */
export function storeReturnOwnerGuard(deps: { find?: typeof storeOrderRow } = {}) {
  const find = deps.find ?? storeOrderRow
  return async function storeReturnOwnerGuardMiddleware(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
    try {
      const ac: any = (req as any).auth_context
      if (ac?.actor_type !== "customer" || !ac?.actor_id) throw new FouladError("unauthenticated", "Sign in to request a return")
      const channelIds: string[] = ((req as any).publishable_key_context?.sales_channel_ids ?? []).filter((s: unknown) => typeof s === "string")
      const orderId = (req.body as any)?.order_id
      // No usable key channel or id: the same opaque answer (fail closed), never the stock handler.
      if (!channelIds.length || typeof orderId !== "string" || !orderId) throw NOT_FOUND()
      if (!mayRequestReturn(await find(req.scope, orderId), String(ac.actor_id), channelIds)) throw NOT_FOUND()
      next()
    } catch (e) {
      sendError(res, e)
    }
  }
}
