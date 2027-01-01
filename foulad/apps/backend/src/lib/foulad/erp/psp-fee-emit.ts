import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { sumMoney, toFixedExact } from "../finance/money"
import { ERP_PSP_PROVIDERS, type ErpPspProvider } from "./events"
import { enqueueErpEvent, erpEligible, erpSyncEnabled, isErpTestBusiness, sameFinancialContent, type EnqueueResult } from "./outbox"
import {
  buildFeeCorrected, buildFeeReturned, buildHoldResolved, buildReceiptsSettled,
  type Ctx, type Environment, type Evidence, type Held, type Original, type PayoutEligibility, type Person, type PspFeeBuilt, type PspFeeFailure, type Ref,
} from "./psp-fee-build"
import { pspFeeEventId, pspFeeEventsEnabled, type PspFeeEventType } from "./psp-fee-event"

/**
 * Emitter of the four provider fee events (docs/contracts/erp-provider-fees.md). It takes a decision that a PERSON has already approved inside Core and
 * writes one outbox row; it is not a route, a capability or a tool, and it never decides, approves or posts anything by itself. OFF unless
 * SEDRA_ERP_PSP_FEE_EVENTS is on (fail closed): with the flag off nothing is read and nothing is written.
 *
 * Every read is under the tenant (`tenant_id = ?` on the outbox): another tenant's event id is answered as not found, never as forbidden. The wire
 * actor is the approver (ERP refuses a decision whose request actor is not the approver); a confirmed return has no approver and is sent as the
 * person who recorded it. Nothing here contacts a provider or reads a provider API: the evidence is a reference that a person or an import supplied.
 */
type Approved = { decision_id: string; decided_at: string | Date; evidence: Evidence }
type Decided = Approved & { reason: string; proposer: Person; approver: Person }
export type PspFeeDecision =
  | (Approved & { kind: "returned"; recorded_by: string; original_event_id: string; fee_returned: string; fee_return_reference: string })
  | (Decided & { kind: "corrected"; original_event_id: string; amount: string })
  | (Decided & { kind: "resolved"; held_event_id: string; outcome: "post" | "dismiss"; fee_already_booked?: string; receipt_event_ids?: string[]; distinct_payout_event_ids?: string[] })
  | (Decided & { kind: "receipts_settled"; provider: ErpPspProvider; receipt_event_ids: string[] })

export type PspFeeEmit = { status: "skipped"; reason: string } | { status: "refused"; reason: PspFeeFailure | "idempotency_conflict" | "not_sent_to_erp" } | Extract<EnqueueResult, { status: "created" | "exists" }>

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const TYPE: Record<PspFeeDecision["kind"], PspFeeEventType> = { returned: "psp_fee.returned", corrected: "psp_fee.corrected", resolved: "psp_fee.hold_resolved", receipts_settled: "psp_fee.receipts_settled" }
/** Rows that do not count: a dead letter or a skipped fact never booked anything. */
const DEAD = ["failed_permanent", "skipped"]

/** An outbox row of THIS tenant by event id, without regard to letter case. Another tenant's row is never returned. */
async function rowOf(c: any, tenantId: string, eventId: string) {
  const { rows } = await pg(c).raw(`select * from foulad_erp_outbox where deleted_at is null and tenant_id = ? and lower(event_id) = lower(?) limit 1`, [tenantId, String(eventId)])
  return rows[0] ?? null
}

const num = (v: unknown): string | null => {
  try {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? toFixedExact(v) : null
  } catch {
    return null
  }
}
/** The fee a row's own event booked: the receipt's psp_fee, a chargeback's fee, a payout's fee_total. Null when it has none on record. */
const feeOf = (r: any): string | null => (r.type === "chargeback.opened" ? num(r.payload?.fee) : r.type === "payout.settled" ? (typeof r.payload?.fee_total === "string" && /[1-9]/.test(r.payload.fee_total) ? r.payload.fee_total : null) : num(r.payload?.psp_fee))
const providerOf = (r: any): ErpPspProvider | null => ((ERP_PSP_PROVIDERS as readonly string[]).includes(r.payload?.provider) ? r.payload.provider : null)
/** Only rows ERP has not applied yet are waited for; an applied or held row is already where it is. */
const pendingOf = (rows: { event_id: string; status: string }[]) => rows.filter((r) => r && ["pending", "sent"].includes(r.status)).map((r) => r.event_id)
const REFUNDABLE = ["payment.captured", "deposit.received", "chargeback.opened", "payout.settled"]

