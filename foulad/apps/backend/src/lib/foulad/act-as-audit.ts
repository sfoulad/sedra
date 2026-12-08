import type { Actor } from "./authz"

/** Adds the grant to an audit row written while acting: result_summary.act_as_grant (merged) and channel "act_as". */
export function tagActAs<T extends Record<string, any>>(actor: Actor, row: T): T {
  if (!actor.actingAs) return row
  const rs = row.result_summary
  const merged = rs && typeof rs === "object" && !Array.isArray(rs) ? { ...rs, act_as_grant: actor.actingAs.grantId } : rs == null ? { act_as_grant: actor.actingAs.grantId } : { value: rs, act_as_grant: actor.actingAs.grantId }
  return { ...row, channel: "act_as", result_summary: merged }
}

/** True when this actor is acting in this business (per-user permission overrides are not applied to it). */
export const isActingIn = (actor: Actor, tenantId: string) => actor.actingAs?.tenantId === tenantId
