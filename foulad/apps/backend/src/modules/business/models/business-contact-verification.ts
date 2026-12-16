import { model } from "@medusajs/framework/utils"

/**
 * Verification state of a business's public contact values (phone, email): one row per business and channel.
 * Additive signal only: it never changes commercial activation or business verification (see
 * src/lib/foulad/business-contact-otp.ts). Rows are changed only by single conditional statements there, so two
 * concurrent confirmations cannot both win.
 *
 * - `verified_*`: the value proven to be reachable, when and by whom. It counts as verified only while the profile
 *   still holds that same value (compared at read time, and cleared when the profile changes).
 * - `pending_*`: the open challenge. `pending_ref` holds an HMAC of the email code, or a hash of the phone
 *   verification id (the SMS code lives with the Firebase flow); the code itself is never stored.
 */
export const BusinessContactVerification = model
  .define("foulad_business_contact_verification", {
    id: model.id({ prefix: "bcv" }).primaryKey(),
    tenant_id: model.text().index(),
    channel: model.enum(["phone", "email"]),
    verified_value: model.text().nullable(),
    verified_at: model.dateTime().nullable(),
    verified_by: model.text().nullable(),
    pending_target: model.text().nullable(),
    pending_ref: model.text().nullable(),
    pending_expires_at: model.dateTime().nullable(),
    pending_attempts: model.number().default(0),
    pending_started_by: model.text().nullable(),
  })
  .indexes([{ on: ["tenant_id", "channel"], unique: true, where: "deleted_at IS NULL" }])
