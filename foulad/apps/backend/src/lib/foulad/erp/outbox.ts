import { toUnits } from "./recovery-classify"
import { withOrderCreditLock } from "../order-credit-lock"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { TENANT_MODULE } from "../../../modules/tenant"
import { featureEnabled } from "../feature-flags"
import { isDeadlock, refundInProgress } from "../refund-lock"
import { holdForCreditNote } from "./credit-note-hold"
import { ERP_NOT_READY, classifyPermanentRefusal, ERP_RETRY_AFTER_OUTBOX_CAP_MS, applyEvent, applyRetryAfter, elapsedAdjustedRetryAfter, isRegistrationHoldReason, registrationHoldCodeOf, erpGatewayConfig, permanentReason, wireActor, wireCorrelation, type ErpGatewayConfig, type ErpOutcome, type ErpWireActor } from "./client"
import { ensureErpBusiness, erpBusinessOf, isBahrainBhdBusiness, isLiveMerchant, safeReason } from "./business"
import { erpContractViolation, type ErpEventType } from "./events"
import { HELD_CANCEL_AMOUNT, cancelAmountViolation } from "./cancel-correction"
import { HELD_REFUND_CREDIT_FAULT } from "./external-refund-event"
import { auditRefundHold } from "./held-refunds"
import type { QuotationEventType } from "./quotation-contract"
import { erpFeedStatus } from "./feed"

/**
 * Durable Core to ERP financial event outbox (ADR 0021).
 *
 * Gates, all required, checked at enqueue AND again at delivery (owner approval 2026-12-05: real merchants are eligible):
 *  1. erp_sync is on (a kill switch, see feature-flags.ts);
 *  2. a business that has a ledger always keeps it flowing (a downgrade never cuts off an existing ledger). A business
 *     without one needs: the plan feature features.erp_accounting, a Bahrain/BHD business (ERP accepts nothing else) and,
 *     for real merchants (live: not demo data, not a test or `qa-` business), the auto-provisioning switch to be on (SEDRA_DISABLE_ERP_AUTO_PROVISION turns off new
 *     ledgers for real merchants only). A test business (settings.test_business) behaves as before: it asks for a ledger
 *     through its first financial fact or settings.erp_profile.auto_provision, and is not checked for country.
 *  A `qa-` handle alone never makes a business a test business.
 *
 * Delivery order: a row is sent only when the business is `ready` (provisioned, see provision.ts), every event id in its
 * `depends_on` is `applied` (master data before the invoice that uses it, an invoice before its payment, credit note and
 * chargeback), and, for a refund, no credit note of the same order is still open. A dead-lettered dependency keeps its
 * dependents waiting (counted as `blocked` in accounting.sync_status) until it is retried.
 *
 * Guarantees: one row per deterministic event_id (unique index; a re-emit returns the existing row); a row is
 * `applied` only after a 2xx with the ERP document name, which is stored; ERP unavailability leaves the row
 * pending with exponential backoff; a permanent refusal moves it to the dead letter (`failed_permanent`), recorded in
 * the audit log so it appears in operations.failed; a crash after sending leaves the row `sent` with a lease and it is
 * re-sent after the lease (safe: ERP is idempotent on event_id). Rows are never deleted by this code.
 */
export type { ErpEventType }
export type ErpActor = { type: "user" | "ai" | "system"; id: string | null; correlation_id: string | null }

export const ERP_LEASE_MS = 5 * 60_000
export const ERP_BACKOFF_BASE_MS = 30_000
export const ERP_BACKOFF_MAX_MS = 60 * 60_000
/** Retryable failures move to the dead letter after this many attempts (about a day at the maximum backoff). */
export const ERP_MAX_ATTEMPTS = 30
/** An expense row that ERP keeps answering "not ready" for this long is held (reads erp_unavailable) instead of retrying for ever. */
export const ERP_NOT_READY_CAP_MS = 7 * 24 * 60 * 60_000
/**
 * A row ERP holds for an unknown VAT registration (503 tax_registration_unknown / tax_registration_required) is re-asked no more
 * often than every 5 minutes and backs off to every 6 hours. A hold never counts toward ERP_MAX_ATTEMPTS and never becomes a dead
 * letter: it waits, visible, until a registration record is applied (then it is released at once) or a person acts.
 */
export const ERP_HOLD_BACKOFF_BASE_MS = 5 * 60_000
export const ERP_HOLD_BACKOFF_MAX_MS = 6 * 60 * 60_000
export const holdBackoffMs = (checks: number, rand: () => number = Math.random) => {
  const raw = Math.min(ERP_HOLD_BACKOFF_MAX_MS, ERP_HOLD_BACKOFF_BASE_MS * 2 ** Math.max(0, Math.min(checks, 16)))
  return Math.min(ERP_HOLD_BACKOFF_MAX_MS, Math.max(ERP_HOLD_BACKOFF_BASE_MS, Math.round(raw * (0.8 + 0.4 * rand()))))
}
/**
 * `Retry-After` on a retryable answer (429, 5xx) raises the next delay to what the server asked, never above ERP_RETRY_AFTER_OUTBOX_CAP_MS
 * (1 hour, the backoff ceiling) and never below Core's own backoff. It changes only `next_attempt_at`: attempts, the dead-letter cap,
 * the event id and the not-ready and hold clocks are untouched. See client.ts parseRetryAfter and applyRetryAfter.
 */
export const ERP_DELIVERY_CAPABILITY = "accounting.erp_delivery"

const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export const erpSyncEnabled = (env: NodeJS.ProcessEnv = process.env) => featureEnabled("erp_sync", env)

/** Maps Core's `created_by` ("user:usr_..", "api_client:..", "device:..", "system:..") to the outbox actor. */
export function actorFrom(createdBy: unknown, correlationId: string | null = null): ErpActor {
  const s = typeof createdBy === "string" ? createdBy : ""
  const [kind, ...rest] = s.split(":")
  const id = rest.join(":") || null
  if (kind === "user" && id) return { type: "user", id, correlation_id: correlationId }
  if (kind === "api_client" && id) return { type: "ai", id, correlation_id: correlationId }
  if (/^user_/.test(s)) return { type: "user", id: s, correlation_id: correlationId }
  return { type: "system", id: kind === "system" || kind === "device" ? id : null, correlation_id: correlationId }
}

