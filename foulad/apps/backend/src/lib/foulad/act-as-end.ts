import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"

/**
 * Act as Business: signing out ends the administrator's grants (docs/contracts/act-as-business.md). A grant belongs to
 * the person, not to one session, so it must not outlive their sign-out, a sign-out everywhere or an administrator's
 * session revoke (account recovery): a later sign-in would otherwise pick the 30 minute grant up again. Independent of
 * SEDRA_ACT_AS_ENABLED (ending is always safe). Never throws, so it cannot block a sign-out. Returns how many were ended.
 */
export async function endActAsGrantsForUser(c: any, userId: string, endedBy: string, reason: "signed_out" | "sessions_revoked") {
  try {
    const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
    const open = (await gov.listActAsGrants({ user_id: userId, ended_at: null }, { take: 100 })).filter((g: any) => new Date(g.expires_at).getTime() > Date.now())
    if (!open.length) return 0
    const now = new Date()
    await gov.updateActAsGrants(open.map((g: any) => ({ id: g.id, ended_at: now, ended_by: endedBy, end_reason: reason })))
    for (const g of open) {
      await gov.createAuditLogs({ actor_type: "user", actor_id: endedBy, tenant_id: g.tenant_id, capability: "platform.act_as.end", action_class: "sensitive", status: "success", channel: "admin", input_redacted: null, result_summary: { grant_id: g.id, end_reason: reason }, duration_ms: 0 })
    }
    return open.length
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] ending act-as grants failed: ${e?.message ?? e}`) } catch { /* no logger */ }
    return 0
  }
}
