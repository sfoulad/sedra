import { ROLE_RANK, hasScope, readOnlyCredential, type Actor } from "./authz"
import type { Capability } from "./registry"

/**
 * Sedra MCP is a merchant-facing capability only (ADR 0015, foulad/docs/adr/0015-mcp-merchant-only.md).
 *
 * Every request authenticated by an API client or AI connection credential (sdr_ai_, sdr_int_ and legacy fos_ keys,
 * which is what every OAuth grant of the MCP gateway carries), and every request on the MCP channel, is evaluated
 * with this actor: the business memberships of the credential and nothing else. Platform administration powers are
 * never carried, whoever created or authorized the credential. Platform administration stays in Sedra's
 * administration interfaces (/sedra/app/admin/*, /admin/*), which refuse these credentials.
 */
export function merchantOnlyActor(actor: Actor): Actor {
  const { qaReviewer: _qaReviewer, ...rest } = actor as Actor & { qaReviewer?: unknown }
  return { ...rest, platformAdmin: false }
}

/** Whether this request must be evaluated merchant-only: any machine credential, and anything on the MCP channel. */
export const mustBeMerchantOnly = (actor: Pick<Actor, "type">, channel?: string | null) =>
  actor.type !== "user" || String(channel ?? "").split(".")[0] === "mcp"

/** API client and AI connection credentials (never accepted by the Sedra app API or the administration API). */
export const looksLikeApiCredential = (authorization?: string | string[] | null) =>
  /^(fos|sdr)_(ai|int)_/.test(String(Array.isArray(authorization) ? authorization[0] : authorization ?? "").replace(/^Bearer\s+/i, "").trim())

/**
 * Capabilities that exist for this actor at all. Platform-only capabilities are not even described to a
 * merchant-only actor (they are refused with 403 if invoked, in the pipeline).
 */
export function offeredTo(actor: Actor, cap: Pick<Capability, "platformOnly">) {
  return !(cap.platformOnly && !actor.platformAdmin)
}

/**
 * A capability that needs a business permission (people hold those per person; machines never do, permissions.ts
 * hasPermission) and grants machines neither `machineAccess` nor a `humanApproval` proposal path. The pipeline refuses
 * every machine call to it with 403 missing_permission, so it is not offered to credentials at all (ADR 0015: the tool
 * list does not include tools the connection always refuses). Never widens anything: people are unaffected.
 */
export const machineRefused = (cap: Pick<Capability, "permission" | "machineAccess" | "humanApproval">) => !!cap.permission && !cap.machineAccess && !cap.humanApproval

/**
 * Tools that machineRefused would hide but that are already in the published MCP tool baseline
 * (tools/e2e/mcp-tools-baseline.json). Removing a published tool is a breaking change under the additive-only rule, so
 * they stay listed; they remain refused when called (403 missing_permission) and are classified as people-only.
 * Hiding one needs an owner decision and a baseline change. Add nothing here without that decision.
 */
export const LISTED_THOUGH_REFUSED: ReadonlySet<string> = new Set(["customers.notes.update"])
/** True for a machine-refused capability that stays listed only for baseline compatibility. */
export const listedThoughRefused = (cap: Partial<Pick<Capability, "name" | "permission" | "machineAccess" | "humanApproval">>) =>
  !!cap.name && LISTED_THOUGH_REFUSED.has(cap.name) && machineRefused({ permission: cap.permission, machineAccess: cap.machineAccess, humanApproval: cap.humanApproval })

/**
 * The role a credential needs for a capability: `minRole`, or the higher `machineMinRole` that a machineAccess capability
 * sets for non-user actors (pipeline.ts refuses a lower role with tenant_forbidden). Only narrows what is listed.
 */
export const machineRoleFloor = (actor: Pick<Actor, "type">, cap: Pick<Capability, "minRole"> & Partial<Pick<Capability, "action" | "machineAccess" | "machineMinRole">>) =>
{
  const declared = actor.type !== "user" && cap.machineAccess && cap.machineMinRole && ROLE_RANK[cap.machineMinRole] > ROLE_RANK[cap.minRole] ? cap.machineMinRole : cap.minRole
  // A credential never changes anything from the viewer role (pipeline.ts).
  return actor.type === "api_client" && cap.action && cap.action !== "read" && ROLE_RANK[declared] < ROLE_RANK.operator ? "operator" as const : declared
}

/**
 * "usable" in the capability catalog (and so in the MCP tool list): the credential holds the scope, the capability
 * is not reserved for people or platform administrators, is not one that needs a people permission machines never hold (machineRefused), and for a business capability at least one of the
 * credential's businesses grants the minimum role (vendor seats only for vendor-aware capabilities). The pipeline
 * still checks the exact business, role, permission and module on every call.
 */
export function usableBy(actor: Actor, cap: Pick<Capability, "scope" | "humanOnly" | "platformOnly" | "tenantScoped" | "minRole" | "vendorAware"> & Partial<Pick<Capability, "name" | "action" | "permission" | "machineAccess" | "machineMinRole" | "humanApproval">>) {
  if (!offeredTo(actor, cap)) return false
  if (!hasScope(actor, cap.scope)) return false
  if (cap.action && cap.action !== "read" && readOnlyCredential(actor)) return false
  if (cap.humanOnly && actor.type !== "user") return false
  if (actor.type !== "user" && machineRefused(cap) && !LISTED_THOUGH_REFUSED.has(cap.name ?? "")) return false
  if (!cap.tenantScoped || actor.platformAdmin) return true
  const floor = machineRoleFloor(actor, cap)
  return Object.entries(actor.memberships ?? {}).some(
    ([tenantId, role]) => ROLE_RANK[role] >= ROLE_RANK[floor] && (cap.vendorAware || !actor.vendorScopes?.[tenantId])
  )
}
