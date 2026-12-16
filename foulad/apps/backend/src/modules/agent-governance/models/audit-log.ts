import { model } from "@medusajs/framework/utils"

/**
 * Append-only record of every capability invocation (AI, integration, device, admin).
 * The created_at index is built CONCURRENTLY by migration-scripts/audit-log-created-at-index.ts and is deliberately
 * not declared here (see lib/foulad/audit-log-index.ts), so module migrations never lock this table to build it.
 */
export const AuditLog = model.define("foulad_audit_log", {
  id: model.id({ prefix: "aud" }).primaryKey(),
  actor_type: model.text(),
  actor_id: model.text().index(),
  tenant_id: model.text().index().nullable(),
  capability: model.text().index(),
  action_class: model.enum(["read", "write", "sensitive"]),
  status: model.enum(["success", "denied", "failed", "pending_approval", "dry_run", "replayed"]),
  channel: model.text().default("api"),
  input_redacted: model.json().nullable(),
  result_summary: model.json().nullable(),
  error: model.text().nullable(),
  request_id: model.text().nullable(),
  idempotency_key: model.text().nullable(),
  duration_ms: model.number().default(0),
})
