import { model } from "@medusajs/framework/utils"

/**
 * The usage ledger: one row per native AI run, attributed to exactly one business. Reserved (worst case) before the
 * provider is called, settled with the provider's reported usage afterwards. Amounts are integer ten-thousandths of
 * a US dollar (usd_e4: 10000 = $1.00), always rounded up.
 */
export const AiRun = model
  .define("foulad_ai_run", {
    id: model.id({ prefix: "airun" }).primaryKey(),
    tenant_id: model.text().index(),
    /** Calendar month of the run (UTC), "YYYY-MM": the credit period. */
    period: model.text(),
    /** Allowed product-intelligence purpose (lib/foulad/native-ai/purposes.ts). */
    purpose: model.text(),
    assignment_id: model.text().nullable(),
    /** Living Office specialist key the run worked for (cost by specialist). */
    specialist: model.text().nullable(),
    trigger_type: model.enum(["person", "assistant", "schedule", "system"]),
    trigger_id: model.text().nullable(),
    provider: model.text(),
    /** True for the fake provider (tests, development): never real spend, kept apart in every total. */
    simulated: model.boolean().default(false),
    model: model.text(),
    effort: model.text().nullable(),
    status: model.enum(["reserved", "running", "succeeded", "refused", "failed", "abandoned"]).default("reserved"),
    reserved_usd_e4: model.number().default(0),
    actual_usd_e4: model.number().nullable(),
    input_tokens: model.number().nullable(),
    output_tokens: model.number().nullable(),
    cache_read_tokens: model.number().nullable(),
    cache_write_tokens: model.number().nullable(),
    runtime_ms: model.number().nullable(),
    /** Sedra request id (joins the security audit log). */
    request_id: model.text().nullable(),
    provider_request_id: model.text().nullable(),
    stop_reason: model.text().nullable(),
    error: model.text().nullable(),
    settled_at: model.dateTime().nullable(),
  })
  .indexes([{ on: ["period", "tenant_id"] }, { on: ["status"] }, { on: ["assignment_id"] }])
