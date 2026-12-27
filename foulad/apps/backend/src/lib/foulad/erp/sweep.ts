import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { erpGatewayConfig, reconcileEvents, type ErpGatewayConfig, type ReconcileResult } from "./client"
import { emitBookingFinancials } from "./booking-emit"
import { emitOrderCancelled, emitOrderInvoiced, emitOrderReturned, emitPaymentCaptured, emitPaymentRefunded, emitPaymentReversed, notAReversalRefund } from "./emit"
import { seedMasterData } from "./master"
import { revalidateCreditNoteHolds } from "./credit-note-hold"
import { receiveActionsSql } from "./return-receipt"
import { inventoryEmitterEnabled, sweepReturnMovements } from "./inventory-movement"
import { auditDeadLetter, erpEligible, erpSyncEnabled } from "./outbox"
import { pullErpFeeds, reconcileInboundAll } from "./feed"

/**
 * Catch-up sweep and reconciliation (ADR 0021). The subscribers enqueue right after the commerce event; if that fails
 * (the event bus gave up, a deploy interrupted it) the fact would be lost silently. The sweep closes that gap: for every
 * business that has an ERP ledger it looks, in the source tables, for facts of the last `lookbackDays` that have no outbox
 * row and re-runs the same idempotent emitter. A fact that already has a row (applied, pending or dead letter) is never
 * touched, so the sweep cannot duplicate anything: the event id is deterministic per source fact.
 *
 * Facts and their emitters: order placed -> order.invoiced; captured payment -> payment.captured / deposit.received;
 * canceled order -> order.cancelled; confirmed return receipt (also partial) -> order.returned; refund -> payment.refunded; reversal of an offline payment -> payment.reversed. Master data drift
 * (profile, products, customers) is repaired by seedMasterData, which only emits changed records.
 *
 * Reconciliation asks ERP (read-only `reconcile`) about rows Core thinks are applied: a document ERP does not have is put
 * back in the outbox (idempotent); an amount that differs from Core's own figures is recorded as `mismatch` and audited (it
 * appears in operations.failed). Core's tax is never recomputed: the comparison uses the figures Core stored at emit time.
 *
 * No ledger backfill: a ledger is created only by a business's first financial fact (lazy provisioning, owner decision
 * 2026-12-06). Orders placed before the books start are not invoiced and their money events become skipped `pre_ledger` rows.
 *
 * Not covered, by design: a fact of a business that has no ERP row yet (it is not eligible, or the backfill has not reached
 * it yet; its first fact creates the row, and an event-bus failure before that is retried by the bus).
 */
const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const SC_LINK = "foulad_tenant_foulad_tenant_sales_channel_sales_channel"

export const SWEEP_LOOKBACK_DAYS = 14
export const SWEEP_BATCH = 200
/** Invoice totals may differ from Core's expectation by rounding at ERP (a few fils); anything above is a mismatch. */
export const INVOICE_TOLERANCE = 0.002
export const AMOUNT_TOLERANCE = 0.0005
export const RECONCILE_MAX_REQUEUES = 3

export type SweepSummary = { returnMovements?: number; skipped?: string; backfill_waiting?: number; businesses: number; invoices: number; payments: number; cancellations: number; returns: number; refunds: number; reversals: number; bookingFinancials: number; errors: number; seeded: number; requested: number }

type Q = { sql: string; args: any[] }

