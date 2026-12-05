import { model } from "@medusajs/framework/utils"

/**
 * Append-only record of every subscription change (docs/contracts/subscriptions.md): provider notifications, the
 * business's own changes and the daily job's time based transitions. Rows are only ever created, never updated or
 * deleted. (provider, provider_event_id) is unique, which is the idempotency key: replaying an event finds its row
 * and returns the stored `result`. Time based and app transitions use deterministic ids (`system:...`, `app:...`) in
 * the same space. `payload` is the normalized event, never a raw provider token.
 */
export const BillingSubscriptionEvent = model
  .define("foulad_billing_subscription_event", {
    id: model.id({ prefix: "bsev" }).primaryKey(),
    provider: model.enum(["sandbox", "apple", "tap", "manual"]),
    provider_event_id: model.text(),
    /** Null only for an event that could not be tied to a business (recorded as ignored). */
    tenant_id: model.text().nullable(),
    provider_subscription_id: model.text().nullable(),
    type: model.text(),
    from_plan_code: model.text().nullable(),
    to_plan_code: model.text().nullable(),
    /** applied | ignored | refused */
    outcome: model.text(),
    result: model.json().nullable(),
    payload: model.json(),
    occurred_at: model.dateTime(),
  })
  .indexes([
    { on: ["provider", "provider_event_id"], unique: true, where: "deleted_at IS NULL" },
    { on: ["tenant_id", "occurred_at"] },
  ])