const settingsOf = (t: any) => {
  const s = t?.settings
  if (typeof s !== "string") return s ?? null
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

const truthy = (v: unknown) => /^(1|true|on|yes)$/i.test(String(v ?? "").trim())
/**
 * Whether NEW ledgers of real merchants may be created. Off by default (owner decision 2026-12-06: real merchant accounting
 * activation waits for the approved ERP architecture). It needs the approval gate SEDRA_ERP_REAL_MERCHANT_ACTIVATION=1, and
 * the emergency switch SEDRA_DISABLE_ERP_AUTO_PROVISION=1 always wins. Existing ledgers and test businesses are not affected.
 */
export const erpAutoProvisionEnabled = (env: NodeJS.ProcessEnv = process.env) =>
  truthy(env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION) && !truthy(env.SEDRA_DISABLE_ERP_AUTO_PROVISION)

export type ErpIneligibleReason = "disabled" | "unknown_tenant" | "not_bahrain" | "not_in_plan" | "auto_provision_disabled" | "not_live_business"

/** Whether a tenant row is a test business (synthetic or QA): only settings.test_business === true counts. */
export const isErpTestBusiness = (tenant: any) => settingsOf(tenant)?.test_business === true

/**
 * The gate for every ERP read and write of a business: erp_sync on, and either a ledger exists already or the business
 * may have one (plan feature, Bahrain/BHD, auto-provisioning switch for real merchants).
 */
export async function erpEligible(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: true; tenant: any } | { ok: false; reason: ErpIneligibleReason }> {
  if (!erpSyncEnabled(env)) return { ok: false, reason: "disabled" }
  const [tenant] = await c.resolve(TENANT_MODULE).listTenants({ id: tenantId }, { take: 1 })
  if (!tenant) return { ok: false, reason: "unknown_tenant" }
  // A ledger that exists keeps receiving every financial record, so its books, refunds and reconciliation stay complete
  // after a downgrade, a switch change or a plan change. Only a business WITHOUT a ledger is checked.
  if (await erpBusinessOf(c, tenantId)) return { ok: true, tenant }
  if (!isErpTestBusiness(tenant)) {
    if (!isLiveMerchant(tenant)) return { ok: false, reason: "not_live_business" }
    if (!erpAutoProvisionEnabled(env)) return { ok: false, reason: "auto_provision_disabled" }
    if (!isBahrainBhdBusiness(tenant)) return { ok: false, reason: "not_bahrain" }
  }
  // Plan gate (features.erp_accounting). Fresh read (not the short gate cache): a ledger created on a stale allow could never be cut off again.
  const ent = await require("../business-modules").entitlementsOf(c, tenantId)
  if (ent.features.erp_accounting !== true) return { ok: false, reason: "not_in_plan" }
  return { ok: true, tenant }
}

/** True when the plan includes ERP accounting or the business already has a ledger (never cut off an existing one). */
export async function planAllowsErp(c: any, tenantId: string) {
  if (await erpBusinessOf(c, tenantId)) return true
  // Fresh read (not the short gate cache): a ledger created on a stale allow could never be cut off again.
  const ent = await require("../business-modules").entitlementsOf(c, tenantId)
  return ent.features.erp_accounting === true
}

export type EnqueueInput = {
  tenantId: string
  type: ErpEventType | QuotationEventType
  eventId: string
  sourceId: string
  /** The ERP event, or null with `failure` when Core cannot build it (kept as a dead letter, never dropped). */
  event: Record<string, unknown> | null
  failure?: string
  actor: ErpActor
  /** Event ids that must be applied first. */
  dependsOn?: string[]
  /** Core's own figures and bookkeeping (never sent). */
  meta?: Record<string, unknown> | null
  /** Record the fact as a `held` row (never delivered) with this reason instead of `pending`. The row stays inspectable; the event (when given) is kept as built. */
  heldRow?: string
  /** A return credit that refunds or a cancellation already put on the invoice: recorded as `skipped` with this reason and its units, so the receipt stays on record. */
  capped?: string
  /** Do not send before this time (a refund waits a moment for its credit note to be enqueued). */
  notBefore?: Date
  /** When the ledger has to be created by this fact: the fact's own time (an invoice), so the fact itself is inside the books. */
  booksStartAt?: Date | null
  /** The fact belongs to an order placed before the business's books started: recorded as skipped (pre_ledger), never sent. */
  preLedger?: boolean
  /** With preLedger: the fact is a money movement inside the books period (reason reconciliation_required, not pre_ledger). */
  movement?: PreLedgerMovement
  /** The event is complete and valid, but its wire shape is not confirmed by ERP: stored as `held` with this reason and never delivered (delivery picks `pending` only). */
  hold?: string
}

/**
 * A money movement that happened INSIDE the books period (on or after books_start_at) for an order placed before it, which
 * ERP cannot post yet (a refund or chargeback has no invoice or credit note in the ledger to go against). It is never
 * dropped: the row is kept as skipped with reason `reconciliation_required` and these figures (Core's own, never sent), and
 * counted separately so bank reconciliation and the merchant see that money moved and is not yet in the books.
 */
export type PreLedgerMovement = { amount: string; currency: string; at: string | null; direction: "in" | "out" }

/**
 * `refused`: the event id already belongs to a row Core has sent, applied, dead-lettered or is holding with DIFFERENT financial content. An event id is
 * never reused with changed content (owner directive 2026-12-22): the stored row is untouched and nothing is written. A change needs a NEW event id
 * (supersede.ts).
 */
export type EnqueueResult = { status: "skipped"; reason: string } | { status: "created" | "exists"; row: any } | { status: "refused"; reason: "event_id_reused_with_different_payload"; existing: any }

/** Fields ERP does not count when it compares a replay with the stored event (it fingerprints the event, not the envelope). */
const ENVELOPE_FIELDS = new Set(["actor", "correlation_id"])
const canonical = (v: any): any => (Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).filter((k) => !ENVELOPE_FIELDS.has(k)).sort().map((k) => [k, canonical(v[k])])) : v)
export const sameFinancialContent = (a: unknown, b: unknown): boolean => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
/** Rows whose stored payload is the event as built and is, or may be, known to ERP or a person's decision: a different event under their id is refused. */
const PAYLOAD_LOCKED = new Set(["applied", "sent", "failed_permanent", "held"])

/** booking-wire.ts HELD_BOOKING_UNCONFIRMED, as a literal: importing it would pull the provisioning workflows into every outbox import. */
const HELD_BOOKING_UNCONFIRMED = "erp_booking_unconfirmed"

