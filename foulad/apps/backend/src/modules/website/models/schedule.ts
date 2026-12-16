import { model } from "@medusajs/framework/utils"

/**
 * A scheduled website publish (for example a theme switch at a chosen time). Scheduling is the approval: the owner
 * approves one frozen snapshot of the draft (config, theme and revision). At run_at the job publishes that snapshot as
 * an ordinary version only if the draft is still exactly that snapshot; any edit voids it (state "void"). At most one
 * schedule per business is "scheduled" at a time.
 */
export const WebsiteSchedule = model.define("foulad_website_schedule", {
  id: model.id({ prefix: "wsch" }).primaryKey(),
  tenant_id: model.text().index(),
  run_at: model.dateTime().index(),
  /** scheduled | published | void | cancelled | failed */
  state: model.text().default("scheduled"),
  draft_revision: model.text(),
  theme_id: model.text(),
  theme_version: model.number(),
  config: model.json(),
  note: model.text().nullable(),
  scheduled_by: model.text(),
  /** The app's idempotency key for the scheduling request (a retry returns the same schedule). */
  idempotency_key: model.text().nullable(),
  cancelled_by: model.text().nullable(),
  published_version: model.number().nullable(),
  /** { reason, at } when void or failed. */
  outcome: model.json().nullable(),
}).indexes([{ on: ["tenant_id"], unique: true, where: "state = 'scheduled' AND deleted_at IS NULL" }])
