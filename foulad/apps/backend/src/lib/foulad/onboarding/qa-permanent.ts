import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { FouladError } from "../errors"

/**
 * Designated PERMANENT QA businesses (owner, 2026-11-30): test businesses that other teams and apps rely on. No
 * automated or QA path may suspend, close, expire or revoke them, or their verification or credentials. Matching is by
 * id where it is known, otherwise by handle.
 *
 * Changing this list needs the owner's approval (foulad/docs/release-and-qa-runbook.md, "Permanent QA businesses").
 * Platform-admin actions in the Admin app are not affected: the owner decides.
 */
export const PERMANENT_QA_BUSINESSES: ReadonlyArray<{ handle: string; id?: string; note: string }> = [
  { handle: "qa-shop", note: "QA storefront and operator fixtures for the production regression" },
  { handle: "qa-market", note: "QA marketplace for the production regression" },
  { handle: "qa-sedra-app-1", id: "ten_01M8H7213HZ8F8QN21A9WFA61M", note: "Sedra-App QA business (owner qa-sedra-app-applicant-2@example.com)" },
]

export const PERMANENT_QA_REASON = "permanent_qa_business"

/** The permanent-list entry for a business, or null. */
export function permanentQaEntry(t: { id?: string | null; handle?: string | null } | null | undefined) {
  if (!t) return null
  return PERMANENT_QA_BUSINESSES.find((p) => (p.id ? p.id === t.id : p.handle === t.handle)) ?? null
}
export const isPermanentQaBusiness = (t: { id?: string | null; handle?: string | null } | null | undefined) => permanentQaEntry(t) !== null

/** Records a refused action on a permanent QA business (audit log and server log). Never throws. */
export async function logPermanentQaRefusal(c: any, t: { id?: string | null; handle?: string | null }, action: string, actor: string, extra: Record<string, unknown> = {}) {
  const detail = { tenant_id: t.id ?? null, handle: t.handle ?? null, action, actor, reason: PERMANENT_QA_REASON, ...extra }
  try { c.resolve(ContainerRegistrationKeys.LOGGER)?.warn?.(`[sedra] refused ${action} on permanent QA business ${t.handle ?? t.id} (${actor})`) } catch {}
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "system", actor_id: actor, tenant_id: t.id ?? null, capability: "qa.permanent_business.refused", action_class: "sensitive", status: "denied", channel: "app.qa", input_redacted: detail as any, result_summary: null, duration_ms: 0 })
  } catch {}
  return detail
}

/**
 * Logs a refusal only once per key (e.g. the daily expiry job: once per business and licence date, not every day).
 * Returns false when it was already logged.
 */
export async function logPermanentQaRefusalOnce(c: any, t: { id?: string | null; handle?: string | null }, action: string, actor: string, key: string) {
  try {
    const prior = await c.resolve(AGENT_GOVERNANCE_MODULE).listAuditLogs({ tenant_id: t.id ?? null, capability: "qa.permanent_business.refused" }, { take: 200, order: { created_at: "DESC" } })
    if ((prior ?? []).some((a: any) => a?.input_redacted?.action === action && a?.input_redacted?.once_key === key)) return false
  } catch {}
  await logPermanentQaRefusal(c, t, action, actor, { once_key: key })
  return true
}

/** Throws forbidden (reason permanent_qa_business) after logging, when `t` is a permanent QA business. */
export async function assertNotPermanentQa(c: any, t: { id?: string | null; handle?: string | null }, action: string, actor: string) {
  if (!isPermanentQaBusiness(t)) return
  await logPermanentQaRefusal(c, t, action, actor)
  throw new FouladError("forbidden", `${t.handle ?? t.id} is a permanent QA business; ${action} is not allowed here`, { reason: PERMANENT_QA_REASON })
}