/** Writes the outbox row for one financial fact. Idempotent on eventId. */
export async function enqueueErpEvent(c: any, input: EnqueueInput, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult> {
  const gate = await erpEligible(c, input.tenantId, env)
  if (!gate.ok) return { status: "skipped", reason: gate.reason }
  const existing = await findByEventId(c, input.eventId)
  if (existing) {
    // A fact held only because its wire shape was not deployed is released (same row, same event id) once it is built without a hold.
    if (input.event && PAYLOAD_LOCKED.has(existing.status) && existing.payload?.event_id === input.eventId && !isReleasableHold(existing) && !sameFinancialContent(existing.payload, input.event))
      return { status: "refused", reason: "event_id_reused_with_different_payload", existing }
    if (!input.heldRow && input.event && isReleasableHold(existing)) return releaseHeld(c, existing, input)
    return isUnbuilt(existing) && input.event ? healUnbuilt(c, existing, input) : { status: "exists", row: existing }
  }
  const biz = await ensureErpBusiness(c, input.tenantId, { booksStartAt: input.booksStartAt })
  if (input.preLedger) return skipPreLedger(c, input, biz)
  if (input.capped) return skipCapped(c, input, biz)
  if (input.event && (input.event.event_id !== input.eventId || input.event.type !== input.type)) throw new Error("ERP event id or type does not match the outbox row")
  // A fact dated inside a period already filed with the tax authority cannot be posted to it. It is held (never dead-lettered, never
  // re-dated by Core) so a person decides, and counted in accounting.sync_status.
  const late = input.event ? await filedPeriodOf(c, input.tenantId, input.type, input.event) : null
  if (late) return skipClosedPeriod(c, input, biz, late)
  // Core mirrors ERP's validation: an event ERP would refuse with 422 is kept as a dead letter without a call.
  const violation = input.event ? (input.hold === HELD_CANCEL_AMOUNT ? heldCancelAmountViolation(input.event) : erpContractViolation(input.event)) : null
  const failure = input.event ? (violation ? `contract:${violation.split(":")[0].replace(/[^A-Za-z0-9_.]/g, "_")}` : null) : input.heldRow ? null : input.failure ?? "unbuildable"
  // A booking row stays held whatever its event looks like: a contract violation must not turn it into a dead letter, which a retry could send.
  const booking = input.hold === HELD_BOOKING_UNCONFIRMED && !!input.event
  const failed = !!failure && !booking
  const held = !failed && input.heldRow ? safeReason(input.heldRow) : null
  const payload = input.event ?? (held ? { event_id: input.eventId, type: input.type, source_id: input.sourceId, held } : { source_id: input.sourceId })
  let row: any
  try {
    row = await svc(c).createErpOutboxEvents({
      event_id: input.eventId, tenant_id: input.tenantId, erp_business_id: biz.erp_business_id, type: input.type, source_id: input.sourceId, payload,
      actor_type: input.actor.type, actor_id: input.actor.id, correlation_id: input.actor.correlation_id,
      status: failed ? "failed_permanent" : held || input.hold ? "held" : "pending", attempts: 0, next_attempt_at: input.notBefore ?? new Date(),
      last_error_reason: failed ? safeReason(failure) : held ?? (input.hold ? safeReason(input.hold) : null),
      depends_on: input.dependsOn ?? [], meta: held ? { ...(input.meta ?? {}), held_reason: held } : booking && failure ? { ...(input.meta ?? {}), contract_violation: safeReason(failure) } : input.meta ?? null,
    })
  } catch (e) {
    const again = await findByEventId(c, input.eventId)
    if (again) return { status: "exists", row: again }
    throw e
  }
  if (failed) await auditDeadLetter(c, row)
  if (held) await auditRefundHold(c, row)
  return { status: "created", row }
}

/** A skipped return row keeps the units it stands for (sku and quantity only), so a later receipt of the same return is told apart. */
const returnLinesOf = (input: EnqueueInput) => (input.meta?.return_lines ? { return_lines: input.meta.return_lines } : {})

/**
 * A fact of an order placed before the books started. It is NOT sent and NOT a failure: one row per deterministic event id
 * (so the sweep never repeats it), status `skipped`, reason `pre_ledger`, counted in accounting.sync_status and written to
 * the audit log as a skipped (success) entry. The payload keeps only ids (no customer data). A later opening-balance import
 * is a separate piece of work (accounting-setup.md); this row never blocks anything and has no dependants.
 */
async function skipPreLedger(c: any, input: EnqueueInput, biz: any): Promise<EnqueueResult> {
  const reason = input.movement ? "reconciliation_required" : "pre_ledger"
  let row: any
  try {
    row = await svc(c).createErpOutboxEvents({
      event_id: input.eventId, tenant_id: input.tenantId, erp_business_id: biz.erp_business_id, type: input.type, source_id: input.sourceId,
      payload: { event_id: input.eventId, type: input.type, source_id: input.sourceId, skipped: reason },
      actor_type: input.actor.type, actor_id: input.actor.id, correlation_id: input.actor.correlation_id,
      status: "skipped", attempts: 0, next_attempt_at: new Date(), last_error_reason: reason, depends_on: [],
      meta: input.movement ? { pre_ledger: true, reconciliation_required: true, movement: input.movement } : { pre_ledger: true, ...returnLinesOf(input) },
    })
  } catch (e) {
    const again = await findByEventId(c, input.eventId)
    if (again) return { status: "exists", row: again }
    throw e
  }
  await auditSkipped(c, row)
  return { status: "created", row }
}

/** A receipt whose credit is already on the invoice: no money, never sent, not counted against the invoice (priorCredits ignores skipped rows). */
async function skipCapped(c: any, input: EnqueueInput, biz: any): Promise<EnqueueResult> {
  let row: any
  try {
    row = await svc(c).createErpOutboxEvents({
      event_id: input.eventId, tenant_id: input.tenantId, erp_business_id: biz.erp_business_id, type: input.type, source_id: input.sourceId,
      payload: { event_id: input.eventId, type: input.type, source_id: input.sourceId, skipped: input.capped },
      actor_type: input.actor.type, actor_id: input.actor.id, correlation_id: input.actor.correlation_id,
      status: "skipped", attempts: 0, next_attempt_at: new Date(), last_error_reason: input.capped, depends_on: [],
      meta: returnLinesOf(input),
    })
  } catch (e) {
    const again = await findByEventId(c, input.eventId)
    if (again) return { status: "exists", row: again }
    throw e
  }
  await auditSkipped(c, row)
  return { status: "created", row }
}

/**
 * The amount-aware cancellation held for the unconfirmed wire (cancel-correction.ts) is validated as it WILL be once ERP confirms
 * credit_amount + tax_lines: the proposed rules for those fields, and the plain order.cancelled rules for everything else. The real
 * mirror (erpContractViolation) still rejects the two fields while CANCEL_AMOUNT_WIRE_CONFIRMED is false, so the held row can neither
 * be delivered nor released before confirmation. Any other event under this reason is validated as usual.
 */
export function heldCancelAmountViolation(ev: Record<string, unknown>): string | null {
  if (ev.type !== "order.cancelled") return erpContractViolation(ev)
  const { credit_amount, tax_lines, ...plain } = ev
  if (credit_amount === undefined || tax_lines === undefined) return "credit_amount: held amount cancellation carries credit_amount and tax_lines"
  return cancelAmountViolation(ev) ?? erpContractViolation(plain)
}

/** Event types that carry a posting date and so can fall inside a filed period (the dateless master and period events cannot). */
const NEVER_LATE = new Set(["supplier.upserted", "customer.upserted", "product.upserted", "profile.updated", "department.upserted", "bank_account.upserted", "bank.statement_imported", "vat.period_closed", "cost_center.upserted", "budget.set"])

/** The live `vat.period_closed` period that contains the event's posting date, or null. Tenant-scoped. */
export async function filedPeriodOf(c: any, tenantId: string, type: string, event: Record<string, unknown>, db?: any) {
  const date = typeof event.date === "string" ? event.date.slice(0, 10) : ""
  if (NEVER_LATE.has(type) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const { rows } = await (db ?? pg(c)).raw(
    `select payload->>'period_start' as period_start, payload->>'period_end' as period_end from foulad_erp_outbox
      where tenant_id = ? and type = 'vat.period_closed' and deleted_at is null and status <> 'failed_permanent'
        and payload->>'period_start' <= ? and payload->>'period_end' >= ? limit 1`, [tenantId, date, date])
  return rows[0] ? { period_start: String(rows[0].period_start), period_end: String(rows[0].period_end), date } : null
}

/** Held, not failed: status `skipped`, reason `closed_period`. The payload keeps only ids; the source fact is untouched. */
async function skipClosedPeriod(c: any, input: EnqueueInput, biz: any, late: { period_start: string; period_end: string; date: string }): Promise<EnqueueResult> {
  let row: any
  try {
    row = await svc(c).createErpOutboxEvents({
      event_id: input.eventId, tenant_id: input.tenantId, erp_business_id: biz.erp_business_id, type: input.type, source_id: input.sourceId,
      payload: { event_id: input.eventId, type: input.type, source_id: input.sourceId, skipped: "closed_period" },
      actor_type: input.actor.type, actor_id: input.actor.id, correlation_id: input.actor.correlation_id,
      status: "skipped", attempts: 0, next_attempt_at: new Date(), last_error_reason: "closed_period", depends_on: [],
      meta: { closed_period: late, ...returnLinesOf(input) },
    })
  } catch (e) {
    const again = await findByEventId(c, input.eventId)
    if (again) return { status: "exists", row: again }
    throw e
  }
  await auditSkipped(c, row)
  return { status: "created", row }
}

/** Facts held because they are dated inside a filed VAT period. Tenant-scoped. */
export async function closedPeriodHeldCount(c: any, tenantId: string): Promise<number> {
  const { rows } = await pg(c).raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status = 'skipped' and last_error_reason = 'closed_period'`, [tenantId])
  return rows[0]?.n ?? 0
}

/**
 * SQL (on the outbox row aliased `alias`): no existing correction supersedes it. A claim (`meta.superseded_by`) alone is not enough: it must name a row
 * that exists and will be sent (supersede.ts), so a stranded claim stays visible as uncorrected.
 */
export const notReallySupersededSql = (alias: string) =>
  `not exists (select 1 from foulad_erp_outbox r where r.deleted_at is null and r.tenant_id = ${alias}.tenant_id and r.status <> 'skipped' and r.event_id = ${alias}.meta->>'superseded_by')`

/** Dead letters ERP refused with `period_closed` that no correction has superseded yet. Tenant-scoped. */
export async function erpRefusedPeriodClosedCount(c: any, tenantId: string): Promise<number> {
  const { rows } = await pg(c).raw(`select count(*)::int as n from foulad_erp_outbox o where o.tenant_id = ? and o.deleted_at is null and o.status = 'failed_permanent' and o.meta->>'erp_code' = 'period_closed' and ${notReallySupersededSql("o")}`, [tenantId])
  return rows[0]?.n ?? 0
}

/** A cancellation left partly uncredited: an audit entry with the figures (status success: a record, the held row is what is counted). */
export async function auditHeldUncredited(c: any, row: any) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: row.actor_type === "ai" ? "api_client" : row.actor_type ?? "system", actor_id: row.actor_id ?? "system", tenant_id: row.tenant_id,
      capability: ERP_DELIVERY_CAPABILITY, action_class: "write", status: "success", channel: "system",
      input_redacted: { event_id: row.event_id, type: row.type }, result_summary: { held: row.last_error_reason, outbox_id: row.id, ...(row.meta?.core ?? {}) },
      request_id: row.correlation_id ?? null, idempotency_key: `${row.event_id}:held`, duration_ms: 0,
    })
  } catch {
    c.resolve?.("logger")?.warn?.(`[erp] could not audit held fact ${row.id}`)
  }
}

/** Held cancellations that left part of an invoice uncredited. Tenant-scoped. */
export async function uncreditedCancellationCount(c: any, tenantId: string): Promise<number> {
  const { rows } = await pg(c).raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status = 'held' and last_error_reason = 'cancel_remainder_uncredited'`, [tenantId])
  return rows[0]?.n ?? 0
}

/** Skipped rows that are money movements inside the books period (reason reconciliation_required). Tenant-scoped. */
export async function reconciliationRequiredCount(c: any, tenantId: string): Promise<number> {
  const { rows } = await pg(c).raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status = 'skipped' and last_error_reason = 'reconciliation_required'`, [tenantId])
  return rows[0]?.n ?? 0
}

/** Held rows that contain the refund credit fault (reason erp_refund_credit_fault): a confirmed external refund kept, not sent. Tenant-scoped. */
export async function heldRefundCreditFaultCount(c: any, tenantId: string): Promise<number> {
  const { rows } = await pg(c).raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status = 'held' and last_error_reason = 'erp_refund_credit_fault'`, [tenantId])
  return rows[0]?.n ?? 0
}

