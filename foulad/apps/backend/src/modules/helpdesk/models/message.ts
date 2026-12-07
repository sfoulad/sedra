import { model } from "@medusajs/framework/utils"

/** A message in a Helpdesk conversation. visibility: public, internal (business notes), sedra_internal (Sedra notes). */
export const HelpdeskMessage = model.define("foulad_helpdesk_message", {
  id: model.id({ prefix: "msg" }).primaryKey(),
  conversation_id: model.text().index(),
  tenant_id: model.text().index(),
  sender_party: model.enum(["business", "sedra", "customer", "system"]),
  sender_type: model.enum(["person", "specialist", "customer", "sedra", "system"]),
  sender_id: model.text().nullable(),
  sender_name: model.text().nullable(),
  origin: model.enum(["human", "ai", "system"]).default("human"),
  visibility: model.enum(["public", "internal", "sedra_internal", "draft"]).default("public"),
  text: model.text(),
  attachment_ids: model.json().nullable(),
  edited_at: model.dateTime().nullable(),
  original_text: model.text().nullable(),
  deleted: model.boolean().default(false),
  /** Idempotency key of the send request (Sedra administration path; app and MCP use the pipeline ledger). */
  idempotency_key: model.text().nullable(),
})
