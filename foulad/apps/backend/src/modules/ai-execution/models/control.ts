import { model } from "@medusajs/framework/utils"

/**
 * Platform execution control (one row, key "global"), changed only by the Sedra owner (platform admin). Defaults are
 * closed: disabled, no business allowed, credits unverified. Amounts in usd_e4 (10000 = $1.00).
 */
export const AiExecutionControl = model.define("foulad_ai_execution_control", {
  id: model.id({ prefix: "aictl" }).primaryKey(),
  key: model.text().unique(),
  /** Runtime kill switch. The SEDRA_NATIVE_AI environment variable must also be "enabled". */
  enabled: model.boolean().default(false),
  /**
   * Native execution allow-list (owner NA3): at most ONE internal test business at first, set by handle; empty by
   * default, so nothing runs until it is set. The business must also have a completed Living Office activation.
   */
  allowed_tenants: model.json().nullable(),
  /**
   * Living Office activation per business (docs/living-office-contracts.md §10): { [tenant_id]: { deployed_sha,
   * core_checks: { passed_at, results }, apple_confirmed_at, apple_build, owner_approved_by, owner_approved_at } }.
   * The office capabilities are on for a business only when every step is recorded.
   */
  office_activations: model.json().nullable(),
  /** Owner-verified included credits for the current period; null blocks all execution. */
  period_credit_usd_e4: model.number().nullable(),
  /** Kept unspent below the credits; never less than 20% of them (owner rule). Null means exactly 20%. */
  safety_margin_usd_e4: model.number().nullable(),
  /** Optional platform ceiling below credits minus margin. */
  platform_ceiling_usd_e4: model.number().nullable(),
  /** Default per-business ceiling for the period. */
  tenant_ceiling_usd_e4: model.number().default(50000),
  /** Per-business overrides: { [tenant_id]: usd_e4 }. */
  tenant_ceilings: model.json().nullable(),
  /**
   * Human-approval threshold (owner NA5): a Sedra AI run whose worst-case estimate exceeds it waits for a person's
   * approval. Separate from, and in addition to, the ceilings. Default $0.25; changeable without a deploy.
   */
  approval_threshold_usd_e4: model.number().default(2500),
  /** Largest single run (worst-case reservation). */
  run_ceiling_usd_e4: model.number().default(10000),
  /** Set automatically before credits run out (or by the owner); cleared only by the owner. */
  suspended_at: model.dateTime().nullable(),
  /** Per-model prices (USD per million tokens) overriding the defaults: { [model]: { input, output, cache_read, cache_write } }. */
  model_prices: model.json().nullable(),
  /** Highest warning threshold already raised in `warned_period` (e.g. 75 = 75% of the ceiling). */
  warned_level: model.number().nullable(),
  warned_period: model.text().nullable(),
  suspended_reason: model.text().nullable(),
  version: model.number().default(1),
  updated_by: model.text().nullable(),
})