/** Source facts without an outbox row, per kind. `since` bounds the lookback; every query is scoped to the tenant. */
function queries(tenantId: string, since: Date, limit: number, booksStart: Date | null = null): Record<"invoices" | "payments" | "bookingPayments" | "bookingFinancials" | "cancellations" | "returns" | "refunds" | "reversals", Q> {
  // An unbuilt dead letter (no ERP event in its payload) does not count as a row: the emitter heals it when the fact can be built now.
  const noRow = (idExpr: string) => `not exists (select 1 from foulad_erp_outbox x where x.deleted_at is null and x.event_id = ${idExpr} and x.payload->>'event_id' is not null)`
  // One event per capture (the first under the original id): a payment is missing facts while it has more captures than real outbox rows.
  const capturesMissing = `(select greatest(count(*), 1) from capture cp where cp.payment_id = p.id and cp.deleted_at is null)
                 > (select count(*) from foulad_erp_outbox x where x.deleted_at is null and x.type in ('payment.captured', 'deposit.received') and x.source_id = p.id and x.payload->>'event_id' is not null)`
  // Orders placed before the books started are never invoiced (no history is replayed); their later money events are recorded by the emitters as skipped (pre_ledger).
  const invoiceSince = booksStart && booksStart.getTime() > since.getTime() ? booksStart : since
  const own = `join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null and l.foulad_tenant_id = ?`
  return {
    invoices: {
      sql: `select o.id from "order" o ${own}
             where o.deleted_at is null and o.created_at >= ? and coalesce(o.is_draft_order, false) = false and o.status <> 'canceled' and ${noRow(`'ord_' || o.id || ':invoiced'`)}
             order by o.created_at asc limit ?`,
      args: [tenantId, invoiceSince, limit],
    },
    payments: {
      sql: `select p.id from payment p
              join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null
              join "order" o on o.id = opc.order_id and o.deleted_at is null ${own}
             where p.deleted_at is null and p.captured_at is not null and p.captured_at >= ?
               and ${capturesMissing}
             order by p.captured_at asc limit ?`,
      args: [tenantId, since, limit],
    },
    bookingPayments: {
      sql: `select p.id from payment p
              join foulad_booking b on b.payment_collection_id = p.payment_collection_id and b.deleted_at is null and b.tenant_id = ?
             where p.deleted_at is null and p.captured_at is not null and p.captured_at >= ? and ${noRow(`'pay_' || p.id || ':deposit'`)}
             order by p.captured_at asc limit ?`,
      args: [tenantId, since, limit],
    },
    // A completed booking with no invoice row yet, or a cancelled / no-show booking with money paid and no refund or reversal row of its deposit yet.
    // A cancellation emits no order.cancelled (ERP refuses it for a never-invoiced order), so the invoice or cancel row is no longer its marker.
    // A retained fee is never invoiced, so a no-show or a cancellation that keeps everything owes no row. Money recorded after the first emission is a known gap.
    bookingFinancials: {
      sql: `select b.id from foulad_booking b
             where b.tenant_id = ? and b.deleted_at is null and b.status in ('completed', 'cancelled', 'no_show') and b.updated_at >= ? and b.price > 0
               and ((b.status = 'completed'
                     and not exists (select 1 from foulad_erp_outbox x where x.deleted_at is null and x.tenant_id = b.tenant_id and x.source_id = b.id and x.type = 'order.invoiced' and x.payload->>'event_id' is not null))
                 or (b.status in ('cancelled', 'no_show') and b.paid_amount > 0
                     and not exists (select 1 from foulad_erp_outbox x where x.deleted_at is null and x.tenant_id = b.tenant_id and x.meta->'booking_lifecycle'->>'booking' = b.id and x.type in ('payment.refunded', 'payment.reversed'))))
             order by b.updated_at desc limit ?`,
      args: [tenantId, since, limit],
    },
    cancellations: {
      sql: `select o.id from "order" o ${own}
             where o.deleted_at is null and o.status = 'canceled' and o.canceled_at >= ? and ${noRow(`'ord_' || o.id || ':cancelled'`)}
               and exists (select 1 from foulad_erp_outbox i where i.deleted_at is null and i.event_id = 'ord_' || o.id || ':invoiced')
             order by o.canceled_at asc limit ?`,
      args: [tenantId, since, limit],
    },
    // Returns with more confirmed units than their order.returned rows stand for: partial receipts have no received_at (return-receipt.ts).
    returns: {
      sql: `select r.id, r.order_id from "return" r join "order" o on o.id = r.order_id and o.deleted_at is null ${own}
             cross join lateral (select greatest(coalesce((select sum(ri.received_quantity) from return_item ri where ri.return_id = r.id and ri.deleted_at is null), 0),
                                                 coalesce((select sum((a.details->>'quantity')::numeric) ${receiveActionsSql("r")}), 0)) as qty,
                                        coalesce((select max(a.updated_at) ${receiveActionsSql("r")}), r.received_at) as at) got
             where r.deleted_at is null and got.qty > 0 and got.at >= ?
               and not exists (select 1 from foulad_erp_outbox x where x.deleted_at is null and x.type = 'order.returned' and x.source_id = r.id and x.status = 'skipped'
                                 and coalesce(x.payload->'lines', x.meta->'return_lines') is null)
               and got.qty > coalesce((select sum((l->>'qty')::numeric) from foulad_erp_outbox x
                                         cross join lateral jsonb_array_elements(coalesce(x.payload->'lines', x.meta->'return_lines', '[]'::jsonb)) l
                                        where x.deleted_at is null and x.type = 'order.returned' and x.source_id = r.id
                                          and not (x.status = 'skipped' and x.last_error_reason is not distinct from 'credit_exceeds_invoice')
                                          and not exists (select 1 from foulad_erp_outbox s where s.deleted_at is null and s.tenant_id = x.tenant_id and s.event_id = x.meta->>'superseded_by')), 0)
             order by got.at asc limit ?`,
      args: [tenantId, since, limit],
    },
    refunds: {
      sql: `select r.payment_id as id, min(r.created_at) as created_at from refund r
              join payment p on p.id = r.payment_id and p.deleted_at is null
              join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null
              join "order" o on o.id = opc.order_id and o.deleted_at is null ${own}
             where r.deleted_at is null and r.status <> 'failed' and r.created_at >= ? and ${notAReversalRefund("r")} and ${noRow(`'ref_' || r.id || ':refunded'`)}
             group by r.payment_id order by min(r.created_at) asc limit ?`,
      args: [tenantId, since, limit],
    },
    // A reversal of an offline payment on an order (booking reversals are not ledger facts) without its payment.reversed row.
    reversals: {
      sql: `select r.id from foulad_payment_record r
             where r.deleted_at is null and r.kind = 'reversal' and r.target_type = 'order' and r.tenant_id = ? and r.created_at >= ? and ${noRow(`'rev_' || r.id || ':reversed'`)}
             order by r.created_at asc limit ?`,
      args: [tenantId, since, limit],
    },
  }
}

