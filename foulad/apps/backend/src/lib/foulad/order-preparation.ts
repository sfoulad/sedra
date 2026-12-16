import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { assertScopedOrder } from "./scope"

/**
 * Order preparation states (D8b, 2026-12-01): placed -> accepted -> preparing -> ready (for pickup or dispatch),
 * then Medusa's own fulfilment, shipment and delivered steps. Cancel stays possible from any of them through
 * orders.cancel (a "reject at accept" is orders.cancel with a reason).
 *
 * Stored as Sedra metadata on the Medusa order (`metadata.sedra_preparation`), never as a Medusa order status:
 *   { status, ready_for, accepted_at, preparing_at, ready_at, vendors: { [vendor_share_id]: { same fields } } }
 * Marketplace vendor seats move only their own entry under `vendors`; the business moves the order-level state.
 *
 * Shoppers can read order metadata (Store API), so it holds no identities: no staff, API client or vendor ids.
 * Who did each step comes from the Sedra audit log (orderHistory). Vendor entries are keyed by the opaque id of
 * the vendor's share of this order (foulad_vendor_order.id, "vord_..."), never by the vendor id; Core maps it back.
 *
 * Fulfilment implies ready: an order with an active (not canceled) fulfilment reads as ready, whatever was stored,
 * so apps and merchants that skip the preparation steps keep working exactly as before. A missing value reads as placed.
 */

export const PREPARATION_STEPS = ["placed", "accepted", "preparing", "ready"] as const
export type PreparationStep = (typeof PREPARATION_STEPS)[number]
export type PreparationStatus = PreparationStep | "canceled"
export const PREPARATION_STATUSES = [...PREPARATION_STEPS, "canceled"] as const
export const READY_FOR = ["pickup", "dispatch"] as const
export type ReadyFor = (typeof READY_FOR)[number]

export type PreparationView = {
  status: PreparationStatus
  ready_for: ReadyFor | null
  accepted_at: string | null
  preparing_at: string | null
  ready_at: string | null
  /** True when the order reads as ready because it already has a fulfilment (no ready step was recorded). */
  implied_by_fulfillment: boolean
}

type Stored = Partial<Record<"status" | "ready_for" | "accepted_at" | "preparing_at" | "ready_at", any>>

const iso = (d: any) => (d ? new Date(d).toISOString() : null)
const isObj = (v: any) => !!v && typeof v === "object" && !Array.isArray(v)

/** The stored entry: the order-level one, or a vendor share's own entry (keyed by the share id). */
export function storedPreparation(prep: any, shareKey?: string | null): Stored {
  if (!isObj(prep)) return {}
  if (!shareKey) return prep
  const v = isObj(prep.vendors) ? prep.vendors[shareKey] : null
  return isObj(v) ? v : {}
}

const stepOf = (s: any): PreparationStep => ((PREPARATION_STEPS as readonly string[]).includes(s) ? s : "placed")

/** Effective preparation state. Pure: canceled wins, then an active fulfilment implies ready, then the stored step. */
export function effectivePreparation(stored: Stored, o: { canceled: boolean; fulfilled: boolean; fulfilled_at?: any }): PreparationView {
  const step = stepOf(stored.status)
  const implied = o.fulfilled && step !== "ready"
  return {
    status: o.canceled ? "canceled" : o.fulfilled ? "ready" : step,
    ready_for: (READY_FOR as readonly string[]).includes(stored.ready_for) ? stored.ready_for : null,
    accepted_at: iso(stored.accepted_at),
    preparing_at: iso(stored.preparing_at),
    ready_at: iso(stored.ready_at) ?? (o.fulfilled ? iso(o.fulfilled_at) : null),
    implied_by_fulfillment: !o.canceled && implied,
  }
}

/** Customer-facing view (storefront / My Account): status, ready_for and timestamps only, never who acted. */
export function customerPreparation(o: any): PreparationView {
  const f = (o.fulfillments ?? []).filter((x: any) => !x.canceled_at)
  const first = f.map((x: any) => x.created_at).filter(Boolean).sort()[0]
  return effectivePreparation(storedPreparation(o.metadata?.sedra_preparation), { canceled: o.status === "canceled", fulfilled: f.length > 0, fulfilled_at: first })
}

/** Next allowed step from the given one (null when there is none). */
export function nextStep(s: PreparationStatus): PreparationStep | null {
  if (s === "canceled" || s === "ready") return null
  return PREPARATION_STEPS[PREPARATION_STEPS.indexOf(s) + 1]
}

/** Timeline events for orders.get history[] (additive event types: accepted, preparing, ready). The actor is filled from the audit log by orderHistory. */
export function preparationEvents(stored: Stored) {
  const ev: { type: string; at: string; actor: string | null; note?: string | null }[] = []
  for (const s of ["accepted", "preparing", "ready"] as const) {
    const at = iso(stored[`${s}_at`])
    if (at) ev.push({ type: s, at, actor: null, ...(s === "ready" && stored.ready_for ? { note: stored.ready_for } : {}) })
  }
  return ev
}

