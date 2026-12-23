import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { sendError } from "./http"
import { TenantScope } from "./scope"
import { ownedOptions } from "./delivery-option-guard"
import { withOrderCreditLock } from "./order-credit-lock"
import { mayRequestReturn, storeOrderRow, type StoreOrderRow } from "./store-return-guard"

/**
 * The content of a public return request (owner decision 2026-12-23), after `store-return-guard.ts` has proved the caller owns the order.
 * Medusa's stock `POST /store/returns` trusts the body for four things that are money or another business's data:
 *
 *  1. `return_shipping.option_id`: must be a shipping option of the ORDER's business (never another business's, never a vending-machine one);
 *  2. `location_id`: must be a stock location of the order's business (it decides where returned stock would go and which fulfilment set
 *     the return fulfilment is created on); absent is fine (Medusa then uses the option's own location);
 *  3. `return_shipping.price`: ignored. The amount is the option's own server-side price, never a number from the body;
 *  4. the quantities: each line's requested quantity must fit what is still returnable (fulfilled minus requested, received and dismissed
 *     units, summed over the body) so a refused request never reaches Medusa's workflow, which adds the return shipping method BEFORE it
 *     checks quantities.
 *
 * Simultaneous requests for one order are serialised by the canonical per-order credit lock (order-credit-lock.ts, the key every Sedra
 * credit path uses; no new key). The lock is taken after the ownership check, the order and the returnable quantities are RE-READ inside it,
 * and it is held until the response is written, so a second request sees the first one's units as requested. A lock timeout is the
 * retryable 409 `refund_in_progress`; nothing was changed then. A call made from a chain that already holds the key (for example behind
 * the order-mutation lock of a later change) joins that hold instead of waiting for it.
 *
 * Limit: a client that disconnects releases the lock when the connection closes, while Medusa's handler may still be finishing.
 */

const invalid = (reason: string, message: string) => new FouladError("invalid_input", message, { reason })
const NOT_FOUND = () => new FouladError("not_found", "Order not found")
/** One answer for an option or location that is another business's, deleted, or unknown. */
export const OPTION_REFUSED = () => invalid("return_shipping_option_invalid", "This return shipping option is not available for this order.")
export const LOCATION_REFUSED = () => invalid("return_location_invalid", "This return location is not available for this order.")
export const QUANTITY_REFUSED = () => invalid("return_quantity_exceeded", "More items were requested than can still be returned.")

export type ReturnRequestFacts = {
  /** Shipping option id -> true when it sits on a vending machine location. Only the order's own business's options. */
  ownedOptions: Map<string, { vending: boolean }>
  /** Stock location ids of the order's business. */
  locationIds: string[]
  /** Order line item id -> units still returnable. A line not in the map is not in the order. */
  available: Map<string, number>
}

/** The requested units per line, summed (the same line twice counts twice). */
export function wantedQuantities(items: unknown): Map<string, number> {
  const out = new Map<string, number>()
  for (const i of Array.isArray(items) ? items : []) {
    const id = typeof i?.id === "string" ? i.id : null
    const q = Number(i?.quantity)
    if (!id || !Number.isFinite(q)) continue
    out.set(id, (out.get(id) ?? 0) + q)
  }
  return out
}

/** Pure, unit-tested: the first reason the body of a request cannot go to Medusa, or null. */
export function judgeReturnRequest(body: any, f: ReturnRequestFacts): FouladError | null {
  const optionId = body?.return_shipping?.option_id
  const o = typeof optionId === "string" ? f.ownedOptions.get(optionId) : undefined
  if (!o || o.vending) return OPTION_REFUSED()
  const loc = body?.location_id
  if (loc !== undefined && loc !== null && (typeof loc !== "string" || !f.locationIds.includes(loc))) return LOCATION_REFUSED()
  const wanted = wantedQuantities(body?.items)
  if (!wanted.size) return invalid("return_items_required", "Choose the items to return.")
  for (const [id, q] of wanted) {
    const left = f.available.get(id)
    if (left === undefined) return invalid("return_item_not_in_order", "An item is not part of this order.")
    if (q > left + 1e-9) return QUANTITY_REFUSED()
  }
  return null
}

