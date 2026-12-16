import { FouladError } from "./errors"

/**
 * Validity window of a promotion code. Stored natively on a Medusa campaign (starts_at, ends_at), one campaign per
 * promotion; Medusa's promotion module already refuses a promotion whose campaign is not running when a cart is priced.
 * Pure rules only (no I/O): the capability handlers call these and the unit test covers them with fakes.
 */
export type PromotionWindow = { starts_at: Date | null; ends_at: Date | null }
export type ScheduleState = "unscheduled" | "scheduled" | "running" | "ended"

const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/

/** An ISO 8601 date-time with an explicit offset (so a window never depends on a server time zone), or null. */
export function parseInstant(v: unknown, field: string): Date | null {
  if (v === null || v === undefined || v === "") return null
  if (typeof v !== "string" || !ISO_DATETIME.test(v) || Number.isNaN(Date.parse(v))) {
    throw new FouladError("invalid_input", `${field} must be an ISO date-time with an offset, for example 2026-12-20T00:00:00+03:00`, { reason: "promotion_window_invalid", field })
  }
  return new Date(v)
}

/** Validates a window. `now` is injectable for tests. A window that is already over is refused: it could never apply. */
export function assertWindow(w: PromotionWindow, now: Date = new Date()): PromotionWindow {
  if (w.starts_at && w.ends_at && w.ends_at.getTime() <= w.starts_at.getTime()) {
    throw new FouladError("invalid_input", "ends_at must be after starts_at", { reason: "promotion_window_invalid", field: "ends_at" })
  }
  if (w.ends_at && w.ends_at.getTime() <= now.getTime()) {
    throw new FouladError("invalid_input", "ends_at must be in the future", { reason: "promotion_window_invalid", field: "ends_at" })
  }
  return w
}

export function scheduleState(w: PromotionWindow, now: Date = new Date()): ScheduleState {
  if (!w.starts_at && !w.ends_at) return "unscheduled"
  if (w.starts_at && w.starts_at.getTime() > now.getTime()) return "scheduled"
  if (w.ends_at && w.ends_at.getTime() <= now.getTime()) return "ended"
  return "running"
}

export const windowOf = (campaign: any): PromotionWindow => ({
  starts_at: campaign?.starts_at ? new Date(campaign.starts_at) : null,
  ends_at: campaign?.ends_at ? new Date(campaign.ends_at) : null,
})

export const iso = (d: Date | null) => (d ? d.toISOString() : null)

/**
 * Whether an edit makes an active discount reach more customers or take more money off: a larger value, an earlier
 * start, a later end, or removing the end date. Such an edit by an AI assistant needs a person's approval (the same rule
 * as activating a promotion).
 */
export function widensDiscount(before: { value: number; window: PromotionWindow }, after: { value: number; window: PromotionWindow }): boolean {
  if (after.value > before.value) return true
  const b = before.window, a = after.window
  if (b.ends_at && (!a.ends_at || a.ends_at.getTime() > b.ends_at.getTime())) return true
  if (a.starts_at === null && b.starts_at !== null) return true
  if (a.starts_at && b.starts_at && a.starts_at.getTime() < b.starts_at.getTime()) return true
  return false
}

/** A promotion that orders already used is kept for the record: it can be switched off but not deleted. */
export function assertDeletable(p: { used?: number | null; status?: string | null }) {
  if (Number(p.used ?? 0) > 0) {
    throw new FouladError("conflict", "This promotion was already used on orders, so it cannot be deleted. Set it to inactive instead.", { reason: "promotion_used" })
  }
}
