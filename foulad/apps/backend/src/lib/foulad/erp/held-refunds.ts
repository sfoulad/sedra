import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { auditInTransaction } from "../admin-audit"
import type { Actor } from "../authz"
import { FouladError } from "../errors"
import { roundMoney } from "../finance/money"
import { HELD_INVOICE_AMENDED, HELD_INVOICE_UNVERIFIED, HELD_REFUND_CREDIT_FAULT } from "./external-refund-event"
import { NEVER_RELEASABLE_REASONS } from "./release-allowlist"

/**
 * Held refunds that are never releasable (release-allowlist.ts): money already returned that accounting will not receive from Sedra.
 * A person books it in accounting and records that here. The record is bookkeeping ONLY: the row stays `held` with the same reason,
 * payload and event id, nothing is sent to the ledger, nothing is posted or released, and nothing is deleted.
 */
export const HELD_REFUND_LIST_CAPABILITY = "accounting.held_refunds"
export const HELD_REFUND_RECONCILE_CAPABILITY = "accounting.reconcile_held_refund"
export const HELD_REFUND_HOLD_AUDIT = "accounting.held_refund.created"
export const HELD_REFUND_RECONCILE_ENV = "SEDRA_HELD_REFUND_RECONCILE_ENABLED"
export const heldRefundReconcileEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(1|true|on|yes)$/i.test(String(env[HELD_REFUND_RECONCILE_ENV] ?? "").trim())

/** Refund holds a person books by hand: each is audited when created and can be recorded as reconciled. */
const RECONCILABLE_HOLDS: string[] = [HELD_REFUND_CREDIT_FAULT, HELD_INVOICE_AMENDED, HELD_INVOICE_UNVERIFIED]

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const obj = (v: any) => (typeof v === "string" ? JSON.parse(v) : v)

/** Audit entry for the creation of a refund hold. A failed audit never loses the row (it is already stored). */
export async function auditRefundHold(c: any, row: any) {
  if (row?.type !== "payment.refunded" || !RECONCILABLE_HOLDS.includes(row.last_error_reason)) return
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: row.actor_type === "ai" ? "api_client" : row.actor_type ?? "system", actor_id: row.actor_id ?? "system", tenant_id: row.tenant_id,
      capability: HELD_REFUND_HOLD_AUDIT, action_class: "write", status: "success", channel: "system",
      input_redacted: { event_id: row.event_id, type: row.type },
      result_summary: { held: row.last_error_reason, outbox_id: row.id, refund_id: row.source_id ?? null, order_id: obj(row.payload)?.order_id ?? null },
      request_id: row.correlation_id ?? null, idempotency_key: `${row.event_id}:held`, duration_ms: 0,
    })
  } catch {
    c.resolve?.("logger")?.warn?.(`[erp] could not audit refund hold ${row.id}`)
  }
}

const SELECT = `
  select o.id, o.event_id, o.source_id, o.payload, o.meta, o.last_error_reason, o.created_at,
         r.id as record_id, r.target_id as record_order_id, r.currency_code as record_currency,
         f.amount::text as refund_amount, p.currency_code as payment_currency
    from foulad_erp_outbox o
    left join foulad_payment_record r on r.tenant_id = o.tenant_id and r.medusa_refund_id = o.source_id and r.kind = 'refund' and r.deleted_at is null
    left join refund f on f.id = o.source_id and f.deleted_at is null
    left join payment p on p.id = f.payment_id
   where o.tenant_id = ? and o.deleted_at is null and o.status = 'held' and o.type = 'payment.refunded' and o.last_error_reason = any(?)`

function view(row: any, now: Date) {
  const payload = obj(row.payload) ?? {}, meta = obj(row.meta) ?? {}
  const amount = payload.amount ?? row.refund_amount
  const created = new Date(row.created_at)
  return {
    event_id: row.event_id,
    refund_id: row.source_id,
    order_id: payload.order_id ?? row.record_order_id ?? null,
    payment_record_id: row.record_id ?? null,
    amount: amount === null || amount === undefined ? null : roundMoney(amount),
    currency: String(row.record_currency ?? row.payment_currency ?? "bhd").toLowerCase(),
    provider: payload.external_refund?.provider ?? null,
    reason: row.last_error_reason,
    held_record_created_at: created.toISOString(),
    age_days: Math.max(0, Math.floor((now.getTime() - created.getTime()) / 864e5)),
    reconcilable: RECONCILABLE_HOLDS.includes(row.last_error_reason),
    reconciliation: meta.accounting_reconciliation ?? null,
  }
}

