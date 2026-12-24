import { generateEntityId } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { redactDeep } from "./redact"
import type { Actor } from "./authz"
import { tagActAs } from "./act-as-audit"

function auditRow(actor: Actor, tenantId: string | null, action: string, actionClass: "read" | "write" | "sensitive", input: unknown, result: unknown) {
  return tagActAs(actor, {
    actor_type: actor.type, actor_id: actor.id, tenant_id: tenantId, capability: action, action_class: actionClass,
    status: "success", channel: `${actor.context === "merchant" ? "app.merchant" : "app"}${actor.qaSession ? ".qa" : ""}`, input_redacted: redactDeep(input) as any, result_summary: redactDeep(result) as any, duration_ms: 0,
  })
}

/** Like audit(), but a failed write throws (use when the audited change must not happen unaudited, for example a kill switch). */
export async function auditStrict(container: any, actor: Actor, tenantId: string | null, action: string, actionClass: "read" | "write" | "sensitive", input: unknown, result: unknown) {
  await container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs(auditRow(actor, tenantId, action, actionClass, input, result))
}

/** Audit record for actions taken outside the capability pipeline; rows written while acting carry the grant (act-as). */
export async function audit(container: any, actor: Actor, tenantId: string | null, action: string, actionClass: "read" | "write" | "sensitive", input: unknown, result: unknown) {
  try {
    await container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs(auditRow(actor, tenantId, action, actionClass, input, result))
  } catch (e: any) {
    try { container.resolve("logger")?.error?.(`[sedra] admin audit write failed: ${String(e?.name ?? "Error")}${e?.code ? `/${String(e.code)}` : ""}`) } catch { /* no logger */ }
  }
}

/** Writes the audit row inside the caller's SQL transaction (knex `trx`), so it commits or rolls back together with the change it records. A failure throws. */
export async function auditInTransaction(trx: any, actor: Actor, tenantId: string | null, action: string, actionClass: "read" | "write" | "sensitive", input: unknown, result: unknown) {
  const r: any = auditRow(actor, tenantId, action, actionClass, input, result)
  await trx.raw(
    `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, duration_ms, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, now(), now())`,
    [generateEntityId(undefined, "aud"), r.actor_type, r.actor_id, r.tenant_id, r.capability, r.action_class, r.status, r.channel, JSON.stringify(r.input_redacted ?? null), JSON.stringify(r.result_summary ?? null), r.duration_ms]
  )
}
