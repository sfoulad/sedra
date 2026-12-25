import crypto from "node:crypto"
import { withOrderCreditLock } from "../order-credit-lock"
import { restockedReturnItems, receiveActionsSql } from "./return-receipt"
import { ContainerRegistrationKeys, generateEntityId } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { erpBusinessOf } from "./business"
import { erpSyncEnabled, findByEventId } from "./outbox"
import { HELD_NO_EVENT, heldInventoryRow } from "./inventory-wire"

/**
 * Inventory movement ledger (docs/contracts/core-inventory-movement-and-accounting-setup.md, section A).
 *
 * An insert-only record of every physical stock change Core can observe: a fulfilment (`sale`), a received return (`return`), a
 * manual set or adjustment and a bulk set (`adjustment`), and an `opening` baseline. A correction is a NEW movement (`reverses`),
 * never an edit; this module has no update or delete path.
 *
 * OFF BY DEFAULT: runs only when SEDRA_ERP_INVENTORY_EMITTER is on AND erp_sync is on AND the business already has an ERP ledger
 * row (this never creates a ledger: lazy provisioning stays with the first financial fact). With the flag off every function here
 * returns before it resolves anything from the container, so existing stock behaviour is untouched.
 *
 * Delivery to ERP is NOT enabled. A movement the ERP has an event for (inventory-wire.ts) is held with its exact ERP payload, reason `erp_not_deployed`;
 * the rest (sale, return, unmapped cases) keep the PROVISIONAL names below, reason `erp_no_event_for_movement` (meta.releasable false: release logic must reject them). The delivery job
 * only picks `pending` rows, so nothing is sent. `order.invoiced` and its stock posting (`update_stock`) are not touched.
 *
 * Atomicity (deviation, stated): the stock itself is changed by Medusa workflows that commit on their own, so the movement is
 * written right after, under the same Medusa inventory-item lock where the caller holds one, in its own transaction with a
 * Postgres advisory lock per (tenant, inventory item, location). A crash between the two leaves a stock change with no movement;
 * `stock_before` / `stock_after` chain breaks and the fulfilment scan in `reconcileMovements` report exactly that.
 */
export const INVENTORY_EMITTER_ENV = "SEDRA_ERP_INVENTORY_EMITTER"
const truthy = (v: unknown) => /^(1|true|on|yes)$/i.test(String(v ?? "").trim())
export const inventoryEmitterEnabled = (env: NodeJS.ProcessEnv = process.env) => truthy(env[INVENTORY_EMITTER_ENV])

/** PROVISIONAL ERP event names (ERP has not confirmed them). Nothing is sent under these names; change them in this one place. */
export const PROVISIONAL_WIRE_TYPES = { sale: "order.fulfilled", other: "inventory.movement" } as const
export const HELD_REASON = HELD_NO_EVENT   // was "wire_unconfirmed": a movement with no ERP event is explicitly not releasable

export const MOVEMENT_TYPES = ["sale", "return", "adjustment", "opening"] as const
export type MovementType = (typeof MOVEMENT_TYPES)[number]
export const MOVEMENT_REASONS = ["fulfilment", "return", "received", "correction", "damaged", "expired", "shrinkage", "count", "opening", "reversal", "other"] as const
export type MovementReason = (typeof MOVEMENT_REASONS)[number]

export const wireTypeOf = (type: MovementType) => (type === "sale" ? PROVISIONAL_WIRE_TYPES.sale : PROVISIONAL_WIRE_TYPES.other)

const ID_RE = /^[A-Za-z0-9_.:-]{8,96}$/
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

/** Deterministic movement id: `<prefix>_<parts>`, hashed when it would exceed 96 characters. Same inputs, same id. */
export function movementId(prefix: string, ...parts: string[]): string {
  const id = [prefix, ...parts].join("_")
  return ID_RE.test(id) ? id : `${prefix}_${sha(parts.join("|")).slice(0, 40)}`
}
/** The id of the movement that reverses `original` (ERP form `reversal:<original_event_id>` is a wire concern, not stored). */
export const reversalMovementId = (original: string) => (`rev_${original}`.length <= 96 ? `rev_${original}` : `rev_${sha(original).slice(0, 40)}`)