export async function sweepMissingFacts(c: any, opts: { env?: NodeJS.ProcessEnv; now?: Date; lookbackDays?: number; batch?: number; skipMaster?: boolean } = {}): Promise<SweepSummary> {
  const env = opts.env ?? process.env
  const out: SweepSummary = { businesses: 0, invoices: 0, payments: 0, cancellations: 0, returns: 0, refunds: 0, reversals: 0, bookingFinancials: 0, errors: 0, seeded: 0, requested: 0 }
  if (!erpSyncEnabled(env)) return { ...out, skipped: "disabled" }
  // No backfill: the sweep never creates a ledger (lazy provisioning). `requested` stays 0 (kept for the summary shape).
  const now = opts.now ?? new Date()
  const since = new Date(now.getTime() - (opts.lookbackDays ?? SWEEP_LOOKBACK_DAYS) * 86_400_000)
  const limit = opts.batch ?? SWEEP_BATCH
  // A ledger that failed, or whose merchant notice is still open, is brought in step with its setup state (one notice per transition).
  for (const b of await require("./business").allErpBusinesses(c, { $or: [{ state: "failed" }, { setup_notice_state: { $ne: null } }] })) await require("./notice").syncSetupNotice(c, b.tenant_id, env, now)
  const businesses = await require("./business").allErpBusinesses(c, { state: ["requested", "provisioning", "ready"] })
  const corr = `sweep-${now.toISOString().slice(0, 10)}`
  for (const biz of businesses) {
    const gate = await erpEligible(c, biz.tenant_id, env)
    if (!gate.ok) continue
    out.businesses += 1
    const q = queries(biz.tenant_id, since, limit, biz.books_start_at ? new Date(biz.books_start_at) : null)
    const run = async (kind: keyof typeof q, fn: (r: any) => Promise<unknown>, counter: keyof SweepSummary) => {
      const { rows } = await pg(c).raw(q[kind].sql, q[kind].args)
      for (const r of rows) {
        try {
          await fn(r)
          ;(out[counter] as number) += 1
        } catch {
          out.errors += 1
          c.resolve?.("logger")?.warn?.(`[erp] sweep could not enqueue ${kind} ${r.id}`)
        }
      }
    }
    await run("invoices", (r) => emitOrderInvoiced(c, r.id, corr, env), "invoices")
    await run("payments", (r) => emitPaymentCaptured(c, r.id, corr, env), "payments")
    await run("bookingFinancials", (r) => emitBookingFinancials(c, r.id, corr, env), "bookingFinancials")
    await run("bookingPayments", (r) => emitPaymentCaptured(c, r.id, corr, env), "payments")
    await run("cancellations", (r) => emitOrderCancelled(c, r.id, corr, env), "cancellations")
    await run("returns", (r) => emitOrderReturned(c, r.order_id, r.id, corr, env), "returns")
    await run("refunds", (r) => emitPaymentRefunded(c, r.id, corr, env), "refunds")
    await run("reversals", (r) => emitPaymentReversed(c, r.id, corr, env), "reversals")
    // Inventory movements (SEDRA_ERP_INVENTORY_EMITTER, off by default): received returns whose movement was lost.
    if (inventoryEmitterEnabled(env)) {
      try {
        const m = await sweepReturnMovements(c, biz.tenant_id, since, limit, env)
        out.returnMovements = (out.returnMovements ?? 0) + m.created
        out.errors += m.errors
      } catch {
        out.errors += 1
      }
    }
    // Credit-note holds (ERP 422 credit_note_open): re-read the related refunds and record whether the hold is now a release candidate. Display and audit only:
    // nothing is released here (allowlist, previewed ids and a person's approval stay in the release module). Tenant-scoped, never changes the stored event.
    try {
      await revalidateCreditNoteHolds(c, biz.tenant_id, now)
    } catch {
      out.errors += 1
    }
    if (biz.state === "ready" && !opts.skipMaster) {
      try {
        const s = await seedMasterData(c, biz.tenant_id, env)
        out.seeded += s.profile + s.products + s.customers
      } catch {
        out.errors += 1
      }
    }
  }
  return out
}

