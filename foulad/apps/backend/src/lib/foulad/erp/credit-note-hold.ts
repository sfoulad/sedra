import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { REFUND_LOCK_WAIT_MS, isLockTimeout, refundInProgress } from "../refund-lock"

/**
 * Recoverable hold for ERP's 422 `credit_note_open` (owner directive 2026-12-22, item 1).
 *
 * ERP refuses an amount-aware `order.cancelled` with `credit_note_open` while the order still has a credit note with a balance to refund. Its
 * published contract (sedra-erp docs/core-contracts/erp-held-event-release.md) says the event is held and sent again under the SAME event id after
 * the `payment.refunded` that pays that credit note. ERP returns no machine-readable "resolvable by" field and names no blocking document, so:
 *
 *  - the hold is decided on 422 + code + event type only (client.ts, classifyPermanentRefusal);
 *  - the row moves `sent -> held` with reason `erp_credit_note_open`; the stored payload and event id are never written (only status, reason,
 *    http status and meta). Core, not ERP, derives the blocking dependency: the `payment.refunded` rows of the same tenant and order;
 *  - revalidation (sweep) and the release check (the release module) call assessCreditNoteHold, which reads live state: eligibility is a function of the
 *    related refund rows NOW, never of a stored flag. `meta.erp_hold` is for display and audit;
 *  - nothing here releases anything. Release stays behind the allowlist, the previewed-ids digest and a person's approval.
 *
 * "Eligible" means: a related refund reached `applied` after the hold opened and no related refund is still waiting or dead-lettered. It is a
 * candidate only: a partial refund can leave the credit note open, and ERP decides again at resend (a second `credit_note_open` simply holds again,
 * with the eligibility reset and a new approval needed).
 */
export const HELD_CREDIT_NOTE_OPEN = "erp_credit_note_open"
const DELIVERY_CAPABILITY = "accounting.erp_delivery"
const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
/** The executor of a read: a knex transaction (has raw, no resolve: the release transaction) or the container (its shared connection). */
const exec = (x: any) => (typeof x?.raw === "function" && typeof x?.resolve !== "function" ? x : pg(x))

export const isCreditNoteHold = (row: any): boolean => row?.status === "held" && row?.last_error_reason === HELD_CREDIT_NOTE_OPEN

export type CreditNoteAssessment = {
  eligible: boolean
  /** Related refunds applied after the hold opened. */
  resolved_by: string[]
  /** Related refunds still pending, sent or held. */
  waiting_on: string[]
  /** Related refunds that were dead-lettered (a person must settle them first). */
  dead_lettered: string[]
  detail: "eligible" | "no_related_refund_applied" | "related_refund_waiting" | "related_refund_dead_lettered" | "no_order"
}

const orderIdOf = (row: any): string | null => (typeof row?.payload?.order_id === "string" && row.payload.order_id ? row.payload.order_id : null)

/** The refunds of the same tenant and order (payment.refunded rows with an ERP event; skipped rows are not ledger facts). Read-only; on `x` (a transaction or the container). */
async function relatedRefunds(x: any, row: any): Promise<any[]> {
  const orderId = orderIdOf(row)
  if (!orderId) return []
  const { rows } = await exec(x).raw(
    `select event_id, status from foulad_erp_outbox
      where tenant_id = ? and deleted_at is null and type = 'payment.refunded' and payload->>'order_id' = ? and status <> 'skipped'
      order by created_at asc, id asc limit 200`, [row.tenant_id, orderId])
  return rows
}

/**
 * Release step 3 of the one lock order (docs/contracts/order-credit-lock.md): after the order credit lock(s) and the bound rows (by id), lock the
 * related `payment.refunded` rows of the held rows' orders FOR SHARE, by id, in ONE statement, on the release transaction. A writer that moves one
 * of them (delivery worker, sweep, retry_failed, a dead letter) without taking the order credit lock then waits until the release commits, so the
 * assessment that follows cannot be invalidated by a status change. Bounded by lock_timeout; a timeout or a deadlock is the retryable
 * `refund_in_progress` (nothing was written). A row inserted later is not lockable: creditNoteReleaseGuard covers it at the write.
 */
