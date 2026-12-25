import { ROLE_RANK, hasScope, type Actor, type Role, type Scope } from "./authz"
import { listCapabilities, isCapabilityEnabled, type Capability } from "./registry"
import { machineRefused, offeredTo, usableBy } from "./merchant-only"
import { moduleOfCapability } from "./business-modules"
import { CAPABILITY_EXEMPT, COVERAGE_NOTES } from "./mcp-coverage"

/**
 * Reconciliation of the capability registry, the capability catalog a credential sees (`usable`), and the tool list the
 * MCP gateway exposes (apps/mcp-gateway/src/tools.ts mcpCapabilities + index.ts GATEWAY_TOOLS). Pure and deterministic:
 * no database, no network. Used by __tests__/mcp-capability-reconciliation.unit.spec.ts, which asserts invariants instead
 * of counts, and by the generated docs.
 *
 *   registry            every defineCapability()
 *   enabled             release flag on (registry.ts isCapabilityEnabled)
 *   offered             enabled and not platform-only for this actor (what GET /sedra/agent/capabilities describes)
 *   usable              offered and usableBy(actor): scope held, not people-only, no people permission needed, role reached
 *   exposed tools       the gateway's two session tools + one tool per usable capability (dots become underscores)
 *   unavailable         offered but not usable, each with exactly one class and the rule that decides it
 */

/** Session tools that the MCP gateway adds itself (apps/mcp-gateway/src/index.ts GATEWAY_TOOLS). Not capabilities. */
export const GATEWAY_META_TOOLS = ["select_business", "current_business"] as const

/** MCP tool name of a capability (same rule as apps/mcp-gateway/src/tools.ts toolName). */
export const toolNameOf = (capability: string) => capability.replace(/\./g, "_")

export type UnavailableClass = "human_only" | "platform_only" | "missing_permission" | "subscription_restriction" | "feature_disabled" | "mcp_gap"

export const CLASS_LABEL: Record<UnavailableClass, string> = {
  human_only: "intentionally human-only",
  platform_only: "platform-only",
  missing_permission: "missing permission (role or scope)",
  subscription_restriction: "subscription restriction",
  feature_disabled: "feature disabled",
  mcp_gap: "genuine MCP implementation gap",
}

export type Verdict = { class: UnavailableClass; rule: string; detail: string }

/**
 * Why `cap` is not usable by `actor`, or null when it is. The checks run in the order of usableBy / the pipeline, so
 * each capability gets exactly one class (the first rule that refuses it).
 */
export function whyUnavailable(actor: Actor, cap: Capability<any>, env: NodeJS.ProcessEnv = process.env): Verdict | null {
  if (cap.platformOnly && !actor.platformAdmin) return { class: "platform_only", rule: "registry.platformOnly; merchant-only.ts offeredTo; pipeline.ts platform check", detail: "Platform administration data; never described to merchant or AI credentials" }
  if (!isCapabilityEnabled(cap, env)) return { class: "feature_disabled", rule: "registry.feature; registry.ts isCapabilityEnabled; pipeline.ts feature_disabled", detail: `Release flag ${cap.feature} is off` }
  if (cap.humanOnly && actor.type !== "user") {
    const why = cap.mcpExempt ?? CAPABILITY_EXEMPT[cap.name] ?? COVERAGE_NOTES[cap.name]
    // A people-only capability without a documented reason is a gap in the MCP contract, not a decision.
    return why
      ? { class: "human_only", rule: "registry.humanOnly (pipeline.ts reserved for signed-in humans; merchant-only.ts usableBy)", detail: why }
      : { class: "mcp_gap", rule: "registry.humanOnly without a documented exemption (mcp-coverage.ts)", detail: "No reason recorded" }
  }
  if (!hasScope(actor, cap.scope)) return { class: "missing_permission", rule: `scope ${cap.scope} is not part of this access level (ai-authorization.ts presetScopes; payments:sensitive is never granted to assistants)`, detail: `Needs scope ${cap.scope}` }
  if (cap.tenantScoped && !actor.platformAdmin) {
    const reached = Object.values(actor.memberships ?? {}).some((r: Role) => ROLE_RANK[r] >= ROLE_RANK[cap.minRole])
    if (!reached) return { class: "missing_permission", rule: `minimum role ${cap.minRole} is above the role of this connection (ai-connections.ts ACCESS)`, detail: `Needs role ${cap.minRole}` }
  }
  if (actor.type !== "user" && machineRefused(cap)) return { class: "missing_permission", rule: `people permission ${cap.permission} (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval)`, detail: `Needs the business permission ${cap.permission}` }
  return null
}

const isApproval = (c: Capability<any>) => c.action === "sensitive" || !!c.humanApproval

export function reconcile(actor: Actor, env: NodeJS.ProcessEnv = process.env) {
  const registry = listCapabilities()
  const enabled = registry.filter((c) => isCapabilityEnabled(c, env))
  const offered = enabled.filter((c) => offeredTo(actor, c))
  const usable = offered.filter((c) => usableBy(actor, c))
  const usableNames = new Set(usable.map((c) => c.name))
  const unavailable = offered.filter((c) => !usableNames.has(c.name)).map((c) => ({ cap: c, verdict: whyUnavailable(actor, c, env) }))
  // Not offered at all (not counted in "registered" by the live catalog): platform-only and flagged off.
  const unoffered = registry.filter((c) => !offered.includes(c)).map((c) => ({ cap: c, verdict: whyUnavailable(actor, c, env) }))
  const tools = [...GATEWAY_META_TOOLS.map((n) => ({ tool: n as string, capability: null as string | null })), ...usable.map((c) => ({ tool: toolNameOf(c.name), capability: c.name as string | null }))]
  return {
    registry, enabled, offered, usable, unavailable, unoffered, tools,
    approvalGated: usable.filter(isApproval),
    /** Usable capabilities whose calls can still be refused per business (module, plan feature, ai_integrations): not knowable from the credential. */
    moduleGated: usable.filter((c) => !!moduleOfCapability(c.name)),
    planGated: usable.filter((c) => !!c.planFeature),
    flagged: registry.filter((c) => !!c.feature),
  }
}

/** The actor behind an OAuth "Assistant" or "Read only" connection of one business (ai-connections.ts ACCESS). */
export function connectionActor(scopes: readonly Scope[], role: Role, tenantId = "ten_reconcile"): Actor {
  return { type: "api_client", id: "apik_reconcile", scopes: [...scopes], platformAdmin: false, memberships: { [tenantId]: role } }
}
