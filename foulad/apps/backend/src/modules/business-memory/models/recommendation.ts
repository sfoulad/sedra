import { model } from "@medusajs/framework/utils"

/**
 * An assistant's recommendation with evidence (which Sedra data it is based on) and, optionally, a proposed
 * operational change (a capability and input). Accepting or rejecting it is a person's act and is recorded as a
 * decision. Accepting never executes anything: the change is then carried out through the normal capability, with
 * its own approvals.
 */
export const BusinessRecommendation = model
  .define("foulad_business_recommendation", {
    id: model.id({ prefix: "brec" }).primaryKey(),
    tenant_id: model.text().index(),
    version: model.number().default(1),
    category: model.enum(["pricing", "merchandising", "marketing", "website", "operations", "customers", "other"]).default("other"),
    title: model.text(),
    body: model.text(),
    /** [{ source (capability name), summary, as_of }] */
    evidence: model.json().nullable(),
    /** { capability, input, note } */
    proposed_action: model.json().nullable(),
    objective_id: model.text().nullable(),
    plan_id: model.text().nullable(),
    status: model.enum(["proposed", "accepted", "rejected", "expired", "implemented"]).default("proposed"),
    expires_at: model.dateTime().nullable(),
    source_type: model.enum(["person", "assistant", "system"]),
    source_actor_id: model.text(),
    source_label: model.text().nullable(),
    source_channel: model.text(),
    decided_by: model.text().nullable(),
    decided_at: model.dateTime().nullable(),
    decision_note: model.text().nullable(),
    decision_id: model.text().nullable(),
    redactions: model.json().nullable(),
  })
  .indexes([{ on: ["tenant_id", "status"] }])
