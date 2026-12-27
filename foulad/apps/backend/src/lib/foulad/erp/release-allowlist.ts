/**
 * Per-release allowlist of held ERP outbox events (accounting.release_held), fail-closed.
 *
 * SEDRA_ERP_RELEASE_HELD_ALLOWLIST maps each HOLD REASON to the explicit set of EVENT TYPES that may be released under it:
 *
 *   erp_not_deployed:inventory.adjusted|inventory.counted|payment.refunded;erp_procurement_unconfirmed:purchase_order.create|purchase_order.opened
 *
 * Reasons are separated by `;`, types by `|`. Unset, empty or malformed releases nothing. A reason named without types, a type that
 * is not in the code-side catalogue of that reason, an unknown reason and a wildcard are all dropped (never widened), so the
 * variable can only narrow what the code already knows how to release. Naming a reason alone never releases any type.
 *
 * The catalogue below is the ceiling. It lists only holds whose row carries the exact ERP event in `payload` (nothing here ever
 * writes a payload). Not listed, hence never releasable: wire_unconfirmed, erp_no_event_for_movement (no ERP event exists),
 * invoice_amended, invoice_unverified, erp_refund_credit_fault, cancel_remainder_uncredited,
 * and every skipped row (pre_ledger, reconciliation_required, closed_period).
 */
import { PROCUREMENT_RELEASE_TYPES } from "./purchase-order-contract"

export const RELEASE_ALLOWLIST_ENV = "SEDRA_ERP_RELEASE_HELD_ALLOWLIST"

/**
 * Hold reasons that are never releasable by this module, whatever the env says. Pinned by a unit test.
 * erp_booking_unconfirmed is here on purpose: booking rows stay held until booking readiness has its own independent default-OFF gate
 * (owner decision 2026-12-22); until then it cannot be named in the allowlist and the parser drops it. erp_booking_unmapped (a booking fact with no
 * accepted ERP mapping, a payload-free stub) is never releasable either.
 */
export const NEVER_RELEASABLE_REASONS = ["erp_booking_unconfirmed", "erp_booking_unmapped", "wire_unconfirmed", "erp_no_event_for_movement", "invoice_amended", "invoice_unverified", "erp_refund_credit_fault", "cancel_remainder_uncredited"] as const

export const INVENTORY_RELEASE_TYPES = ["inventory.adjusted", "inventory.counted", "inventory.written_off", "inventory.reversed"] as const

/** reason -> the event types the code is able to release under it (the ceiling of the env allowlist). */
export const RELEASE_CATALOGUE: Readonly<Record<string, readonly string[]>> = {
  // Shared reason: inventory rows (#384) and standalone refunds (#386). The per-reason type set keeps them apart; the emitter flag of
  // each family is checked again at release time (the release module).
  erp_not_deployed: [...INVENTORY_RELEASE_TYPES, "payment.refunded"],
  // Amount-aware cancellation (#389, cancel-correction.ts): the row is `held` with the exact order.cancelled (credit_amount + tax_lines) in its payload.
  // Released only after the ERP confirms those fields (the release module refuses while CANCEL_AMOUNT_WIRE_CONFIRMED is false).
  erp_amount_cancel_unconfirmed: ["order.cancelled"],
  // ERP 422 credit_note_open on an amount-aware order.cancelled (credit-note-hold.ts). The row keeps the event as built; release re-checks live that a
  // related refund was applied and nothing related is still waiting (the release module). Default OFF like every entry: the env allowlist names it or nothing is released.
  erp_credit_note_open: ["order.cancelled"],
  // Held purchase orders (#397): the five purchase_order.* events and a supplier bill that names an order. Needs SEDRA_ERP_PROCUREMENT on as well.
  erp_procurement_unconfirmed: [...PROCUREMENT_RELEASE_TYPES],
  // A return credit note over the posted invoice total (return-cap.ts). Release re-checks the total and refuses while it is still over.
  credit_exceeds_invoice: ["order.returned"],
  // erp_booking_unconfirmed (booking lifecycle rows, #390) is deliberately NOT here: it is not releasable until the booking
  // mapping has its own enable flag. An allowlist entry naming it is dropped as unknown.
}
export const RELEASE_REASONS = Object.keys(RELEASE_CATALOGUE) as [string, ...string[]]

export type ReleaseAllowlist = { [reason: string]: string[] }
export type ParsedAllowlist = { allow: ReleaseAllowlist; dropped: string[] }

export function parseReleaseAllowlist(env: NodeJS.ProcessEnv = process.env): ParsedAllowlist {
  const allow: ReleaseAllowlist = {}
  const dropped: string[] = []
  const raw = String(env[RELEASE_ALLOWLIST_ENV] ?? "").trim()
  if (!raw) return { allow, dropped }
  for (const part of raw.split(";").map((s) => s.trim()).filter(Boolean)) {
    const at = part.indexOf(":")
    const reason = at < 0 ? part : part.slice(0, at).trim()
    const ceiling = Object.prototype.hasOwnProperty.call(RELEASE_CATALOGUE, reason) ? RELEASE_CATALOGUE[reason] : null
    if (!ceiling) { dropped.push(reason); continue }
    const types = (at < 0 ? "" : part.slice(at + 1)).split("|").map((s) => s.trim()).filter(Boolean)
    const kept = [...new Set(types.filter((t) => ceiling.includes(t)))]
    for (const t of types) if (!ceiling.includes(t)) dropped.push(`${reason}:${t}`)
    if (kept.length) allow[reason] = [...new Set([...(allow[reason] ?? []), ...kept])]
    else dropped.push(at < 0 ? reason : `${reason}:`)
  }
  return { allow, dropped }
}

/** True when at least one (reason, type) pair may be released. */
export const releaseAllowlistActive = (env: NodeJS.ProcessEnv = process.env) => Object.keys(parseReleaseAllowlist(env).allow).length > 0