export async function listHeldRefunds(c: any, tenantId: string, input: { state?: "outstanding" | "reconciled" | "all"; limit?: number; offset?: number } = {}, now = new Date()) {
  const state = input.state ?? "outstanding", limit = input.limit ?? 50, offset = input.offset ?? 0
  const where = state === "all" ? "" : ` and o.meta->'accounting_reconciliation' is ${state === "reconciled" ? "not null" : "null"}`
  const reasons = [...NEVER_RELEASABLE_REASONS]
  const { rows } = await pg(c).raw(`${SELECT}${where} order by o.created_at asc, o.id asc limit ? offset ?`, [tenantId, reasons, limit + 1, offset])
  const { rows: n } = await pg(c).raw(
    `select count(*) filter (where meta->'accounting_reconciliation' is null)::int as outstanding, count(*) filter (where meta->'accounting_reconciliation' is not null)::int as reconciled
       from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status = 'held' and type = 'payment.refunded' and last_error_reason = any(?)`, [tenantId, reasons])
  return {
    items: rows.slice(0, limit).map((r: any) => view(r, now)),
    has_more: rows.length > limit,
    counts: { outstanding: n[0]?.outstanding ?? 0, reconciled: n[0]?.reconciled ?? 0 },
  }
}

export type ReconcileHeldRefundInput = {
  tenantId: string; eventId: string; accountingDocumentReference: string; reason: string
  actor: Actor; approvalId?: string | null; dryRun?: boolean; now?: Date; env?: NodeJS.ProcessEnv
}

export async function reconcileHeldRefund(c: any, input: ReconcileHeldRefundInput) {
  if (!heldRefundReconcileEnabled(input.env)) throw new FouladError("conflict", "Recording held refunds as reconciled is not enabled on this platform", { reason: "held_refund_reconcile_disabled" })
  if (input.actor.type !== "user" && !input.dryRun) throw new FouladError("forbidden", "A person records a reconciliation; assistants may only propose it")
  const reference = input.accountingDocumentReference.trim(), reason = input.reason.trim()
  const find = async () => (await pg(c).raw(`${SELECT} and o.event_id = ?`, [input.tenantId, RECONCILABLE_HOLDS, input.eventId])).rows[0]
  const row = await find()
  // Another business's row, a released or other held row and a missing one all read the same.
  if (!row) throw new FouladError("not_found", "No such held refund for this business", { reason: "held_refund_not_found" })
  const replay = (r: any) => {
    const prior = obj(r.meta)?.accounting_reconciliation
    if (!prior) return null
    if (prior.accounting_document_reference === reference && prior.reason === reason) return { dry_run: !!input.dryRun, already: true, refund: view(r, input.now ?? new Date()) }
    throw new FouladError("conflict", "This held refund is already recorded as reconciled", { reason: "already_reconciled", reconciled_at: prior.reconciled_at })
  }
  const already = replay(row)
  if (already) return already
  const record = {
    accounting_document_reference: reference, reason, reconciled_by: input.actor.id,
    reconciled_at: (input.now ?? new Date()).toISOString(), ...(input.approvalId ? { approval_id: input.approvalId } : {}),
  }
  const proposed = { ...view(row, input.now ?? new Date()), reconciliation: record }
  if (input.dryRun) return { dry_run: true, refund: proposed }

  // One guarded write with its audit row in the same transaction. Status, reason, payload and event id are not touched.
  const done = await pg(c).transaction(async (trx: any) => {
    const u = await trx.raw(
      `update foulad_erp_outbox set meta = jsonb_set(coalesce(meta, '{}'::jsonb), '{accounting_reconciliation}', ?::jsonb, true), updated_at = now()
        where id = ? and tenant_id = ? and status = 'held' and last_error_reason = ? and deleted_at is null and meta->'accounting_reconciliation' is null returning id`,
      [JSON.stringify(record), row.id, input.tenantId, row.last_error_reason])
    if (!u.rows?.length) return false
    await auditInTransaction(trx, input.actor, input.tenantId, HELD_REFUND_RECONCILE_CAPABILITY, "write",
      { event_id: row.event_id, accounting_document_reference: reference, reason }, { outbox_id: row.id, order_id: proposed.order_id, amount: proposed.amount, currency: proposed.currency, approval_id: input.approvalId ?? null })
    return true
  })
  if (done) return { dry_run: false, refund: proposed }
  const again = await find()
  const concurrent = again && replay(again)
  if (concurrent) return concurrent
  throw new FouladError("conflict", "The held refund changed while it was being recorded; try again", { reason: "held_refund_changed" })
}
