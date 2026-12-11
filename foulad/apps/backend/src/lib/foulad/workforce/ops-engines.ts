/**
 * Pure arithmetic for Ali (operations and inventory): demand per day, days of cover, reorder point, suggested order quantity.
 * No I/O and no randomness, so every figure is reproducible. Everything computed here is a projection from stated assumptions
 * (recent demand continues, no seasonality, nothing already on order is counted); the skills label it that way.
 * Docs: foulad/docs/contracts/workforce-operations-ali.md.
 */

/** z value for a service level (percent). Linear interpolation over a fixed normal-quantile table; deterministic. */
const Z_TABLE: [number, number][] = [[50, 0], [80, 0.842], [85, 1.036], [90, 1.282], [95, 1.645], [97, 1.881], [98, 2.054], [99, 2.326], [99.9, 3.09]]
export function zFor(servicePct: number): number {
  const p = Math.min(Math.max(servicePct, 50), 99.9)
  for (let i = 1; i < Z_TABLE.length; i++) {
    const [p1, z1] = Z_TABLE[i]
    if (p <= p1) { const [p0, z0] = Z_TABLE[i - 1]; return z0 + ((p - p0) / (p1 - p0)) * (z1 - z0) }
  }
  return Z_TABLE[Z_TABLE.length - 1][1]
}

export const round1 = (n: number) => Math.round(n * 10) / 10
export const roundUp = (n: number, multiple: number) => { const m = Math.max(1, Math.floor(multiple)); return Math.ceil(n / m) * m }

/** Mean and population standard deviation of a daily series (zeros included: a day without sales is a day of demand 0). */
export function dailyStats(units: number[]): { mean: number; sd: number } {
  if (!units.length) return { mean: 0, sd: 0 }
  const mean = units.reduce((s, n) => s + n, 0) / units.length
  const variance = units.reduce((s, n) => s + (n - mean) ** 2, 0) / units.length
  return { mean, sd: Math.sqrt(variance) }
}

/** Days the available stock lasts at the given daily demand; null when there is no demand (never infinity, never a guess). */
export const daysOfCover = (available: number, ratePerDay: number): number | null => (ratePerDay > 0 ? Math.max(0, available) / ratePerDay : null)

export type ReorderInput = { rate: number; sd: number; available: number; lead_days: number; order_cover_days: number; service_pct: number; multiple: number }
export type ReorderResult = { reorder_point: number; safety_stock: number; order_up_to: number; suggested_qty: number; reorder_now: boolean }
/**
 * Reorder point = demand over the lead time + safety stock (z x sd x sqrt(lead)). Order-up-to = reorder point + demand over the
 * days one order should cover. Suggested quantity = what is missing to reach it, rounded up to the order multiple. Stock already
 * on order is NOT counted (Core has no item-level open orders): the skills say so.
 */
export function reorderPlan(i: ReorderInput): ReorderResult {
  const safety = zFor(i.service_pct) * i.sd * Math.sqrt(i.lead_days)
  const rp = i.rate * i.lead_days + safety
  const upTo = rp + i.rate * i.order_cover_days
  const need = Math.max(0, upTo - Math.max(0, i.available))
  const reorderNow = i.rate > 0 && i.available <= rp
  return { reorder_point: Math.ceil(rp), safety_stock: Math.ceil(safety), order_up_to: Math.ceil(upTo), suggested_qty: reorderNow ? roundUp(need, i.multiple) : 0, reorder_now: reorderNow }
}

/** Percentage change from `before` to `after`; null when `before` is not positive. */
export const changePct = (before: number, after: number): number | null => (before > 0 ? Math.round(((after - before) / before) * 1000) / 10 : null)

/** Suggested transfer from a location with surplus to one that is short: half of the donor's SPARE stock (available minus `short_units`), at least `min`, never leaving the donor short. */
export function transferQty(donorAvailable: number, receiverAvailable: number, o: { short_units: number; min: number }): number {
  const spare = donorAvailable - o.short_units
  if (spare < o.min || receiverAvailable > o.short_units) return 0
  return Math.max(o.min, Math.floor(spare / 2))
}
