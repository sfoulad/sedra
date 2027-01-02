import { compareMoney, subMoney, sumMoney } from "../finance/money"
import { ERP_PSP_PROVIDERS, isBhd, localDate, type ErpPspProvider } from "./events"
import { REFERENCE_RE, isFils, isPositiveFils, pspFeeContractViolation, pspFeeEventId, type PspFeeEventType } from "./psp-fee-event"

/**
 * Pure builders of the four provider fee events (docs/contracts/erp-provider-fees.md). Nothing here reads a database, calls a provider or decides
 * who may act: the emitter (psp-fee-emit.ts) reads the outbox under the tenant and passes what it found; these functions refuse, they never guess.
 *
 * Rules every builder applies:
 *  - exact decimal money: a 3-place string, never a number; nothing is rounded, a figure that is not exact is refused;
 *  - BHD only (`unsupported_currency`);
 *  - the original (receipt, payout, chargeback, held row) must belong to THIS tenant: another tenant's id reads as `original_not_found`;
 *  - sandbox and production never mix: a production decision cannot see a sandbox original (`original_not_found`), and the two never cross;
 *  - authoritative evidence: a provider API reference or a verified settlement file id, never free text (`evidence_required`);
 *  - a manual decision needs a finance proposer and a DIFFERENT approver, both people; an AI or system actor neither proposes nor approves on the wire
 *    (an AI may only propose inside Core, where a person takes the proposal over);
 *  - nothing is posted while payout eligibility is unresolved or unknown (`payout_eligibility_unresolved`); a decision about the held payout itself is
 *    exempt, because it is how the hold gets decided;
 *  - one fee once: a fee can only be reduced by what is still left on its original (`fee_exceeds_booked`, `fee_not_booked`).
 */
export type PspFeeFailure =
  | "unsupported_currency" | "invalid_amount" | "invalid_input" | "evidence_required" | "approval_invalid" | "self_approval" | "not_finance_authorised"
  | "ai_proposer_unsupported" | "payout_eligibility_unresolved" | "original_not_found" | "environment_mismatch" | "fee_not_booked" | "fee_exceeds_booked" | "fee_duplicate"
  | "date_before_original" | "hold_already_resolved" | "contract_violation"
export type PspFeeBuilt<T> = { ok: true; event: T; core: PspFeeCore } | { ok: false; reason: PspFeeFailure }
/** Core's own record of the decision, kept in the outbox row and never sent. */
export type PspFeeCore = { tenant_id: string; environment: Environment; evidence_kind: EvidenceKind | null; amount: string | null; fee_remaining: string | null; origin: "human"; decision_id: string }

export type Environment = "production" | "sandbox"
/** Where the evidence comes from. A provider fee source is never assumed: the kind is always named. A confirmed return accepts only the first two (authoritative); a manual decision may also rest on attached evidence. */
export const EVIDENCE_KINDS = ["provider_api", "settlement_file", "manual_with_evidence"] as const
export const AUTHORITATIVE_KINDS = ["provider_api", "settlement_file"] as const
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number]
export type Evidence = { kind: EvidenceKind; id: string }
export type Person = { user_id: string; kind: "user" | "ai" | "system"; finance_authorised: boolean }
export type PayoutEligibility = "resolved" | "unresolved" | "unknown"

export type Ctx = { tenantId: string; environment: Environment; currency: unknown; decisionId: string; decidedAt: string | Date; timeZone?: string }
/** A row of THIS tenant's outbox the decision refers to, as the emitter read it. */
export type Original = {
  event_id: string; tenant_id: string; environment: Environment; provider: ErpPspProvider | null
  /** Business-local date of the original (YYYY-MM-DD). */
  date: string
  /** The fee the original booked, from its own event (psp_fee, fee, fee_total); null when Core has none on record. */
  booked_fee: string | null
  /** Fees already returned or corrected on it by active decisions (never a dead letter). */
  fee_taken: string
}
export type Ref = { event_id: string; tenant_id: string; environment: Environment }

const fail = <T>(reason: PspFeeFailure): PspFeeBuilt<T> => ({ ok: false, reason })

/** The evidence reference on the wire: `<kind>:<id>`, at most 64 characters of the reference alphabet. */
export function evidenceReference(e: unknown): string | null {
  const x = e as Evidence
  if (!x || typeof x !== "object" || !(EVIDENCE_KINDS as readonly string[]).includes(x.kind) || typeof x.id !== "string") return null
  const ref = `${x.kind}:${x.id}`
  return x.id.length > 0 && REFERENCE_RE.test(ref) ? ref : null
}

