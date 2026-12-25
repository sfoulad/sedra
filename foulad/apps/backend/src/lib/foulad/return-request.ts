import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { beginReturnOrderWorkflow, cancelReturnRequestWorkflow, confirmReturnRequestWorkflow, requestItemReturnWorkflow } from "@medusajs/medusa/core-flows"
import { FouladError } from "./errors"
import { audit } from "./admin-audit"
import { loadReturnLines, returnableQuantity } from "./store-return-guard"
import { linkRequestReturn, type ReturnLine } from "./customer-requests"
import type { CapabilityContext } from "./registry"

/**
 * Accepting a customer's return request opens a Medusa return (status requested) that staff later receive with
 * orders.returns.confirm_receipt. Nothing here receives goods, moves stock or money. Callers hold the order's credit lock
 * and have checked that the order belongs to the business.
 */

export type ReturnPlan =
  | { kind: "create"; items: ReturnLine[] }
  | { kind: "existing"; return_id: string; items: ReturnLine[] }
  | { kind: "none" }

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any

async function itemsOf(c: any, returnId: string): Promise<ReturnLine[]> {
  const { rows } = await pg(c).raw(`select item_id, quantity::float8 as quantity from return_item where return_id = ? and deleted_at is null order by item_id`, [returnId])
  return rows.map((r: any) => ({ item_id: r.item_id, quantity: Number(r.quantity) }))
}

/** What accepting would open. Reads only; refuses lines that cannot be returned. */
export async function planReturnForRequest(ctx: CapabilityContext, orderId: string, requestId: string, asked?: ReturnLine[]): Promise<ReturnPlan> {
  const c = ctx.container
  const { rows } = await pg(c).raw(
    `select id, status, metadata->>'sedra_customer_request_id' as request_id from "return" where order_id = ? and deleted_at is null and canceled_at is null order by created_at`, [orderId])
  const linked = rows.find((r: any) => r.request_id === requestId)
  if (linked) return { kind: "existing", return_id: linked.id, items: await itemsOf(c, linked.id) }
  const lines = await loadReturnLines(c, orderId)
  if (asked) {
    const seen = new Set<string>()
    for (const a of asked) {
      if (seen.has(a.item_id)) throw new FouladError("invalid_input", "A line appears twice", { reason: "duplicate_line", item_id: a.item_id })
      seen.add(a.item_id)
      const l = lines.find((x) => x.id === a.item_id)
      if (!l) throw new FouladError("not_found", "Order line not found", { item_id: a.item_id })
      const left = Number(returnableQuantity(l))
      if (a.quantity > left) throw new FouladError("conflict", "More items than can still be returned", { reason: "return_quantity_exceeds_returnable", item_id: a.item_id, requested: a.quantity, returnable: left })
    }
    return { kind: "create", items: asked }
  }
  const items = lines.map((l) => ({ item_id: l.id, quantity: Number(returnableQuantity(l)) })).filter((l) => l.quantity > 0)
  if (items.length) return { kind: "create", items }
  // The shopper may already have opened the return from the storefront: take it, never a second one.
  const open = rows.find((r: any) => r.status === "requested" && !r.request_id)
  return open ? { kind: "existing", return_id: open.id, items: await itemsOf(c, open.id) } : { kind: "none" }
}

export async function openReturnForRequest(ctx: CapabilityContext, orderId: string, requestId: string, plan: ReturnPlan) {
  const c = ctx.container
  if (plan.kind === "none") return { return: null, return_pending_reason: "nothing_returnable" }
  let returnId = plan.kind === "existing" ? plan.return_id : ""
  if (plan.kind === "create") {
    const by = ctx.actor.id
    const { result } = await beginReturnOrderWorkflow(c).run({ input: { order_id: orderId, created_by: by, metadata: { sedra_customer_request_id: requestId } } as any })
    returnId = (result as any).return_id
    try {
      await requestItemReturnWorkflow(c).run({ input: { return_id: returnId, items: plan.items.map((l) => ({ id: l.item_id, quantity: l.quantity })) } as any })
      await confirmReturnRequestWorkflow(c).run({ input: { return_id: returnId, confirmed_by: by } as any })
    } catch (e) {
      await cancelReturnRequestWorkflow(c).run({ input: { return_id: returnId } as any }).catch((ce: any) => c.resolve("logger")?.error?.(`[sedra] return request cleanup failed for ${returnId}: ${ce?.message ?? ce}`))
      throw e
    }
    await audit(c, ctx.actor as any, ctx.tenantId!, "orders.return.requested", "write", { order_id: orderId, request_id: requestId, return_id: returnId, items: plan.items }, { return_id: returnId })
  }
  await linkRequestReturn(c, orderId, requestId, returnId, plan.items)
  return { return: { return_id: returnId, status: "requested", items: plan.items } }
}
