import { generateEntityId } from "@medusajs/framework/utils"

/**
 * Audit row written by an owner-approved run-once script INSIDE the caller's transaction (`trx` is a knex
 * transaction), so the change and its audit row are committed together or not at all. Same table and columns as
 * AgentGovernance.createAuditLogs; append-only (an insert, never an update).
 */
export type MigrationAuditRow = {
  actor_id: string
  tenant_id: string | null
  capability: string
  action_class: "read" | "write" | "sensitive"
  channel: string
  input_redacted: Record<string, unknown>
  result_summary: Record<string, unknown>
}

export type AuditInserter = (trx: any, row: MigrationAuditRow) => Promise<void>

export const insertMigrationAudit: AuditInserter = async (trx, row) => {
  await trx.raw(
    `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, duration_ms)
     values (?, 'system', ?, ?, ?, ?, 'success', ?, ?::jsonb, ?::jsonb, 0)`,
    [generateEntityId(undefined, "aud"), row.actor_id, row.tenant_id, row.capability, row.action_class, row.channel, JSON.stringify(row.input_redacted), JSON.stringify(row.result_summary)]
  )
}
