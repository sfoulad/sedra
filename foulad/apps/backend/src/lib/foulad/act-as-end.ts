import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { sanitizedReason } from "./push-devices"

/**
 * Act as Business: a grant ends with the session it was started from (docs/contracts/act-as-business.md). The grant is
 * bound to that session (foulad_act_as_grant.session_id; applyActAs refuses any other session), and it is also ended
 * explicitly wherever sessions end, so no state is left open: sign-out, sign-out everywhere, revoking one session,
 * refresh-token reuse, a phone-number change and an administrator's session revoke (account recovery). Independent of
 * SEDRA_ACT_AS_ENABLED (ending is always safe).
 *
 * Idempotent and race-safe: one `UPDATE ... WHERE ended_at IS NULL ... RETURNING`, and only the rows it returns are
 * audited, so a grant is ended and audited exactly once however many paths run. Never throws by default (a sign-out must
 * not be blocked); failures are logged with a sanitized reason, and `{ strict: true }` rethrows so the administrator's
 * revoke can surface it. Returns how many grants this call ended.
 */
export type EndReason = "signed_out" | "sessions_revoked" | "session_revoked" | "ended"
type Opts = { strict?: boolean }
type Where = { userId?: string; sessionIds?: string[]; ids?: string[] }

export async function endOpenActAsGrants(c: any, where: Where, endedBy: string, reason: EndReason, opts: Opts = {}): Promise<{ id: string; tenant_id: string }[]> {
  const conds: string[] = ['"ended_at" is null', '"deleted_at" is null', '"expires_at" > now()']
  const params: any[] = []
  if (where.userId) { conds.push('"user_id" = ?'); params.push(where.userId) }
  if (where.sessionIds) {
    const ids = [...new Set(where.sessionIds)].filter(Boolean)
    if (!ids.length) return []
    conds.push(`"session_id" in (${ids.map(() => "?").join(",")})`); params.push(...ids)
  }
  if (where.ids) {
    if (!where.ids.length) return []
    conds.push(`"id" in (${where.ids.map(() => "?").join(",")})`); params.push(...where.ids)
  }
  if (conds.length === 3) return []
  let rows: { id: string; tenant_id: string }[] = []
  try {
    const pg: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const res = await pg.raw(`update "foulad_act_as_grant" set "ended_at" = now(), "ended_by" = ?, "end_reason" = ?, "updated_at" = now() where ${conds.join(" and ")} returning "id", "tenant_id"`, [endedBy, reason, ...params])
    rows = res?.rows ?? []
    const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
    for (const g of rows) {
      await gov.createAuditLogs({ actor_type: "user", actor_id: endedBy, tenant_id: g.tenant_id, capability: "platform.act_as.end", action_class: "sensitive", status: "success", channel: "admin", input_redacted: null, result_summary: { grant_id: g.id, end_reason: reason }, duration_ms: 0 })
    }
    return rows
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] ending act-as grants failed: ${sanitizedReason(e)}`) } catch { /* no logger */ }
    if (opts.strict) {
      // Strict callers retry: a grant must not stay ended without its audit row, so reopen what this call ended.
      if (rows.length) {
        try { await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update "foulad_act_as_grant" set "ended_at" = null, "ended_by" = null, "end_reason" = null where "id" in (${rows.map(() => "?").join(",")})`, rows.map((r) => r.id)) } catch { /* the retry still finds it ended and the log above names the failure */ }
      }
      throw e
    }
    return rows
  }
}

/** Every open grant of the person (sign-out, sign-out everywhere, administrator revoke). */
export async function endActAsGrantsForUser(c: any, userId: string, endedBy: string, reason: "signed_out" | "sessions_revoked", opts: Opts = {}) {
  return (await endOpenActAsGrants(c, { userId }, endedBy, reason, opts)).length
}

/** Grants started from these sessions (revoking one session, refresh-token reuse, phone-number change, revoke-all keeping one). */
export async function endActAsGrantsForSessions(c: any, sessionIds: string[], endedBy: string, opts: Opts = {}) {
  return (await endOpenActAsGrants(c, { sessionIds }, endedBy, "session_revoked", opts)).length
}
