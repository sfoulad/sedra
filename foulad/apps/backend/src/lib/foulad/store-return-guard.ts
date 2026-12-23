import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { FouladError } from "./errors"
import { sendError } from "./http"

/**
 * Medusa's stock `POST /store/returns` needs only a publishable key and an order id, and its body accepts `receive_now`, which creates
 * AND receives the return in one call (`order.return_received`: stock and the ERP credit event). Physical receipt is confirmed by the
 * store, never from a public route, so `receive_now` is refused here, in front of Medusa's handler, whoever calls (403
 * `receive_not_allowed`), before any lookup or write. A plain return request is not affected.
 */

/** `receive_now` is refused when it is present and not an explicit `false` (or null/absent). Strings, numbers and `true` are all refused. */
export function asksToReceive(body: unknown): boolean {
  const v = (body as any)?.receive_now
  return !(v === undefined || v === null || v === false)
}

/** Middleware of `POST /store/returns`. Medusa's body validator runs first and answers 400 to a `receive_now` that is not a boolean. */
export function storeReturnRefuseReceiveNow(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  if (!asksToReceive(req.body)) return next()
  return sendError(res, new FouladError("forbidden", "A return cannot be marked as received from the storefront. Receipt is confirmed by the store.", { reason: "receive_not_allowed" }))
}
