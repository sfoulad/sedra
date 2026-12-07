import { model } from "@medusajs/framework/utils"

/** A private Helpdesk attachment (stored in the database, served only to the conversation's parties). */
export const HelpdeskAttachment = model.define("foulad_helpdesk_attachment", {
  id: model.id({ prefix: "att" }).primaryKey(),
  /** The business the uploader acted for; null for Sedra administration uploads. */
  tenant_id: model.text().index().nullable(),
  uploader_party: model.enum(["business", "sedra", "customer"]),
  uploaded_by: model.text(),
  conversation_id: model.text().index().nullable(),
  message_id: model.text().nullable(),
  filename: model.text(),
  content_type: model.text(),
  size: model.number(),
  sha256: model.text(),
  data_base64: model.text(),
})