export type ReconcilingItem = { event_id: string; type: string; source_id: string; amount: string; currency: string; date: string | null; direction: "in" | "out" }
export type ReconcilingTotal = { currency: string; count: number; in: string; out: string }
export const RECONCILING_ITEMS_LIMIT = 200

/**
 * The unposted reconciling items of a business: money that moved after its books started for an order invoiced before
 * them (refunds, chargebacks), kept as `reconciliation_required` with Core's figures because the ledger has no invoice
 * to post them against. Bank reconciliation lists them so the statement and the ledger never differ unexplained.
 * Items dated after `toDate` (YYYY-MM-DD, UTC) are left out. Totals cover every item; the list shows the oldest
 * RECONCILING_ITEMS_LIMIT.
 */
export async function reconcilingItems(c: any, tenantId: string, toDate?: string): Promise<{ items: ReconcilingItem[]; totals: ReconcilingTotal[]; count: number; has_more: boolean }> {
  const { MathBN } = require("@medusajs/framework/utils")
  const { rows } = await pg(c).raw(
    `select event_id, type, source_id, meta from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status = 'skipped' and last_error_reason = 'reconciliation_required' order by created_at asc, id asc`,
    [tenantId],
  )
  const all: ReconcilingItem[] = rows
    .map((r: any) => {
      const meta = typeof r.meta === "string" ? JSON.parse(r.meta) : r.meta
      const m = meta?.movement ?? {}
      return { event_id: r.event_id, type: r.type, source_id: r.source_id, amount: String(m.amount ?? ""), currency: String(m.currency ?? ""), date: m.at ?? null, direction: m.direction === "in" ? "in" : "out" } as ReconcilingItem
    })
    .filter((i: ReconcilingItem) => !toDate || !i.date || i.date.slice(0, 10) <= toDate)
  const byCurrency = new Map<string, { count: number; in: any; out: any }>()
  for (const i of all) {
    const t = byCurrency.get(i.currency) ?? { count: 0, in: MathBN.convert(0), out: MathBN.convert(0) }
    t.count++
    if (i.amount !== "") t[i.direction] = MathBN.add(t[i.direction], i.amount)
    byCurrency.set(i.currency, t)
  }
  const totals = [...byCurrency].map(([currency, t]) => ({ currency, count: t.count, in: t.in.toString(), out: t.out.toString() }))
  return { items: all.slice(0, RECONCILING_ITEMS_LIMIT), totals, count: all.length, has_more: all.length > RECONCILING_ITEMS_LIMIT }
}

/** Audit entry for a skipped (pre-ledger) fact: status success, so it is a record, not an entry of operations.failed. */
export async function auditSkipped(c: any, row: any) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: row.actor_type === "ai" ? "api_client" : row.actor_type ?? "system", actor_id: row.actor_id ?? "system", tenant_id: row.tenant_id,
      capability: ERP_DELIVERY_CAPABILITY, action_class: "write", status: "success", channel: "system",
      input_redacted: { event_id: row.event_id, type: row.type }, result_summary: { skipped: row.last_error_reason ?? "pre_ledger", outbox_id: row.id },
      request_id: row.correlation_id ?? null, idempotency_key: `${row.event_id}:skipped`, duration_ms: 0,
    })
  } catch {
    c.resolve?.("logger")?.warn?.(`[erp] could not audit skipped fact ${row.id}`)
  }
}

/** A dead letter whose event Core could not build: the payload holds only the source id, no ERP event. */
/** Held only because the ERP does not accept the wire shape yet (never a row held for a closed period, a registration or a mismatch). */
export const RELEASABLE_HOLDS = ["erp_not_deployed"] as const
export const isReleasableHold = (row: any) => row?.status === "held" && (RELEASABLE_HOLDS as readonly string[]).includes(row?.last_error_reason)

/** Release a not-deployed hold in place: same row and event id, the event as now built, pending again (or a contract dead letter). Never touches a row that was sent. */
async function releaseHeld(c: any, row: any, input: EnqueueInput): Promise<EnqueueResult> {
  const ev = input.event as Record<string, unknown>
  if (ev.event_id !== row.event_id || ev.type !== row.type) return { status: "exists", row }
  const violation = erpContractViolation(ev)
  const failure = violation ? `contract:${violation.split(":")[0].replace(/[^A-Za-z0-9_.]/g, "_")}` : null
  await pg(c).raw(`update foulad_erp_outbox set payload = ?::jsonb where id = ? and deleted_at is null and status = 'held'`, [JSON.stringify(ev), row.id])
  const { held_reason: _h, ...meta } = (row.meta ?? {}) as Record<string, unknown>
  const updated = await svc(c).updateErpOutboxEvents({
    id: row.id, depends_on: input.dependsOn ?? row.depends_on ?? [], meta: { ...meta, ...(input.meta ?? {}), released_from: row.last_error_reason },
    status: failure ? "failed_permanent" : "pending", attempts: 0, next_attempt_at: input.notBefore ?? new Date(), last_error_reason: failure ? safeReason(failure) : null,
  })
  return { status: "created", row: { ...row, ...updated } }
}

export const isUnbuilt = (row: any) => row?.status === "failed_permanent" && !row?.payload?.event_id

/**
 * The source can be built now (a missing profile field was filled in, a deploy fixed the mapping): the unbuilt dead letter
 * gets the real event, in place and under the same event id, and goes back to pending (or stays a dead letter with the
 * contract reason). Only a row that was never sent is healed, so nothing already applied can change.
 */
async function healUnbuilt(c: any, row: any, input: EnqueueInput): Promise<EnqueueResult> {
  const ev = input.event as Record<string, unknown>
  if (ev.event_id !== row.event_id || ev.type !== row.type || row.meta?.recovery?.acknowledged) return { status: "exists", row }
  const violation = erpContractViolation(ev)
  const failure = violation ? `contract:${violation.split(":")[0].replace(/[^A-Za-z0-9_.]/g, "_")}` : null
  // The module merges json columns on update; the payload must be exactly the event (no leftover source_id), so replace it in SQL.
  await pg(c).raw(`update foulad_erp_outbox set payload = ?::jsonb where id = ? and deleted_at is null`, [JSON.stringify(ev), row.id])
  const updated = await svc(c).updateErpOutboxEvents({
    id: row.id, depends_on: input.dependsOn ?? row.depends_on ?? [], meta: input.meta ?? row.meta ?? null,
    status: input.hold === HELD_BOOKING_UNCONFIRMED ? "held" : failure ? "failed_permanent" : "pending", attempts: 0, next_attempt_at: input.notBefore ?? new Date(), last_error_reason: input.hold === HELD_BOOKING_UNCONFIRMED ? HELD_BOOKING_UNCONFIRMED : failure ? safeReason(failure) : null,
  })
  return { status: "created", row: { ...row, ...updated } }
}

export async function findByEventId(c: any, eventId: string) {
  const [row] = await svc(c).listErpOutboxEvents({ event_id: eventId }, { take: 1 })
  return row ?? null
}

/** Exponential backoff: 30 s, 1 min, 2 min ... capped at 1 h, plus up to 20 % jitter. */
export function backoffMs(attempts: number, rand: () => number = Math.random): number {
  const base = Math.min(ERP_BACKOFF_MAX_MS, ERP_BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1))
  return Math.round(base * (1 + 0.2 * Math.min(1, Math.max(0, rand()))))
}

/**
 * Claims due rows atomically (FOR UPDATE SKIP LOCKED): pending or lease-expired sent rows of a `ready` business whose
 * dependencies are applied (see the file header for the three rules).
 */