const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export type MovementActor = { type: "user" | "ai" | "system"; id: string | null }
export type MovementInput = {
  tenantId: string
  movementId: string
  type: MovementType
  reason: MovementReason
  note?: string | null
  sourceRef: string
  variantId?: string | null
  sku?: string | null
  inventoryItemId: string
  locationId: string
  /** Signed integer, never zero. */
  quantity: number
  stockBefore?: number | null
  stockAfter?: number | null
  effectiveAt?: Date
  reverses?: string | null
  actor?: MovementActor
}
export type RecordResult =
  | { status: "disabled" }
  | { status: "skipped"; reason: "erp_sync_disabled" | "no_ledger" | "unchanged" }
  | { status: "created" | "exists"; row: any }

export class MovementConflict extends Error {
  constructor(public reason: string) { super(`inventory movement conflict: ${reason}`) }
}

/** The actor of a capability call as the movement record stores it (Core's `created_by` style ids are not needed here). */
export const movementActor = (a: any): MovementActor => (a?.type === "user" || a?.type === "ai" ? { type: a.type, id: a.id ?? null } : a?.type === "api_client" ? { type: "ai", id: a.id ?? null } : { type: "system", id: null })

/**
 * Records one movement, idempotent on `movementId` and on its source. Returns the existing row for a replay; throws
 * MovementConflict when the same id arrives with different facts or when a reversal does not match its original.
 */
export async function recordMovement(c: any, input: MovementInput, env: NodeJS.ProcessEnv = process.env): Promise<RecordResult> {
  if (!inventoryEmitterEnabled(env)) return { status: "disabled" }
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "erp_sync_disabled" }
  if (!Number.isInteger(input.quantity) || input.quantity === 0) throw new MovementConflict("quantity: non-zero integer expected")
  if (!ID_RE.test(input.movementId)) throw new MovementConflict("movement_id: invalid")
  const biz = await erpBusinessOf(c, input.tenantId)
  if (!biz) return { status: "skipped", reason: "no_ledger" }
  const lockKey = `invmov:${input.tenantId}:${input.inventoryItemId}:${input.locationId}`
  const out = await pg(c).transaction(async (trx: any) => {
    await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [lockKey])
    const { rows: same } = await trx.raw(`select * from foulad_erp_inventory_movement where movement_id = ? and deleted_at is null`, [input.movementId])
    if (same[0]) {
      const r = same[0]
      if (r.tenant_id !== input.tenantId || r.inventory_item_id !== input.inventoryItemId || r.location_id !== input.locationId || Number(r.quantity) !== input.quantity || r.type !== input.type) throw new MovementConflict("same movement_id with different facts")
      return { status: "exists" as const, row: r, prev: null as string | null }
    }
    if (input.reverses) {
      const { rows: orig } = await trx.raw(`select * from foulad_erp_inventory_movement where movement_id = ? and tenant_id = ? and deleted_at is null`, [input.reverses, input.tenantId])
      const o = orig[0]
      if (!o || o.inventory_item_id !== input.inventoryItemId || o.location_id !== input.locationId || Number(o.quantity) !== -input.quantity || o.reverses) throw new MovementConflict("reversal does not match an original movement")
      const { rows: done } = await trx.raw(`select movement_id from foulad_erp_inventory_movement where reverses = ? and tenant_id = ? and deleted_at is null limit 1`, [input.reverses, input.tenantId])
      if (done[0]) return { status: "exists" as const, row: (await trx.raw(`select * from foulad_erp_inventory_movement where movement_id = ?`, [done[0].movement_id])).rows[0], prev: null }
    } else {
      const { rows: src } = await trx.raw(
        `select * from foulad_erp_inventory_movement where tenant_id = ? and type = ? and source_ref = ? and inventory_item_id = ? and location_id = ? and reverses is null and deleted_at is null`,
        [input.tenantId, input.type, input.sourceRef, input.inventoryItemId, input.locationId])
      if (src[0]) return { status: "exists" as const, row: src[0], prev: null }
    }
    const { rows: last } = await trx.raw(
      `select seq, movement_id from foulad_erp_inventory_movement where tenant_id = ? and inventory_item_id = ? and location_id = ? and deleted_at is null order by seq desc limit 1`,
      [input.tenantId, input.inventoryItemId, input.locationId])
    const seq = Number(last[0]?.seq ?? 0) + 1
    const now = new Date()
    const { rows } = await trx.raw(
      `insert into foulad_erp_inventory_movement (id, movement_id, tenant_id, type, reason, note, source_ref, variant_id, sku, inventory_item_id, location_id, quantity, stock_before, stock_after, effective_at, seq, reverses, actor_type, actor_id, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning *`,
      [generateEntityId(undefined, "erpm"), input.movementId, input.tenantId, input.type, input.reason, input.note ?? null, input.sourceRef, input.variantId ?? null, input.sku ?? null, input.inventoryItemId, input.locationId,
        input.quantity, input.stockBefore ?? null, input.stockAfter ?? null, input.effectiveAt ?? now, seq, input.reverses ?? null, input.actor?.type ?? "system", input.actor?.id ?? null, now, now])
    return { status: "created" as const, row: rows[0], prev: (last[0]?.movement_id as string | undefined) ?? null }
  })
  if (out.status === "created") await holdOutbox(c, biz, out.row, out.prev).catch(() => { c.resolve?.("logger")?.warn?.(`[erp] could not hold outbox row for inventory movement ${out.row.id}`) })
  return { status: out.status, row: out.row }
}

