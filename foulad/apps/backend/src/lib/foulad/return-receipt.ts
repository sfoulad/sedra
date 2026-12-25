import crypto from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  beginReceiveReturnWorkflow, cancelReturnReceiveWorkflow, confirmReturnReceiveWorkflow, dismissItemReturnRequestWorkflow, receiveItemReturnRequestWorkflow, updateReturnWorkflow,
} from "@medusajs/medusa/core-flows"
import { FouladError } from "./errors"
import { TenantScope, assertScopedOrder } from "./scope"
import { withOrderCreditLock } from "./order-credit-lock"
import type { CapabilityContext } from "./registry"

/**
 * Merchant staff confirm the physical receipt of a customer return (owner decision 2026-12-23, item 2).
 *
 * Customers REQUEST returns (store-return-guard.ts). Only a signed-in person who holds the explicit per-person permission
 * `orders.returns.receive` confirms that the goods arrived; assistants, integrations, devices, Sedra's own AI and acting
 * administrators never do (capability flags: humanOnly, act-as denial; this module re-checks the actor kind as a second line).
 *
 * Nothing here moves stock or credits an invoice itself. It runs Medusa's own receive workflows (begin, receive-items,
 * dismiss-items, confirm) so the stock movement and `order.return_received` (the ERP credit note flow) are exactly the stock ones,
 * under the canonical per-order credit lock (order-credit-lock.ts), so a receipt cannot race a refund, an amendment or another receipt.
 *
 * Quantities are per ORDER LINE ITEM: `received_quantity` goes back into stock (Medusa's receive-items), `damaged_quantity` is received
 * but not restocked (Medusa's dismiss-items). Together they must equal what the customer returned, for every line, in ONE receipt:
 * Medusa's confirm is not cumulative across rounds (it takes a line's received quantity from the round being confirmed and marks the
 * return received only when that round covers every line), so a partial round would leave the return half received with no credit
 * and no way to finish it. A short delivery is therefore refused (`partial_receipt_unsupported`), not guessed (owner decision pending).
 * The accounting flow now credits a platform administrator's confirmed partial rounds (erp/return-receipt.ts); this staff path stays
 * all-at-once.
 */

export type ReceiptLineInput = { item_id: string; received_quantity: number; damaged_quantity: number }
export type ReceiptInput = { return_id: string; lines: ReceiptLineInput[]; location_id?: string; note?: string }

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
const NOT_FOUND = () => new FouladError("not_found", "Return not found in this business")
const RECEIVABLE = ["requested"]

type ReturnRow = { id: string; order_id: string; status: string; location_id: string | null; canceled_at: string | null; received_at: string | null; metadata: any }
type ItemRow = { item_id: string; quantity: number; received_quantity: number; damaged_quantity: number }

async function readReturn(c: any, returnId: string): Promise<{ ret: ReturnRow; items: ItemRow[]; orderCanceled: boolean } | null> {
  const { rows: [ret] } = await pg(c).raw(`select id, order_id, status, location_id, canceled_at, received_at, metadata from "return" where id = ? and deleted_at is null limit 1`, [returnId])
  if (!ret) return null
  const { rows } = await pg(c).raw(`select item_id, quantity::float8 as quantity, received_quantity::float8 as received_quantity, coalesce(damaged_quantity, 0)::float8 as damaged_quantity from return_item where return_id = ? and deleted_at is null`, [returnId])
  const { rows: [o] } = await pg(c).raw(`select status, canceled_at from "order" where id = ? and deleted_at is null`, [ret.order_id])
  return { ret, items: rows.map((r: any) => ({ item_id: r.item_id, quantity: Number(r.quantity), received_quantity: Number(r.received_quantity), damaged_quantity: Number(r.damaged_quantity) })), orderCanceled: !!o && (!!o.canceled_at || o.status === "canceled") }
}

