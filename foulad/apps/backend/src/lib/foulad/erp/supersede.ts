import { createHash } from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { FouladError } from "../errors"
import { enqueueErpEvent, filedPeriodOf, findByEventId, sameFinancialContent, type EnqueueResult } from "./outbox"
import { erpContractViolation } from "./events"

/**
 * The only resolution of an event blocked by a closed accounting period: a NEW, audited event under a NEW event id that references the original
 * (owner directive 2026-12-22, item 2).
 *
 *  - Core never changes the accounting date of the original and never reuses its event id. The original row (payload, event id, status) is not
 *    mutated; only its `meta` gains `superseded_by` (and who, when, why), which takes it out of retry and out of the "correction required" count.
 *  - The new event is the original as stored with ONLY `date` changed and a new deterministic event id (`<original>:corr<hash of original id and date>`).
 *    The reference (`supersedes`, `corrects_event_id`) lives in the new row's `meta`, not in the payload: ERP rejects unknown fields and has not
 *    confirmed an additive one (see docs/contracts/erp-gateway.md). A different amount or payload needs a Core-built event and is not offered here.
 *  - Human-only (the capability), tenant-scoped, audited. The new date must not fall inside a period Core filed. If ERP has closed it for a reason Core
 *    does not know, ERP answers `period_closed` again and the new event is itself blocked, visible in reconciliation.
 *  - Race safety: the original is claimed with ONE guarded update (superseded_by set only while null) before the new row is written; the claim is
 *    undone if the new row cannot be created, so two concurrent corrections can never both post.
 *  - Only an ERP-refused original (full payload stored) can be superseded. A fact Core itself skipped for a filed period stores only ids: it is refused
 *    with `payload_not_stored` until Core can rebuild it.
 */
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const DATE = /^\d{4}-\d{2}-\d{2}$/
const refuse = (code: "forbidden" | "conflict" | "invalid_input" | "not_found" | "unprocessable", reason: string, message: string, extra: Record<string, unknown> = {}) => new FouladError(code, message, { reason, ...extra })
const validDate = (d: string) => DATE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d

export const correctionEventId = (originalEventId: string, newDate: string) => `${originalEventId}:corr${createHash("sha256").update(`${originalEventId}|${newDate}`).digest("hex").slice(0, 10)}`

export type SupersedeInput = {
  tenantId: string; originalEventId: string; newDate: string; reason: string; by: string
  dryRun?: boolean; correlationId?: string | null; env?: NodeJS.ProcessEnv; now?: Date
}
export type SupersedeResult = { dry_run: boolean; original_event_id: string; new_event_id: string; type: string; from_date: string; to_date: string; already?: true }