/** The held outbox row of a movement (status `held`: never delivered). Idempotent on the movement id. */
export async function holdOutbox(c: any, biz: { erp_business_id: string }, m: any, prevMovementId: string | null) {
  if (await findByEventId(c, m.movement_id)) return null
  // Confirmed ERP event type and exact payload where the ERP has one (inventory-wire.ts); else the provisional name and a placeholder.
  // Either way the row stays `held`: the delivery job picks only `pending`, and the ERP says the events are not available to Core until it posts "deployed".
  const w = heldInventoryRow(m)
  const type = w.releasable ? w.type : wireTypeOf(m.type)
  const reason = w.last_error_reason
  return svc(c).createErpOutboxEvents({
    event_id: m.movement_id, tenant_id: m.tenant_id, erp_business_id: biz.erp_business_id, type, source_id: String(m.source_ref).split(":")[0],
    payload: w.releasable ? w.payload : { event_id: m.movement_id, type, source_id: m.source_ref, held: reason },
    actor_type: m.actor_type ?? "system", actor_id: m.actor_id ?? null, correlation_id: null,
    status: "held", attempts: 0, next_attempt_at: new Date(), last_error_reason: reason,
    depends_on: prevMovementId ? [prevMovementId] : [],
    meta: { provisional_wire: !w.releasable, releasable: w.releasable, ...(w.releasable ? {} : { unmapped: w.unmapped }), inventory_movement: { movement_id: m.movement_id, type: m.type, seq: Number(m.seq), quantity: Number(m.quantity), stock_before: m.stock_before == null ? null : Number(m.stock_before), stock_after: m.stock_after == null ? null : Number(m.stock_after), reverses: m.reverses ?? null } },
  })
}

/** A new movement that reverses `original` (opposite sign, own id). Reversing a reversal is refused; a second reversal returns the first. */
export async function reverseMovement(c: any, original: any, actor: MovementActor = { type: "system", id: null }, env: NodeJS.ProcessEnv = process.env): Promise<RecordResult> {
  if (!inventoryEmitterEnabled(env)) return { status: "disabled" }
  if (original.reverses) throw new MovementConflict("a reversal cannot be reversed")
  return recordMovement(c, {
    tenantId: original.tenant_id, movementId: reversalMovementId(original.movement_id), type: original.type, reason: "reversal", sourceRef: original.source_ref,
    variantId: original.variant_id, sku: original.sku, inventoryItemId: original.inventory_item_id, locationId: original.location_id, quantity: -Number(original.quantity), reverses: original.movement_id, actor,
  }, env)
}

/** A set or adjustment of one level: one `adjustment` movement of the signed difference. `key` makes the id deterministic (the call's idempotency key, or batch id and row). */
export async function recordAdjustment(c: any, a: { tenantId: string; variantId?: string | null; sku?: string | null; inventoryItemId: string; locationId: string; before: number; after: number; key: string; actor?: MovementActor; note?: string | null; reason?: MovementReason }, env: NodeJS.ProcessEnv = process.env): Promise<RecordResult> {
  if (!inventoryEmitterEnabled(env)) return { status: "disabled" }
  const quantity = a.after - a.before
  if (quantity === 0) return { status: "skipped", reason: "unchanged" }
  const id = movementId("mv_adj", sha(`${a.key}|${a.inventoryItemId}|${a.locationId}`).slice(0, 40))
  return recordMovement(c, {
    tenantId: a.tenantId, movementId: id, type: "adjustment", reason: a.reason ?? "correction", note: a.note?.slice(0, 500) ?? null, sourceRef: `adj:${sha(a.key).slice(0, 24)}`,
    variantId: a.variantId, sku: a.sku, inventoryItemId: a.inventoryItemId, locationId: a.locationId, quantity, stockBefore: a.before, stockAfter: a.after, actor: a.actor,
  }, env)
}