/* ------------------------------------------------------------------ reconciliation */

export type ReconcileSummary = { skipped?: string; checked: number; matched: number; mismatch: number; requeued: number; unknown: number }
const RECONCILED_TYPES = ["order.invoiced", "payment.captured", "order.returned", "order.cancelled", "payment.refunded", "deposit.received", "payout.settled", "chargeback.opened"]

const near = (a: unknown, b: unknown, tol: number) => Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Math.abs(Number(a) - Number(b)) <= tol

/** The comparison for one applied row against what ERP reports, or null when the type has no amount to compare. */
export function compareWithErp(row: any, found: { doctype: string; docstatus: number; amount: number | null; is_return?: number | null; payment_type?: string | null }): { status: "matched" | "mismatch"; erp_amount: number | null; core_amount: number | null } {
  const ev = row.payload ?? {}
  const erp = found.amount === null || found.amount === undefined ? null : Number(found.amount)
  if (found.docstatus !== 1) return { status: "mismatch", erp_amount: erp, core_amount: null }
  switch (row.type) {
    case "order.invoiced": {
      const core = row.meta?.core?.expected_invoice_total ?? null
      return { status: near(erp, core, INVOICE_TOLERANCE) ? "matched" : "mismatch", erp_amount: erp, core_amount: core }
    }
    case "payment.captured": return { status: near(erp, Number(ev.amount) - Number(ev.psp_fee ?? 0), AMOUNT_TOLERANCE) ? "matched" : "mismatch", erp_amount: erp, core_amount: ev.amount }
    case "payment.refunded":
    case "deposit.received": return { status: near(erp, ev.amount, AMOUNT_TOLERANCE) ? "matched" : "mismatch", erp_amount: erp, core_amount: ev.amount }
    case "chargeback.opened": return { status: near(erp, Number(ev.amount) + Number(ev.fee ?? 0), AMOUNT_TOLERANCE) ? "matched" : "mismatch", erp_amount: erp, core_amount: ev.amount }
    case "payout.settled": return { status: near(erp, ev.amount, AMOUNT_TOLERANCE) ? "matched" : "mismatch", erp_amount: erp, core_amount: ev.amount }
    // A credit note is a return invoice: its existence and submitted state are the check (its amount follows the original invoice).
    default: return { status: found.is_return === 1 || found.is_return === undefined ? "matched" : "mismatch", erp_amount: erp, core_amount: null }
  }
}

