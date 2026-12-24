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

/**
 * ---- What the caller may send, what Medusa does with it, and what a refused request may leave behind (Guardian R3) ----
 *
 * Medusa's `StorePostReturnsReqSchema` accepts `return_shipping.price` (used VERBATIM as the return shipping method's amount: a customer could
 * move the order total 22 -> 5022, or send 0 and waive the fee) and `location_id` (the stock location of the return, any business's). It takes
 * the shipping option by id with no tenant check, so a customer of one business could use another business's return option and location.
 * And `createReturn` inserts the return shipping method BEFORE it validates the quantities, so a refused request still left a charged shipping
 * method on the order (22 -> 23).
 *
 * The request is therefore checked in three steps, all before Medusa's handler writes anything:
 *   1. `storeReturnRequestShape` (no state read): a strict allow-list of fields. `return_shipping.price`, `location_id` (any non-null value) and every
 *      other field that is not in Medusa's documented customer input are REFUSED 400 `return_field_not_allowed` (never silently ignored, never
 *      forwarded). Money and location are decided server-side only.
 *   2. the order lock (order-mutation-lock.ts, after the ownership check), then
 *   3. `storeReturnInLockGuard` (inside the lock): the shipping option must be a return option of THE ORDER'S business (see
 *      `returnOptionRefusal`), and every requested quantity must be within what is still returnable (re-read inside the lock, so concurrent
 *      requests see each other's commit). A refusal here is answered before Medusa's handler runs: nothing was written.
 *
 * Defence in depth: should Medusa still refuse after it inserted the shipping method (a rule this guard does not mirror), the response is held
 * until `compensateOrphanReturnShipping` has removed the shipping methods that belong to no return, still inside the lock.
 */

const ALLOWED_TOP = new Set(["order_id", "items", "return_shipping", "note", "receive_now"])
const ALLOWED_ITEM = new Set(["id", "quantity", "reason_id", "note"])
const ALLOWED_SHIPPING = new Set(["option_id"])

export const RETURN_FIELD_NOT_ALLOWED = "return_field_not_allowed"

/** The first field of the body a customer may not send, or null. `location_id: null` and an absent field are the same thing (nothing chosen). */
export function forbiddenReturnField(body: unknown): string | null {
  const b: any = body
  if (!b || typeof b !== "object" || Array.isArray(b)) return null // Medusa's body validator answers the shape
  for (const k of Object.keys(b)) {
    if (k === "location_id") { if (b[k] !== null && b[k] !== undefined) return "location_id"; continue }
    if (!ALLOWED_TOP.has(k)) return k
  }
  const s = b.return_shipping
  if (s && typeof s === "object" && !Array.isArray(s)) {
    for (const k of Object.keys(s)) if (!ALLOWED_SHIPPING.has(k)) return `return_shipping.${k}`
  }
  if (Array.isArray(b.items)) {
    for (let i = 0; i < b.items.length; i++) {
      const it = b.items[i]
      if (it && typeof it === "object" && !Array.isArray(it)) for (const k of Object.keys(it)) if (!ALLOWED_ITEM.has(k)) return `items[${i}].${k}`
    }
  }
  return null
}

/** Step 1, after the ownership check and before the lock. 400 `return_field_not_allowed` (details.field names the field, never its value). */
export function storeReturnRequestShape(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const field = forbiddenReturnField(req.body)
  if (!field) return next()
  return sendError(res, new FouladError("invalid_input", "This field cannot be set on a return request. The return shipping price and the stock location are decided by the store.", { reason: RETURN_FIELD_NOT_ALLOWED, field }))
}

export type ReturnOptionFacts = {
  /** False when the option was deleted or never existed. */
  exists: boolean
  is_return: boolean
  enabled: boolean
  /** The stock location of the option's fulfillment set (the location Medusa will create the return fulfillment at). */
  location_id: string | null
}
export type ReturnLocationFacts = { in_business: boolean; in_order_channel: boolean; vending?: boolean }

export const RETURN_OPTION_UNAVAILABLE = "return_shipping_option_unavailable"

/**
 * Pure decision: why this shipping option may not be used for a return of this order, or null. The option must exist, be a return option
 * (`is_return`), be enabled in the store, sit on a stock location OF THE ORDER'S BUSINESS (the business's own link to its stock locations,
 * TenantScope) and that location must be linked to the ORDER'S sales channel (Medusa's own scoping of shipping options to a storefront).
 * Every cause is answered identically (`return_shipping_option_unavailable`), so a caller cannot probe another business's option ids.
 */
