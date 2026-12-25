import { chargebackEventId, ERP_PSP_PROVIDERS, isBhd, localDate, type Built, type ChargebackEvent, type SettledEvent } from "./events"

/**
 * Settlement and chargeback-outcome contract, Core side (contracts issue 39, comment 7927043128; payout.settled detail ACCEPTED by ERP, comment 7958322728, sedra-erp#123 deployed; chargeback.resolved still a proposal).
 * Everything here is HELD: a payout.settled carrying gross / fee_total / adjustment, and every chargeback.resolved, is validated and built
 * but never enqueued (emit.ts answers `skipped: erp_not_deployed`) until ERP accepts the proposal. Money is never sourced from a provider API:
 * Tap has no dispute webhook, BENEFIT and Credimax expose no fee, settlement or dispute amounts. The only source is a value an operator typed
 * or imported from the provider's own payout or dispute file; with none, nothing is built.
 */
export const HELD_SETTLEMENT_WIRE = "erp_not_deployed"
export const CHARGEBACK_RESOLVED = "chargeback.resolved" as const
export const CHARGEBACK_OUTCOMES = ["won", "lost", "reversed"] as const
export type ChargebackOutcome = (typeof CHARGEBACK_OUTCOMES)[number]
export const SETTLED_EXTRA_FIELDS = ["gross", "fee_total", "adjustment"] as const
export const CHARGEBACK_RESOLVED_FIELDS = ["type", "event_id", "order_id", "date", "provider", "outcome", "amount", "fee", "reference"]

export type SettledDetail = SettledEvent & { gross?: string; fee_total?: string; adjustment?: string }
export type ChargebackResolvedEvent = { type: typeof CHARGEBACK_RESOLVED; event_id: string; order_id: string; date: string; provider: ChargebackEvent["provider"]; outcome: ChargebackOutcome; amount: number; fee: number; reference?: string }

export const chargebackResolvedEventId = (disputeId: string, outcome: ChargebackOutcome) => `cb_${disputeId}:resolved:${outcome}`
export const chargebackResolvedDependsOn = (disputeId: string) => chargebackEventId(disputeId)

const ID_RE = /^[A-Za-z0-9_.:-]{8,96}$/
const SHORT_RE = /^[A-Za-z0-9_.:@-]{1,64}$/

/**
 * Fils (integer) of a decimal string with exactly 3 places and at most 12 integer digits (ERP events.py SIGNED_FILS_RE, sedra-erp#123), or null.
 * Exact: no float is involved. A leading minus is accepted only when `signed` is true (the adjustment); a float or an integer is never accepted.
 */
export function filsOf(v: unknown, signed = false): bigint | null {
  const m = typeof v === "string" ? new RegExp(`^(${signed ? "-?" : ""}\\d{1,12})\\.(\\d{3})$`).exec(v) : null
  return m ? BigInt(m[1]) * 1000n + (m[1].startsWith("-") ? -1n : 1n) * BigInt(m[2]) : null
}
/** ERP `_money`: a positive number of at most 3 decimals, at most 1,000,000,000. */
const filsOfNumber = (n: unknown): bigint | null => (typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e9 && Math.abs(Math.round(n * 1000) - n * 1000) < 1e-6 ? BigInt(Math.round(n * 1000)) : null)

/** The three stable ERP codes of the settlement detail (sedra-erp erp-tax-registration.md); a violation string starts with the code, so the outbox failure reads `contract:<code>`. */
export const SETTLEMENT_CODES = ["settlement_incomplete", "settlement_identity_mismatch", "settlement_fee_exceeds_gross"] as const
export type SettlementCode = (typeof SETTLEMENT_CODES)[number]

/**
 * ERP's accepted payout.settled detail rules (sedra-erp#123, events.py `_settlement_detail`), in ERP's own order:
 *   1. none of gross, fee_total, adjustment present: nothing to check (the old shape);
 *   2. the amount itself is positive with at most 3 decimals (uncoded, checked by ERP before the detail);
 *   3. gross and fee_total come together: otherwise `settlement_incomplete` (an adjustment alone, or with one of them, is incomplete);
 *   4. each is a decimal string with exactly 3 places (gross and fee_total unsigned, adjustment signed; a float, an integer, 2 or 4 places: uncoded);
 *   5. fee_total below gross, gross 0.000 included: `settlement_fee_exceeds_gross`;
 *   6. gross - fee_total + adjustment equals amount exactly: `settlement_identity_mismatch`.
 * Zero net is refused at step 2. fee_total carries only fees never booked through a capture psp_fee (ERP trusts Core; nothing here can check it).
 */
export function settlementIdentityViolation(ev: { amount?: unknown; gross?: unknown; fee_total?: unknown; adjustment?: unknown }): string | null {
  if (ev.gross === undefined && ev.fee_total === undefined && ev.adjustment === undefined) return null
  const amount = filsOfNumber(ev.amount)
  if (amount === null || amount <= 0n) return "amount: invalid"
  if (ev.gross === undefined || ev.fee_total === undefined) return "settlement_incomplete: gross and fee_total are required together (adjustment needs both)"
  const gross = filsOf(ev.gross), fee = filsOf(ev.fee_total), adj = ev.adjustment === undefined ? 0n : filsOf(ev.adjustment, true)
  if (gross === null) return "gross: invalid"
  if (fee === null) return "fee_total: invalid"
  if (adj === null) return "adjustment: invalid"
  if (fee >= gross) return "settlement_fee_exceeds_gross: fee_total must be below gross"
  return gross - fee + adj === amount ? null : "settlement_identity_mismatch: gross - fee_total + adjustment must equal amount"
}

