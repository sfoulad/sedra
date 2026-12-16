import { model } from "@medusajs/framework/utils"

/**
 * A strategy, plan or campaign towards an objective. Steps are assignments (plan_id). An assistant drafts and
 * proposes; a person approves, rejects, completes or abandons it (each recorded as a decision).
 */
export const BusinessPlan = model
  .define("foulad_business_plan", {
    id: model.id({ prefix: "pln" }).primaryKey(),
    tenant_id: model.text().index(),
    version: model.number().default(1),
    kind: model.enum(["strategy", "plan", "campaign"]).default("plan"),
    objective_id: model.text().nullable(),
    title: model.text(),
    summary: model.text().nullable(),
    body: model.text().nullable(),
    period_start: model.dateTime().nullable(),
    period_end: model.dateTime().nullable(),
    status: model.enum(["draft", "proposed", "approved", "active", "completed", "abandoned", "rejected"]).default("draft"),
    source_type: model.enum(["person", "assistant", "system"]),
    source_actor_id: model.text(),
    source_label: model.text().nullable(),
    source_channel: model.text(),
    decided_by: model.text().nullable(),
    decided_at: model.dateTime().nullable(),
    redactions: model.json().nullable(),
  })
  .indexes([{ on: ["tenant_id", "status"] }])
