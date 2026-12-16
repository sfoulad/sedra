import { model } from "@medusajs/framework/utils"

/**
 * On-device AI usage (Apple Foundation Models in the Sedra app; docs/contracts/apple-fm.md). Counted apart from the
 * cloud ledger (foulad_ai_run) by construction: a separate table with provider "apple_on_device" and no cost, so no
 * credit, ceiling or cloud usage total ever includes it. One row per business, UTC day and combination of
 * dimensions; recording adds to `count`. Every dimension is a closed enum: no prompt, output or other text is stored.
 */
export const AiDeviceUsage = model
  .define("foulad_ai_device_usage", {
    id: model.id({ prefix: "aidu" }).primaryKey(),
    tenant_id: model.text().index(),
    /** UTC day "YYYY-MM-DD". */
    day: model.text(),
    /** Calendar month "YYYY-MM" (same period key as the cloud ledger). */
    period: model.text(),
    provider: model.text(),
    task: model.text(),
    locale: model.text(),
    outcome: model.text(),
    latency_bucket: model.text(),
    model_availability: model.text(),
    /** Apple's unavailable reason when the model could not run (deviceNotEligible, ...), else "none". */
    unavailable_reason: model.text().default("none"),
    count: model.number().default(0),
    /** Token counts the app reported (sums; numbers only). */
    input_tokens_total: model.number().default(0),
    output_tokens_total: model.number().default(0),
  })
  .indexes([
    { name: "IDX_foulad_ai_device_usage_key", on: ["tenant_id", "day", "provider", "task", "locale", "outcome", "latency_bucket", "model_availability", "unavailable_reason"], unique: true, where: "deleted_at IS NULL" },
    { on: ["period", "tenant_id"] },
  ])
