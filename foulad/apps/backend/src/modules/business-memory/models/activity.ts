import { model } from "@medusajs/framework/utils"

/**
 * Business continuity log: what changed in the shared business state and session hand-offs between assistants,
 * newest first. Separate from the security audit log (which records every call): this is the narrative an
 * assistant reads to resume work.
 */
export const BusinessActivity = model
  .define("foulad_business_activity", {
    id: model.id({ prefix: "bact" }).primaryKey(),
    tenant_id: model.text().index(),
    entity_type: model.enum(["memory", "objective", "decision", "handoff", "policy", "plan", "assignment", "recommendation", "review", "settings", "alert", "commerce"]),
    entity_id: model.text().nullable(),
    action: model.text(),
    summary: model.text(),
    /** Hand-offs: { open_questions[], next_steps[] }; changes: changed field names. */
    details: model.json().nullable(),
    actor_type: model.enum(["person", "assistant", "system"]),
    actor_id: model.text(),
    actor_label: model.text().nullable(),
    channel: model.text(),
    request_id: model.text().nullable(),
  })

