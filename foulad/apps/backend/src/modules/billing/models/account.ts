import { model } from "@medusajs/framework/utils"

/**
 * A business's Sedra subscription (PLATFORM billing). Completely separate from the business's own
 * commerce payments: nothing here touches customer money, and merchant sales never appear here.
 */
export const BillingAccount = model.define("foulad_billing_account", {
  id: model.id({ prefix: "bacc" }).primaryKey(),
  tenant_id: model.text().unique(),
  plan_code: model.text(),
  cycle: model.enum(["monthly", "yearly"]).default("monthly"),
  currency_code: model.text().default("bhd"),
  status: model.enum(["trialing", "active", "past_due", "suspended", "cancelled", "complimentary"]).default("complimentary"),
  mode: model.enum(["sandbox", "live"]).default("sandbox"),
  billing_email: model.text().nullable(),
  trial_ends_at: model.dateTime().nullable(),
  current_period_start: model.dateTime().nullable(),
  current_period_end: model.dateTime().nullable(),
  note: model.text().nullable(),
  // Lifecycle dates for subscription metrics (null before 2026-11-29).
  activated_at: model.dateTime().nullable(),
  cancelled_at: model.dateTime().nullable(),
  // Subscription lifecycle (docs/contracts/subscriptions.md). All additive; a null provider marks a legacy,
  // admin-managed account that the lifecycle job never touches.
  provider: model.enum(["sandbox", "apple", "tap", "manual"]).nullable(),
  provider_subscription_id: model.text().nullable(),
  grace_ends_at: model.dateTime().nullable(),
  cancel_at_period_end: model.boolean().default(false),
  scheduled_plan_code: model.text().nullable(),
  scheduled_cycle: model.enum(["monthly", "yearly"]).nullable(),
  /** plan code -> ISO time the trial started. One trial per business per plan code. */
  trials_used: model.json().nullable(),
  /**
   * The saved payment method for merchant-initiated renewals: { kind: card|apple_pay|benefit, tap_customer_id, tap_card_id,
   * tap_agreement_id, brand, last4 }. Provider references only, never a card number. Never returned by an API as is.
   */
  payment_method: model.json().nullable(),
})
