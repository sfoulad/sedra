import { model } from "@medusajs/framework/utils"

/** APNs device token registered by a signed-in app user. */
export const PushDevice = model.define("foulad_push_device", {
  id: model.id({ prefix: "push" }).primaryKey(),
  user_id: model.text().index(),
  /** The app session that registered this token. The token stops receiving pushes when that session is revoked or expires. Null on rows registered before this column existed. */
  session_id: model.text().index().nullable(),
  platform: model.enum(["ios"]).default("ios"),
  token: model.text().unique(),
  environment: model.enum(["sandbox", "production"]).default("production"),
  app_version: model.text().nullable(),
  enabled: model.boolean().default(true),
  last_seen_at: model.dateTime().nullable(),
})
