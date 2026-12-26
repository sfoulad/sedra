import { model } from "@medusajs/framework/utils"

/**
 * The durable intent of ONE payment capture attempt (docs/contracts/payments.md, "Capture"). It is written BEFORE the provider is
 * asked, so a crash between the provider call and the database write leaves a row that proves a capture may have happened.
 *
 * State machine: in_flight -> succeeded | failed | uncertain; uncertain -> succeeded | failed (only by a reconciliation that asked the
 * provider, or by a person). A row in in_flight or uncertain blocks every further capture of that payment until it is resolved
 * (unique index below): an uncertain outcome is never retried blindly.
 *
 * `id` is deterministic (payment id + attempt number, see payment-capture-key.ts). `attempt_key` is the idempotency key of the request
 * (derived by payment-capture-key.ts): one live (not failed) attempt per payment and key. Amounts are decimal strings.
 */
export const PaymentCaptureAttempt = model
  .define("foulad_payment_capture_attempt", {
    id: model.id({ prefix: "capatt" }).primaryKey(),
    tenant_id: model.text().index(),
    payment_id: model.text().index(),
    attempt_no: model.number(),
    attempt_key: model.text(),
    entry_point: model.text(),
    state: model.enum(["in_flight", "succeeded", "failed", "uncertain"]).default("in_flight"),
    amount: model.text(),
    currency_code: model.text(),
    provider_id: model.text(),
    provider_ref: model.text().nullable(),
    capture_id: model.text().nullable(),
    captured_by: model.text().nullable(),
    capture_ids_before: model.json().nullable(),
    started_at: model.dateTime(),
    finished_at: model.dateTime().nullable(),
    last_error: model.text().nullable(),
    resolution: model.text().nullable(),
    reconcile_count: model.number().default(0),
    last_reconciled_at: model.dateTime().nullable(),
  })
  .indexes([
    // One live attempt per payment and idempotency key: the database-level guarantee that a repeated request never captures twice.
    { name: "IDX_foulad_capture_attempt_key_unique", on: ["tenant_id", "payment_id", "attempt_key"], unique: true, where: "deleted_at IS NULL AND state <> 'failed'" },
    // One unresolved attempt per payment: nothing is captured while an earlier capture may still have happened.
    { name: "IDX_foulad_capture_attempt_open_unique", on: ["payment_id"], unique: true, where: "deleted_at IS NULL AND state IN ('in_flight', 'uncertain')" },
    { name: "IDX_foulad_capture_attempt_no_unique", on: ["payment_id", "attempt_no"], unique: true, where: "deleted_at IS NULL" },
    // A Medusa capture belongs to at most one attempt.
    { name: "IDX_foulad_capture_attempt_capture_unique", on: ["capture_id"], unique: true, where: "deleted_at IS NULL AND capture_id IS NOT NULL" },
    { name: "IDX_foulad_capture_attempt_open_age", on: ["state", "started_at"], where: "deleted_at IS NULL" },
  ])
