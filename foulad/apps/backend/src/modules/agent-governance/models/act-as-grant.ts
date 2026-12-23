import { model } from "@medusajs/framework/utils"

/**
 * "Act as Business": an explicit, audited, time-limited grant that lets a platform administrator work inside one
 * business at manager level without becoming a member (docs/contracts/act-as-business.md). A grant is never deleted:
 * it is ended (ended_at) or simply expires (expires_at).
 */
export const ActAsGrant = model.define("foulad_act_as_grant", {
  id: model.id({ prefix: "aag" }).primaryKey(),
  user_id: model.text().index(),
  tenant_id: model.text().index(),
  /** The app session the grant was started from. A grant is usable only from that session; null (rows from before this column) is never usable. */
  session_id: model.text().nullable(),
  reason: model.text(),
  role: model.text().default("manager"),
  expires_at: model.dateTime(),
  ended_at: model.dateTime().nullable(),
  ended_by: model.text().nullable(),
  end_reason: model.text().nullable(),
})
