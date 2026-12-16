import type { MedusaContainer } from "@medusajs/framework/types"
import { AUDIT_CREATED_AT_INDEX, ensureAuditLogCreatedAtIndex } from "../lib/foulad/audit-log-index"

/**
 * Run-once (on deploy): builds the foulad_audit_log created_at index WITHOUT blocking audit writes
 * (CREATE INDEX CONCURRENTLY on its own autocommit connection, lock_timeout 5 s, statement_timeout 15 min).
 * Migration scripts run outside a transaction (Medusa's MigrationScriptsMigrator calls the script with the container;
 * only the module migrations are transactional). Catches every error and never fails a deploy: on failure any INVALID
 * leftover is dropped and a warning is logged; the overview works without the index, only slower. To retry later:
 *   npx medusa exec ./src/scripts/audit-log-index.ts
 * See lib/foulad/audit-log-index.ts for why the index is not declared in the model.
 */
export default async function auditLogCreatedAtIndex({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    const r = await ensureAuditLogCreatedAtIndex(container)
    const line = `[sedra] audit log index ${AUDIT_CREATED_AT_INDEX}: ${JSON.stringify(r)}`
    if (r.status === "failed") log.warn(`${line} (deploy continues; retry with: npx medusa exec ./src/scripts/audit-log-index.ts)`)
    else log.info(line)
  } catch (e: any) {
    log.warn(`[sedra] audit log index skipped: ${e?.message ?? e} (deploy continues)`)
  }
}
