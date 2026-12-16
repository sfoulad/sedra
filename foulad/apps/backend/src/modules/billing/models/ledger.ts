import { model } from "@medusajs/framework/utils"

/**
 * Sedra PLATFORM ledger (append-only): subscription income and credits. This is the only source of
 * "Sedra revenue". Merchant gross merchandise value is never written here.
 */
export const BillingLedgerEntry = model.define("foulad_billing_ledger", {
  id: model.id({ prefix: "bled" }).primaryKey(),
  tenant_id: model.text().index(),
  invoice_id: model.text().nullable(),
  kind: model.enum(["invoice_paid", "credit", "refund", "adjustment", "overpayment"]),
  mode: model.enum(["sandbox", "live"]),
  currency_code: model.text(),
  amount: model.text(),
  reference: model.text().nullable(),
  actor: model.text().nullable(),
  // The provider fee (Tap) on a paid subscription invoice, exact decimal strings: fee_amount + net_amount = amount.
  provider: model.text().nullable(),
  fee_source: model.text().nullable(),
  fee_rate: model.text().nullable(),
  fee_amount: model.text().nullable(),
  net_amount: model.text().nullable(),
  occurred_at: model.dateTime(),
})