export function returnOptionRefusal(o: ReturnOptionFacts, loc: ReturnLocationFacts | null): "not_found" | "not_return_option" | "disabled" | "no_location" | "other_business" | "other_channel" | "vending_machine" | null {
  if (!o.exists) return "not_found"
  if (!o.location_id || !loc) return "no_location"
  if (!loc.in_business) return "other_business"
  if (!loc.in_order_channel) return "other_channel"
  if (loc.vending) return "vending_machine" // a machine's option is only for its own device channel (delivery-option-guard.ts)
  if (!o.is_return) return "not_return_option"
  if (!o.enabled) return "disabled"
  return null
}

const ruleTrue = (o: any, attribute: string) => (o?.rules ?? []).some((r: any) => r.attribute === attribute && String(r.value) === "true")

/** Loads what `returnOptionRefusal` needs. Reads only. */
export async function loadReturnOptionFacts(c: any, orderChannelId: string, tenantId: string, optionId: string): Promise<{ option: ReturnOptionFacts; loc: ReturnLocationFacts | null }> {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({ entity: "shipping_option", fields: ["id", "rules.attribute", "rules.value", "service_zone.fulfillment_set.location.id"], filters: { id: optionId } })
  const o: any = (data as any[])?.[0]
  const locationId: string | null = o?.service_zone?.fulfillment_set?.location?.id ?? null
  const option: ReturnOptionFacts = { exists: !!o, is_return: ruleTrue(o, "is_return"), enabled: ruleTrue(o, "enabled_in_store"), location_id: locationId }
  if (!locationId) return { option, loc: null }
  const { TenantScope } = require("./scope") // loaded on use: scope.ts pulls in the module links (the unit specs of the pure parts do not need them)
  const mine: string[] = await TenantScope.stockLocationIds(c, tenantId)
  const { data: locs } = await query.graph({ entity: "stock_location", fields: ["id", "metadata", "sales_channels.id"], filters: { id: locationId } })
  const channels: string[] = (((locs as any[])?.[0]?.sales_channels ?? []) as any[]).map((s) => s.id)
  const vending = (locs as any[])?.[0]?.metadata?.kind === "vending_machine"
  return { option, loc: { in_business: mine.includes(locationId), in_order_channel: channels.includes(orderChannelId), vending } }
}

export type ReturnLineFacts = { id: string; fulfilled: string; requested: string; received: string; dismissed: string }

/** What is still returnable of a line: Medusa's own rule (`fulfilled - (requested + received + dismissed)`, order module `return-item` action). */
export function returnableQuantity(l: ReturnLineFacts): string {
  const { MathBN } = require("@medusajs/framework/utils")
  return String(MathBN.convert(MathBN.sub(l.fulfilled, MathBN.add(l.requested, l.received, l.dismissed))))
}

export type QuantityRefusal = { cause: "no_items" | "item_not_in_order" | "quantity_exceeds_returnable" | "invalid_quantity"; item_id: string; requested?: string; returnable?: string }

/** Pure decision on the request's lines against the order's current lines. Duplicated line ids are summed. */
export function quantityRefusal(items: unknown, lines: ReturnLineFacts[]): QuantityRefusal | null {
  const { MathBN } = require("@medusajs/framework/utils")
  if (!Array.isArray(items)) return null // Medusa's validator answers a malformed list
  if (!items.length) return { cause: "no_items", item_id: "" } // Medusa accepts an empty list and commits a return of nothing, with its shipping charge
  const want = new Map<string, any>()
  for (const it of items) {
    const id = (it as any)?.id
    const q = (it as any)?.quantity
    if (typeof id !== "string" || typeof q !== "number" || !Number.isFinite(q) || q <= 0) return { cause: "invalid_quantity", item_id: String(id) }
    want.set(id, want.has(id) ? MathBN.add(want.get(id), q) : MathBN.convert(q))
  }
  for (const [id, q] of want) {
    const l = lines.find((x) => x.id === id)
    if (!l) return { cause: "item_not_in_order", item_id: id }
    const left = returnableQuantity(l)
    if (MathBN.gt(q, left)) return { cause: "quantity_exceeds_returnable", item_id: id, requested: String(MathBN.convert(q)), returnable: left }
  }
  return null
}