function scopeFailure(ctx: Ctx, o: Ref): PspFeeFailure | null {
  if (!o || o.tenant_id !== ctx.tenantId) return "original_not_found"
  if (ctx.environment === "production" && o.environment === "sandbox") return "original_not_found"
  return o.environment !== ctx.environment ? "environment_mismatch" : null
}

function peopleFailure(proposer: Person, approver: Person): PspFeeFailure | null {
  if (!proposer || !approver) return "approval_invalid"
  if (proposer.kind === "ai") return "ai_proposer_unsupported"
  if (proposer.kind !== "user" || approver.kind !== "user") return "approval_invalid"
  if (!REFERENCE_RE.test(String(proposer.user_id)) || !REFERENCE_RE.test(String(approver.user_id))) return "approval_invalid"
  if (proposer.finance_authorised !== true || approver.finance_authorised !== true) return "not_finance_authorised"
  return proposer.user_id.toLowerCase() === approver.user_id.toLowerCase() ? "self_approval" : null
}

const common = (ctx: Ctx): PspFeeFailure | null => {
  if (!isBhd(ctx.currency ?? "bhd")) return "unsupported_currency"
  if (!ctx.tenantId || !ctx.decisionId || !(ctx.environment === "production" || ctx.environment === "sandbox")) return "invalid_input"
  return null
}
const dayOf = (ctx: Ctx) => localDate(ctx.decidedAt, ctx.timeZone)
const person = (p: Person) => ({ user_id: p.user_id, actor_type: "human" as const })
const core = (ctx: Ctx, evidence: Evidence | null, amount: string | null, remaining: string | null): PspFeeCore => ({ tenant_id: ctx.tenantId, environment: ctx.environment, evidence_kind: evidence?.kind ?? null, amount, fee_remaining: remaining, origin: "human", decision_id: ctx.decisionId })

/** What is left of the fee of an original, exactly. Null when Core has no fee on record (nothing to reduce). */
export function feeLeft(o: Pick<Original, "booked_fee" | "fee_taken">): string | null {
  if (!isFils(o.booked_fee) || !isPositiveFils(o.booked_fee)) return null
  return subMoney(o.booked_fee, isFils(o.fee_taken) ? o.fee_taken : "0.000")
}

function capFailure(o: Original, amount: string): PspFeeFailure | null {
  const left = feeLeft(o)
  if (left === null) return "fee_not_booked"
  return compareMoney(amount, left) > 0 ? "fee_exceeds_booked" : null
}

export type ReturnedInput = { original: Original; fee_returned: unknown; fee_return_reference: unknown; evidence: Evidence; payout_eligibility: PayoutEligibility }
export type ReturnedEvent = { type: "psp_fee.returned"; event_id: string; date: string; original_event_id: string; fee_returned: string; fee_return_reference: string }

/**
 * psp_fee.returned: the provider confirmed it returned a fee, under its own reference. The id is the provider's reference, so the same
 * return sent twice is one event and a reference cannot return a second fee (ERP applies the same rule to the whole business).
 */
export function buildFeeReturned(ctx: Ctx, i: ReturnedInput): PspFeeBuilt<ReturnedEvent> {
  const c = common(ctx)
  if (c) return fail(c)
  const ref = typeof i.fee_return_reference === "string" ? i.fee_return_reference : ""
  if (!REFERENCE_RE.test(ref) || !evidenceReference(i.evidence) || !(AUTHORITATIVE_KINDS as readonly string[]).includes(i.evidence.kind)) return fail("evidence_required")
  const bad = scopeFailure(ctx, i.original)
  if (bad) return fail(bad)
  if (!isPositiveFils(i.fee_returned)) return fail("invalid_amount")
  if (i.payout_eligibility !== "resolved") return fail("payout_eligibility_unresolved")
  const cap = capFailure(i.original, i.fee_returned)
  if (cap) return fail(cap)
  const date = dayOf(ctx)
  if (date < i.original.date) return fail("date_before_original")
  const event: ReturnedEvent = { type: "psp_fee.returned", event_id: pspFeeEventId("psp_fee.returned", ref), date, original_event_id: i.original.event_id, fee_returned: i.fee_returned, fee_return_reference: ref }
  return finish(event, core(ctx, i.evidence, i.fee_returned, subMoney(feeLeft(i.original)!, i.fee_returned)))
}

