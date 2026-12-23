import { MathBN } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { addMoney, compareMoney, roundMoney } from "../finance/money"
import { DELIVERY_SKU, invoicedEventId } from "./events"

/**
 * The recorded invoice cap: what the credits of an order may never add up to beyond, whatever the order looks like now.
 *
 * `creditWithinInvoice` and `remainingCancelCorrection` judge a credit against the order as it stands NOW. The live order is not a stable
 * basis: an order amended after it was invoiced (an order edit, an exchange, a claim: Medusa-owned writers) has another total, and a RECEIVED
 * RETURN lowers the live item totals of the returned units, so a credit judged on the live order can pass while the credits together exceed what
 * was invoiced and posted. The posted invoice is immutable: its lines (sku, qty, net unit price) and totals are stored with the `order.invoiced`
 * outbox row (`payload.lines`, `meta.core`, written once). This module values every credit on THAT record and answers whether they still fit
 * its total. It is called INSIDE the order credit lock of the emitters (emit.ts), with the credit rows read inside the same lock, so its inputs
 * are an immutable record plus lock-written rows: no concurrent amendment can change the answer.
 *
 * Only a tightening, and fail-open only where nothing is recorded: no invoice row (or one without a total or lines) imposes no extra limit. A
 * credit that fits the live order AND the posted invoice is judged exactly as before; reason codes are the existing ones (`credit_exceeds_invoice`).
 * Valuation: refunds and amount-aware cancellations are exact amounts. A returned unit is valued at its recorded net unit price plus the invoice's
 * recorded effective item tax rate (item tax over item net): exact for one rate (Bahrain's), approximate for mixed rates, so a rounding band of one
 * fil per valued line is allowed. This is a backstop beside the live-order checks, not a replacement of the exact basis of the refund-basis work.
 */
export type RecordedLine = { sku: string; qty: number; price: number | string }
export type RecordedInvoice = { total: string; lines: RecordedLine[]; itemNet: string; itemTax: string }

export async function recordedInvoiceOf(c: any, tenantId: string, orderId: string): Promise<RecordedInvoice | null> {
  // Through the ERP module (not a raw statement): the same rows, written once, and a world that stubs the module sees them as well.
  const [row] = await c.resolve(ERP_MODULE).listErpOutboxEvents({ tenant_id: tenantId, event_id: invoicedEventId(orderId) }, { take: 1 })
  const core = row && row.status !== "skipped" ? row.meta?.core : null
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v))
  const r = row && row.status !== "skipped" ? { lines: row.payload?.lines, total: str(core?.expected_invoice_total), item_subtotal: str(core?.item_subtotal), discount_total: str(core?.discount_total), item_tax: str(core?.item_tax_total) } : null
  if (!r || r.total === null || r.total === undefined || !Number.isFinite(Number(r.total))) return null
  const lines: RecordedLine[] = Array.isArray(r.lines) ? r.lines.filter((l: any) => l && typeof l.sku === "string" && Number(l.qty) > 0 && Number.isFinite(Number(l.price))) : []
  const itemNet = roundMoney(MathBN.sub(r.item_subtotal ?? 0, r.discount_total ?? 0))
  return { total: roundMoney(r.total), lines, itemNet, itemTax: roundMoney(r.item_tax ?? 0) }
}

/** The recorded value of returned units (sku, qty), delivery excluded, and the rounding band (one fil per valued line). */
export function recordedReturnValue(inv: RecordedInvoice, returned: { sku: string; qty: number }[]): { value: string; slackFils: number } {
  const rate = MathBN.gt(inv.itemNet, 0) ? MathBN.div(inv.itemTax, inv.itemNet) : MathBN.convert(0)
  let value = "0.000"
  let slackFils = 0
  for (const r of returned) {
    if (r.sku === DELIVERY_SKU) continue
    const lines = inv.lines.filter((l) => l.sku === r.sku)
    const qty = lines.reduce((s, l) => s + Number(l.qty), 0)
    if (!(qty > 0)) continue
    const net = lines.reduce((s, l) => MathBN.add(s, MathBN.mult(l.price, l.qty)), MathBN.convert(0))
    const q = Math.min(Number(r.qty), qty)
    value = addMoney(value, MathBN.mult(MathBN.div(MathBN.mult(net, q), qty), MathBN.add(1, rate)))
    slackFils += 1
  }
  return { value, slackFils }
}

/**
 * Do the credits already stored (`priorAmounts`: standalone refund amounts and amount-aware cancellations; `priorReturns`: the lines of every
 * earlier return) plus this credit (`amount` and/or `returnLines`) stay inside the recorded invoice total? No recorded invoice: true.
 */
export function withinRecordedInvoice(inv: RecordedInvoice | null, p: { priorAmounts: unknown[]; priorReturns: { sku: string; qty: number }[][]; amount?: unknown; returnLines?: { sku: string; qty: number }[] | null }): boolean {
  if (!inv) return true
  const returns = [...p.priorReturns, ...(p.returnLines ? [p.returnLines] : [])]
  const valued = returns.map((r) => recordedReturnValue(inv, r))
  const slack = valued.reduce((s, v) => s + v.slackFils, 0)
  let total = [...p.priorAmounts, ...(p.amount !== undefined ? [p.amount] : [])].reduce((s: string, a) => addMoney(s, a), "0.000")
  for (const v of valued) total = addMoney(total, v.value)
  return compareMoney(total, addMoney(inv.total, MathBN.div(slack, 1000))) <= 0
}
