/**
 * Per-release allowlist of held ERP outbox events (accounting.release_held), fail-closed.
 *
 * SEDRA_ERP_RELEASE_HELD_ALLOWLIST maps each HOLD REASON to the explicit set of EVENT TYPES that may be released under it:
 *
 *   erp_not_deployed:inventory.adjusted|inventory.counted;erp_booking_unconfirmed:order.invoiced|payment.captured
 *
 * Reasons are separated by `;`, types by `|`. Unset, empty or malformed releases nothing. A reason named without types, a type that
 * is not in the code-side catalogue of that reason, an unknown reason and a wildcard are all dropped (never widened), so the
 * variable can only narrow what the code already knows how to release. Naming a reason alone never releases any type.
 *
 * The catalogue below is the ceiling. It lists only holds whose row carries the exact ERP event in `payload` (nothing here ever
 * writes a payload). Not listed, hence never releasable: wire_unconfirmed, erp_no_event_for_movement (no ERP event exists),
 * erp_amount_cancel_unconfirmed (its row keeps a stub payload and the event in meta), invoice_amended, invoice_unverified,
 * and every skipped row (pre_ledger, reconciliation_required, closed_period).
 */
export const RELEASE_ALLOWLIST_ENV = "SEDRA_ERP_RELEASE_HELD_ALLOWLIST"

/**
 * Own default-OFF gate of the booking rows (erp_booking_unconfirmed). The ERP has not confirmed the booking mapping, so naming the
 * reason in the allowlist is not enough: rowRefusal also needs this flag. Fail-closed: only 1/true/on/yes turn it on.
 */
import { PROCUREMENT_RELEASE_TYPES } from "./purchase-order-contract"

export const BOOKING_RELEASE_ENV = "SEDRA_ERP_BOOKING_RELEASE"
export const bookingReleaseEnabled = (env: NodeJS.ProcessEnv = process.env) => ["1", "true", "on", "yes"].includes(String(env[BOOKING_RELEASE_ENV] ?? "").trim().toLowerCase())

/** Hold reasons that are never releasable by this module, whatever the env says. Pinned by a unit test. */
export const NEVER_RELEASABLE_REASONS = ["wire_unconfirmed", "erp_no_event_for_movement", "erp_amount_cancel_unconfirmed", "invoice_amended", "invoice_unverified"] as const

export const INVENTORY_RELEASE_TYPES = ["inventory.adjusted", "inventory.counted", "inventory.written_off", "inventory.reversed"] as const

/** reason -> the event types the code is able to release under it (the ceiling of the env allowlist). */
export const RELEASE_CATALOGUE: Readonly<Record<string, readonly string[]>> = {
  // Shared reason: inventory rows (#384) and standalone refunds (#386). The per-reason type set keeps them apart; the emitter flag of
  // each family is checked again at release time (the release module).
  erp_not_deployed: [...INVENTORY_RELEASE_TYPES, "payment.refunded"],
  // Booking lifecycle rows (#390): the same ERP types an order uses, on a booking key. Needs SEDRA_ERP_BOOKING_RELEASE as well.
  // Held purchase orders (#397): the five purchase_order.* events and a supplier bill that names an order. Needs SEDRA_ERP_PROCUREMENT on as well.
  erp_procurement_unconfirmed: [...PROCUREMENT_RELEASE_TYPES],
  erp_booking_unconfirmed: ["deposit.received", "order.invoiced", "order.cancelled", "payment.captured", "payment.refunded", "payment.reversed"],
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
