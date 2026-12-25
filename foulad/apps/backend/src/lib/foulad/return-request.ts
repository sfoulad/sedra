import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { beginReturnOrderWorkflow, cancelFulfillmentWorkflow, cancelReturnRequestWorkflow, cancelReturnWorkflow, confirmReturnRequestWorkflow, requestItemReturnWorkflow } from "@medusajs/medusa/core-flows"
import { FouladError } from "./errors"
import { audit } from "./admin-audit"
import { loadReturnLines, returnableQuantity } from "./store-return-guard"
import { linkRequestReturn, type ReturnLine } from "./customer-requests"
import type { CapabilityContext } from "./registry"

/**
 * Accepting a customer's return request opens a Medusa return (status requested) that staff later receive with
 * orders.returns.confirm_receipt. Units are never guessed: a return is created only for lines the person named; without
 * them, only a return the shopper already opened from the storefront is linked. A wrong return can be replaced while nothing
 * was received, by naming it (replace_return_id). Nothing here receives goods, moves stock or money. Callers hold the
 * order's credit lock and have checked that the order belongs to the business.
 */

export type ReturnPlan = { discard: string[] } & (
  | { kind: "create"; items: ReturnLine[]; replaces?: string }
  | { kind: "existing"; return_id: string; items: ReturnLine[] }
  | { kind: "none"; reason: "items_required" | "nothing_returnable" }
)

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any

async function itemsOf(c: any, returnId: string) {
  const { rows } = await pg(c).raw(
    `select item_id, quantity::float8 as quantity, (coalesce(received_quantity, 0) + coalesce(damaged_quantity, 0))::float8 as received from return_item where return_id = ? and deleted_at is null order by item_id`, [returnId])
  return rows.map((r: any) => ({ item_id: r.item_id as string, quantity: Number(r.quantity), received: Number(r.received) }))
}

const lines = (items: ReturnLine[]) => items.map((l) => ({ item_id: l.item_id, quantity: l.quantity }))
const same = (a: ReturnLine[], b: ReturnLine[]) => JSON.stringify(a.map((l) => [l.item_id, l.quantity]).sort()) === JSON.stringify(b.map((l) => [l.item_id, l.quantity]).sort())

/** What accepting would do. Reads only; refuses lines that cannot be returned. */
export async function planReturnForRequest(ctx: CapabilityContext, orderId: string, requestId: string, asked?: ReturnLine[], replaceId?: string): Promise<ReturnPlan> {
  const c = ctx.container
  const { rows } = await pg(c).raw(
    `select id, status, canceled_at, metadata->>'sedra_customer_request_id' as request_id from "return" where order_id = ? and deleted_at is null order by created_at`, [orderId])
  const live = rows.filter((r: any) => !r.canceled_at && r.status !== "canceled")
  // A return left "open" (never confirmed, e.g. the process stopped half way) cannot be received: discard it.
  const discard: string[] = live.filter((r: any) => r.request_id === requestId && r.status === "open").map((r: any) => r.id)
  // This request's return, else one the shopper opened from the storefront and no request has taken yet.
  const mine = live.find((r: any) => r.request_id === requestId && r.status !== "open")
  const candidates = mine ? [mine] : live.filter((r: any) => !r.request_id && r.status === "requested")
  let target: { id: string; status: string; items: Array<ReturnLine & { received: number }> } | null = null
  for (const r of candidates) {
    const t = { id: r.id, status: r.status, items: await itemsOf(c, r.id) }
    if (!asked || same(asked, t.items)) return { discard, kind: "existing", return_id: t.id, items: lines(t.items) }
    if (!target || t.id === replaceId) target = t
  }
  if (replaceId && target?.id !== replaceId && !rows.some((r: any) => r.id === replaceId && r.canceled_at)) {
    throw new FouladError("conflict", "That return cannot be replaced", { reason: "return_not_replaceable", return_id: replaceId })
  }
  if (target) {
    if (replaceId !== target.id) throw new FouladError("conflict", "A return is already open for this order; name it in replace_return_id to replace it", { reason: "return_already_open", return_id: target.id, items: lines(target.items) })
    const { rows: changes } = await pg(c).raw(`select id from order_change where return_id = ? and deleted_at is null and status in ('pending', 'requested') limit 1`, [target.id])
    if (target.status !== "requested" || changes.length || target.items.some((l) => l.received > 0)) throw new FouladError("conflict", "Goods of that return were already received or are being received", { reason: "return_not_replaceable", return_id: target.id })
  }
  const returnable = await loadReturnLines(c, orderId)
  if (!asked) return { discard, kind: "none", reason: returnable.some((l) => Number(returnableQuantity(l)) > 0) ? "items_required" : "nothing_returnable" }
  const seen = new Set<string>()
  for (const a of asked) {
    if (seen.has(a.item_id)) throw new FouladError("invalid_input", "A line appears twice", { reason: "duplicate_line", item_id: a.item_id })
    seen.add(a.item_id)
    const l = returnable.find((x) => x.id === a.item_id)
    if (!l) throw new FouladError("not_found", "Order line not found", { item_id: a.item_id })
    const left = Number(returnableQuantity(l)) + (target?.items.find((x) => x.item_id === a.item_id)?.quantity ?? 0)
    if (a.quantity > left) throw new FouladError("conflict", "More items than can still be returned", { reason: "return_quantity_exceeds_returnable", item_id: a.item_id, requested: a.quantity, returnable: left })
  }
  return { discard, kind: "create", items: asked, ...(target ? { replaces: target.id } : {}) }
}