/** Extra payout.settled rules (called from erpContractViolation after the base rules). */
export const settledDetailViolation = settlementIdentityViolation

export function chargebackResolvedViolation(ev: any): string | null {
  if (!ev || typeof ev !== "object" || ev.type !== CHARGEBACK_RESOLVED) return "type: unsupported"
  for (const k of Object.keys(ev)) if (!CHARGEBACK_RESOLVED_FIELDS.includes(k)) return `${k}: unknown field`
  if (typeof ev.event_id !== "string" || !ID_RE.test(ev.event_id) || ev.event_id.length > 90) return "event_id: invalid"
  if (typeof ev.order_id !== "string" || !ID_RE.test(ev.order_id)) return "order_id: invalid"
  if (typeof ev.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(ev.date) || Number.isNaN(Date.parse(ev.date))) return "date: ISO date expected"
  if (!(ERP_PSP_PROVIDERS as readonly string[]).includes(ev.provider)) return "provider: invalid"
  if (!(CHARGEBACK_OUTCOMES as readonly string[]).includes(ev.outcome)) return "outcome: invalid"
  const m = /^cb_(.+):resolved:(won|lost|reversed)$/.exec(ev.event_id)
  if (!m || m[2] !== ev.outcome) return "event_id: must be cb_<dispute id>:resolved:<outcome>"
  const amount = filsOfNumber(ev.amount), fee = filsOfNumber(ev.fee ?? 0)
  if (amount === null || amount <= 0n) return "amount: invalid"
  if (fee === null || fee < 0n) return "fee: invalid"
  if (ev.reference !== undefined && !SHORT_RE.test(String(ev.reference))) return "reference: invalid"
  return null
}

/** Operator-entered figures from a provider payout or dispute file. Nothing is derived or defaulted here. */
export function buildSettledWithDetail(s: { provider: string; reference: string; amount: unknown; gross?: unknown; fee_total?: unknown; adjustment?: unknown; settled_at: string | Date; currency?: unknown }, opts: { timeZone?: string }): Built<SettledDetail> {
  if (!isBhd(s.currency ?? "bhd")) return { ok: false, reason: "unsupported_currency" }
  const amount = Number(s.amount)
  const ev: SettledDetail = { type: "payout.settled", event_id: `psp_${s.provider}_${s.reference}:settled`, date: localDate(s.settled_at, opts.timeZone), provider: s.provider as SettledEvent["provider"], amount, reference: s.reference }
  if (s.gross !== undefined) ev.gross = String(s.gross)
  if (s.fee_total !== undefined) ev.fee_total = String(s.fee_total)
  if (s.adjustment !== undefined) ev.adjustment = String(s.adjustment)
  const violation = settlementIdentityViolation(ev)
  if (violation) { const code = violation.split(":")[0]; return { ok: false, reason: (SETTLEMENT_CODES as readonly string[]).includes(code) ? (code as SettlementCode) : "invalid_amount" } }
  return !(amount > 0) ? { ok: false, reason: "invalid_amount" } : { ok: true, event: ev, core: undefined }
}

export function buildChargebackResolvedEvent(d: { id: string; order_id: string; provider: string; outcome: string; amount: unknown; fee?: unknown; resolved_at: string | Date; reference?: string; currency?: unknown }, opts: { timeZone?: string }): Built<ChargebackResolvedEvent> {
  if (!isBhd(d.currency ?? "bhd")) return { ok: false, reason: "unsupported_currency" }
  const ev: ChargebackResolvedEvent = {
    type: CHARGEBACK_RESOLVED, event_id: chargebackResolvedEventId(d.id, d.outcome as ChargebackOutcome), order_id: d.order_id, date: localDate(d.resolved_at, opts.timeZone),
    provider: d.provider as ChargebackEvent["provider"], outcome: d.outcome as ChargebackOutcome, amount: Number(d.amount), fee: Number(d.fee ?? 0),
    ...(d.reference ? { reference: d.reference } : {}),
  }
  return chargebackResolvedViolation(ev) ? { ok: false, reason: "invalid_input" } : { ok: true, event: ev, core: undefined }
}

/** One resolution per dispute: the same outcome again is a replay (same event id, `duplicate`), another outcome is refused. */
export function resolutionDecision(prior: ChargebackOutcome | null, next: ChargebackOutcome): "new" | "duplicate" | "conflict" {
  return prior === null ? "new" : prior === next ? "duplicate" : "conflict"
}

/** True for a shape ERP has not confirmed: it must never be enqueued. */
export const isHeldSettlementWire = (ev: any) => ev?.type === CHARGEBACK_RESOLVED || (ev?.type === "payout.settled" && SETTLED_EXTRA_FIELDS.some((f) => ev[f] !== undefined))
