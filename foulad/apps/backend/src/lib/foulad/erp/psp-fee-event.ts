import crypto from "node:crypto"

/**
 * Provider fee events, Core side of docs/contracts/erp-provider-fees.md (sedra-erp, endpoint/sedra_erp/fee_events.py). Pure and import-free, so events.ts
 * can delegate to it without an import cycle; the builders are in psp-fee-build.ts and the emitter in psp-fee-emit.ts.
 *
 *   psp_fee.returned          the provider confirmed it returned a fee (its own reference)
 *   psp_fee.corrected         a fee booked in excess, reduced by a correction one person proposed and another approved
 *   psp_fee.hold_resolved     a person decides a held payout or a held fee (post or dismiss)
 *   psp_fee.receipts_settled  two people state that named receipts were paid by earlier payouts
 *
 * Money is an exact decimal string with 3 places (never a number). The emitter is OFF unless SEDRA_ERP_PSP_FEE_EVENTS is on.
 */
export const PSP_FEE_EVENT_TYPES = ["psp_fee.returned", "psp_fee.corrected", "psp_fee.hold_resolved", "psp_fee.receipts_settled"] as const
export type PspFeeEventType = (typeof PSP_FEE_EVENT_TYPES)[number]
export const isPspFeeType = (t: unknown): t is PspFeeEventType => (PSP_FEE_EVENT_TYPES as readonly string[]).includes(String(t))

export const PSP_FEE_EVENTS_ENV = "SEDRA_ERP_PSP_FEE_EVENTS"
/** Fail closed: anything but 1, true, on or yes is off. */
export const pspFeeEventsEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(1|true|on|yes)$/i.test(String(env[PSP_FEE_EVENTS_ENV] ?? "").trim())

export const PSP_FEE_PROVIDERS = ["benefit", "credimax", "tap"] as const
export const PSP_FEE_OUTCOMES = ["post", "dismiss"] as const
export const PSP_FEE_MAX_RECEIPTS = 1000
export const PSP_FEE_MAX_DISTINCT = 20
const APPROVAL = ["reason", "evidence_reference", "proposed_by", "approved_by"]
export const PSP_FEE_FIELDS: Record<PspFeeEventType, string[]> = {
  "psp_fee.returned": ["type", "event_id", "date", "original_event_id", "fee_returned", "fee_return_reference"],
  "psp_fee.corrected": ["type", "event_id", "date", "original_event_id", "amount", ...APPROVAL],
  "psp_fee.hold_resolved": ["type", "event_id", "date", "held_event_id", "outcome", "fee_already_booked", "receipt_event_ids", "distinct_payout_event_ids", ...APPROVAL],
  "psp_fee.receipts_settled": ["type", "event_id", "date", "provider", "receipt_event_ids", ...APPROVAL],
}

export const FILS_RE = /^[0-9]{1,12}\.[0-9]{3}$/
export const EVENT_ID_RE = /^[A-Za-z0-9_.:-]{8,96}$/
export const REFERENCE_RE = /^[A-Za-z0-9_.:@-]{1,64}$/
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export const isFils = (v: unknown): v is string => typeof v === "string" && FILS_RE.test(v)
export const isPositiveFils = (v: unknown): v is string => isFils(v) && /[1-9]/.test(v)
const isDay = (v: unknown) => typeof v === "string" && DAY_RE.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v
const isId = (v: unknown): v is string => typeof v === "string" && EVENT_ID_RE.test(v)
/** Distinct ids, without regard to letter case (ERP compares event ids that way). */
const idsOk = (v: unknown, max: number): v is string[] => Array.isArray(v) && v.length <= max && v.every(isId) && new Set(v.map((i) => i.toLowerCase())).size === v.length

/**
 * One deterministic event id per business event, lower case, at most 96 characters (ERP compares ids without regard to letter case, so two
 * spellings must never make two events). A key with a character outside the id alphabet, or one too long, is hashed.
 */
export function pspFeeEventId(type: PspFeeEventType, key: string): string {
  const short = { "psp_fee.returned": "pfret", "psp_fee.corrected": "pfcor", "psp_fee.hold_resolved": "pfres", "psp_fee.receipts_settled": "pfset" }[type]
  const k = String(key ?? "").trim().toLowerCase()
  const plain = `${short}_${k}`
  return k && /^[a-z0-9_.:-]+$/.test(k) && plain.length <= 96 ? plain : `${short}_${crypto.createHash("sha256").update(`${type}\u0000${k}`).digest("hex").slice(0, 48)}`
}

function personViolation(k: string, p: any): string | null {
  if (!p || typeof p !== "object" || Object.keys(p).sort().join() !== "actor_type,user_id" || typeof p.user_id !== "string" || !REFERENCE_RE.test(p.user_id) || p.actor_type !== "human")
    return `fee_approval_invalid: ${k} needs user_id and actor_type human (an AI or system actor neither proposes nor approves)`
  return null
}