const logCleanup = (c: any, returnId: string) => (e: any) => c.resolve("logger")?.error?.(`[sedra] return request cleanup failed for ${returnId}: ${e?.message ?? e}`)

/** Cancels a requested return nothing was received on (a storefront return also has a return fulfillment to cancel first). */
async function cancelRequestedReturn(c: any, returnId: string, by: string) {
  const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "return", fields: ["id", "fulfillments.id", "fulfillments.canceled_at"], filters: { id: returnId } })
  for (const f of (data as any[])[0]?.fulfillments ?? []) if (f && !f.canceled_at) await cancelFulfillmentWorkflow(c).run({ input: { id: f.id } })
  await cancelReturnWorkflow(c).run({ input: { return_id: returnId, canceled_by: by } as any })
}

export async function openReturnForRequest(ctx: CapabilityContext, orderId: string, requestId: string, plan: ReturnPlan) {
  const c = ctx.container
  const by = ctx.actor.id
  for (const id of plan.discard) await cancelReturnRequestWorkflow(c).run({ input: { return_id: id } as any })
  if (plan.kind === "none") return { return: null, return_pending_reason: plan.reason }
  let returnId = plan.kind === "existing" ? plan.return_id : ""
  if (plan.kind === "create") {
    if (plan.replaces) await cancelRequestedReturn(c, plan.replaces, by)
    const { result } = await beginReturnOrderWorkflow(c).run({ input: { order_id: orderId, created_by: by, metadata: { sedra_customer_request_id: requestId } } as any })
    returnId = (result as any).return_id
    try {
      await requestItemReturnWorkflow(c).run({ input: { return_id: returnId, items: plan.items.map((l) => ({ id: l.item_id, quantity: l.quantity })) } as any })
      await confirmReturnRequestWorkflow(c).run({ input: { return_id: returnId, confirmed_by: by } as any })
    } catch (e) {
      await cancelReturnRequestWorkflow(c).run({ input: { return_id: returnId } as any }).catch(logCleanup(c, returnId))
      throw e
    }
    await audit(c, ctx.actor as any, ctx.tenantId!, "orders.return.requested", "write", { order_id: orderId, request_id: requestId, return_id: returnId, items: plan.items, replaces: plan.replaces ?? null }, { return_id: returnId })
  } else {
    // Mark a linked storefront return as taken, so no other request links it.
    const M = `(case when jsonb_typeof(metadata) = 'object' then metadata else '{}'::jsonb end)`
    await pg(c).raw(`update "return" set metadata = ${M} || ?::jsonb where id = ?`, [JSON.stringify({ sedra_customer_request_id: requestId }), returnId])
  }
  await linkRequestReturn(c, orderId, requestId, returnId, plan.items)
  return { return: { return_id: returnId, status: "requested", items: plan.items } }
}
