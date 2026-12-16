import { model } from "@medusajs/framework/utils"

/** When a person last opened a conversation (unread = visible messages from others after this time). */
export const HelpdeskReadState = model.define("foulad_helpdesk_read_state", {
  id: model.id({ prefix: "hrs" }).primaryKey(),
  conversation_id: model.text().index(),
  user_id: model.text().index(),
  read_at: model.dateTime(),
})