/**
 * Writes ONLY `meta.reconcile` (a targeted jsonb_set, never the whole meta read earlier: ERP is called between the read and the write, so a
 * `meta.rounding_resolution` made in between would be lost) and never on a row that has a rounding resolution. Returns whether the row was written.
 */
async function setReconcileMeta(c: any, e: any, reconcile: Record<string, unknown>, opts: { requeue?: Date } = {}): Promise<boolean> {
  const r = await pg(c).raw(
    `update foulad_erp_outbox set meta = jsonb_set(coalesce(meta, '{}'::jsonb), '{reconcile}', ?::jsonb, true)${opts.requeue ? ", status = 'pending', attempts = 0, next_attempt_at = ?" : ""}, updated_at = now()
      where id = ? and deleted_at is null and meta->'rounding_resolution' is null returning id`,
    opts.requeue ? [JSON.stringify(reconcile), opts.requeue, e.id] : [JSON.stringify(reconcile), e.id])
  return !!r.rows?.length
}

/**
 * Asks ERP about this business's applied rows that were not yet reconciled (or were not matched) and records the result in
 * the row's meta. `reconcile` is injected so tests never call a gateway.
 */
export async function reconcileBusiness(c: any, tenantId: string, opts: { env?: NodeJS.ProcessEnv; now?: Date; config?: ErpGatewayConfig | null; reconcile?: (cfg: ErpGatewayConfig, business: string, ids: string[]) => Promise<ReconcileResult>; limit?: number; minAgeMs?: number } = {}): Promise<ReconcileSummary> {
  const env = opts.env ?? process.env
  const out: ReconcileSummary = { checked: 0, matched: 0, mismatch: 0, requeued: 0, unknown: 0 }
  if (!erpSyncEnabled(env)) return { ...out, skipped: "disabled" }
  const cfg = opts.config === undefined ? erpGatewayConfig(env) : opts.config
  if (!cfg) return { ...out, skipped: "not_configured" }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { ...out, skipped: gate.reason }
  const [biz] = await svc(c).listErpBusinesses({ tenant_id: tenantId }, { take: 1 })
  if (!biz || biz.state !== "ready") return { ...out, skipped: "not_ready" }
  const now = opts.now ?? new Date()
  const { rows } = await pg(c).raw(
    `select id from foulad_erp_outbox
      where tenant_id = ? and deleted_at is null and status = 'applied' and type = any(?) and applied_at <= ? and applied_at >= ?
        and coalesce(meta->'reconcile'->>'status', '') <> 'matched' and meta->'rounding_resolution' is null
      order by applied_at asc limit ?`,
    [tenantId, RECONCILED_TYPES, new Date(now.getTime() - (opts.minAgeMs ?? 120_000)), new Date(now.getTime() - 30 * 86_400_000), opts.limit ?? 500])
  if (!rows.length) return out
  const events: any[] = await svc(c).listErpOutboxEvents({ id: rows.map((r: any) => r.id) }, { take: rows.length })
  const res = await (opts.reconcile ?? ((cf, b, ids) => reconcileEvents(cf, b, ids)))(cfg, biz.erp_business_id, events.map((e) => e.event_id))
  if (res.kind !== "ok") return { ...out, skipped: `reconcile_${res.reason}` }
  for (const e of events) {
    out.checked += 1
    const found = res.found[e.event_id]
    const prev = e.meta?.reconcile ?? {}
    if (!found) {
      const requeues = Number(prev.requeues ?? 0)
      if (requeues >= RECONCILE_MAX_REQUEUES) {
        await setReconcileMeta(c, e, { status: "erp_missing", at: now.toISOString(), requeues })
        await auditDeadLetter(c, { ...e, last_error_reason: "reconcile_erp_missing" })
        out.unknown += 1
        continue
      }
      // ERP has no document for an event Core marked applied: send it again (ERP is idempotent on the event id).
      if (await setReconcileMeta(c, e, { status: "erp_missing", at: now.toISOString(), requeues: requeues + 1 }, { requeue: now })) out.requeued += 1
      continue
    }
    const cmp = compareWithErp(e, found)
    await setReconcileMeta(c, e, { ...cmp, at: now.toISOString(), requeues: Number(prev.requeues ?? 0) })
    if (cmp.status === "matched") out.matched += 1
    else {
      out.mismatch += 1
      if (prev.status !== "mismatch") await auditDeadLetter(c, { ...e, last_error_reason: "reconcile_mismatch" })
    }
  }
  return out
}