/** Runs a capability's recording step: never fails the stock change it follows (a failure is logged and left for reconcileMovements). */
export async function safely<T>(c: any, what: string, job: () => Promise<T>): Promise<T | null> {
  try { return await job() } catch (e: any) {
    try { c.resolve("logger").error(`[erp] inventory movement not recorded (${what}): ${e?.name ?? "Error"}`) } catch { /* logging must not throw */ }
    return null
  }
}

/* ------------------------------------------------------------------ Medusa events */

const query = (c: any) => c.resolve(ContainerRegistrationKeys.QUERY)
// Loaded on use: scope.ts pulls in the module links, which unit tests of the pure parts do not need.
const tenantOfChannel = (c: any, salesChannelId: string): Promise<string | null> => require("../scope").TenantScope.tenantOfSalesChannel(c, salesChannelId)
async function tenantOfOrder(c: any, orderId: string): Promise<{ tenantId: string; order: any } | null> {
  const { data: [order] } = await query(c).graph({ entity: "order", fields: ["id", "sales_channel_id", "items.id", "items.variant_id", "items.variant_sku"], filters: { id: orderId } })
  if (!order?.sales_channel_id) return null
  const tenantId = await tenantOfChannel(c, order.sales_channel_id)
  return tenantId ? { tenantId, order } : null
}

/** Fulfilment lines of one fulfilment folded to one entry per inventory item (two lines of one item, or kit components that share an item, are ONE movement). Quantities are summed; zero or missing items are dropped. */
export function aggregateFulfilmentItems(items: any[], variantOfLine: Map<string, string | null> = new Map()): { inventoryItemId: string; quantity: number; sku: string | null; variantId: string | null }[] {
  const out = new Map<string, { inventoryItemId: string; quantity: number; sku: string | null; variantId: string | null }>()
  for (const it of items ?? []) {
    const qty = Math.round(Number(it.quantity))
    if (!it.inventory_item_id || !(qty > 0)) continue
    const prev = out.get(it.inventory_item_id)
    if (prev) prev.quantity += qty
    else out.set(it.inventory_item_id, { inventoryItemId: it.inventory_item_id, quantity: qty, sku: it.sku ?? null, variantId: variantOfLine.get(it.line_item_id) ?? null })
  }
  return [...out.values()]
}

/**
 * A movement conflict is permanent (the same source arrived with different facts): retrying cannot help, so the event bus must NOT
 * retry forever. It is held visibly instead: a failed audit entry (operations.failed) with a reason code, and the source stays
 * listed by `reconcileMovements` (missing fulfilments). Any other error is transient and propagates so the bus retries.
 */
async function holdConflict<T extends object>(c: any, tenantId: string, what: string, ref: string, e: unknown, partial: T): Promise<T & { skipped: string }> {
  if (!(e instanceof MovementConflict)) throw e
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: "system", actor_id: "system", tenant_id: tenantId, capability: "inventory.movement_record", action_class: "write", status: "failed", channel: "system",
      input_redacted: { what, ref }, result_summary: { reason: e.reason }, duration_ms: 0, idempotency_key: `${what}:${ref}:conflict`,
    })
  } catch { /* the hold is still visible through reconcileMovements */ }
  return { ...partial, skipped: "movement_conflict" }
}

/** `order.fulfillment_created`: one `sale` movement (negative) per fulfilled inventory item and location; partial quantities are separate fulfilments. */
export async function recordFulfilment(c: any, orderId: string, fulfillmentId: string, env: NodeJS.ProcessEnv = process.env): Promise<{ created: number; existing: number; skipped?: string }> {
  if (!inventoryEmitterEnabled(env)) return { created: 0, existing: 0, skipped: "disabled" }
  const t = await tenantOfOrder(c, orderId)
  if (!t) return { created: 0, existing: 0, skipped: "no_tenant" }
  const { data: [f] } = await query(c).graph({ entity: "fulfillment", fields: ["id", "location_id", "canceled_at", "created_at", "items.inventory_item_id", "items.quantity", "items.sku", "items.line_item_id"], filters: { id: fulfillmentId } })
  if (!f || f.canceled_at) return { created: 0, existing: 0, skipped: "fulfillment_not_found" }
  const variantOf = new Map<string, string | null>((t.order.items ?? []).map((i: any) => [i.id, i.variant_id ?? null]))
  let created = 0, existing = 0
  try {
    // Medusa's fulfilment item quantity is the line quantity times the component's required_quantity: the same figure it takes off the level.
    for (const it of aggregateFulfilmentItems(f.items ?? [], variantOf)) {
      const r = await recordMovement(c, {
        tenantId: t.tenantId, movementId: movementId("mv_ful", f.id, it.inventoryItemId, f.location_id), type: "sale", reason: "fulfilment", sourceRef: f.id,
        variantId: it.variantId, sku: it.sku, inventoryItemId: it.inventoryItemId, locationId: f.location_id, quantity: -it.quantity, effectiveAt: f.created_at ? new Date(f.created_at) : new Date(),
      }, env)
      if (r.status === "created") created++
      else if (r.status === "exists") existing++
      else return { created, existing, skipped: r.status === "skipped" ? r.reason : r.status }
    }
  } catch (e) { return holdConflict(c, t.tenantId, "fulfilment", fulfillmentId, e, { created, existing }) }
  return { created, existing }
}

