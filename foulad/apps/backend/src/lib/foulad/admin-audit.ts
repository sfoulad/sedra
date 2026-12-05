import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { redactDeep } from "./redact"
import type { Actor } from "./authz"

/** Audit record for platform-administration actions taken outside the capability pipeline. */
export async function audit(container: any, actor: Actor, tenantId: string | null, action: string, actionClass: "read" | "write" | "sensitive", input: unknown, result: unknown) {
  try {
    await container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: actor.type, actor_id: actor.id, tenant_id: tenantId, capability: action, action_class: actionClass,
      status: "success", channel: `${actor.context === "merchant" ? "app.merchant" : "app"}${actor.qaSession ? ".qa" : ""}`, input_redacted: redactDeep(input) as any, result_summary: redactDeep(result) as any, duration_ms: 0,
    })
  } catch (e: any) {
    try { container.resolve("logger")?.error?.(`[sedra] admin audit write failed: ${e?.message ?? e}`) } catch { /* no logger */ }
  }
}