/** Sandbox and production are kept apart: a test business is sandbox, and so is any row of a sandbox gateway. */
const environmentOf = (tenant: any, r?: any): Environment => (isErpTestBusiness(tenant) || String(r?.meta?.core?.provider_id ?? "").includes("sandbox") ? "sandbox" : "production")

/** Fees already returned or corrected on an original by OTHER active events: the decision being built or replayed never counts against itself. */
async function feeTaken(c: any, tenantId: string, originalId: string, exceptEventId: string): Promise<string> {
  const { rows } = await pg(c).raw(
    `select payload from foulad_erp_outbox where deleted_at is null and tenant_id = ? and type in ('psp_fee.returned', 'psp_fee.corrected') and status not in ('failed_permanent', 'skipped') and lower(payload->>'original_event_id') = lower(?) and lower(event_id) <> lower(?)`, [tenantId, originalId, exceptEventId])
  return sumMoney(rows.map((r: any) => r.payload?.fee_returned ?? r.payload?.amount ?? "0.000"))
}

async function originalOf(c: any, tenantId: string, tenant: any, eventId: string, exceptEventId: string): Promise<(Original & { status: string }) | null> {
  const r = await rowOf(c, tenantId, eventId)
  if (!r || DEAD.includes(r.status) || !REFUNDABLE.includes(r.type) || typeof r.payload?.date !== "string") return null
  return { status: r.status, event_id: r.event_id, tenant_id: r.tenant_id, environment: environmentOf(tenant, r), provider: providerOf(r), date: r.payload.date, booked_fee: feeOf(r), fee_taken: await feeTaken(c, tenantId, r.event_id, exceptEventId) }
}

const refOf = (r: any, tenant: any): Ref => ({ event_id: r.event_id, tenant_id: r.tenant_id, environment: environmentOf(tenant, r) })

/**
 * Whether the payouts of a provider (every provider when unknown) are all decided. A payout that is held, not yet acknowledged, dead-lettered, or that ERP
 * answered as held without an applied decision, leaves eligibility unresolved: no fee is posted against it. A decision that is still pending is not a decision.
 */
export async function payoutEligibility(c: any, tenantId: string, provider: ErpPspProvider | null): Promise<PayoutEligibility> {
  const { rows } = await pg(c).raw(`select event_id, status, payload, meta from foulad_erp_outbox where deleted_at is null and tenant_id = ? and type = 'payout.settled' and status <> 'skipped'`, [tenantId])
  const mine = rows.filter((r: any) => provider === null || !providerOf(r) || providerOf(r) === provider)
  if (!mine.length) return "resolved"
  const { rows: decisions } = await pg(c).raw(`select lower(payload->>'held_event_id') as held from foulad_erp_outbox where deleted_at is null and tenant_id = ? and type = 'psp_fee.hold_resolved' and status = 'applied'`, [tenantId])
  const decided = new Set(decisions.map((d: any) => d.held))
  for (const r of mine) {
    if (decided.has(String(r.event_id).toLowerCase())) continue
    if (r.status === "applied" && r.meta?.erp_result?.settlement !== "held") continue
    return "unresolved"
  }
  return "resolved"
}

