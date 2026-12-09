import { model } from "@medusajs/framework/utils"

/** A Helpdesk conversation (docs/contracts/helpdesk.md). H1: kind business_sedra only. */
export const HelpdeskConversation = model.define("foulad_helpdesk_conversation", {
  id: model.id({ prefix: "cnv" }).primaryKey(),
  kind: model.enum(["customer_business", "business_sedra", "customer_sedra"]),
  tenant_id: model.text().index(),
  customer_id: model.text().nullable(),
  subject: model.text(),
  status: model.enum(["open", "pending", "resolved", "closed"]).default("open"),
  category: model.text(),
  priority: model.enum(["low", "normal", "high", "urgent"]).default("normal"),
  escalated: model.boolean().default(false),
  /** Business-side assignee: person (user id) or specialist (role key); null = unassigned. */
  assignee_type: model.text().nullable(),
  assignee_id: model.text().nullable(),
  /** Sedra-side assignee (platform admin user id); never shown to the business or the customer. */
  sedra_assignee_id: model.text().nullable(),
  links: model.json().nullable(),
  /** Status, assignment, priority and category changes, oldest first (last 200). */
  history: model.json().nullable(),
  created_by_type: model.text(),
  created_by_id: model.text(),
  last_message_at: model.dateTime().index(),
  /** Last public message: what every party may see in the list. */
  last_public_preview: model.text().nullable(),
  last_public_at: model.dateTime().nullable(),
  message_count: model.number().default(0),
  status_changed_at: model.dateTime().nullable(),
  /** Idempotency key of the create request (Sedra administration path; app and MCP use the pipeline ledger). */
  idempotency_key: model.text().nullable(),
})