/* ---------------------------------------------------------------- SQL */

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

/** SQL: whether the order (alias o) has an active fulfilment; for a vendor seat, whether its share is fulfilled. */
export function fulfilledSql(vendorId?: string | null): { sql: string; bindings: any[] } {
  if (vendorId) return { sql: `exists (select 1 from foulad_vendor_order vo where vo.order_id = o.id and vo.vendor_id = ? and vo.status = 'fulfilled' and vo.deleted_at is null)`, bindings: [vendorId] }
  return {
    sql: `exists (select 1 from order_fulfillment ofl join fulfillment f on f.id = ofl.fulfillment_id
                   where ofl.order_id = o.id and ofl.deleted_at is null and f.deleted_at is null and f.canceled_at is null)`,
    bindings: [],
  }
}

/** SQL: the id of the vendor's share of order o (the key of its entry under sedra_preparation.vendors). */
const SHARE_KEY = `(select vs.id from foulad_vendor_order vs where vs.order_id = o.id and vs.vendor_id = ? and vs.deleted_at is null limit 1)`

/** SQL: the stored step for the caller (order-level, or the vendor's own entry), "placed" when missing. */
export function storedStepSql(vendorId?: string | null): { sql: string; bindings: any[] } {
  if (vendorId) return { sql: `coalesce(o.metadata->'sedra_preparation'->'vendors'->${SHARE_KEY}->>'status', 'placed')`, bindings: [vendorId] }
  return { sql: `coalesce(o.metadata->'sedra_preparation'->>'status', 'placed')`, bindings: [] }
}

/** SQL filter on the effective preparation status (orders.list preparation_status). */
export function preparationFilterSql(status: PreparationStatus, vendorId?: string | null): { sql: string; bindings: any[] } {
  const ful = fulfilledSql(vendorId)
  const st = storedStepSql(vendorId)
  if (status === "canceled") return { sql: `o.status = 'canceled'`, bindings: [] }
  if (status === "ready") return { sql: `(o.status <> 'canceled' and (${ful.sql} or ${st.sql} = 'ready'))`, bindings: [...ful.bindings, ...st.bindings] }
  return { sql: `(o.status <> 'canceled' and not ${ful.sql} and ${st.sql} = ?)`, bindings: [...ful.bindings, ...st.bindings, status] }
}

/** Preparation per order id for the caller (vendor seats see their own entry), plus operator-only vendor entries. */
export async function preparationOf(ctx: { container: any; vendorId?: string | null }, ids: string[]) {
  const out = new Map<string, PreparationView & { vendors?: any[] }>()
  if (!ids.length) return out
  const ful = fulfilledSql(ctx.vendorId)
  // Vendor seat: its own share's entry. Business: the order-level entry plus each share's entry keyed by vendor id
  // (mapped back from the share id here, server-side; shoppers never see vendor ids).
  const own = ctx.vendorId
    ? { sql: `o.metadata->'sedra_preparation'->'vendors'->${SHARE_KEY}`, bindings: [ctx.vendorId] }
    : { sql: `o.metadata->'sedra_preparation'`, bindings: [] }
  const { rows } = await pg(ctx.container).raw(
    `select o.id, o.status, ${own.sql} as prep, ${ful.sql} as fulfilled,
            (select jsonb_object_agg(vo2.vendor_id, o.metadata->'sedra_preparation'->'vendors'->vo2.id) from foulad_vendor_order vo2
              where vo2.order_id = o.id and vo2.deleted_at is null and (o.metadata->'sedra_preparation'->'vendors'->vo2.id) is not null) as by_vendor,
            (select min(f.created_at) from order_fulfillment ofl join fulfillment f on f.id = ofl.fulfillment_id
              where ofl.order_id = o.id and ofl.deleted_at is null and f.deleted_at is null and f.canceled_at is null) as fulfilled_at
       from "order" o where o.id = any(?)`, [...own.bindings, ...ful.bindings, ids])
  for (const r of rows) {
    const view: PreparationView & { vendors?: any[] } = effectivePreparation(storedPreparation(r.prep), { canceled: r.status === "canceled", fulfilled: !!r.fulfilled, fulfilled_at: r.fulfilled_at })
    // The business sees each marketplace vendor's own recorded step (vendors never see each other's).
    if (!ctx.vendorId && isObj(r.by_vendor)) {
      view.vendors = Object.entries(r.by_vendor).filter(([, v]) => isObj(v)).map(([vendor_id, v]: [string, any]) => ({ vendor_id, status: stepOf(v.status), ready_for: v.ready_for ?? null, accepted_at: iso(v.accepted_at), preparing_at: iso(v.preparing_at), ready_at: iso(v.ready_at) }))
    }
    out.set(r.id, view)
  }
  return out
}

/* ---------------------------------------------------------------- transitions */

const PREV: Record<"accepted" | "preparing" | "ready", PreparationStep> = { accepted: "placed", preparing: "accepted", ready: "preparing" }

type TransitionCtx = { container: any; tenantId: string | null; vendorId?: string | null; actor: { type: string; id: string } }

