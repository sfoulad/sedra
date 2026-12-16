import { model } from "@medusajs/framework/utils"

/**
 * Atomic usage counters for SMS sent by Sedra (shopper phone sign-in, ADR 0018): spending budgets per day and month,
 * per-phone, per-IP and per-device limits, resend cooldowns, verification attempts and per-country usage for cost
 * estimates. One row per counter key (a fixed window that restarts after `window_end`). Rows are only ever changed by
 * a single conditional upsert (lib/foulad/shopper-phone/counters.ts), so two concurrent sends at a limit cannot both
 * pass. Keys hold hashes, never phone numbers or IP addresses.
 */
export const SmsCounter = model.define("foulad_sms_counter", {
  id: model.id({ prefix: "smsc" }).primaryKey(),
  key: model.text().unique(),
  count: model.number().default(0),
  window_end: model.dateTime().index(),
})
