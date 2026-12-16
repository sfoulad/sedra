import { MathBN } from "@medusajs/framework/utils"
import { fmtMoney } from "../booking/engine"
import { DAY_MS } from "./lifecycle"
import type { Cycle } from "./types"

/**
 * Simple day-based proration for an upgrade (the charge for the rest of the paid period). Amounts are the SUBTOTAL: VAT
 * is added when the invoice is created, like every other invoice.
 *
 *  period_days    = whole days of the current paid period (end - start, rounded)
 *  remaining_days = whole days left, rounded UP (a started day counts), between 0 and period_days
 *
 *  Same billing cycle: the period is kept and the business pays the price difference for the days left:
 *      amount = (new_price - old_price) x remaining_days / period_days
 *  Different cycle (for example Pro monthly to Growth yearly): a new period starts now at the new plan's full price and
 *  the unused part of the old period is credited:
 *      amount = max(0, new_price - old_price x remaining_days / period_days)
 *
 * Rounded half up to the currency's precision. No floats: decimal arithmetic only.
 */
export interface ProrationInput {
  old_price: string
  new_price: string
  old_cycle: Cycle
  new_cycle: Cycle
  period_start: Date
  period_end: Date
  now: Date
  currency: string
}
export interface Proration {
  mode: "same_cycle" | "new_period"
  amount: string
  credit: string
  period_days: number
  remaining_days: number
}

export function prorate(i: ProrationInput): Proration {
  const periodDays = Math.max(1, Math.round((i.period_end.getTime() - i.period_start.getTime()) / DAY_MS))
  const remaining = Math.min(periodDays, Math.max(0, Math.ceil((i.period_end.getTime() - i.now.getTime()) / DAY_MS)))
  const unused = (price: string) => MathBN.div(MathBN.mult(price, remaining), periodDays)
  if (i.old_cycle === i.new_cycle) {
    const diff = MathBN.sub(i.new_price, i.old_price)
    const amount = MathBN.lt(diff, 0) ? "0" : unused(diff.toString())
    return { mode: "same_cycle", amount: fmtMoney(amount, i.currency), credit: fmtMoney(unused(i.old_price), i.currency), period_days: periodDays, remaining_days: remaining }
  }
  const credit = unused(i.old_price)
  const net = MathBN.sub(i.new_price, credit)
  return { mode: "new_period", amount: fmtMoney(MathBN.lt(net, 0) ? "0" : net, i.currency), credit: fmtMoney(credit, i.currency), period_days: periodDays, remaining_days: remaining }
}