/** `order.fulfillment_canceled`: a reversing movement for each sale movement of that fulfilment. */
export async function recordFulfilmentCanceled(c: any, orderId: string, fulfillmentId: string, env: NodeJS.ProcessEnv = process.env): Promise<{ reversed: number; none: boolean; skipped?: string }> {
  if (!inventoryEmitterEnabled(env)) return { reversed: 0, none: false, skipped: "disabled" }
  const t = await tenantOfOrder(c, orderId)
  if (!t) return { reversed: 0, none: false, skipped: "no_tenant" }
  const { rows } = await pg(c).raw(`select * from foulad_erp_inventory_movement where tenant_id = ? and type = 'sale' and source_ref = ? and reverses is null and deleted_at is null order by seq`, [t.tenantId, fulfillmentId])
  let reversed = 0
  try {
    for (const m of rows) {
      const r = await reverseMovement(c, m, { type: "system", id: null }, env)
      if (r.status === "created") reversed++
    }
  } catch (e) { return { ...(await holdConflict(c, t.tenantId, "fulfilment_cancel", fulfillmentId, e, { reversed })), none: false } }
  // none: the fulfilment predates the emitter (its stock change has no movement to reverse; the baseline rule covers it).
  return { reversed, none: rows.length === 0 }
}

/**
 * `order.return_received`: a `return` movement (positive) per inventory item restocked at the return's location. A return can be
 * received in steps: each step records only the quantity not yet recorded, as receipt n of that return (`<return>:<n>`).
 */
export async function recordReturnReceived(c: any, orderId: string, returnId: string, env: NodeJS.ProcessEnv = process.env): Promise<{ created: number; skipped?: string }> {
  if (!inventoryEmitterEnabled(env)) return { created: 0, skipped: "disabled" }
  const { data: [order] } = await query(c).graph({ entity: "order", fields: ["id", "sales_channel_id", "items.id", "items.variant_id", "items.variant_sku", "items.variant.inventory_items.inventory_item_id", "items.variant.inventory_items.required_quantity"], filters: { id: orderId } })
  const tenantId = order?.sales_channel_id ? await tenantOfChannel(c, order.sales_channel_id) : null
  if (!tenantId) return { created: 0, skipped: "no_tenant" }
  const { data: [ret] } = await query(c).graph({ entity: "return", fields: ["id", "order_id", "location_id", "received_at", "items.item_id", "items.received_quantity", "items.damaged_quantity"], filters: { id: returnId } })
  if (!ret || ret.order_id !== orderId || !ret.location_id) return { created: 0, skipped: "return_not_found" }
  const lines = new Map<string, any>((order.items ?? []).map((i: any) => [i.id, i]))
  // Read, compare and record under the order's lock: two steps handled at once must not both claim the same receipt number.
  return withOrderCreditLock(c, tenantId, orderId, async () => {
  const wanted = new Map<string, { qty: number; variantId: string | null; sku: string | null }>()
  for (const ri of await restockedReturnItems(c, returnId, ret.items ?? [])) {
    const line = lines.get(ri.item_id)
    const received = Math.round(ri.quantity)
    if (!line || !(received > 0)) continue
    for (const ii of line.variant?.inventory_items ?? []) {
      const prev = wanted.get(ii.inventory_item_id)
      wanted.set(ii.inventory_item_id, { qty: (prev?.qty ?? 0) + received * Math.round(Number(ii.required_quantity ?? 1)), variantId: line.variant_id ?? null, sku: line.variant_sku ?? null })
    }
  }
  let created = 0
  try {
  for (const [itemId, w] of wanted) {
    const { rows } = await pg(c).raw(
      `select coalesce(sum(quantity), 0)::int as q, count(*)::int as n from foulad_erp_inventory_movement
        where tenant_id = ? and type = 'return' and split_part(source_ref, ':', 1) = ? and inventory_item_id = ? and location_id = ? and reverses is null and deleted_at is null`,
      [tenantId, returnId, itemId, ret.location_id])
    const delta = w.qty - Number(rows[0].q)
    if (delta <= 0) continue
    const n = Number(rows[0].n) + 1
    const r = await recordMovement(c, {
      tenantId, movementId: movementId("mv_ret", returnId, itemId, ret.location_id, String(n)), type: "return", reason: "return", sourceRef: `${returnId}:${n}`,
      variantId: w.variantId, sku: w.sku, inventoryItemId: itemId, locationId: ret.location_id, quantity: delta, effectiveAt: ret.received_at ? new Date(ret.received_at) : new Date(),
    }, env)
    if (r.status === "created") created++
  }
  } catch (e) { return holdConflict(c, tenantId, "return", returnId, e, { created }) }
  return { created }
  })
}