export async function supersedeBlockedEvent(c: any, input: SupersedeInput): Promise<SupersedeResult> {
  if (!input.tenantId) throw refuse("invalid_input", "supersede_tenant_required", "supersede is tenant-scoped")
  if (!input.by) throw refuse("invalid_input", "supersede_actor_required", "a correction is made by a person")
  if (!validDate(input.newDate)) throw refuse("invalid_input", "supersede_date_invalid", "newDate must be a real calendar date, YYYY-MM-DD")
  const reason = String(input.reason ?? "").trim()
  if (reason.length < 3 || reason.length > 300) throw refuse("invalid_input", "supersede_reason_required", "A reason of 3 to 300 characters is required")
  const orig = await findByEventId(c, input.originalEventId)
  // Another business's event reads exactly like a missing one.
  if (!orig || orig.tenant_id !== input.tenantId) throw refuse("not_found", "supersede_original_not_found", "No such event for this business")
  const payload = orig.payload
  const fromDate = typeof payload?.date === "string" ? payload.date.slice(0, 10) : ""
  if (orig.status === "skipped" && orig.last_error_reason === "closed_period") throw refuse("unprocessable", "payload_not_stored", "Core skipped this fact for a filed period and kept only its ids; it cannot be corrected until Core can rebuild it")
  if (orig.status !== "failed_permanent" || orig.meta?.erp_code !== "period_closed") throw refuse("conflict", "not_period_blocked", "Only an event ERP refused with period_closed can be superseded")
  if (!payload || payload.event_id !== orig.event_id || payload.type !== orig.type || !DATE.test(fromDate)) throw refuse("unprocessable", "payload_not_stored", "The refused event has no stored payload with a date")
  const newId = correctionEventId(orig.event_id, input.newDate)
  if (newId.length > 96) throw refuse("invalid_input", "supersede_event_id_too_long", "The correction event id would exceed 96 characters")
  if (orig.meta?.superseded_by) {
    if (orig.meta.superseded_by === newId) return { dry_run: !!input.dryRun, original_event_id: orig.event_id, new_event_id: newId, type: orig.type, from_date: fromDate, to_date: input.newDate, already: true }
    throw refuse("conflict", "already_superseded", "This event was already superseded by another correction", { superseded_by: orig.meta.superseded_by })
  }
  if (input.newDate === fromDate) throw refuse("invalid_input", "supersede_date_unchanged", "The correction must carry a different date")
  const window = await filedPeriodOf(c, input.tenantId, orig.type, { date: input.newDate })
  if (window) throw refuse("conflict", "correction_date_in_closed_period", "The new date is inside a period that is already filed", { period_start: window.period_start, period_end: window.period_end })
  const event = { ...payload, event_id: newId, date: input.newDate }
  const violation = erpContractViolation(event)
  if (violation) throw refuse("unprocessable", "correction_invalid", `The corrected event would not pass the contract: ${violation}`)
  const result: SupersedeResult = { dry_run: !!input.dryRun, original_event_id: orig.event_id, new_event_id: newId, type: orig.type, from_date: fromDate, to_date: input.newDate }
  if (input.dryRun) return result

  const at = (input.now ?? new Date()).toISOString()
  // Claim the original (compare-and-set); the loser of a race refuses.
  const claim = await pg(c).raw(
    `update foulad_erp_outbox set meta = jsonb_set(coalesce(meta, '{}'::jsonb), '{superseded_by}', to_jsonb(?::text), true), updated_at = now()
      where id = ? and tenant_id = ? and status = 'failed_permanent' and meta->>'erp_code' = 'period_closed' and meta->>'superseded_by' is null and deleted_at is null returning id`,
    [newId, orig.id, input.tenantId])
  if (!claim.rows?.length) throw refuse("conflict", "already_superseded", "This event was just superseded by another correction")
  const undo = () => pg(c).raw(`update foulad_erp_outbox set meta = meta - 'superseded_by', updated_at = now() where id = ? and tenant_id = ? and meta->>'superseded_by' = ?`, [orig.id, input.tenantId, newId])
  let created: EnqueueResult
  try {
    created = await enqueueErpEvent(c, {
      tenantId: input.tenantId, type: orig.type, eventId: newId, sourceId: orig.source_id, event,
      actor: { type: "user", id: input.by, correlation_id: input.correlationId ?? null },
      dependsOn: Array.isArray(orig.depends_on) ? orig.depends_on : [],
      meta: { supersedes: orig.event_id, corrects_event_id: orig.event_id, correction: { kind: "accounting_date", from_date: fromDate, to_date: input.newDate, reason, by: input.by, at } },
    }, input.env ?? process.env)
  } catch (e) {
    await undo()
    throw e
  }
  const ok = created.status === "created" || (created.status === "exists" && sameFinancialContent(created.row.payload, event))
  if (!ok) {
    await undo()
    throw refuse("conflict", "correction_not_created", created.status === "skipped" ? `The correction could not be queued: ${created.reason}` : "A different event already uses the correction's event id", { status: created.status })
  }
  await pg(c).raw(
    `update foulad_erp_outbox set meta = meta || ?::jsonb, updated_at = now() where id = ? and tenant_id = ? and meta->>'superseded_by' = ?`,
    [JSON.stringify({ superseded_at: at, superseded_by_actor: input.by, supersede_reason: reason }), orig.id, input.tenantId, newId])
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: "user", actor_id: input.by, tenant_id: input.tenantId, capability: "accounting.supersede_blocked", action_class: "write", status: "success", channel: "app",
      input_redacted: { original_event_id: orig.event_id, new_event_id: newId, from_date: fromDate, to_date: input.newDate, reason },
      result_summary: { original_outbox_id: orig.id, type: orig.type }, request_id: input.correlationId ?? null, idempotency_key: `${newId}:supersede`, duration_ms: 0,
    })
  } catch {
    c.resolve?.("logger")?.warn?.(`[erp] could not audit supersede of ${orig.id}`)
  }
  return result
}
