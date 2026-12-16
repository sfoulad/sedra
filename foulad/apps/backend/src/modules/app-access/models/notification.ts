import { model } from "@medusajs/framework/utils"

/** In-app notification inbox entry. Written for every notification, whether or not a push was delivered. */
export const AppNotification = model
  .define("foulad_app_notification", {
    id: model.id({ prefix: "ntf" }).primaryKey(),
    // No single-column index: the composite (user_id, read_at) index below serves every user_id lookup.
    user_id: model.text(),
    tenant_id: model.text().index().nullable(),
    type: model.text().index(),
    title: model.text(),
    body: model.text(),
    data: model.json().nullable(),
    push_status: model.enum(["sent", "no_device", "not_configured", "failed"]).default("no_device"),
    read_at: model.dateTime().nullable(),
    /** Grouping key: the sending specialist (null = Sedra itself, shown as group "general"). Mirrors data.specialist. */
    specialist: model.text().nullable(),
    /** Prominence (docs/notifications.md): derived from the type in notifyUsers unless the caller overrides it. */
    severity: model.enum(["info", "warning", "critical"]).default("info"),
    requires_action: model.boolean().default(false),
    /** Set when the underlying approval or decision is resolved; requires_action is cleared at the same time. */
    action_resolved_at: model.dateTime().nullable(),
    /** Internal reference to the pending decision (e.g. "approval:apr_..."), used to clear requires_action. Not returned. */
    action_ref: model.text().nullable(),
  })
  .indexes([
    // Inbox summary and unread counts: one user's unread rows.
    { on: ["user_id", "read_at"] },
    // Clearing requires_action when a decision is resolved.
    { on: ["action_ref"], where: "action_ref IS NOT NULL" },
  ])