/**
 * Catch-up for received returns whose movement was never recorded (the order lock timed out, or the event bus gave up): every return with
 * a confirmed receipt step newer than its newest movement is recorded again (`recordReturnReceived` records only what is missing). Run by
 * the ERP sweep. Nothing before the business's first movement is touched (the baseline rule), and a held conflict is not retried.
 */
export async function sweepReturnMovements(c: any, tenantId: string, since: Date, limit: number, env: NodeJS.ProcessEnv = process.env): Promise<{ created: number; errors: number }> {
  const out = { created: 0, errors: 0 }
  if (!inventoryEmitterEnabled(env)) return out
  const { rows } = await pg(c).raw(
    `select r.id, r.order_id from "return" r
       join "order" o on o.id = r.order_id and o.deleted_at is null
       join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null and l.foulad_tenant_id = ?
      cross join lateral (select coalesce((select max(a.updated_at) ${receiveActionsSql("r")}), r.received_at) as at) got
      where r.deleted_at is null and got.at >= ?
        and got.at >= (select min(created_at) from foulad_erp_inventory_movement where tenant_id = ? and deleted_at is null)
        and exists (select 1 from return_item ri join order_line_item li on li.id = ri.item_id
                      join product_variant_inventory_item pvi on pvi.variant_id = li.variant_id and pvi.deleted_at is null
                     where ri.return_id = r.id and ri.deleted_at is null)
        and not exists (select 1 from foulad_erp_inventory_movement m where m.tenant_id = ? and m.type = 'return' and m.deleted_at is null
                          and split_part(m.source_ref, ':', 1) = r.id and m.created_at >= got.at)
        and not exists (select 1 from foulad_audit_log a where a.tenant_id = ? and a.idempotency_key = 'return:' || r.id || ':conflict')
      order by got.at desc limit ?`, [tenantId, since, tenantId, tenantId, tenantId, limit])
  for (const r of rows) {
    try {
      out.created += (await recordReturnReceived(c, r.order_id, r.id, env)).created
    } catch {
      out.errors += 1
      c.resolve?.("logger")?.warn?.(`[erp] sweep could not record the movement of return ${r.id}`)
    }
  }
  return out
}

/* ------------------------------------------------------------------ reconciliation (script only, never scheduled) */

const SC_LINK = "foulad_tenant_foulad_tenant_sales_channel_sales_channel"
const SAMPLE = 20
/** Rows read per page: nothing here ever loads a tenant's whole history (or a huge array parameter) at once. */
export const RECONCILE_PAGE = 1000
/** An effective time earlier than the latest one already recorded in the series by more than this is "misordered" (clock skew and event delay are not). */
export const MISORDER_TOLERANCE_MS = 5000

export type MovementReconciliation = {
  tenant_id: string
  dry_run: boolean
  movements: number
  series: number
  /** Fulfilments (created since the first movement) with stock items and no sale movement; apply records them. */
  missing: { fulfilments: number; outbox_rows: number; reversal_originals: number; chain_breaks: number; seq_gaps: number }
  /** More than one original per source, more than one reversal per original. Blocked by unique indexes: non-zero means the index is absent. */
  duplicated: { sources: number; reversals: number }
  /** Effective time earlier than the latest in the series by more than the tolerance (reversals excluded: they are dated when recorded). */
  misordered: number
  applied: { movements_created: number; outbox_rows_created: number }
  samples: Record<string, any[]>
}

