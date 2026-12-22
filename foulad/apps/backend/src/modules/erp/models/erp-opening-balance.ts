import { model } from "@medusajs/framework/utils"

/**
 * One captured opening balance line of a business (accounting setup, docs/contracts/accounting-setup-readiness.md). A Core
 * record of what the merchant stated the books start with; it is not a ledger entry. `line_id` is deterministic from the
 * natural key (tenant, kind, reference, as_of), never from the amount, so the same line captured twice is one row and the same
 * key with another amount is a conflict. `amount` is an exact BHD decimal string with 3 decimals.
 *
 * `status`: captured (kept in Core), held (the deployed ERP contract has no event for it, `held_reason` says why) or sent
 * (an opening.receivable, opening.payable or opening.balance event was enqueued). Lines are never edited or deleted by the capture path.
 */
export const ErpOpeningBalance = model
  .define("foulad_erp_opening_balance", {
    id: model.id({ prefix: "erpob" }).primaryKey(),
    tenant_id: model.text(),
    line_id: model.text(),
    kind: model.enum(["receivable", "payable", "bank", "cash", "inventory", "fixed_asset", "customer_advance", "supplier_advance", "opening_equity"]),
    side: model.enum(["debit", "credit"]),
    reference: model.text(),
    as_of: model.text(),
    amount: model.text(),
    order_id: model.text().nullable(),
    /** Payables only: the ERP supplier id, its name and the bill due date (opening.payable). */
    supplier_id: model.text().nullable(),
    supplier_name: model.text().nullable(),
    due_date: model.text().nullable(),
    status: model.enum(["captured", "held", "sent"]).default("captured"),
    held_reason: model.text().nullable(),
    event_id: model.text().nullable(),
    created_by: model.text().nullable(),
  })
  .indexes([
    { name: "IDX_foulad_erp_opening_balance_line", on: ["tenant_id", "line_id"], unique: true, where: "deleted_at IS NULL" },
    // One opening receivable per order and business, enforced by the database (also across concurrent captures).
    { name: "IDX_foulad_erp_opening_balance_order", on: ["tenant_id", "order_id"], unique: true, where: "deleted_at IS NULL AND order_id IS NOT NULL" },
    { name: "IDX_foulad_erp_opening_balance_tenant", on: ["tenant_id", "kind"], where: "deleted_at IS NULL" },
  ])