export async function lockRelatedRefunds(trx: any, tenantId: string, holds: any[], waitMs: number = REFUND_LOCK_WAIT_MS): Promise<void> {
  const orderIds = [...new Set(holds.map(orderIdOf).filter((x): x is string => !!x))]
  if (!orderIds.length) return
  const prev = (await trx.raw("select current_setting('lock_timeout') as v")).rows?.[0]?.v ?? "0"
  await trx.raw("select set_config('lock_timeout', ?, true)", [`${Math.max(1, waitMs)}ms`])
  try {
    await trx.raw(
      `select id from foulad_erp_outbox where tenant_id = ? and deleted_at is null and type = 'payment.refunded' and payload->>'order_id' in (${orderIds.map(() => "?").join(", ")}) order by id for share`,
      [tenantId, ...orderIds])
  } catch (e: any) {
    if (isLockTimeout(e) || e?.code === "40P01") throw refundInProgress()
    throw e
  } finally {
    try { await trx.raw("select set_config('lock_timeout', ?, true)", [String(prev)]) } catch { /* aborted transaction */ }
  }
}

/**
 * The assessment as a database-level guard for the release UPDATE (appended to its WHERE, the params after the statement's own): no related refund
 * of the same tenant and order is pending, sent, held or dead-lettered, and one was applied after the hold opened. The same predicate as
 * assessCreditNoteHold, evaluated by the statement that writes, so a writer that bypassed every lock between the check and the write still voids the release
 * (zero rows -> `release_set_changed`, all or none).
 */
export function creditNoteReleaseGuard(row: any): { sql: string; params: unknown[] } {
  const orderId = orderIdOf(row)
  if (!orderId) return { sql: " and false", params: [] }
  const atHold = JSON.stringify(Array.isArray(row.meta?.erp_hold?.applied_at_hold) ? row.meta.erp_hold.applied_at_hold : [])
  const related = "from foulad_erp_outbox r where r.tenant_id = ? and r.deleted_at is null and r.type = 'payment.refunded' and r.payload->>'order_id' = ?"
  return {
    sql: ` and not exists (select 1 ${related} and r.status in ('pending', 'sent', 'held', 'failed_permanent'))`
      + ` and exists (select 1 ${related} and r.status = 'applied' and r.event_id not in (select jsonb_array_elements_text(?::jsonb)))`,
    params: [row.tenant_id, orderId, row.tenant_id, orderId, atHold],
  }
}

/** Live, read-only assessment of one credit-note hold, on `x` (the release transaction, or the container for the sweep). Used by the sweep revalidation and again, under the release locks, at release time. */
export async function assessCreditNoteHold(x: any, row: any): Promise<CreditNoteAssessment> {
  if (!orderIdOf(row)) return { eligible: false, resolved_by: [], waiting_on: [], dead_lettered: [], detail: "no_order" }
  const atHold: string[] = Array.isArray(row.meta?.erp_hold?.applied_at_hold) ? row.meta.erp_hold.applied_at_hold : []
  const refunds = await relatedRefunds(x, row)
  const resolved_by = refunds.filter((r) => r.status === "applied" && !atHold.includes(r.event_id)).map((r) => r.event_id as string)
  const waiting_on = refunds.filter((r) => ["pending", "sent", "held"].includes(r.status)).map((r) => r.event_id as string)
  const dead_lettered = refunds.filter((r) => r.status === "failed_permanent").map((r) => r.event_id as string)
  const detail = dead_lettered.length ? "related_refund_dead_lettered" : waiting_on.length ? "related_refund_waiting" : !resolved_by.length ? "no_related_refund_applied" : "eligible"
  return { eligible: detail === "eligible", resolved_by, waiting_on, dead_lettered, detail }
}

async function audit(c: any, row: any, summary: Record<string, unknown>, key: string) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: row.actor_type === "ai" ? "api_client" : row.actor_type ?? "system", actor_id: row.actor_id ?? "system", tenant_id: row.tenant_id,
      capability: DELIVERY_CAPABILITY, action_class: "write", status: "success", channel: "system",
      input_redacted: { event_id: row.event_id, type: row.type }, result_summary: summary,
      request_id: row.correlation_id ?? null, idempotency_key: key, duration_ms: 0,
    })
  } catch {
    c.resolve?.("logger")?.warn?.(`[erp] could not audit credit note hold ${row.id}`)
  }
}

/**
 * ERP answered 422 `credit_note_open` for a row this worker holds (status `sent`). Moves it to `held` with the reason, keeping payload and event id
 * byte-identical (the update names no payload column). Guarded on status `sent`, so a concurrent change (another worker, a person) wins and nothing
 * is written twice. Returns false when the row was no longer `sent` (the caller then treats it as already handled).
 */
