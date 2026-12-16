import { model } from "@medusajs/framework/utils"

/**
 * Business expenses recorded by the merchant (inventory purchases, rent, salaries, utilities, ...). Merchant money,
 * never Sedra revenue. Always in the business currency. `expense_date` is a calendar date (YYYY-MM-DD) in the
 * business timezone. Edits bump `revision` and are written to the expense history (foulad_expense_event); deletion
 * is soft (deleted_at, deleted_by, delete_reason) and the history is kept. A marketplace vendor seat records its own
 * expenses (`vendor_id` from the seat, never from input); the business's own expenses have no vendor_id.
 * Receipts reuse the private payment attachments (foulad_payment_attachment).
 */
export const Expense = model
  .define("foulad_expense", {
    id: model.id({ prefix: "exp" }).primaryKey(),
    tenant_id: model.text().index(),
    vendor_id: model.text().nullable(),
    expense_date: model.text(),
    amount: model.bigNumber(),
    currency_code: model.text(),
    category: model.enum(["inventory_purchase", "rent", "salaries", "utilities", "marketing", "delivery", "fees", "equipment", "other"]),
    description: model.text().nullable(),
    supplier: model.text().nullable(),
    payment_method: model.enum(["cash", "bank_transfer", "card", "other"]),
    attachment_id: model.text().nullable(),
    // Input VAT (additive, finance S0): the part of `amount` (gross, as paid) that is VAT, only for VAT-registered businesses.
    vat_amount: model.bigNumber().nullable(),
    // Whether that VAT is recoverable input VAT (true, the default: not a cost) or a cost (false). Meaningful only with vat_amount.
    vat_recoverable: model.boolean().default(true),
    supplier_vat_number: model.text().nullable(),
    document_number: model.text().nullable(),
    // Who owns the row: `manual` (recorded by a person) or a managing source such as `supplier_bill` (changed only through it).
    source: model.text().default("manual"),
    source_id: model.text().nullable(),
    revision: model.number().default(1),
    created_by: model.text(),
    created_by_name: model.text().nullable(),
    updated_by: model.text().nullable(),
    deleted_by: model.text().nullable(),
    delete_reason: model.text().nullable(),
    idempotency_key: model.text().nullable(),
  })
  .indexes([
    { on: ["tenant_id", "created_by", "idempotency_key"], unique: true, where: "deleted_at IS NULL AND idempotency_key IS NOT NULL" },
    { on: ["tenant_id", "expense_date"], where: "deleted_at IS NULL" },
  ])

/** Audit trail of an expense: created, updated (field changes from -> to), receipt added, deleted. Never edited. */
export const ExpenseEvent = model.define("foulad_expense_event", {
  id: model.id({ prefix: "expev" }).primaryKey(),
  tenant_id: model.text().index(),
  expense_id: model.text().index(),
  kind: model.text(),
  actor: model.text(),
  actor_name: model.text().nullable(),
  channel: model.text().nullable(),
  approval_id: model.text().nullable(),
  revision: model.number(),
  changes: model.json().nullable(),
  reason: model.text().nullable(),
})
