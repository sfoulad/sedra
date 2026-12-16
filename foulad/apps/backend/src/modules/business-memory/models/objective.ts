import { model } from "@medusajs/framework/utils"

/**
 * A business objective (for example "Reach 300 orders a month by March"). Assistants may propose objectives and
 * report progress; activating, achieving or abandoning one is a person's decision (memory.objectives.set_status).
 */
export const BusinessObjective = model
  .define("foulad_business_objective", {
    id: model.id({ prefix: "obj" }).primaryKey(),
    tenant_id: model.text().index(),
    version: model.number().default(1),
    title: model.text(),
    description: model.text().nullable(),
    /** Measured from Sedra's own analytics unless "manual" (then progress is reported). */
    kpi: model.enum(["net_sales", "total_sales", "orders_count", "average_order_value", "reservations_count", "discounts", "manual"]).default("manual"),
    currency_code: model.text().nullable(),
    period_start: model.dateTime().nullable(),
    period_end: model.dateTime().nullable(),
    metric: model.text().nullable(),
    unit: model.text().nullable(),
    baseline_value: model.float().nullable(),
    target_value: model.float().nullable(),
    current_value: model.float().nullable(),
    due_date: model.dateTime().nullable(),
    last_measured_value: model.float().nullable(),
    last_measured_at: model.dateTime().nullable(),
    priority: model.enum(["low", "normal", "high"]).default("normal"),
    status: model.enum(["proposed", "active", "achieved", "abandoned"]).default("proposed"),
    progress_note: model.text().nullable(),
    source_type: model.enum(["person", "assistant", "system"]),
    source_actor_id: model.text(),
    source_label: model.text().nullable(),
    source_channel: model.text(),
    status_changed_by: model.text().nullable(),
    status_changed_at: model.dateTime().nullable(),
    redactions: model.json().nullable(),
  })
  .indexes([{ on: ["tenant_id", "status"] }])