export async function holdForCreditNote(c: any, row: any, args: { code: string; httpStatus: number | null; now: Date }): Promise<boolean> {
  const prev = row.meta?.erp_hold && typeof row.meta.erp_hold === "object" ? row.meta.erp_hold : null
  const refunds = await relatedRefunds(c, row)
  const episode = (prev?.episode ?? 0) + 1
  const hold = {
    code: args.code, reason: HELD_CREDIT_NOTE_OPEN, episode, since: args.now.toISOString(), original_event_id: row.event_id,
    // ERP names no blocking document: Core derives the dependency from its own outbox (same tenant, same order).
    blocking: { kind: "related_refund", order_id: orderIdOf(row), resolved_by_type: "payment.refunded", named_by_erp: false },
    applied_at_hold: refunds.filter((r) => r.status === "applied").map((r) => r.event_id as string),
    waiting_on: refunds.filter((r) => ["pending", "sent", "held"].includes(r.status)).map((r) => r.event_id as string),
    eligible: false, revalidated_at: null, resolved_by: [] as string[],
  }
  const meta = { ...(row.meta ?? {}), erp_code: args.code, erp_hold: hold }
  const { rows } = await pg(c).raw(
    `update foulad_erp_outbox set status = 'held', last_error_reason = ?, last_http_status = ?, meta = ?::jsonb, updated_at = now()
      where id = ? and tenant_id = ? and status = 'sent' and deleted_at is null returning id`,
    [HELD_CREDIT_NOTE_OPEN, args.httpStatus, JSON.stringify(meta), row.id, row.tenant_id])
  if (!rows?.length) return false
  await audit(c, row, { held: HELD_CREDIT_NOTE_OPEN, code: args.code, outbox_id: row.id, episode }, `${row.event_id}:held:${HELD_CREDIT_NOTE_OPEN}:${episode}`)
  return true
}

export type RevalidationSummary = { checked: number; eligible: number; waiting: number; blocked: number }

/**
 * Sweep step (tenant-scoped): re-reads every credit-note hold of the business and records the live assessment in `meta.erp_hold` (display and audit
 * only). Never changes status, payload, depends_on or event id, and never releases. A row whose assessment did not change is not written.
 */
export async function revalidateCreditNoteHolds(c: any, tenantId: string, now: Date = new Date()): Promise<RevalidationSummary> {
  const out: RevalidationSummary = { checked: 0, eligible: 0, waiting: 0, blocked: 0 }
  if (!tenantId) return out
  const rows: any[] = await svc(c).listErpOutboxEvents({ tenant_id: tenantId, status: ["held"], last_error_reason: HELD_CREDIT_NOTE_OPEN }, { take: 200, order: { created_at: "ASC" } })
  for (const row of rows) {
    if (row.tenant_id !== tenantId || !row.meta?.erp_hold) continue
    out.checked++
    const a = await assessCreditNoteHold(c, row)
    if (a.eligible) out.eligible++
    else if (a.detail === "related_refund_waiting") out.waiting++
    else out.blocked++
    const cur = row.meta.erp_hold
    const same = cur.eligible === a.eligible && cur.detail === a.detail && JSON.stringify(cur.resolved_by ?? []) === JSON.stringify(a.resolved_by) && JSON.stringify(cur.waiting_on ?? []) === JSON.stringify(a.waiting_on)
    if (same) continue
    const meta = { ...row.meta, erp_hold: { ...cur, eligible: a.eligible, detail: a.detail, resolved_by: a.resolved_by, waiting_on: a.waiting_on, dead_lettered: a.dead_lettered, revalidated_at: now.toISOString() } }
    await pg(c).raw(
      `update foulad_erp_outbox set meta = ?::jsonb, updated_at = now() where id = ? and tenant_id = ? and status = 'held' and last_error_reason = ? and deleted_at is null`,
      [JSON.stringify(meta), row.id, tenantId, HELD_CREDIT_NOTE_OPEN])
    if (a.eligible) await audit(c, row, { revalidated: "eligible_for_release", resolved_by: a.resolved_by, outbox_id: row.id }, `${row.event_id}:revalidated:${cur.episode ?? 1}:${a.resolved_by.join(",")}`)
  }
  return out
}
