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
    try { container.resolve("logger")?.error?.(`[sedra] admin audit write failed: ${e?.message ?? e}`) } catch { /* no logger */ }
  }
}
