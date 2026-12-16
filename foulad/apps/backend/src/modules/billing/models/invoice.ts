import { model } from "@medusajs/framework/utils"

/** A Sedra subscription invoice. Amounts are exact decimal strings in the currency's precision. */
export const BillingInvoice = model
  .define("foulad_billing_invoice", {
    id: model.id({ prefix: "binv" }).primaryKey(),
    tenant_id: model.text().index(),
    account_id: model.text(),
    number: model.text().unique(),
    period: model.text(),
    status: model.enum(["draft", "open", "paid", "void"]).default("draft"),
    mode: model.enum(["sandbox", "live"]).default("sandbox"),
    currency_code: model.text(),
    lines: model.json(),
    subtotal: model.text(),
    tax: model.text(),
    total: model.text(),
    issued_at: model.dateTime().nullable(),
    due_at: model.dateTime().nullable(),
    paid_at: model.dateTime().nullable(),
    payment_method: model.text().nullable(),
    payment_reference: model.text().nullable(),
    voided_at: model.dateTime().nullable(),
    created_by: model.text().nullable(),
    // Subscription billing through a provider (docs/contracts/subscriptions.md). All additive.
    provider: model.text().nullable(),
    /**
     * initial purchase, renewal, proration (an upgrade's charge for the rest of the period), upgrade_new_period, or
     * credit_note (a refund: negative amounts, `credit_for_invoice_id` names the invoice it credits).
     */
    kind: model.text().nullable(),
    /**
     * The provider's processing fee on the paid amount, exact decimal strings: fee_amount + net_amount = total.
     * fee_source says whether fee_amount is the provider's actual fee ("provider") or an estimate ("estimated", from
     * fee_rate); an estimate is replaced when Tap's data arrives.
     */
    fee_source: model.text().nullable(),
    fee_rate: model.text().nullable(),
    fee_amount: model.text().nullable(),
    net_amount: model.text().nullable(),
    /** Charge attempts made, the time of the next retry and when the first one failed (retry schedule inside the grace window). */
    attempts: model.number().default(0),
    next_attempt_at: model.dateTime().nullable(),
    first_failed_at: model.dateTime().nullable(),
    /** The provider charge of the latest attempt, and the hosted pay link for a customer-initiated payment. */
    provider_charge_id: model.text().nullable(),
    payment_url: model.text().nullable(),
    /** A credit note only: the paid invoice it credits (docs/contracts/subscriptions.md "Refunds and credit notes"). */
    credit_for_invoice_id: model.text().nullable(),
    /** Sum of the succeeded refunds and chargebacks of this paid invoice (exact decimal string); "0" when none. */
    refunded_total: model.text().default("0"),
  })
  .indexes([{ on: ["tenant_id", "period"], unique: true, where: "deleted_at IS NULL AND status <> 'void'" }])