export type CorrectedInput = { original: Original; amount: unknown; reason: unknown; evidence: Evidence; proposer: Person; approver: Person; payout_eligibility: PayoutEligibility }
export type ApprovalFields = { reason: string; evidence_reference: string; proposed_by: { user_id: string; actor_type: "human" }; approved_by: { user_id: string; actor_type: "human" } }
export type CorrectedEvent = { type: "psp_fee.corrected"; event_id: string; date: string; original_event_id: string; amount: string } & ApprovalFields

/** psp_fee.corrected: a fee booked in excess is reduced by a person's proposal another person approved. The id is the decision's own. */
export function buildFeeCorrected(ctx: Ctx, i: CorrectedInput): PspFeeBuilt<CorrectedEvent> {
  const c = common(ctx)
  if (c) return fail(c)
  const bad = scopeFailure(ctx, i.original)
  if (bad) return fail(bad)
  const ap = approvalFields(i.reason, i.evidence, i.proposer, i.approver)
  if ("failure" in ap) return fail(ap.failure)
  if (!isPositiveFils(i.amount)) return fail("invalid_amount")
  if (i.payout_eligibility !== "resolved") return fail("payout_eligibility_unresolved")
  const cap = capFailure(i.original, i.amount)
  if (cap) return fail(cap)
  const date = dayOf(ctx)
  if (date < i.original.date) return fail("date_before_original")
  const event: CorrectedEvent = { type: "psp_fee.corrected", event_id: pspFeeEventId("psp_fee.corrected", ctx.decisionId), date, original_event_id: i.original.event_id, amount: i.amount, ...ap }
  return finish(event, core(ctx, i.evidence, i.amount, subMoney(feeLeft(i.original)!, i.amount)))
}
function approvalFields(reason: unknown, evidence: Evidence, proposer: Person, approver: Person): ApprovalFields | { failure: PspFeeFailure } {
  const ref = evidenceReference(evidence)
  const text = typeof reason === "string" ? reason.trim() : ""
  if (!ref || text.length < 1 || text.length > 140 || [...text].some((ch) => ch.charCodeAt(0) < 32)) return { failure: "evidence_required" }
  const bad = peopleFailure(proposer, approver)
  if (bad) return { failure: bad }
  return { reason: text, evidence_reference: ref, proposed_by: person(proposer), approved_by: person(approver) }
}

export type Held = Ref & { kind: "payout" | "receipt_fee" | "chargeback_fee"; date: string; provider: ErpPspProvider | null; /** An active decision already exists for it. */ resolved: boolean }
export type ResolvedInput = {
  held: Held; outcome: unknown; reason: unknown; evidence: Evidence; proposer: Person; approver: Person
  /** Only for a held receipt or chargeback fee that is posted: nothing is posted while a payout is undecided. */
  payout_eligibility: PayoutEligibility
  /** Only with post of a held payout: stated, never assumed (0.000 and [] when nothing was booked before). */
  fee_already_booked?: unknown; receipt_event_ids?: unknown; distinct_payout_event_ids?: unknown
  /** The rows the decision names, read under the tenant: every id named must be among them. */
  referenced: Ref[]
}
export type ResolvedEvent = {
  type: "psp_fee.hold_resolved"; event_id: string; date: string; held_event_id: string; outcome: "post" | "dismiss"
  fee_already_booked?: string; receipt_event_ids?: string[]; distinct_payout_event_ids?: string[]
} & ApprovalFields

