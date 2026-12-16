import { model } from "@medusajs/framework/utils"

/**
 * A business's configuration of one Living Workforce skill (lib/foulad/workforce): whether it runs, its merchant
 * parameters (validated against the skill's schema) and the engine's schedule for it. One row per business and skill.
 * `next_run_at` is the schedule or deadline trigger; the engine claims a due row with a compare-and-set on it, so
 * parallel workers never evaluate the same scheduled slot twice.
 */
export const WorkforceSkillSetting = model
  .define("foulad_workforce_skill", {
    id: model.id({ prefix: "wfsk" }).primaryKey(),
    tenant_id: model.text(),
    skill_key: model.text(),
    enabled: model.boolean().default(false),
    params: model.json().nullable(),
    version: model.number().default(1),
    next_run_at: model.dateTime().nullable(),
    last_run_at: model.dateTime().nullable(),
    updated_by: model.text().nullable(),
  })
  .indexes([
    { name: "IDX_foulad_workforce_skill_key", on: ["tenant_id", "skill_key"], unique: true, where: "deleted_at IS NULL" },
    { on: ["enabled", "next_run_at"], where: "deleted_at IS NULL" },
  ])