/**
 * Validates a step without changing anything (dry_run and the first half of a write). Throws 409 with
 * details.reason: order_canceled, invalid_transition (with current_status and allowed_next).
 */
export async function checkTransition(ctx: TransitionCtx, orderId: string, target: "accepted" | "preparing" | "ready") {
  await assertScopedOrder(ctx, orderId)
  const current = (await preparationOf(ctx, [orderId])).get(orderId)
  if (!current) throw new FouladError("not_found", `Order ${orderId} not found in this business`)
  if (current.status === "canceled") throw new FouladError("conflict", "This order is canceled", { reason: "order_canceled", current_status: "canceled" })
  if (current.status === target) return { current, already: true }
  if (current.status !== PREV[target]) {
    throw new FouladError("conflict", `This order is ${current.status}; it cannot move to ${target}`, { reason: "invalid_transition", current_status: current.status, allowed_next: nextStep(current.status) })
  }
  return { current, already: false }
}

/**
 * Moves the order (or the vendor's own share) one step. One conditional UPDATE: it writes only while the stored
 * step is still the expected previous one and the order is not canceled, so concurrent calls cannot skip or repeat
 * a step, and every other metadata key is kept.
 */
export async function transitionPreparation(ctx: TransitionCtx, orderId: string, target: "accepted" | "preparing" | "ready", readyFor?: ReadyFor | null) {
  const { current, already } = await checkTransition(ctx, orderId, target)
  if (already) return { order_id: orderId, preparation_status: current.status, preparation: strip(current), already: true, ...(ctx.vendorId ? { vendor_id: ctx.vendorId } : {}) }
  const now = new Date().toISOString()
  // No actor in metadata (shoppers can read it); the audit row of this call records who did it.
  const patch: Record<string, any> = { status: target, [`${target}_at`]: now }
  if (target === "ready") patch.ready_for = readyFor ?? null
  const M = `(case when jsonb_typeof(o.metadata) = 'object' then o.metadata else '{}'::jsonb end)`
  const P = `(case when jsonb_typeof(${M}->'sedra_preparation') = 'object' then ${M}->'sedra_preparation' else '{}'::jsonb end)`
  const V = `(case when jsonb_typeof(${P}->'vendors') = 'object' then ${P}->'vendors' else '{}'::jsonb end)`
  const st = storedStepSql(ctx.vendorId)
  let shareKey: string | null = null
  if (ctx.vendorId) {
    const { rows: sh } = await pg(ctx.container).raw(`select id from foulad_vendor_order where order_id = ? and vendor_id = ? and deleted_at is null limit 1`, [orderId, ctx.vendorId])
    shareKey = sh[0]?.id ?? null
    if (!shareKey) throw new FouladError("not_found", `Order ${orderId} not found in this business`)
  }
  const value = shareKey
    ? { sql: `${P} || jsonb_build_object('vendors', ${V} || jsonb_build_object(?::text, (case when jsonb_typeof(${V}->?) = 'object' then ${V}->? else '{}'::jsonb end) || ?::jsonb))`, bindings: [shareKey, shareKey, shareKey, JSON.stringify(patch)] }
    : { sql: `${P} || ?::jsonb`, bindings: [JSON.stringify(patch)] }
  const { rows } = await pg(ctx.container).raw(
    `update "order" o set metadata = jsonb_set(${M}, '{sedra_preparation}', ${value.sql}, true), updated_at = now()
      where o.id = ? and o.deleted_at is null and o.status <> 'canceled' and ${st.sql} = ?
      returning o.id`, [...value.bindings, orderId, ...st.bindings, PREV[target]])
  if (!rows.length) {
    // Another person moved it (or canceled the order) between the check and the write.
    const now2 = (await preparationOf(ctx, [orderId])).get(orderId)
    if (now2?.status === target) return { order_id: orderId, preparation_status: target, preparation: strip(now2), already: true, ...(ctx.vendorId ? { vendor_id: ctx.vendorId } : {}) }
    throw new FouladError("conflict", "This order changed meanwhile. Reload it and try again.", { reason: now2?.status === "canceled" ? "order_canceled" : "invalid_transition", current_status: now2?.status ?? null, allowed_next: now2 ? nextStep(now2.status) : null })
  }
  const after = (await preparationOf(ctx, [orderId])).get(orderId)!
  // Best-effort domain event for later notification hooks; never affects the operation.
  try {
    await ctx.container.resolve(Modules.EVENT_BUS).emit({ name: "foulad.order.preparation_changed", data: { order_id: orderId, tenant_id: ctx.tenantId, vendor_id: ctx.vendorId ?? null, status: target, ready_for: patch.ready_for ?? null } })
  } catch {}
  return { order_id: orderId, preparation_status: after.status, preparation: strip(after), already: false, ...(ctx.vendorId ? { vendor_id: ctx.vendorId } : {}) }
}

const strip = (p: PreparationView & { vendors?: any[] }) => {
  const { vendors: _v, ...rest } = p
  return rest
}