/** Throws the stable refusal for a return that cannot take this receipt; returns the per-line plan otherwise. Pure over what it is given (the unit spec drives it). */
export function planReceipt(ret: Pick<ReturnRow, "status" | "canceled_at">, items: ItemRow[], orderCanceled: boolean, lines: ReceiptLineInput[]) {
  if (ret.canceled_at || ret.status === "canceled") throw new FouladError("conflict", "This return was canceled", { reason: "return_canceled" })
  if (orderCanceled) throw new FouladError("conflict", "This order was canceled", { reason: "order_not_returnable" })
  const open = items.some((i) => i.received_quantity < i.quantity)
  if (ret.status === "received" || !open) throw new FouladError("conflict", "Every line of this return was already received", { reason: "already_received" })
  // Medusa's confirm sets a line's received quantity from the round being confirmed (it does not add to earlier rounds) and marks the
  // return received only when that one round covers every line in full. So a receipt is ONE round that accounts for the whole return;
  // a return that Medusa already marks partially received (a platform administrator's partial round) is not built on.
  if (!RECEIVABLE.includes(ret.status)) throw new FouladError("conflict", `This return is ${ret.status}; only a requested return can be received here`, { reason: "return_not_receivable", status: ret.status })
  const seen = new Set<string>()
  const plan = lines.map((l) => {
    if (seen.has(l.item_id)) throw new FouladError("invalid_input", "A line appears twice", { reason: "duplicate_line", item_id: l.item_id })
    seen.add(l.item_id)
    const it = items.find((i) => i.item_id === l.item_id)
    // Same answer for a line of another return, another order or no line at all.
    if (!it) throw new FouladError("not_found", "Return line not found", { item_id: l.item_id })
    const attempted = l.received_quantity + l.damaged_quantity
    if (attempted > it.quantity) throw new FouladError("conflict", "More than was requested would be received", { reason: "over_receipt", item_id: l.item_id, requested: it.quantity, already_received: it.received_quantity, attempted })
    if (attempted < it.quantity) throw new FouladError("conflict", "Every line must be received in full in one receipt (received plus damaged equals what the customer returned)", { reason: "partial_receipt_unsupported", item_id: it.item_id, requested: it.quantity, attempted })
    return { item_id: l.item_id, requested: it.quantity, received_now: l.received_quantity, damaged_now: l.damaged_quantity }
  })
  const missing = items.filter((i) => !seen.has(i.item_id)).map((i) => i.item_id)
  if (missing.length) throw new FouladError("conflict", "Every line of the return must be accounted for in one receipt", { reason: "partial_receipt_unsupported", missing_item_ids: missing })
  return plan
}

/**
 * Where the goods go back into stock. A return a customer requested from the storefront has no stock location (Medusa takes it
 * from the staff member who receives it), and Medusa refuses to receive managed stock without one. It is always one of THIS
 * business's locations: the one the person names, or the business's only location. Never another business's.
 */
export async function receiptLocation(ctx: CapabilityContext, ret: Pick<ReturnRow, "location_id">, asked?: string): Promise<string | null> {
  const own = await TenantScope.stockLocationIds(ctx.container, ctx.tenantId!)
  if (ret.location_id) {
    if (!own.includes(ret.location_id)) throw new FouladError("conflict", "The return's stock location does not belong to this business", { reason: "return_location_not_in_business" })
    if (asked && asked !== ret.location_id) throw new FouladError("conflict", "This return is already assigned to another stock location", { reason: "return_location_mismatch", location_id: ret.location_id })
    return ret.location_id
  }
  if (asked) {
    if (!own.includes(asked)) throw new FouladError("not_found", "Stock location not found in this business")
    return asked
  }
  if (own.length === 1) return own[0]
  throw new FouladError("conflict", "Choose the stock location the goods go back to", { reason: "location_required", locations: own })
}

const keyHash = (actorId: string, key: string | null | undefined) => (key ? crypto.createHash("sha256").update(`${actorId}:${key}`).digest("hex") : null)

async function assertReturnInBusiness(ctx: CapabilityContext, returnId: string) {
  const { rows: [r] } = await pg(ctx.container).raw(`select order_id from "return" where id = ? and deleted_at is null limit 1`, [returnId])
  if (!r) throw NOT_FOUND()
  try { await assertScopedOrder(ctx, r.order_id) } catch { throw NOT_FOUND() }
  return r.order_id as string
}

/** Read-only: what the receipt would do (dry run and approval preview). */
export async function previewReceipt(ctx: CapabilityContext, i: ReceiptInput) {
  const orderId = await assertReturnInBusiness(ctx, i.return_id)
  const cur = await readReturn(ctx.container, i.return_id)
  if (!cur) throw NOT_FOUND()
  const lines = planReceipt(cur.ret, cur.items, cur.orderCanceled, i.lines)
  const location_id = await receiptLocation(ctx, cur.ret, i.location_id)
  return { return_id: i.return_id, order_id: orderId, location_id, lines, stock: "received quantities go back into stock; damaged quantities do not", credit: "the customer's invoice is credited by the accounting flow once every line is received" }
}

/**
 * The receipt, under the order's credit lock. A same-actor, same-key replay of a stored receipt returns the stored result (also when two
 * identical calls arrive at once: the second waits for the lock, then finds the first one's ledger entry).
 */