const idList = (v: unknown, max: number): string[] | null => (Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string") && new Set(v.map((x) => x.toLowerCase())).size === v.length ? (v as string[]) : null)

/** psp_fee.hold_resolved: a person's decision on a held payout or fee. One decision per hold; the payout decision is not blocked by the payout hold. */
export function buildHoldResolved(ctx: Ctx, i: ResolvedInput): PspFeeBuilt<ResolvedEvent> {
  const c = common(ctx)
  if (c) return fail(c)
  const bad = scopeFailure(ctx, i.held)
  if (bad) return fail(bad)
  if (i.held.resolved) return fail("hold_already_resolved")
  if (i.outcome !== "post" && i.outcome !== "dismiss") return fail("invalid_input")
  const ap = approvalFields(i.reason, i.evidence, i.proposer, i.approver)
  if ("failure" in ap) return fail(ap.failure)
  const date = dayOf(ctx)
  const out: Partial<ResolvedEvent> = {}
  if (i.outcome === "post" && i.held.kind === "payout") {
    if (!isFils(i.fee_already_booked) || i.receipt_event_ids === undefined) return fail("invalid_input")
    const ids = idList(i.receipt_event_ids, 1000)
    if (!ids || (compareMoney(i.fee_already_booked, "0.000") > 0 && ids.length === 0)) return fail("invalid_input")
    const extra = i.distinct_payout_event_ids === undefined ? [] : idList(i.distinct_payout_event_ids, 20)
    if (!extra || (i.distinct_payout_event_ids !== undefined && extra.length === 0) || extra.some((x) => x.toLowerCase() === i.held.event_id.toLowerCase())) return fail("invalid_input")
    const named = new Set([...ids, ...extra].map((x) => x.toLowerCase()))
    const found = new Map((i.referenced ?? []).map((r) => [r.event_id.toLowerCase(), r]))
    for (const id of named) {
      const r = found.get(id)
      const f = r ? scopeFailure(ctx, r) : "original_not_found"
      if (f) return fail(f)
    }
    Object.assign(out, { fee_already_booked: i.fee_already_booked, receipt_event_ids: [...ids], ...(extra.length ? { distinct_payout_event_ids: [...extra] } : {}) })
  } else if (i.fee_already_booked !== undefined || i.receipt_event_ids !== undefined || i.distinct_payout_event_ids !== undefined) {
    return fail("invalid_input")
  }
  // Posting the fee of a receipt or chargeback books money: never while a payout of the provider is undecided. The decision on the payout itself, and a dismissal, post nothing against it.
  if (i.outcome === "post" && i.held.kind !== "payout" && i.payout_eligibility !== "resolved") return fail("payout_eligibility_unresolved")
  if (date < i.held.date) return fail("date_before_original")
  const event = { type: "psp_fee.hold_resolved" as const, event_id: pspFeeEventId("psp_fee.hold_resolved", ctx.decisionId), date, held_event_id: i.held.event_id, outcome: i.outcome, ...out, ...ap } as ResolvedEvent
  return finish(event, core(ctx, i.evidence, null, null))
}

export type SettledInput = { provider: unknown; receipts: Original[]; reason: unknown; evidence: Evidence; proposer: Person; approver: Person; payout_eligibility: PayoutEligibility }
export type SettledEvent = { type: "psp_fee.receipts_settled"; event_id: string; date: string; provider: ErpPspProvider; receipt_event_ids: string[] } & ApprovalFields

/** psp_fee.receipts_settled: two people state, with evidence, that named receipts were paid by earlier payouts. Posts nothing. */
export function buildReceiptsSettled(ctx: Ctx, i: SettledInput): PspFeeBuilt<SettledEvent> {
  const c = common(ctx)
  if (c) return fail(c)
  if (!(ERP_PSP_PROVIDERS as readonly string[]).includes(String(i.provider))) return fail("invalid_input")
  if (!Array.isArray(i.receipts) || i.receipts.length < 1 || i.receipts.length > 1000 || new Set(i.receipts.map((r) => r.event_id.toLowerCase())).size !== i.receipts.length) return fail("invalid_input")
  for (const r of i.receipts) {
    const bad = scopeFailure(ctx, r)
    if (bad) return fail(bad)
    if (r.provider !== null && r.provider !== i.provider) return fail("invalid_input")
    if (feeLeft(r) === null) return fail("fee_not_booked")
  }
  const ap = approvalFields(i.reason, i.evidence, i.proposer, i.approver)
  if ("failure" in ap) return fail(ap.failure)
  if (i.payout_eligibility !== "resolved") return fail("payout_eligibility_unresolved")
  const date = dayOf(ctx)
  if (i.receipts.some((r) => date < r.date)) return fail("date_before_original")
  const event: SettledEvent = { type: "psp_fee.receipts_settled", event_id: pspFeeEventId("psp_fee.receipts_settled", ctx.decisionId), date, provider: i.provider as ErpPspProvider, receipt_event_ids: i.receipts.map((r) => r.event_id), ...ap }
  return finish(event, core(ctx, i.evidence, sumMoney(i.receipts.map((r) => feeLeft(r)!)), null))
}

/** The last line of defence: the mirror of ERP's own validation. A built event that ERP would refuse is never returned. */
function finish<T extends { type: PspFeeEventType }>(event: T, c: PspFeeCore): PspFeeBuilt<T> {
  return pspFeeContractViolation(event) ? fail("contract_violation") : { ok: true, event, core: c }
}