/** The caller's price is never used: Medusa then prices the return shipping from the option itself. Strips it from the raw and the validated body. */
export function stripCallerPrice(req: any) {
  for (const key of ["body", "validatedBody"]) {
    const b = req?.[key]
    if (b && typeof b === "object" && b.return_shipping && typeof b.return_shipping === "object" && "price" in b.return_shipping) {
      const { price: _ignored, ...rest } = b.return_shipping
      req[key] = { ...b, return_shipping: rest }
    }
  }
}

export async function loadReturnFacts(c: any, tenantId: string, orderId: string): Promise<ReturnRequestFacts> {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const owned = await ownedOptions(c, [tenantId])
  const ownedOut = new Map<string, { vending: boolean }>()
  for (const [id, v] of owned) ownedOut.set(id, { vending: v.vending })
  const { rows } = await pg.raw(
    `select oi.item_id, (coalesce(oi.fulfilled_quantity, 0) - coalesce(oi.return_requested_quantity, 0) - coalesce(oi.return_received_quantity, 0) - coalesce(oi.return_dismissed_quantity, 0))::text as available
       from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
      where oi.order_id = ? and oi.deleted_at is null`,
    [orderId]
  )
  return { ownedOptions: ownedOut, locationIds: await TenantScope.stockLocationIds(c, tenantId), available: new Map((rows ?? []).map((r: any) => [String(r.item_id), Number(r.available)])) }
}

/** Resolves when the response has been written (or the connection closed), after calling `next()`. */
export function holdUntilResponse(res: MedusaResponse, next: MedusaNextFunction): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false
    const end = () => { if (!done) { done = true; resolve() } }
    res.once("finish", end)
    res.once("close", end)
    try { next() } catch (e) { try { next(e) } catch { /* nothing more to do */ } end() }
  })
}

type Deps = {
  find?: (c: any, orderId: string) => Promise<StoreOrderRow | null>
  tenantOf?: (c: any, salesChannelId: string) => Promise<string | null>
  facts?: typeof loadReturnFacts
  lock?: typeof withOrderCreditLock
  hold?: typeof holdUntilResponse
}

/** Third middleware of `POST /store/returns`, after `storeReturnOwnerGuard`. `deps` is for the unit spec only. */
export function storeReturnRequestGuard(deps: Deps = {}) {
  const find = deps.find ?? storeOrderRow
  const tenantOf = deps.tenantOf ?? ((c: any, sc: string) => TenantScope.tenantOfSalesChannel(c, sc))
  const facts = deps.facts ?? loadReturnFacts
  const lock = deps.lock ?? withOrderCreditLock
  const hold = deps.hold ?? holdUntilResponse
  return async function storeReturnRequestGuardMiddleware(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
    try {
      const ac: any = (req as any).auth_context
      const customerId = ac?.actor_type === "customer" && ac?.actor_id ? String(ac.actor_id) : ""
      const channelIds: string[] = ((req as any).publishable_key_context?.sales_channel_ids ?? []).filter((s: unknown) => typeof s === "string")
      const orderId = (req.body as any)?.order_id
      if (!customerId || !channelIds.length || typeof orderId !== "string" || !orderId) throw NOT_FOUND()
      const row = await find(req.scope, orderId)
      if (!mayRequestReturn(row, customerId, channelIds)) throw NOT_FOUND()
      const tenantId = await tenantOf(req.scope, row!.sales_channel_id as string)
      if (!tenantId) throw NOT_FOUND()
      await lock(req.scope, tenantId, orderId, async () => {
        // Everything is decided from rows read INSIDE the lock: a request that waited sees the earlier one's requested units, a cancellation that won is seen.
        if (!mayRequestReturn(await find(req.scope, orderId), customerId, channelIds)) throw NOT_FOUND()
        const refused = judgeReturnRequest((req as any).validatedBody ?? req.body, await facts(req.scope, tenantId, orderId))
        if (refused) throw refused
        stripCallerPrice(req)
        await hold(res, next)
      })
    } catch (e) {
      if (!res.headersSent) sendError(res, e)
    }
  }
}