/** The current-version lines of an order with their return counters. Reads only. */
export async function loadReturnLines(c: any, orderId: string): Promise<ReturnLineFacts[]> {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const { rows } = await pg.raw(
    `select oi.item_id as id, oi.fulfilled_quantity::text as fulfilled, oi.return_requested_quantity::text as requested, oi.return_received_quantity::text as received, oi.return_dismissed_quantity::text as dismissed
       from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
      where oi.order_id = ? and oi.deleted_at is null`, [orderId])
  return (rows ?? []) as ReturnLineFacts[]
}

/**
 * Removes the return shipping methods of an order that belong to no return: what Medusa leaves when it refuses a request AFTER it inserted the
 * shipping method (its `createReturn` does not roll that insert back). A method of a return that exists, of a claim or an exchange is never touched.
 * Returns the ids removed. Must run inside the order lock (the caller does).
 */
export async function compensateOrphanReturnShipping(c: any, orderId: string): Promise<string[]> {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const { rows } = await pg.raw(
    `select distinct os.shipping_method_id as id from order_shipping os join order_shipping_method sm on sm.id = os.shipping_method_id and sm.deleted_at is null
      where os.order_id = ? and os.deleted_at is null and os.return_id is not null and os.claim_id is null and os.exchange_id is null
        and not exists (select 1 from "return" r where r.id = os.return_id)`, [orderId])
  const ids = (rows ?? []).map((r: any) => r.id as string)
  if (ids.length) await (c.resolve("order") as any).deleteOrderShippingMethods(ids)
  return ids
}

export const RETURN_QUANTITY_EXCEEDS = "return_quantity_exceeds_returnable"

/**
 * Step 3, inside the order lock (it must be registered after `orderMutationLock`). `deps` is for the unit spec only.
 * Fails closed: a request whose order or business cannot be read is refused, never passed to Medusa's handler.
 */
export function storeReturnInLockGuard(deps: { orderFacts?: typeof storeOrderRow; tenantOf?: (c: any, channelId: string) => Promise<string | null>; optionFacts?: typeof loadReturnOptionFacts; lines?: typeof loadReturnLines; compensate?: typeof compensateOrphanReturnShipping } = {}) {
  const orderFacts = deps.orderFacts ?? storeOrderRow
  const tenantOf = deps.tenantOf ?? ((c: any, ch: string) => require("./scope").TenantScope.tenantOfSalesChannel(c, ch))
  const optionFacts = deps.optionFacts ?? loadReturnOptionFacts
  const lines = deps.lines ?? loadReturnLines
  const compensate = deps.compensate ?? compensateOrphanReturnShipping
  return async function storeReturnInLockGuardMiddleware(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
    const body: any = req.body
    const orderId = body?.order_id
    try {
      if (typeof orderId !== "string" || !orderId) throw NOT_FOUND()
      const o = await orderFacts(req.scope, orderId)
      const tenantId = o?.sales_channel_id ? await tenantOf(req.scope, o.sales_channel_id) : null
      if (!o || !o.sales_channel_id || !tenantId) throw NOT_FOUND()
      const optionId = body?.return_shipping?.option_id
      const unavailable = () => new FouladError("invalid_input", "This return shipping option is not available for this order.", { reason: RETURN_OPTION_UNAVAILABLE })
      if (typeof optionId !== "string" || !optionId) throw unavailable()
      const f = await optionFacts(req.scope, o.sales_channel_id, tenantId, optionId)
      if (returnOptionRefusal(f.option, f.loc)) throw unavailable()
      const q = quantityRefusal(body?.items, await lines(req.scope, orderId))
      if (q?.cause === "quantity_exceeds_returnable") throw new FouladError("conflict", "More items were requested than can still be returned.", { reason: RETURN_QUANTITY_EXCEEDS, item_id: q.item_id, requested: q.requested, returnable: q.returnable })
      if (q) throw new FouladError("invalid_input", "A requested item cannot be returned on this order.", { reason: q.cause === "item_not_in_order" ? "return_item_not_in_order" : q.cause === "no_items" ? "return_items_required" : "return_item_invalid", item_id: q.item_id })
    } catch (e) {
      return sendError(res, e)
    }
    // Hold a refusal that comes AFTER Medusa wrote its shipping method until the orphan is gone (still inside the lock, which releases on the original `end`).
    const end = res.end.bind(res) as any
    let ended = false
    ;(res as any).end = (...args: any[]) => {
      if (ended || res.statusCode < 400) return end(...args)
      ended = true
      compensate(req.scope, orderId).catch((e: unknown) => console.error("[foulad] store return compensation failed", e)).finally(() => end(...args))
      return res
    }
    next()
  }
}