async function claimDue(c: any, now: Date, limit: number): Promise<string[]> {
  const lease = new Date(now.getTime() + ERP_LEASE_MS)
  const { rows } = await pg(c).raw(
    `update foulad_erp_outbox set status = 'sent', attempts = attempts + 1, next_attempt_at = ?, updated_at = now()
      where id in (
        select o.id from foulad_erp_outbox o
         where o.deleted_at is null and o.status in ('pending', 'sent') and o.next_attempt_at <= ?
           and exists (select 1 from foulad_erp_business b where b.tenant_id = o.tenant_id and b.deleted_at is null and b.state = 'ready')
           and not exists (
                 select 1 from jsonb_array_elements_text(coalesce(o.depends_on, '[]'::jsonb)) d(event_id)
                  where not exists (select 1 from foulad_erp_outbox i where i.deleted_at is null and i.tenant_id = o.tenant_id and i.event_id = d.event_id
                          and (i.status = 'applied' or exists (select 1 from foulad_erp_outbox s where s.deleted_at is null and s.tenant_id = o.tenant_id and s.event_id = i.meta->>'superseded_by' and s.status = 'applied'))))
           and (o.type <> 'payment.refunded' or not exists (
                 select 1 from foulad_erp_outbox cn where cn.deleted_at is null and cn.tenant_id = o.tenant_id and cn.type in ('order.returned', 'order.cancelled')
                    and cn.status in ('pending', 'sent') and cn.payload->>'order_id' = o.payload->>'order_id'))
         order by o.next_attempt_at asc, o.created_at asc
         limit ?
         for update of o skip locked)
      returning id`,
    [lease, now, limit])
  return rows.map((r: any) => r.id)
}

/** The apply_event request as sent: the event, the originating actor and the correlation id (PR #9 envelope). */
export type ErpRequest = { event: Record<string, unknown>; actor: ErpWireActor; correlation_id: string }
export type Sender = (cfg: ErpGatewayConfig, business: string, req: ErpRequest) => Promise<ErpOutcome>
export type DeliverOptions = { env?: NodeJS.ProcessEnv; now?: Date; limit?: number; send?: Sender; config?: ErpGatewayConfig | null; rand?: () => number; /** Real clock in ms (default Date.now); the time a pass has already run is added to a Retry-After hint, because delays are scheduled from the start of the pass. */ clock?: () => number }
export type DeliverSummary = { skipped?: string; /** Rows moved to `held` this pass (a recoverable ERP refusal such as credit_note_open); present only when above zero. */ held?: number; claimed: number; applied: number; retrying: number; waiting_provisioning: number; dead_lettered: number }

/** One delivery pass (the erp-outbox job). Never throws for a single row's failure. */
export async function deliverDue(c: any, opts: DeliverOptions = {}): Promise<DeliverSummary> {
  const env = opts.env ?? process.env
  const out: DeliverSummary = { claimed: 0, applied: 0, retrying: 0, waiting_provisioning: 0, dead_lettered: 0 }
  if (!erpSyncEnabled(env)) return { ...out, skipped: "disabled" }
  const cfg = opts.config === undefined ? erpGatewayConfig(env) : opts.config
  if (!cfg) return { ...out, skipped: "not_configured" }
  const now = opts.now ?? new Date()
  const clock = opts.clock ?? Date.now
  const passStart = clock()
  const ids = await claimDue(c, now, opts.limit ?? 25)
  out.claimed = ids.length
  if (!ids.length) return out
  const rows = await svc(c).listErpOutboxEvents({ id: ids }, { take: ids.length, order: { created_at: "ASC" } })
  const send: Sender = opts.send ?? ((cf, b, r) => applyEvent(cf, b, r.event, r.actor, r.correlation_id))
  for (const row of rows) {
    const r = await deliverOne(c, row, cfg, send, now, env, opts.rand, () => clock() - passStart)
    if (r === "held") out.held = (out.held ?? 0) + 1
    else out[r] += 1
  }
  return out
}

type RowResult = "applied" | "retrying" | "waiting_provisioning" | "dead_lettered" | "held"

async function deliverOne(c: any, row: any, cfg: ErpGatewayConfig, send: Sender, now: Date, env: NodeJS.ProcessEnv, rand?: () => number, elapsedMs: () => number = () => 0): Promise<RowResult> {
  // Isolation: the business id sent is the stored id of THIS row's tenant, and must equal the id bound at enqueue.
  const biz = await erpBusinessOf(c, row.tenant_id)
  if (!biz || biz.erp_business_id !== row.erp_business_id) return deadLetter(c, row, "business_mismatch", null)
  const gate = await erpEligible(c, row.tenant_id, env)
  if (!gate.ok) {
    // The flag was switched off mid-run: put the row back untouched. A business that is no longer a test business is
    // never sent: dead letter, visible to platform admins.
    if (gate.reason === "disabled") return reschedule(c, row, now, 0, "erp_sync_disabled", null, "retrying", true)
    return deadLetter(c, row, gate.reason, null)
  }
  const ev = row.payload ?? {}
  if (ev.event_id !== row.event_id || ev.type !== row.type) return deadLetter(c, row, "payload_mismatch", null)
  // A confirmed external refund is never sent while the ERP credit note is faulty (HELD_REFUND_CREDIT_FAULT), however its row became due
  // (queued before the hold, retried, requeued by the reconcile sweep or a correction).
  if (ev.type === "payment.refunded" && ev.external_refund !== undefined) {
    await svc(c).updateErpOutboxEvents({ id: row.id, status: "held", last_error_reason: HELD_REFUND_CREDIT_FAULT, meta: { ...(row.meta ?? {}), held_reason: HELD_REFUND_CREDIT_FAULT } })
    await auditRefundHold(c, { ...row, last_error_reason: HELD_REFUND_CREDIT_FAULT })
    return "held"
  }
  let outcome: ErpOutcome
  try {
    outcome = await send(cfg, biz.erp_business_id, { event: ev, actor: wireActor(row.actor_id, row.actor_type), correlation_id: wireCorrelation(row.correlation_id, row.event_id) })
  } catch {
    outcome = { kind: "retryable", reason: "client_error", status: null }
  }
  // Delays are scheduled from `now` (the start of the pass): the server's Retry-After counts from this answer.
  const retryAfter = outcome.kind === "retryable" ? elapsedAdjustedRetryAfter(outcome.retry_after_ms, elapsedMs()) : undefined
  // The "not ready" clock runs only while ERP keeps answering not ready: any other answer clears it.
  if (row.meta?.erp_not_ready_since && !(outcome.kind === "retryable" && outcome.reason === ERP_NOT_READY)) {
    const meta = withoutNotReadySince(row.meta)
    await svc(c).updateErpOutboxEvents({ id: row.id, meta })
    row = { ...row, meta }
  }
  const holding = outcome.kind === "retryable" && isRegistrationHoldReason(outcome.reason)
  if (row.meta?.registration_hold && !row.meta.registration_hold.resolved_at && !holding) {
    // Not held any more (applied, refused or another retry): the episode is over. The record of it stays on the row.
    const meta = { ...(row.meta ?? {}), registration_hold: { ...row.meta.registration_hold, resolved_at: now.toISOString() } }
    await svc(c).updateErpOutboxEvents({ id: row.id, meta })
    row = { ...row, meta }
    await resolveHoldNotice(c, row)
  }
  if (outcome.kind === "applied") {
    // A registration record ERP accepted may cover the date of events it held: ask them again now, with the same event ids.
    if (row.type === "tax.registration_upserted") await releaseRegistrationHolds(c, row.tenant_id, now)
    await svc(c).updateErpOutboxEvents({
      id: row.id, status: "applied", erp_document: outcome.document, applied_at: new Date(), last_error_reason: null, last_http_status: outcome.status,
      // `erp_result`: what ERP returned for a quotation event (its number, status and COMPUTED totals); Core stores it, never computes it.
      ...(outcome.duplicate || outcome.result ? { meta: { ...(row.meta ?? {}), ...(outcome.duplicate ? { erp_duplicate: true } : {}), ...(outcome.result ? { erp_result: outcome.result } : {}) } } : {}),
    })
    return "applied"
  }
  if (outcome.kind === "not_provisioned") {
    // Waiting for a site is not a retry storm, but not forever either: the same attempt cap as every other retry.
    if (row.attempts >= ERP_MAX_ATTEMPTS) return deadLetter(c, row, `retries_exhausted:${outcome.reason}`, outcome.status)
    return reschedule(c, row, now, row.attempts, outcome.reason, outcome.status, "waiting_provisioning")
  }
  // An event ERP refuses with a machine code (a filed period, a repeated supplier invoice, a voucher already reconciled...) is held with
  // that code as its reason (a person decides; never retried).
  if (outcome.kind === "permanent") {
    // A refusal that ERP's contract says a related transaction resolves (credit_note_open) is a recoverable hold: the same row, payload and event id
    // stay as built; a person releases it later (the release module). If the row is no longer ours to move, the ordinary dead letter applies.
    const cls = classifyPermanentRefusal(outcome, row.type)
    if (cls.kind === "hold_related_transaction" && (await holdForCreditNote(c, row, { code: cls.code, httpStatus: outcome.status, now }))) return "held"
    return deadLetter(c, row, permanentReason(outcome), outcome.status, outcome.code)
  }
  // ERP not ready (the site's migration has not run), any event type: not exhausted by the attempt cap, but bounded in time. The first
  // "not ready" answer is stamped on the row; after the cap the row is held (reads erp_unavailable) for a person.
  if (outcome.reason === ERP_NOT_READY) {
    const since = Date.parse(String(row.meta?.erp_not_ready_since ?? "")) || now.getTime()
    if (now.getTime() - since >= ERP_NOT_READY_CAP_MS) return deadLetter(c, row, "retries_exhausted:erp_not_ready_7d", outcome.status)
    if (!row.meta?.erp_not_ready_since) await svc(c).updateErpOutboxEvents({ id: row.id, meta: { ...(row.meta ?? {}), erp_not_ready_since: new Date(since).toISOString() } })
    return reschedule(c, row, now, row.attempts, outcome.reason, outcome.status, "retrying", false, rand, retryAfter)
  }
  if (isRegistrationHoldReason(outcome.reason)) return holdForRegistration(c, row, registrationHoldCodeOf(outcome.reason), outcome.status, now, rand, retryAfter)
  if (row.attempts >= ERP_MAX_ATTEMPTS) return deadLetter(c, row, `retries_exhausted:${outcome.reason}`, outcome.status)
  return reschedule(c, row, now, row.attempts, outcome.reason, outcome.status, "retrying", false, rand, retryAfter)
}

