import { model } from "@medusajs/framework/utils"

/**
 * A person's proposal to resolve an uncertain capture attempt, and another person's decision on it
 * (lib/foulad/payment-capture-resolution.ts; docs/payments.md, "Uncertain captures"). Rows are kept: a rejected or superseded
 * proposal stays as history, and a new proposal is a new row.
 */
export const PaymentCaptureResolution = model
  .define("foulad_payment_capture_resolution", {
    id: model.id({ prefix: "capres" }).primaryKey(),
    tenant_id: model.text().index(),
    attempt_id: model.text().index(),
    payment_id: model.text(),
    outcome: model.enum(["captured", "not_captured"]),
    state: model.enum(["proposed", "approved", "rejected", "superseded"]).default("proposed"),
    evidence_source: model.enum(["provider_inquiry", "provider_statement", "provider_portal", "bank_statement", "provider_written_confirmation"]),
    evidence_reference: model.text(),
    evidence_note: model.text(),
    proposed_by: model.text(),
    proposed_via: model.json().nullable(),
    proposed_at: model.dateTime(),
    provider_check_at_proposal: model.json().nullable(),
    decided_by: model.text().nullable(),
    decided_at: model.dateTime().nullable(),
    decision_note: model.text().nullable(),
    verification_reference: model.text().nullable(),
    provider_check_at_decision: model.json().nullable(),
  })
  .indexes([
    // One proposal at a time per attempt, and an attempt is resolved by people once.
    { name: "IDX_foulad_capture_resolution_live_unique", on: ["attempt_id"], unique: true, where: "deleted_at IS NULL AND state IN ('proposed', 'approved')" },
  ])
