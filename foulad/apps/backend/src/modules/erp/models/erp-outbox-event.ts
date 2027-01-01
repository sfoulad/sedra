import { model } from "@medusajs/framework/utils"

/**
 * Durable financial event outbox (ADR 0021). One row per financial fact, keyed by a deterministic `event_id` taken
 * from the source (`ord_<order id>:invoiced`, `pay_<payment id>:captured`, `ref_<refund id>:refunded`, `prd_<variant id>:v<n>` ...; the list is in lib/foulad/erp/events.ts), so a re-emitted event never adds a row.
 *
 * Status: pending (waiting for delivery or a retry) -> sent (claimed by the delivery job; a lease in next_attempt_at)
 * -> applied (the ERP answered 2xx with a document name, stored in erp_document) | failed_permanent (dead letter:
 * a permanent refusal, kept for platform admins and for accounting.retry_failed) | skipped (never sent, by design: a fact of an order
 * placed before the business's books started, reason `pre_ledger`; counted in accounting.sync_status, not a failure).
 * held (inventory movements only, SEDRA_ERP_INVENTORY_EMITTER: recorded for later delivery, never sent while the ERP wire names are provisional; the delivery job picks only pending rows).
 * A row is never deleted by the job.
 * `payload` is the adapter event; it may hold a customer's display name, so it is never logged.
 */
export const ErpOutboxEvent = model
  .define("foulad_erp_outbox", {
    id: model.id({ prefix: "erpo" }).primaryKey(),
    event_id: model.text().unique(),
    tenant_id: model.text().index(),
    /** Set on a correction only: the event id of the blocked original it replaces (lib/foulad/erp/supersede.ts). At most one row per original. */
    supersedes: model.text().nullable(),
    /** The business id bound at enqueue time; delivery refuses a row whose tenant now maps to another id. */
    erp_business_id: model.text(),
    type: model.enum(["order.invoiced", "payment.captured", "order.returned", "order.cancelled", "payment.refunded", "deposit.received", "payout.settled", "chargeback.opened", "customer.upserted", "product.upserted", "profile.updated", "purchase.invoiced", "purchase.paid", "bank.cleared", "department.upserted", "bank_account.upserted", "bank.statement_imported", "vat.period_closed", "opening.receivable", "cost_center.upserted", "asset.acquired", "budget.set", "expense.recorded", "expense.reversed", "quotation.upserted", "quotation.sent", "quotation.lost", "quotation.converted", "inventory.movement", "order.fulfilled", "supplier.upserted", "purchase.returned", "purchase.refunded", "tax.registration_upserted", "payment.reversed", "inventory.adjusted", "inventory.counted", "inventory.transferred", "inventory.written_off", "inventory.reversed", "supplier.advance_paid", "supplier.advance_allocated", "purchase_order.create", "purchase_order.opened", "purchase_order.updated", "purchase_order.cancelled", "purchase_order.received", "vat.payment_recorded", "opening.payable", "opening.balance", "bank.allocated", "bank.allocation_reversed", "bank.allocation_corrected", "psp_fee.returned", "psp_fee.corrected", "psp_fee.hold_resolved", "psp_fee.receipts_settled"]),
    /** The source record (order or payment id), for support and reconciliation. */
    source_id: model.text(),
    /** The ERP event exactly as sent (ERP rejects unknown fields): never Core's own figures. */
    payload: model.json(),
    /** Event ids that must be `applied` before this row is sent (master data before the invoice that uses it, an invoice before its payment). */
    depends_on: model.json().default([] as any),
    /** Core's own figures and bookkeeping, never sent: reconciliation reference, master data content hash and version, reconcile result. */
    meta: model.json().nullable(),
    actor_type: model.enum(["user", "ai", "system"]).default("system"),
    actor_id: model.text().nullable(),
    correlation_id: model.text().nullable(),
    status: model.enum(["pending", "sent", "applied", "failed_permanent", "skipped", "held"]).default("pending"),
    attempts: model.number().default(0),
    next_attempt_at: model.dateTime(),
    last_error_reason: model.text().nullable(),
    last_http_status: model.number().nullable(),
    erp_document: model.text().nullable(),
    applied_at: model.dateTime().nullable(),
  })
  .indexes([
    { name: "IDX_foulad_erp_outbox_due", on: ["status", "next_attempt_at"], where: "deleted_at IS NULL" },
    { name: "IDX_foulad_erp_outbox_supersedes_unique", on: ["supersedes"], unique: true, where: "supersedes IS NOT NULL AND deleted_at IS NULL" },
  ])
