import { model } from "@medusajs/framework/utils"

/**
 * A periodic performance review. A deterministic scheduled job (or a person or assistant on demand) prepares the
 * pack from Sedra data: KPIs against targets, task progress and blockers, decisions, pending approvals and
 * proposals. A person reviews it and records notes. No assistant runs in the background.
 */
export const BusinessReview = model
  .define("foulad_business_review", {
    id: model.id({ prefix: "brev" }).primaryKey(),
    tenant_id: model.text().index(),
    cadence: model.enum(["weekly", "monthly", "on_demand"]).default("weekly"),
    period_start: model.dateTime(),
    period_end: model.dateTime(),
    status: model.enum(["prepared", "reviewed"]).default("prepared"),
    pack: model.json(),
    prepared_by_type: model.enum(["person", "assistant", "system"]),
    prepared_by_id: model.text(),
    reviewed_by: model.text().nullable(),
    reviewed_at: model.dateTime().nullable(),
    notes: model.text().nullable(),
  })
  .indexes([{ on: ["tenant_id", "cadence", "period_start"], unique: true, where: "cadence <> 'on_demand'" }])