/**
 * The running-balance check of one series, pure. A row that carries `stock_before` must equal the balance the previous rows leave
 * (rows without a level, sale and return, still move the balance by their quantity, so they no longer mask a break); a row that
 * carries both levels must satisfy stock_after = stock_before + quantity. Returns the new balance and the defects found.
 */
export function chainStep(balance: number | null, row: { stock_before: number | null; stock_after: number | null; quantity: number }): { balance: number | null; breaks: ("continuity" | "arithmetic")[] } {
  const breaks: ("continuity" | "arithmetic")[] = []
  if (row.stock_before != null) {
    if (balance != null && row.stock_before !== balance) breaks.push("continuity")
    if (row.stock_after != null && row.stock_after !== row.stock_before + row.quantity) breaks.push("arithmetic")
    return { balance: row.stock_after ?? row.stock_before + row.quantity, breaks }
  }
  return { balance: balance == null ? null : balance + row.quantity, breaks }
}

/**
 * Per-variant control (a series is one tenant, inventory item and location): finds missing, duplicated and misordered movements, not
 * only an aggregate difference. Read-only by default (dry run). With dryRun false it records the missing fulfilment movements and the
 * missing held outbox rows (with their dependency on the previous movement; never edits or deletes a movement); that needs the flag
 * on. Reads in keyset pages of RECONCILE_PAGE rows. Returns counts and at most 20 sample ids per kind.
 */