/**
 * ERP posted nothing because no registration record covers the event's date. The same row (same event id) is asked again later:
 * the attempt is given back (a hold is not a failure), the wait grows to 6 hours, and the episode is recorded on the row
 * (`meta.registration_hold`: code, since, checks, last_at). The first answer of an episode writes ONE audit row and ONE inbox
 * item, claimed with a conditional UPDATE so concurrent workers never write two; later answers change only the counters.
 */
async function holdForRegistration(c: any, row: any, code: string, status: number | null, now: Date, rand?: () => number, retryAfterMs?: number | null): Promise<RowResult> {
  const prev = row.meta?.registration_hold && !row.meta.registration_hold.resolved_at ? row.meta.registration_hold : null
  const checks = (prev?.checks ?? 0) + 1
  const hold = { code, since: prev?.since ?? now.toISOString(), checks, last_at: now.toISOString(), ...(prev?.notice_ref ? { notice_ref: prev.notice_ref } : {}) }
  if (!prev) {
    const { rows } = await pg(c).raw(
      `update foulad_erp_outbox set meta = jsonb_set(coalesce(meta, '{}'::jsonb), '{registration_hold}', ?::jsonb, true), updated_at = now()
        where id = ? and deleted_at is null and (meta->'registration_hold' is null or meta->'registration_hold' = 'null'::jsonb or meta->'registration_hold'->>'resolved_at' is not null) returning id`,
      [JSON.stringify(hold), row.id])
    if (rows?.length) {
      await auditRegistrationHold(c, row, code)
      const ref = await notifyRegistrationHold(c, row, code, now)
      if (ref) await pg(c).raw(`update foulad_erp_outbox set meta = jsonb_set(meta, '{registration_hold,notice_ref}', to_jsonb(?::text), true) where id = ?`, [ref, row.id])
    } else {
      // Another worker opened the episode first: only count this check.
      await pg(c).raw(`update foulad_erp_outbox set meta = jsonb_set(meta, '{registration_hold,checks}', to_jsonb(coalesce((meta->'registration_hold'->>'checks')::int, 0) + 1), true) where id = ?`, [row.id])
    }
  } else {
    await svc(c).updateErpOutboxEvents({ id: row.id, meta: { ...(row.meta ?? {}), registration_hold: hold } })
  }
  await svc(c).updateErpOutboxEvents({
    id: row.id, status: "pending", attempts: Math.max(0, row.attempts - 1), next_attempt_at: new Date(now.getTime() + applyRetryAfter(holdBackoffMs(checks, rand), retryAfterMs, ERP_RETRY_AFTER_OUTBOX_CAP_MS)),
    last_error_reason: safeReason(registrationHoldReasonOf(code)), last_http_status: status,
  })
  return "retrying"
}
const registrationHoldReasonOf = (code: string) => `registration_hold:${code}`

/**
 * A registration record was applied by ERP: held events of this business are due now. Same rows, same event ids; ERP decides again
 * and posts each exactly once (a replay is a duplicate). Nothing is posted by Core and no event is recreated.
 */
export async function releaseRegistrationHolds(c: any, tenantId: string, now: Date = new Date()): Promise<number> {
  const { rows } = await pg(c).raw(
    `update foulad_erp_outbox set next_attempt_at = ?, updated_at = now()
      where tenant_id = ? and deleted_at is null and status = 'pending' and meta->'registration_hold' is not null
        and meta->'registration_hold'->>'resolved_at' is null and next_attempt_at > ? returning id`, [now, tenantId, now])
  return rows?.length ?? 0
}

async function auditRegistrationHold(c: any, row: any, code: string) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: row.actor_type === "ai" ? "api_client" : row.actor_type ?? "system", actor_id: row.actor_id ?? "system", tenant_id: row.tenant_id,
      capability: ERP_DELIVERY_CAPABILITY, action_class: "write", status: "success", channel: "system",
      input_redacted: { event_id: row.event_id, type: row.type }, result_summary: { held: code, outbox_id: row.id },
      request_id: row.correlation_id ?? null, idempotency_key: `${row.event_id}:registration_hold`, duration_ms: 0,
    })
  } catch {
    c.resolve?.("logger")?.warn?.(`[erp] could not audit registration hold ${row.id}`)
  }
}

/** One inbox item per hold episode for the owners and managers; returns its action ref (kept on the row to resolve it later). Best effort. */
async function notifyRegistrationHold(c: any, row: any, code: string, now: Date): Promise<string | null> {
  try {
    const { notifyUsers, recipientsFor } = require("../push")
    const ref = `accounting_registration_hold:${row.tenant_id}:${row.event_id}:${now.getTime()}`
    await notifyUsers(c, await recipientsFor(c, row.tenant_id), {
      title: "Accounting is waiting for your VAT registration details",
      body: "A transaction is held, not posted, because no VAT registration status is recorded for its date. Record whether the business was registered on that date and it posts by itself.",
      severity: "warning",
      data: { type: "accounting_registration_hold", tenant_id: row.tenant_id, event_id: row.event_id, code, notice_ref: ref, specialist: "finance" },
    })
    return ref
  } catch {
    c.resolve?.("logger")?.warn?.(`[erp] registration hold notice failed ${row.id}`)
    return null
  }
}

async function resolveHoldNotice(c: any, row: any) {
  const ref = row.meta?.registration_hold?.notice_ref
  if (!ref) return
  try {
    const { resolveNotificationActions } = require("../notification-meta")
    await resolveNotificationActions(c, [ref])
  } catch { /* best effort */ }
}

async function reschedule(c: any, row: any, now: Date, attempts: number, reason: string, status: number | null, result: RowResult, giveBackAttempt = false, rand?: () => number, retryAfterMs?: number | null): Promise<RowResult> {
  await svc(c).updateErpOutboxEvents({
    id: row.id, status: "pending", next_attempt_at: new Date(now.getTime() + (giveBackAttempt ? ERP_BACKOFF_BASE_MS : applyRetryAfter(backoffMs(attempts, rand), retryAfterMs, ERP_RETRY_AFTER_OUTBOX_CAP_MS))),
    ...(giveBackAttempt ? { attempts: Math.max(0, row.attempts - 1) } : {}),
    last_error_reason: safeReason(reason), last_http_status: status,
  })
  return result
}

async function deadLetter(c: any, row: any, reason: string, status: number | null, code?: string): Promise<RowResult> {
  // ERP's machine code (when it sent one) is on the reason (`http_422:<error>:<code>`) and in meta.erp_code for a person or a report to read.
  // ERP refused the posting date as inside a closed Accounting Period: the original event stays blocked and visible (never re-dated by Core). ERP names
  // no window, so the one shown is Core's own filed VAT period containing the date when it has one, else null (never invented).
  const closed = code === "period_closed" ? { closed_period: (await filedPeriodOf(c, row.tenant_id, row.type, row.payload ?? {}).catch(() => null)) ?? null, period_blocked_at: new Date().toISOString() } : {}
  const updated = await svc(c).updateErpOutboxEvents({ id: row.id, status: "failed_permanent", last_error_reason: safeReason(reason), last_http_status: status, ...(code ? { meta: { ...(row.meta ?? {}), erp_code: code, ...closed } } : {}) })
  await auditDeadLetter(c, { ...row, ...updated, last_error_reason: safeReason(reason) })
  return "dead_lettered"
}