export async function confirmReceipt(ctx: CapabilityContext, i: ReceiptInput) {
  const actor = ctx.actor
  // Second line behind humanOnly and the permission: only a signed-in person, never while acting as a business, never an AI/workflow channel.
  if (actor.type !== "user" || actor.actingAs || !["app", "rest", "test"].includes(ctx.channel)) throw new FouladError("forbidden", "Only a signed-in team member can confirm the receipt of a return", { reason: "people_only" })
  const c = ctx.container
  const orderId = await assertReturnInBusiness(ctx, i.return_id)
  const kh = keyHash(actor.id, ctx.idempotencyKey)
  return withOrderCreditLock(c, ctx.tenantId!, orderId, async () => {
    const cur = await readReturn(c, i.return_id)
    if (!cur || cur.ret.order_id !== orderId) throw NOT_FOUND()
    const ledger: any[] = Array.isArray(cur.ret.metadata?.sedra_receipts) ? cur.ret.metadata.sedra_receipts : []
    const same = kh ? ledger.find((e) => e.key_hash === kh) : null
    if (same) {
      const sameLines = JSON.stringify(same.lines.map((l: any) => [l.item_id, l.received_now, l.damaged_now]).sort()) === JSON.stringify(i.lines.map((l) => [l.item_id, l.received_quantity, l.damaged_quantity]).sort())
      if (!sameLines) throw new FouladError("idempotency_conflict", "idempotency_key was already used with a different receipt")
      return { ...same.result, replayed: true }
    }
    const lines = planReceipt(cur.ret, cur.items, cur.orderCanceled, i.lines)
    const location = await receiptLocation(ctx, cur.ret, i.location_id)
    // An order change that is already open for this return (a half-built receipt in the platform console) would be confirmed with its
    // actions: never adopt someone else's quantities.
    const { rows: open } = await pg(c).raw(`select id from order_change where return_id = ? and deleted_at is null and status in ('pending', 'requested') limit 1`, [i.return_id])
    if (open.length) throw new FouladError("conflict", "A receipt for this return is already in progress elsewhere", { reason: "receipt_in_progress" })

    const by = actor.id
    const received = i.lines.filter((l) => l.received_quantity > 0).map((l) => ({ id: l.item_id, quantity: l.received_quantity }))
    const damaged = i.lines.filter((l) => l.damaged_quantity > 0).map((l) => ({ id: l.item_id, quantity: l.damaged_quantity }))
    await beginReceiveReturnWorkflow(c).run({ input: { return_id: i.return_id, created_by: by, internal_note: i.note } as any })
    try {
      if (location !== cur.ret.location_id) await updateReturnWorkflow(c).run({ input: { return_id: i.return_id, location_id: location } as any })
      if (received.length) await receiveItemReturnRequestWorkflow(c).run({ input: { return_id: i.return_id, items: received } as any })
      if (damaged.length) await dismissItemReturnRequestWorkflow(c).run({ input: { return_id: i.return_id, items: damaged } as any })
      await confirmReturnReceiveWorkflow(c).run({ input: { return_id: i.return_id, confirmed_by: by } as any })
    } catch (e) {
      // Nothing was confirmed: drop the half-built change so no later confirm adopts it. A failure of the cleanup is reported, not hidden.
      await cancelReturnReceiveWorkflow(c).run({ input: { return_id: i.return_id } as any }).catch((ce: any) => c.resolve("logger")?.error?.(`[sedra] return receipt cleanup failed for ${i.return_id}: ${ce?.message ?? ce}`))
      throw e
    }
    const after = await readReturn(c, i.return_id)
    const at = new Date().toISOString()
    const result = {
      return_id: i.return_id, order_id: orderId, location_id: location, status: after?.ret.status ?? null, fully_received: !!after?.ret.received_at, received_at: after?.ret.received_at ?? null,
      confirmed_by: { type: "user", id: by }, confirmed_at: at, request_id: ctx.requestId, lines,
      credit_note: after?.ret.received_at ? "created by the accounting flow from the confirmed receipt (once)" : "follows when every requested line is received",
    }
    const entry = { key_hash: kh, actor: { type: "user", id: by }, at, request_id: ctx.requestId, lines, result }
    const M = `(case when jsonb_typeof(metadata) = 'object' then metadata else '{}'::jsonb end)`
    await pg(c).raw(`update "return" set metadata = jsonb_set(${M}, array['sedra_receipts']::text[], coalesce(${M}->'sedra_receipts', '[]'::jsonb) || ?::jsonb, true), updated_at = now() where id = ?`, [JSON.stringify([entry]), i.return_id])
    return result
  })
}