/** The shared approval rules of a manual decision (ERP fee_events._approval, minus the request actor, which is the envelope). */
function approvalViolation(ev: any): string | null {
  if (typeof ev.reason !== "string" || ev.reason.trim().length < 1 || ev.reason.trim().length > 140 || [...ev.reason].some((c) => c.charCodeAt(0) < 32)) return "fee_evidence_required: reason, 1 to 140 characters"
  if (typeof ev.evidence_reference !== "string" || !REFERENCE_RE.test(ev.evidence_reference)) return "fee_evidence_required: evidence_reference"
  const bad = personViolation("proposed_by", ev.proposed_by) ?? personViolation("approved_by", ev.approved_by)
  if (bad) return bad
  return ev.proposed_by.user_id.toLowerCase() === ev.approved_by.user_id.toLowerCase() ? "fee_self_approval: the proposer cannot approve their own decision" : null
}

/** Core's mirror of ERP's shape checks for the four events (ERP `fee_events.validate`); the first violated rule, or null. A violation starts with ERP's own code. */
export function pspFeeContractViolation(ev: any): string | null {
  if (!ev || typeof ev !== "object" || !isPspFeeType(ev.type)) return "type: unsupported"
  const t = ev.type as PspFeeEventType
  for (const k of Object.keys(ev)) if (!PSP_FEE_FIELDS[t].includes(k)) return `${k}: unknown field`
  if (!isId(ev.event_id)) return "event_id: invalid"
  if (!isDay(ev.date)) return "date: ISO date expected"
  if (t === "psp_fee.returned") {
    if (!isId(ev.original_event_id)) return "fee_return_invalid: original_event_id"
    if (ev.fee_return_reference === undefined || ev.fee_return_reference === "") return "fee_return_unconfirmed: fee_return_reference is the provider's own reference"
    if (typeof ev.fee_return_reference !== "string" || !REFERENCE_RE.test(ev.fee_return_reference)) return "fee_return_invalid: fee_return_reference"
    return isPositiveFils(ev.fee_returned) ? null : "fee_return_invalid: fee_returned, a positive decimal string with 3 places"
  }
  if (t === "psp_fee.corrected") {
    if (!isId(ev.original_event_id)) return "fee_correction_invalid: original_event_id"
    if (!isPositiveFils(ev.amount)) return "fee_correction_invalid: amount, a positive decimal string with 3 places"
    return approvalViolation(ev)
  }
  if (t === "psp_fee.receipts_settled") {
    if (!(PSP_FEE_PROVIDERS as readonly string[]).includes(ev.provider)) return "fee_settlement_invalid: provider"
    if (!ev.receipt_event_ids?.length || !idsOk(ev.receipt_event_ids, PSP_FEE_MAX_RECEIPTS)) return "fee_settlement_invalid: receipt_event_ids, 1 to 1000 distinct ids"
    return approvalViolation(ev)
  }
  // psp_fee.hold_resolved
  if (!isId(ev.held_event_id)) return "fee_hold_invalid: held_event_id"
  if (ev.event_id.toLowerCase() === ev.held_event_id.toLowerCase()) return "fee_hold_invalid: event_id must be a new id, not the held one"
  if (!(PSP_FEE_OUTCOMES as readonly string[]).includes(ev.outcome)) return "fee_hold_invalid: outcome, post or dismiss"
  const hasBooked = ev.fee_already_booked !== undefined, hasIds = ev.receipt_event_ids !== undefined
  if (ev.distinct_payout_event_ids !== undefined) {
    const d = ev.distinct_payout_event_ids
    if (!hasBooked || !hasIds || ev.outcome !== "post") return "fee_hold_invalid: distinct_payout_event_ids only with a held payout that is posted"
    if (!idsOk(d, PSP_FEE_MAX_DISTINCT) || d.length < 1 || d.some((i: string) => i.toLowerCase() === ev.held_event_id.toLowerCase())) return "fee_hold_invalid: distinct_payout_event_ids, 1 to 20 distinct ids of other payouts"
  }
  if (ev.outcome === "dismiss" && (hasBooked || hasIds)) return "fee_hold_invalid: fee_already_booked and receipt_event_ids belong to the outcome post"
  if (hasBooked !== hasIds) return "fee_hold_invalid: fee_already_booked and receipt_event_ids are sent together"
  if (hasBooked) {
    if (!isFils(ev.fee_already_booked)) return "fee_hold_invalid: fee_already_booked, a non-negative decimal string with 3 places"
    if (!idsOk(ev.receipt_event_ids, PSP_FEE_MAX_RECEIPTS)) return "fee_hold_invalid: receipt_event_ids, at most 1000 distinct ids"
    if (/[1-9]/.test(ev.fee_already_booked) && ev.receipt_event_ids.length === 0) return "fee_hold_invalid: name the receipts whose fee is already booked"
  }
  return approvalViolation(ev)
}