export async function reconcileMovements(c: any, opts: { tenantId: string; dryRun?: boolean; pageSize?: number }, env: NodeJS.ProcessEnv = process.env): Promise<MovementReconciliation> {
  const dry = opts.dryRun !== false
  const t = opts.tenantId
  const PAGE = Math.max(1, Math.floor(opts.pageSize ?? RECONCILE_PAGE))
  const samples: Record<string, any[]> = {}
  const add = (k: string, v: any) => { (samples[k] ??= []).length < SAMPLE && samples[k].push(v) }
  const out: MovementReconciliation = { tenant_id: t, dry_run: dry, movements: 0, series: 0, missing: { fulfilments: 0, outbox_rows: 0, reversal_originals: 0, chain_breaks: 0, seq_gaps: 0 }, duplicated: { sources: 0, reversals: 0 }, misordered: 0, applied: { movements_created: 0, outbox_rows_created: 0 }, samples }

  // Per-series scan, keyset paged on (inventory_item_id, location_id, seq).
  let cur: [string, string, number] | null = null
  let key = "", prev: any = null, balance: number | null = null, maxEffective = 0
  for (;;) {
    const { rows }: { rows: any[] } = await pg(c).raw(
      `select movement_id, type, inventory_item_id, location_id, quantity, stock_before, stock_after, effective_at, seq, reverses from foulad_erp_inventory_movement
        where tenant_id = ? and deleted_at is null ${cur ? "and (inventory_item_id, location_id, seq) > (?, ?, ?)" : ""} order by inventory_item_id, location_id, seq limit ?`,
      cur ? [t, cur[0], cur[1], cur[2], PAGE] : [t, PAGE])
    for (const m of rows) {
      out.movements++
      const k = `${m.inventory_item_id}|${m.location_id}`
      if (k !== key) { out.series++; key = k; prev = null; balance = null; maxEffective = 0 }
      const q = Number(m.quantity)
      if (prev && Number(m.seq) !== Number(prev.seq) + 1) { out.missing.seq_gaps++; add("seq_gaps", { movement_id: m.movement_id, after_seq: Number(prev.seq), seq: Number(m.seq) }) }
      const step = chainStep(balance, { stock_before: m.stock_before == null ? null : Number(m.stock_before), stock_after: m.stock_after == null ? null : Number(m.stock_after), quantity: q })
      for (const b of step.breaks) { out.missing.chain_breaks++; add("chain_breaks", { movement_id: m.movement_id, kind: b, expected_before: balance, stock_before: m.stock_before == null ? null : Number(m.stock_before) }) }
      balance = step.balance
      const at = new Date(m.effective_at).getTime()
      if (!m.reverses) {
        if (maxEffective && at < maxEffective - MISORDER_TOLERANCE_MS) { out.misordered++; add("misordered", { movement_id: m.movement_id, effective_at: m.effective_at }) }
        if (at > maxEffective) maxEffective = at
      }
      prev = m
    }
    if (rows.length < PAGE) break
    const last = rows[rows.length - 1]
    cur = [last.inventory_item_id, last.location_id, Number(last.seq)]
  }

  // Duplicates and orphans in SQL (indexes should make these zero; the check proves it).
  const { rows: dupSrc } = await pg(c).raw(
    `select type, source_ref, inventory_item_id, location_id, count(*)::int as n from foulad_erp_inventory_movement where tenant_id = ? and deleted_at is null and reverses is null
      group by 1, 2, 3, 4 having count(*) > 1 limit 1000`, [t])
  out.duplicated.sources = dupSrc.length
  for (const d of dupSrc) add("duplicated_sources", { type: d.type, source_ref: d.source_ref, count: d.n })
  const { rows: dupRev } = await pg(c).raw(`select reverses, count(*)::int as n from foulad_erp_inventory_movement where tenant_id = ? and deleted_at is null and reverses is not null group by 1 having count(*) > 1 limit 1000`, [t])
  out.duplicated.reversals = dupRev.length
  for (const d of dupRev) add("duplicated_reversals", { reverses: d.reverses, count: d.n })
  const { rows: orphan } = await pg(c).raw(
    `select m.movement_id, m.reverses from foulad_erp_inventory_movement m where m.tenant_id = ? and m.deleted_at is null and m.reverses is not null
        and not exists (select 1 from foulad_erp_inventory_movement o where o.tenant_id = m.tenant_id and o.movement_id = m.reverses and o.deleted_at is null) limit 1000`, [t])
  out.missing.reversal_originals = orphan.length
  for (const o of orphan) add("reversal_originals", { movement_id: o.movement_id, reverses: o.reverses })

  // Movements without their held outbox row (counted in SQL, repaired in pages).
  const noOutboxSql = `from foulad_erp_inventory_movement m where m.tenant_id = ? and m.deleted_at is null
        and not exists (select 1 from foulad_erp_outbox x where x.tenant_id = m.tenant_id and x.event_id = m.movement_id and x.deleted_at is null)`
  out.missing.outbox_rows = (await pg(c).raw(`select count(*)::int as n ${noOutboxSql}`, [t])).rows[0].n
  for (const r of (await pg(c).raw(`select m.movement_id ${noOutboxSql} order by m.created_at limit ${SAMPLE}`, [t])).rows) add("outbox_rows", { movement_id: r.movement_id })

  // Fulfilments that happened after the emitter started recording for this business but have no sale movement.
  const { rows: gap } = await pg(c).raw(
    `select f.id as fulfillment_id, ofu.order_id from fulfillment f
       join order_fulfillment ofu on ofu.fulfillment_id = f.id and ofu.deleted_at is null
       join "order" o on o.id = ofu.order_id and o.deleted_at is null
       join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null and l.foulad_tenant_id = ?
      where f.deleted_at is null and f.canceled_at is null
        and f.created_at >= (select min(created_at) from foulad_erp_inventory_movement where tenant_id = ? and deleted_at is null)
        and exists (select 1 from fulfillment_item fi where fi.fulfillment_id = f.id and fi.deleted_at is null and fi.inventory_item_id is not null)
        and not exists (select 1 from foulad_erp_inventory_movement m where m.tenant_id = ? and m.type = 'sale' and m.source_ref = f.id and m.deleted_at is null)
      order by f.created_at limit 200`, [t, t, t])
  out.missing.fulfilments = gap.length
  for (const g of gap) add("fulfilments", { fulfillment_id: g.fulfillment_id })

  if (!dry && inventoryEmitterEnabled(env)) {
    for (const g of gap) { const r = await recordFulfilment(c, g.order_id, g.fulfillment_id, env); out.applied.movements_created += r.created }
    const biz = await erpBusinessOf(c, t)
    if (biz) {
      for (;;) {
        const { rows: batch } = await pg(c).raw(`select m.* ${noOutboxSql} order by m.created_at, m.id limit ${PAGE}`, [t])
        if (!batch.length) break
        let made = 0
        for (const m of batch) {
          // The dependency every held row has: the previous movement of the same series.
          const { rows: pv } = await pg(c).raw(`select movement_id from foulad_erp_inventory_movement where tenant_id = ? and inventory_item_id = ? and location_id = ? and seq < ? and deleted_at is null order by seq desc limit 1`, [t, m.inventory_item_id, m.location_id, m.seq])
          if (await holdOutbox(c, biz, m, pv[0]?.movement_id ?? null)) { out.applied.outbox_rows_created++; made++ }
        }
        if (!made) break // nothing more can be created (a concurrent writer holds the same ids): never spin
      }
    }
  }
  return out
}
