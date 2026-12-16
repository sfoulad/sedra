import { model } from "@medusajs/framework/utils"

/** Business Workspace settings (one row per business): review cadence and retention of history. */
export const WorkspaceSettings = model.define("foulad_business_workspace_settings", {
  id: model.id({ prefix: "bws" }).primaryKey(),
  tenant_id: model.text().unique(),
  review_cadence: model.enum(["weekly", "monthly", "off"]).default("weekly"),
  /** Superseded and archived memory, closed tasks and old activity older than this are deleted; null keeps forever. */
  retention_days: model.number().nullable(),
  updated_by: model.text().nullable(),
  /** Living Office personalisation: { specialists: { [key]: { display_name?, palette? } }, seasonal_decorations? }. */
  office: model.json().nullable(),
})
