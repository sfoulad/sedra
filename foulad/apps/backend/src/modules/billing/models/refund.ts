import { model } from "@medusajs/framework/utils"

/**
 * A refund of a paid Sedra subscription invoice (docs/contracts/subscriptions.md "Refunds"). One row per refund request:
 * created `pending` before the provider is called, then reconciled to `succeeded` or `failed` from the provider's
 * re-read refund (the response, the webhook or the daily job). The credit note (an invoice row of kind `credit_note`)
 * and the negative ledger entry are written once, when the refund succeeds. Amounts are exact decimal strings in the
 * invoice's currency; `amount` is positive here (the credit note carries the negative total).
 *
 * `idempotency_key` is unique: the same key with the same request returns this row; the same key with a different
 * request is refused (`request_hash`).
 */
export const BillingRefund = model
  .define("foulad_billing_refund", {
    id: model.id({ prefix: "bref" }).primaryKey(),
    tenant_id: model.text().index(),
    invoice_id: model.text().index(),
    account_id: model.text(),
    provider: model.enum(["sandbox", "apple", "tap", "manual"]),
    mode: model.enum(["sandbox", "live"]).default("sandbox"),
    /** The provider's refund id (Tap `re_...`), set once the provider answered. */
    provider_refund_id: model.text().nullable(),
    /** admin: a platform admin asked for it; provider_refund: made in the provider's portal; chargeback: the provider reversed the charge. */
    source: model.enum(["admin", "provider_refund", "chargeback"]).default("admin"),
    /** The provider charge that is refunded (the paid invoice's payment reference). */
    provider_charge_id: model.text(),
    currency_code: model.text(),
    amount: model.text(),
    reason: model.text(),
    status: model.enum(["pending", "succeeded", "failed"]).default("pending"),
    /** The provider's own status word, for the audit trail. */
    provider_status: model.text().nullable(),
    failure_reason: model.text().nullable(),
    end_subscription: model.boolean().default(false),
    /** Whether settling this refund ended the paid period (fell back to Start). Set when it settles. */
    subscription_ended: model.boolean().default(false),
    /** Provider fee returned with the refund (a positive decimal), only when the provider reported one. */
    fee_refunded: model.text().nullable(),
    credit_note_id: model.text().nullable(),
    idempotency_key: model.text(),
    request_hash: model.text(),
    requested_by: model.text(),
    settled_at: model.dateTime().nullable(),
  })
  .indexes([
    { on: ["idempotency_key"], unique: true, where: "deleted_at IS NULL" },
    { on: ["provider", "provider_refund_id"], unique: true, where: "deleted_at IS NULL AND provider_refund_id IS NOT NULL" },
  ])
