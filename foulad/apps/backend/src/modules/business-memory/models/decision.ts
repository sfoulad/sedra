import { model } from "@medusajs/framework/utils"

/**
 * A business decision: what was decided, why, which alternatives were considered and who decided. Assistants can
 * only propose; a person (manager or owner) decides, directly in the Sedra app or by approving the assistant's
 * request, and the decision is then recorded under that person's name.
 */
export const BusinessDecision = model
  .define("foulad_business_decision", {
    id: model.id({ prefix: "dec" }).primaryKey(),
    tenant_id: model.text().index(),
    version: model.number().default(1),
    title: model.text(),
    statement: model.text(),
    rationale: model.text().nullable(),
    /** [{ option, why_not }] */
    alternatives: model.json().nullable(),
    reversible: model.boolean().default(true),
    objective_id: model.text().nullable(),
    /** What the decision is about, when it was taken on another record (plan, policy, recommendation). */
    subject_type: model.text().nullable(),
    subject_id: model.text().nullable(),
    status: model.enum(["proposed", "decided", "rejected", "superseded"]).default("proposed"),
    proposed_by_type: model.enum(["person", "assistant", "system"]),
    proposed_by_id: model.text(),
    proposed_by_label: model.text().nullable(),
    proposed_channel: model.text(),
    /** Always a person (Sedra user id). */
    decided_by: model.text().nullable(),
    decided_at: model.dateTime().nullable(),
    decision_note: model.text().nullable(),
    supersedes_id: model.text().nullable(),
    redactions: model.json().nullable(),
  })
  .indexes([{ on: ["tenant_id", "status"] }])