/** The whole catch-up: sweep, then reconcile every ready business. Called by the erp-sweep job. */
export async function sweepAndReconcile(c: any, opts: Parameters<typeof sweepMissingFacts>[1] & { config?: ErpGatewayConfig | null; reconcile?: (cfg: ErpGatewayConfig, business: string, ids: string[]) => Promise<ReconcileResult> } = {}) {
  const sweep = await sweepMissingFacts(c, opts)
  const reconcile: Record<string, ReconcileSummary> = {}
  if (!sweep.skipped) {
    const businesses = await require("./business").allErpBusinesses(c, { state: "ready" })
    for (const b of businesses) {
      try {
        reconcile[b.erp_business_id] = await reconcileBusiness(c, b.tenant_id, { env: opts.env, now: opts.now, config: opts.config, reconcile: opts.reconcile })
      } catch {
        c.resolve?.("logger")?.warn?.(`[erp] reconcile failed for ${b.erp_business_id}`)
      }
    }
  }
  // ERP to Core: pull the ERP-originated documents of every ready business (pull only, signed, test businesses only).
  const feed = sweep.skipped ? null : await pullErpFeeds(c, { env: opts.env, now: opts.now, config: opts.config })
  // Inbound reconciliation: Core asks the ERP (read-only) about the ERP-originated rows it holds and compares totals.
  const inbound = sweep.skipped ? null : await reconcileInboundAll(c, { env: opts.env, now: opts.now, config: opts.config, reconcile: opts.reconcile, caughtUpTenants: feed?.caught_up })
  return { sweep, feed, inbound, reconcile_businesses: Object.keys(reconcile).length, reconcile_mismatch: Object.values(reconcile).reduce((s, r) => s + r.mismatch, 0), reconcile_requeued: Object.values(reconcile).reduce((s, r) => s + r.requeued, 0) }
}
