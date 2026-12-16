import { model } from "@medusajs/framework/utils"

/**
 * One threshold-crossing episode: a subject (an order, a stock item, an approval) entered a condition a skill watches.
 * Exactly one open episode exists per (business, subject_key) across all specialists (partial unique index): the
 * skill that opened it owns it, and every other skill links to it instead of alerting again. It fires once when it
 * opens, may escalate once per level, and is resolved when the condition clears; a later crossing opens a new one.
 */
export const WorkforceEpisode = model
  .define("foulad_workforce_episode", {
    id: model.id({ prefix: "wfep" }).primaryKey(),
    tenant_id: model.text(),
    skill_key: model.text(),
    specialist: model.text(),
    subject_key: model.text(),
    subject_type: model.text(),
    subject_id: model.text(),
    state: model.enum(["open", "resolved"]).default("open"),
    severity: model.enum(["info", "warning", "critical"]).default("info"),
    opened_at: model.dateTime(),
    /** Set once, by the worker that claims the opening notification (at most once per episode). */
    notified_at: model.dateTime().nullable(),
    escalation_level: model.number().default(0),
    escalated_at: model.dateTime().nullable(),
    resolved_at: model.dateTime().nullable(),
    resolution: model.text().nullable(),
    /** The person's task created for it (foulad_business_assignment id), when the skill creates one. */
    task_id: model.text().nullable(),
    /** Facts shown to people (order number, amounts, product names): no customer personal data. */
    data: model.json().nullable(),
    /** Other skills that met the same subject while it was open: [{ skill_key, specialist, at }]. */
    links: model.json().nullable(),
    run_id: model.text().nullable(),
  })
  .indexes([
    { name: "IDX_foulad_workforce_episode_open", on: ["tenant_id", "subject_key"], unique: true, where: "deleted_at IS NULL AND state = 'open'" },
    { on: ["tenant_id", "skill_key", "state"], where: "deleted_at IS NULL" },
    { on: ["tenant_id", "specialist", "opened_at"], where: "deleted_at IS NULL" },
  ])