/** Writes the outbox row of an approved decision, or says why not. Idempotent on the decision: the same decision again is the same row. */
export async function emitPspFeeDecision(c: any, tenantId: string, d: PspFeeDecision, env: NodeJS.ProcessEnv = process.env): Promise<PspFeeEmit> {
  if (!pspFeeEventsEnabled(env)) return { status: "skipped", reason: "psp_fee_events_disabled" }
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { status: "skipped", reason: gate.reason }
  const tenant = gate.tenant
  const ctx: Ctx = { tenantId, environment: environmentOf(tenant), currency: "bhd", decisionId: d.decision_id, decidedAt: d.decided_at, timeZone: tenant.timezone }
  let built: PspFeeBuilt<{ event_id: string }>
  let dependsOn: string[] = []
  let sourceId = ""
  let actor = ""
  if (d.kind === "returned" || d.kind === "corrected") {
    const own = pspFeeEventId(TYPE[d.kind], d.kind === "returned" ? d.fee_return_reference : d.decision_id)
    const original = await originalOf(c, tenantId, tenant, d.original_event_id, own)
    if (!original) return { status: "refused", reason: "original_not_found" }
    const eligibility = await payoutEligibility(c, tenantId, original.provider)
    dependsOn = pendingOf([original])
    sourceId = original.event_id
    if (d.kind === "returned") {
      actor = d.recorded_by
      built = buildFeeReturned(ctx, { original, fee_returned: d.fee_returned, fee_return_reference: d.fee_return_reference, evidence: d.evidence, payout_eligibility: eligibility })
      // One provider reference returns one fee in the whole tenant, whatever the original.
      if (built.ok) {
        const { rows } = await pg(c).raw(`select event_id from foulad_erp_outbox where deleted_at is null and tenant_id = ? and type = 'psp_fee.returned' and status not in ('failed_permanent', 'skipped') and lower(payload->>'fee_return_reference') = lower(?) and event_id <> ? limit 1`, [tenantId, d.fee_return_reference, built.event.event_id])
        if (rows.length) return { status: "refused", reason: "fee_duplicate" }
      }
    } else {
      actor = d.approver.user_id
      built = buildFeeCorrected(ctx, { original, amount: d.amount, reason: d.reason, evidence: d.evidence, proposer: d.proposer, approver: d.approver, payout_eligibility: eligibility })
    }
  } else if (d.kind === "resolved") {
    const row = await rowOf(c, tenantId, d.held_event_id)
    const kind = row?.type === "payout.settled" ? "payout" : row?.type === "chargeback.opened" ? "chargeback_fee" : row && (row.type === "payment.captured" || row.type === "deposit.received") ? "receipt_fee" : null
    if (!row || DEAD.includes(row.status) || !kind || typeof row.payload?.date !== "string") return { status: "refused", reason: "original_not_found" }
    const mine = (await pg(c).raw(`select event_id from foulad_erp_outbox where deleted_at is null and tenant_id = ? and type = 'psp_fee.hold_resolved' and status not in ('failed_permanent', 'skipped') and lower(payload->>'held_event_id') = lower(?)`, [tenantId, row.event_id])).rows
    // A payout Core itself still holds (never sent) has nothing at ERP to decide: it is released first, by its own workstream.
    if (row.status === "held") return { status: "refused", reason: "not_sent_to_erp" }
    const own = pspFeeEventId("psp_fee.hold_resolved", d.decision_id)
    const held: Held = { ...refOf(row, tenant), kind, date: row.payload.date, provider: providerOf(row), resolved: mine.some((m: any) => m.event_id !== own) }
    const ids = [...(d.receipt_event_ids ?? []), ...(d.distinct_payout_event_ids ?? [])]
    const referenced: Ref[] = []
    for (const id of ids) {
      const r = await rowOf(c, tenantId, id)
      if (r && !DEAD.includes(r.status)) referenced.push(refOf(r, tenant))
    }
    actor = d.approver.user_id
    sourceId = row.event_id
    dependsOn = pendingOf([row])
    built = buildHoldResolved(ctx, {
      held, outcome: d.outcome, reason: d.reason, evidence: d.evidence, proposer: d.proposer, approver: d.approver, payout_eligibility: await payoutEligibility(c, tenantId, held.provider),
      fee_already_booked: d.fee_already_booked, receipt_event_ids: d.receipt_event_ids, distinct_payout_event_ids: d.distinct_payout_event_ids, referenced,
    })
  } else {
    const receipts: (Original & { status: string })[] = []
    for (const id of d.receipt_event_ids ?? []) {
      const o = await originalOf(c, tenantId, tenant, id, "")
      if (!o) return { status: "refused", reason: "original_not_found" }
      receipts.push(o)
    }
    actor = d.approver.user_id
    sourceId = `${d.provider}:${d.decision_id}`.slice(0, 64)
    dependsOn = pendingOf(receipts)
    built = buildReceiptsSettled(ctx, { provider: d.provider, receipts, reason: d.reason, evidence: d.evidence, proposer: d.proposer, approver: d.approver, payout_eligibility: await payoutEligibility(c, tenantId, d.provider) })
  }
  if (!built.ok) return { status: "refused", reason: built.reason }
  const r = await enqueueErpEvent(c, {
    tenantId, type: TYPE[d.kind] as any, eventId: built.event.event_id, sourceId, event: built.event as any,
    actor: { type: "user", id: actor, correlation_id: `pfd_${d.decision_id}`.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 96) },
    dependsOn, meta: { core: built.core },
  }, env)
  // A row still pending under this id with other content is a changed decision (the outbox itself only locks sent rows): the stored row stands.
  if (r.status === "refused" || (r.status === "exists" && !sameFinancialContent(r.row.payload, built.event))) return { status: "refused", reason: "idempotency_conflict" }
  return r
}