/** The dead letter in the existing failed-operations surface (operations.failed reads failed audit rows). */
export async function auditDeadLetter(c: any, row: any) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: row.actor_type === "ai" ? "api_client" : row.actor_type ?? "system", actor_id: row.actor_id ?? "system", tenant_id: row.tenant_id,
      capability: ERP_DELIVERY_CAPABILITY, action_class: "write", status: "failed", channel: "system",
      input_redacted: { event_id: row.event_id, type: row.type }, result_summary: { attempts: row.attempts, outbox_id: row.id, http_status: row.last_http_status ?? null },
      error: row.last_error_reason ?? null, request_id: row.correlation_id ?? null, idempotency_key: row.event_id, duration_ms: 0,
    })
  } catch {
    c.resolve?.("logger")?.warn?.(`[erp] could not audit dead letter ${row.id}`)
  }
}

/** accounting.sync_status: provisioning state, outbox counts, blocked and reconciliation counts, the last error reason (reason codes only). */
export async function erpSyncStatus(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env) {
  const biz = await erpBusinessOf(c, tenantId)
  const { rows } = await pg(c).raw(
    `select status, count(*)::int as n, min(case when status in ('pending','sent') then created_at end) as oldest_open
       from foulad_erp_outbox where tenant_id = ? and deleted_at is null group by status`, [tenantId])
  const counts: Record<string, number> = { pending: 0, sent: 0, applied: 0, failed_permanent: 0, skipped: 0 }
  const { rows: cnHeld } = await pg(c).raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status = 'held' and last_error_reason = 'erp_credit_note_open'`, [tenantId])
  counts.held_credit_note_open = cnHeld[0]?.n ?? 0
  let oldest: Date | null = null
  for (const r of rows) {
    counts[r.status] = r.n
    if (r.oldest_open && (!oldest || new Date(r.oldest_open) < oldest)) oldest = new Date(r.oldest_open)
  }
  const { rows: blocked } = await pg(c).raw(
    `select count(*)::int as n from foulad_erp_outbox o
      where o.tenant_id = ? and o.deleted_at is null and o.status = 'pending'
        and exists (select 1 from jsonb_array_elements_text(coalesce(o.depends_on, '[]'::jsonb)) d(event_id)
                     join foulad_erp_outbox i on i.tenant_id = o.tenant_id and i.event_id = d.event_id and i.deleted_at is null and i.status = 'failed_permanent' and ${notReallySupersededSql("i")})`, [tenantId])
  const { rows: held } = await pg(c).raw(
    `select count(*)::int as n, min(meta->'registration_hold'->>'since') as oldest
       from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status in ('pending','sent') and meta->'registration_hold' is not null and meta->'registration_hold'->>'resolved_at' is null`, [tenantId])
  const { rows: rec } = await pg(c).raw(
    // A one-fil discrepancy a person resolved (rounding-resolution.ts) counts as resolved_rounding, not as an open mismatch.
    `select case when meta->'rounding_resolution' is not null then 'resolved_rounding' else meta->'reconcile'->>'status' end as st, count(*)::int as n from foulad_erp_outbox
      where tenant_id = ? and deleted_at is null and meta->'reconcile' is not null group by 1`, [tenantId])
  const reconcile: Record<string, number> = { matched: 0, mismatch: 0, erp_missing: 0, resolved_rounding: 0 }
  for (const r of rec) reconcile[r.st] = r.n
  const [last] = await svc(c).listErpOutboxEvents({ tenant_id: tenantId, last_error_reason: { $ne: null } }, { take: 1, order: { updated_at: "DESC" } })
  // Dead letters ERP refused for lack of stock (422 negative_stock): the stock has to be recorded before a retry can post them.
  const { rows: noStock } = await pg(c).raw(`select count(*)::int as n from foulad_erp_outbox o where o.tenant_id = ? and o.deleted_at is null and o.status = 'failed_permanent' and o.last_error_reason like '%:negative\\_stock' and ${notReallySupersededSql("o")}`, [tenantId])
  return {
    enabled: erpSyncEnabled(env),
    gateway_configured: !!erpGatewayConfig(env),
    provisioning: {
      state: biz?.state ?? "none", erp_business_id: biz?.erp_business_id ?? null, requested_at: biz?.requested_at ?? null, state_changed_at: biz?.state_changed_at ?? null,
      erp_step: biz?.erp_step ?? null, attempts: biz?.provision_attempts ?? 0, last_error_reason: biz?.last_error_reason ?? null,
      books_start_at: biz ? biz.books_start_at ?? biz.requested_at ?? null : null,
    },
    // `skipped_pre_ledger`: facts of orders placed before the books started (never sent, not failures; see accounting-setup.md).
    // `reconciliation_required`: of those, money that moved inside the books period (a refund or chargeback of an earlier order) and is not yet posted.
    outbox: { ...counts, held: counts.held ?? 0, dead_letter: counts.failed_permanent, dead_negative_stock: noStock[0]?.n ?? 0, skipped_pre_ledger: counts.skipped, reconciliation_required: await reconciliationRequiredCount(c, tenantId), held_closed_period: await closedPeriodHeldCount(c, tenantId), dead_period_closed: await erpRefusedPeriodClosedCount(c, tenantId), held_credit_note_open: counts.held_credit_note_open ?? 0, held_refund_credit_fault: await heldRefundCreditFaultCount(c, tenantId), held_cancel_uncredited: await uncreditedCancellationCount(c, tenantId), blocked_by_dead_letter: blocked[0]?.n ?? 0, held_registration: held[0]?.n ?? 0, oldest_registration_hold_at: held[0]?.oldest ?? null, oldest_open_at: oldest },
    reconcile,
    // One-fil items (open, hidden by the invoice tolerance, or resolved_rounding), additive; see lib/foulad/erp/rounding-resolution.ts.
    reconcile_discrepancies: await require("./rounding-resolution").roundingDiscrepancyItems(c, tenantId),
    inbound: await erpFeedStatus(c, tenantId),
    last_error: last ? { reason: last.last_error_reason, event_id: last.event_id, type: last.type, status: last.status, at: last.updated_at } : null,
  }
}

/**
 * accounting.retry_failed: puts this business's dead letters (or the named ones) back to pending, attempts reset. A dead
 * letter that holds no ERP event (Core could not build it) is rebuilt from its source first; one that still cannot be
 * built stays a dead letter (it would only fail again as payload_mismatch) and is listed in `still_unbuildable`.
 */
/** The row's meta with the "not ready" clock reset (set to null, not deleted: a JSON column update may merge keys, so a missing key would survive). */
const withoutNotReadySince = (meta: any) => ({ ...(meta ?? {}), erp_not_ready_since: null })

const notSuperseded = (r: any) => !r?.meta?.superseded_by

/** Refund cap: the refunds already pending, sent, applied or held (recorded, still to be sent) for the order plus this one may not exceed the invoice total. Exact BHD units, never floats. */
export async function refundCapRefusal(tenantId: string, row: any, db: any): Promise<string | null> {
  const orderId = row.payload?.order_id
  if (typeof orderId !== "string" || !orderId) return "order_unknown"
  const { rows: inv } = await db.raw(`select meta->'core'->>'expected_invoice_total' as total from foulad_erp_outbox where tenant_id = ? and event_id = ? and deleted_at is null and status <> 'skipped' limit 1`, [tenantId, `ord_${orderId}:invoiced`])
  const total = toUnits(inv[0]?.total, "BHD")
  if (total === null) return "invoice_total_unknown"
  const { rows: others } = await db.raw(`select payload->>'amount' as amount from foulad_erp_outbox where tenant_id = ? and deleted_at is null and type = 'payment.refunded' and payload->>'order_id' = ? and status in ('pending','sent','applied','held') and event_id <> ?`, [tenantId, orderId, row.event_id])
  let sum = toUnits(row.payload?.amount, "BHD")
  if (sum === null) return "amount_unreadable"
  for (const o of others) { const u = toUnits(o.amount, "BHD"); if (u === null) return "amount_unreadable"; sum += u }
  return sum > total ? "refund_exceeds_invoice" : null
}

/**
 * Why retry_failed must leave a dead letter alone (null: it may be requeued). A person's decision (acknowledged, already in the ledger), a booking
 * fee that must stay held, the isolation guard, an event that would not pass the contract, a filed VAT period and the refund cap. A dead letter ERP
 * itself refused (422) stays retryable here once its cause is fixed: ERP keys on event_id and never posts it twice.
 */
export async function retryRefusal(c: any, tenantId: string, row: any, db: any = pg(c)): Promise<string | null> {
  if (row.meta?.recovery?.acknowledged) return "acknowledged_unrecoverable"
  if (row.meta?.recovery?.posted_at_erp) return "already_posted_at_erp"
  if (row.meta?.booking_lifecycle) return "booking_held"
  if (row.last_error_reason === "business_mismatch") return "business_mismatch"
  const ev = row.payload
  if (!ev?.event_id) return null // unbuilt: rebuilt from its source, never sent as stored
  if (ev.event_id !== row.event_id || ev.type !== row.type || erpContractViolation(ev)) return "payload_invalid"
  // ERP's own period_closed refusal may be retried (the period can be reopened; the same bytes are refused otherwise).
  if (row.meta?.erp_code !== "period_closed" && (await filedPeriodOf(c, tenantId, row.type, ev, db))) return "closed_period"
  if (row.type === "payment.refunded") {
    const cap = await refundCapRefusal(tenantId, row, db)
    if (cap === "refund_exceeds_invoice" || cap === "amount_unreadable") return cap
  }
  return null
}

type RetryBy = { id: string; role: string | null; requestId: string | null }

export async function retryFailedErpEvents(c: any, tenantId: string, eventIds?: string[], opts: { env?: NodeJS.ProcessEnv; rebuild?: (c: any, row: any, env: NodeJS.ProcessEnv) => Promise<void>; by?: RetryBy } = {}) {
  // A dead letter that a correction superseded is never requeued: it would post beside its correction if the period were ever reopened.
  const rows = (await svc(c).listErpOutboxEvents({ tenant_id: tenantId, status: "failed_permanent", ...(eventIds?.length ? { event_id: eventIds } : {}) }, { take: 500 })).filter(notSuperseded)
  const by: RetryBy = opts.by ?? { id: "system", role: null, requestId: null }
  const requeue: any[] = []
  const healed: string[] = []
  const stillUnbuildable: string[] = []
  const excluded: { event_id: string; reason: string }[] = []
  for (const r of rows) {
    if (!isUnbuilt(r)) {
      requeue.push(r)
      continue
    }
    const refusal = await retryRefusal(c, tenantId, r)
    if (refusal) { excluded.push({ event_id: r.event_id, reason: refusal }); continue }
    await opts.rebuild?.(c, r, opts.env ?? process.env).catch(() => null)
    const fresh = await findByEventId(c, r.event_id)
    if (fresh && !isUnbuilt(fresh)) {
      // Healed in place: pending again, or a contract dead letter (which a later retry may requeue).
      if (fresh.status === "pending") {
        healed.push(r.event_id)
        await appendRetry(pg(c), fresh.id, retryEntry(by, r))
        await auditRetry(c, tenantId, by, r)
      }
    } else stillUnbuildable.push(r.event_id)
  }
  const requeued = requeue.length ? await requeueDeadLetters(c, tenantId, requeue, by, excluded) : []
  return {
    requeued: requeued.length + healed.length, event_ids: [...requeued, ...healed],
    ...(stillUnbuildable.length ? { still_unbuildable: stillUnbuildable } : {}),
    ...(excluded.length ? { excluded } : {}),
  }
}

/** In-row history (meta.recovery.retries, separate from requeue_event's history so it does not use that path's daily cap). */
const retryEntry = (by: RetryBy, row: any) => ({ at: new Date().toISOString(), actor_id: by.id, role: by.role, request_id: by.requestId, before: { status: "failed_permanent", attempts: row.attempts, last_error_reason: row.last_error_reason ?? null, last_http_status: row.last_http_status ?? null } })
const RETRY_META_SQL = `jsonb_set(coalesce(meta, '{}'::jsonb), '{recovery}', coalesce(meta->'recovery', '{}'::jsonb) || jsonb_build_object('retries', coalesce(meta->'recovery'->'retries', '[]'::jsonb) || ?::jsonb))`
const appendRetry = (db: any, id: string, entry: unknown) => db.raw(`update foulad_erp_outbox set meta = ${RETRY_META_SQL} where id = ?`, [JSON.stringify([entry]), id])

async function auditRetry(c: any, tenantId: string, by: RetryBy, row: any) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: by.id === "system" ? "system" : "user", actor_id: by.id, tenant_id: tenantId, capability: "accounting.retry_failed", action_class: "write", status: "success", channel: "system",
      input_redacted: { event_id: row.event_id, type: row.type, actor_role: by.role }, result_summary: { before_status: "failed_permanent", after_status: "pending", attempts: row.attempts },
      error: row.last_error_reason ?? null, request_id: by.requestId, idempotency_key: row.event_id, duration_ms: 0,
    })
  } catch {
    c.resolve?.("logger")?.warn?.(`[erp] could not audit retry of ${row.id}`)
  }
}

/**
 * Requeue under the order credit locks and row locks, one row at a time so the refund cap sees the refunds requeued before it. The update stays
 * guarded: a row that a correction claimed after it was read, or that a correction row already names, is not requeued (both would otherwise post
 * beside the correction). The history entry is written in the same statement. Returns the event ids requeued, in the order given.
 */
async function requeueDeadLetters(c: any, tenantId: string, rows: any[], by: RetryBy, excluded: { event_id: string; reason: string }[]): Promise<string[]> {
  const orderIds = [...new Set(rows.filter((r) => r.type === "payment.refunded").map((r) => r.payload?.order_id).filter((x: unknown): x is string => typeof x === "string" && !!x))]
  const done: any[] = await pg(c).transaction(async (trx: any) =>
    withOrderCreditLock(trx, tenantId, orderIds, async () => {
      const { rows: locked } = await trx.raw(`select * from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status = 'failed_permanent' and id in (${rows.map(() => "?").join(", ")}) order by id for update`, [tenantId, ...rows.map((r) => r.id)])
      const out: any[] = []
      for (const row of locked) {
        const refusal = await retryRefusal(c, tenantId, row, trx)
        if (refusal) { excluded.push({ event_id: row.event_id, reason: refusal }); continue }
        const { rows: moved } = await trx.raw(
          `update foulad_erp_outbox o set status = 'pending', attempts = 0, next_attempt_at = ?, updated_at = now(),
                  meta = ${RETRY_META_SQL.replace(/\bmeta\b(?!')/g, "o.meta")} || case when o.meta->>'erp_not_ready_since' is not null then '{"erp_not_ready_since": null}'::jsonb else '{}'::jsonb end
            where o.id = ? and o.tenant_id = ? and o.deleted_at is null and o.status = 'failed_permanent' and o.meta->>'superseded_by' is null
              and not exists (select 1 from foulad_erp_outbox r where r.deleted_at is null and r.tenant_id = o.tenant_id and r.status <> 'skipped' and (r.supersedes = o.event_id or r.meta->>'supersedes' = o.event_id))
            returning o.id`,
          [new Date(), JSON.stringify([retryEntry(by, row)]), row.id, tenantId])
        if (moved.length) out.push(row)
      }
      return out
    })).catch((e: any) => { throw isDeadlock(e) ? refundInProgress() : e })
  for (const row of done) await auditRetry(c, tenantId, by, row)
  const ids = new Set(done.map((r) => r.event_id))
  return rows.map((r) => r.event_id).filter((id) => ids.has(id))
}

/** Preview for the approval: what retry_failed would requeue, and what it would leave (no change). */
export async function previewRetryFailed(c: any, tenantId: string, eventIds?: string[]) {
  const rows = (await svc(c).listErpOutboxEvents({ tenant_id: tenantId, status: "failed_permanent", ...(eventIds?.length ? { event_id: eventIds } : {}) }, { take: 500 })).filter(notSuperseded)
  const eligible: any[] = []
  const excluded: { event_id: string; reason: string }[] = []
  for (const r of rows) {
    const reason = await retryRefusal(c, tenantId, r)
    if (reason) excluded.push({ event_id: r.event_id, reason })
    else eligible.push(r)
  }
  return { would_requeue: eligible.length, events: eligible.slice(0, 50).map((r: any) => ({ event_id: r.event_id, type: r.type, last_error_reason: r.last_error_reason, attempts: r.attempts })), ...(excluded.length ? { excluded: excluded.slice(0, 50) } : {}) }
}

