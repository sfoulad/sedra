import { ROLE_RANK, type Actor, type Role, type Scope } from "./authz"
import { scopeAllows } from "./scope-policy"
import { listCapabilities, isCapabilityEnabled, type Capability } from "./registry"
import { LISTED_THOUGH_REFUSED, listedThoughRefused, machineRefused, machineRoleFloor, offeredTo, usableBy } from "./merchant-only"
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
  if (!scopeAllows(actor, cap)) return { class: "missing_permission", rule: `scope ${cap.scope} is not part of this access level (ai-authorization.ts presetScopes; payments:sensitive is never granted to assistants)`, detail: `Needs scope ${cap.scope}` }
  if (cap.tenantScoped && !actor.platformAdmin) {
    const floor = machineRoleFloor(actor, cap)
    const reached = Object.values(actor.memberships ?? {}).some((r: Role) => ROLE_RANK[r] >= ROLE_RANK[floor])
    if (!reached) return { class: "missing_permission", rule: `minimum role ${floor} is above the role of this connection (ai-connections.ts ACCESS${floor !== cap.minRole ? "; registry machineMinRole, pipeline.ts" : ""})`, detail: `Needs role ${floor}` }
  }
  if (actor.type !== "user" && machineRefused(cap) && !LISTED_THOUGH_REFUSED.has(cap.name)) return { class: "missing_permission", rule: `people permission ${cap.permission} (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval)`, detail: `Needs the business permission ${cap.permission}` }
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

/* ------------------------------------------------------------------ owner classification (2026-12-25) */

/**
 * The owner's classes for every merchant capability against MCP, for one connection. Exactly one per capability:
 *  - read_only   usable, a read
 *  - direct      usable, a write that executes directly (a part of it may still need approval: see `note`)
 *  - approval    usable, but a sensitive action or money proposal: it only creates a request a person approves
 *  - disabled    available to this connection but off right now: a release flag (registry.feature) or a runtime gate
 *  - missing     genuine implementation gap (people-only without a documented reason)
 *  - prohibited  intentionally not offered: platform administration, people-only, scope, role or people-permission rule
 * "Fully supported" is a property of a domain (every capability in it is read_only, direct or approval): see domainRollup.
 */
export type McpClass = "read_only" | "direct" | "approval" | "disabled" | "missing" | "prohibited"
export const MCP_CLASS_LABEL: Record<McpClass, string> = {
  read_only: "Read-only", direct: "Direct execution permitted", approval: "Human approval required",
  disabled: "Available but currently disabled", missing: "Missing implementation", prohibited: "Intentionally prohibited",
}

const truthy = (v: unknown) => /^(1|true|on|yes)$/i.test(String(v ?? "").trim())
/**
 * Runtime gates that are off by default and refuse a capability that is otherwise offered. Kept equal to the code that
 * enforces them by the spec (accountingSetupWritesEnabled, bankAllocationEnabled).
 */
export const RUNTIME_GATES: Record<string, { env: string; reason: string }> = {
  "accounting.setup_configure": { env: "SEDRA_ACCOUNTING_SETUP_WRITES", reason: "409 accounting_setup_writes_disabled" },
  "accounting.opening_balances.capture": { env: "SEDRA_ACCOUNTING_SETUP_WRITES", reason: "409 accounting_setup_writes_disabled" },
  "finance.vat.record_payment": { env: "SEDRA_ERP_VAT_PAYMENT_EMITTER", reason: "409 vat_payment_disabled (fail closed, in preview too)" },
  "finance.bank.allocate": { env: "SEDRA_ERP_BANK_ALLOCATION", reason: "bank allocation is beta and off until enabled" },
  "finance.bank.allocation.correct": { env: "SEDRA_ERP_BANK_ALLOCATION", reason: "bank allocation is beta and off until enabled" },
  "finance.bank.allocation.reverse": { env: "SEDRA_ERP_BANK_ALLOCATION", reason: "bank allocation is beta and off until enabled" },
}
export const gateOn = (name: string, env: NodeJS.ProcessEnv = process.env) => { const g = RUNTIME_GATES[name]; return !g || truthy(env[g.env]) }

export type Classification = { class: McpClass; rule: string; gate?: string; note?: string }

export function classifyCapability(actor: Actor, cap: Capability<any>, env: NodeJS.ProcessEnv = process.env): Classification {
  const v = whyUnavailable(actor, cap, env)
  // Listed for baseline compatibility only: the call is always refused, so it is people-only, not usable.
  if (!v && actor.type !== "user" && listedThoughRefused(cap)) {
    return { class: "prohibited", rule: `people permission ${cap.permission} (permissions.ts hasPermission: machines never hold it; no machineAccess or humanApproval)`, note: "Still listed as a tool because it is in the published MCP baseline (removal is a breaking change); every call is refused. Hiding it is an owner decision." }
  }
  if (v) {
    if (v.class === "feature_disabled") return { class: "disabled", rule: v.rule, gate: `release flag ${cap.feature}`, note: v.detail }
    if (v.class === "mcp_gap") return { class: "missing", rule: v.rule, note: v.detail }
    return { class: "prohibited", rule: v.rule, note: v.detail }
  }
  const g = RUNTIME_GATES[cap.name]
  if (g && !gateOn(cap.name, env)) return { class: "disabled", rule: "runtime gate off by default", gate: g.env, note: g.reason }
  if (cap.action === "sensitive" || cap.humanApproval) return { class: "approval", rule: cap.humanApproval ? "registry.humanApproval: AI proposes, the approving person runs it (pipeline.ts proposal)" : "registry.action=sensitive: creates an approval request (pipeline.ts)" }
  // Always-gated part gates (apiClientApproval that is true for every input: campaigns.cancel/retry, quotations convert/send): an
  // assistant never executes them, so they are approvals, not direct writes (finding F11). The declared class decides.
  if (cap.approvalPolicy?.class === "approval") return { class: "approval", rule: `registry.approvalPolicy=approval: AI proposes${cap.apiClientApproval ? `, ${cap.apiClientApproval.reason}` : ""} (approval-policy.ts)` }
  if (cap.action === "read") return { class: "read_only", rule: "registry.action=read" }
  return { class: "direct", rule: "write executes directly (audited, idempotent, dry_run)", ...(cap.apiClientApproval ? { note: `part needs approval: ${cap.apiClientApproval.reason}` } : {}) }
}

/** Every domain with its classes, and whether it is fully supported (nothing prohibited, disabled or missing in it). */
export function domainRollup(rows: Array<{ domain: string; class: McpClass }>) {
  const m = new Map<string, Record<McpClass, number>>()
  for (const r of rows) {
    const c = m.get(r.domain) ?? { read_only: 0, direct: 0, approval: 0, disabled: 0, missing: 0, prohibited: 0 }
    c[r.class]++
    m.set(r.domain, c)
  }
  return [...m].sort(([a], [b]) => a.localeCompare(b)).map(([domain, c]) => ({ domain, ...c, fully_supported: c.disabled + c.missing + c.prohibited === 0 }))
}
