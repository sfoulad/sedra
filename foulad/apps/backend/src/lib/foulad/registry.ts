import { z } from "zod"
import { featureEnabled } from "./feature-flags"
import type { Actor, Role, Scope } from "./authz"
import { APPROVAL_POLICIES } from "./approval-policy"

export type ActionClass = "read" | "write" | "sensitive"

/**
 * What a non-person identity (AI assistant, integration, device, workflow or native-AI actor) may do with a capability.
 * People keep the behaviour of the legacy flags (`action: "sensitive"`, `humanApproval`): a policy never narrows a person.
 *  - direct         executes now (audited, idempotent); an input-dependent part may still need approval (`apiClientApproval`)
 *  - approval       only creates an approval request; a person decides in the Sedra app
 *  - human_only     never offered to a machine: people do it in the app (refused to every non-person)
 *  - prohibited_ai  no AI identity of any kind may run or propose it, whatever scope or flag a connection holds
 * Class "confirm" (a second call with a server-bound token) is NOT part of this type: it waits for an owner decision.
 */
export type ApprovalClass = "direct" | "approval" | "human_only" | "prohibited_ai"
/** Why a capability sits where it does; CI floors (approval-policy-floor.unit.spec.ts) read these tags. */
export type RiskTag = "money" | "ledger" | "billing" | "destructive" | "publish" | "external_comm" | "pii_change" | "consent" | "privilege" | "declaration"
export type ApprovalPolicy = { class: ApprovalClass; tags: readonly RiskTag[]; reason: string }

export type CapabilityContext = {
  container: any
  actor: Actor
  tenantId: string | null
  /** Set when the actor holds a marketplace vendor seat in this tenant; handlers must filter to it. */
  vendorId: string | null
  /**
   * "sedra_ai": Sedra's native AI execution; "workflow": the Living Workforce engine's specialist actors. Both are
   * server-side only and never reachable from a client request.
   */
  channel: "mcp" | "rest" | "admin" | "device" | "app" | "test" | "sedra_ai" | "workflow"
  requestId: string
  /** The caller's idempotency key for writes (also stored by handlers that keep their own ledger). */
  idempotencyKey?: string | null
  /** Set only by the pipeline when it executes an approved request (decideApproval); never derived from caller input. */
  approvedExecution?: { approvalId: string } | null
}

export type Capability<I extends z.ZodTypeAny = z.ZodTypeAny> = {
  /** Stable dotted name, e.g. "catalog.products.create". */
  name: string
  title: string
  description: string
  action: ActionClass
  scope: Scope
  /** Minimum tenant role. Ignored for platform-level capabilities. */
  minRole: Role
  /** Whether the capability operates on exactly one tenant. */
  tenantScoped: boolean
  input: I
  /** May run for marketplace vendor seats (handler filters to ctx.vendorId). Default: denied for vendors. */
  vendorAware?: boolean
  /** Business permission required in addition to minRole (owners can grant or withdraw it per member). */
  permission?: import("./permissions").PermissionKey
  /**
   * AI assistants and integrations (which never hold people permissions) may call this capability with their scope
   * and role alone; `permission` still applies to people. The handler limits what a machine can do (Helpdesk: read,
   * and drafts that a person sends). Listed as `machine_access` in the descriptor.
   */
  machineAccess?: boolean
  /**
   * Role floor that applies only to non-user actors (AI assistants, integrations) on a capability that sets
   * `machineAccess`: machines skip the `permission` check, so this role is their gate. People are unaffected (they
   * need `minRole` and the permission). Refused with the same `tenant_forbidden` error as a failed `minRole` check.
   */
  machineMinRole?: Role
  /**
   * Money actions AI may only *request*: for API clients the call creates an approval request (nothing changes);
   * when an authorized person approves it in the Sedra app it runs as that person, with that person's
   * permission check. People call it directly.
   */
  humanApproval?: boolean
  /**
   * Approval for only PART of a capability (for example a variant's price, but not its title). When `when` returns
   * true for a call by an API client (AI assistant or integration), the call only creates an approval request,
   * exactly like a sensitive action; a manager or owner approves it in the Sedra app and it then runs as the
   * requesting client. People call it directly. `when` runs after input validation and must not change anything.
   */
  apiClientApproval?: { reason: string; when: (ctx: CapabilityContext, input: z.infer<I>) => boolean | Promise<boolean> }
  /**
   * Declared approval class for non-person identities (approval-policy.ts holds the reviewed table; every capability that is
   * not a read gets exactly one entry, attached by defineCapability). Resolved in one place, resolveApprovalDecision, which
   * can only add a restriction to the legacy flags above, never remove one. Additive 2026-12-25.
   */
  approvalPolicy?: ApprovalPolicy
  /** Why this capability is not offered to AI assistants / MCP (documented exemption; see mcp-coverage). */
  mcpExempt?: string
  /**
   * Marks a capability that records or changes a customer's consent (marketing or communication consent, terms
   * acceptance). "withdraw_only": its input can only withdraw (the schema accepts `false`/opt-outs, never `true`); giving
   * consent is only ever the customer's own act. Any other capability whose input mentions consent must be humanOnly
   * (enforced by capability-scope-gate.unit.spec.ts). AI can never grant consent.
   */
  consentEffect?: "withdraw_only"
  /** Only human users (app/admin sessions) may call it; never API clients or AI credentials. */
  humanOnly?: boolean
  /** Platform operations data; only platform administrators may call it (never merchant or AI credentials). */
  platformOnly?: boolean
  /**
   * Own rate-limit bucket (per actor) instead of the action class's shared one, for high-volume app traffic such as
   * telemetry that must never use up a person's ordinary write budget. Additive 2026-12-01.
   */
  rateBucket?: { name: string; perMinute: number }
  /**
   * Plan feature (entitlement key without the "features." prefix) that the business's plan must include for this
   * capability's writes and sensitive actions. Reads stay available so a business always keeps its records.
   */
  planFeature?: string
  /** Release flag (feature-flags.ts): while it is off the capability is refused and not listed. */
  feature?: import("./feature-flags").FeatureFlag
  /** Marks outputs that contain merchant/customer-authored text (prompt-injection boundary). */
  returnsUntrustedContent?: boolean
  /** Side-effect-free description of what the call would do (dry-run / approval preview). */
  preview?: (ctx: CapabilityContext, input: z.infer<I>) => Promise<unknown>
  handler: (ctx: CapabilityContext, input: z.infer<I>) => Promise<unknown>
  /**
   * Runs when a person rejects an approval request for this capability, before the request is marked rejected (for
   * example, rejecting a marketplace application). Throwing leaves the request pending. Additive 2026-12-05.
   */
  onReject?: (container: any, approver: Actor, input: z.infer<I>, reason: string | null) => Promise<void>
}

const registry = new Map<string, Capability<any>>()

export function defineCapability<I extends z.ZodTypeAny>(cap: Capability<I>) {
  if (registry.has(cap.name)) throw new Error(`Duplicate capability ${cap.name}`)
  // The reviewed table is the one source of declared classes; an inline policy next to a table entry would be a second source.
  const declared = APPROVAL_POLICIES[cap.name]
  if (declared) {
    if (cap.approvalPolicy) throw new Error(`Capability ${cap.name} declares approvalPolicy inline and in approval-policy.ts`)
    cap.approvalPolicy = declared
  }
  registry.set(cap.name, cap)
  return cap
}

export function getCapability(name: string) {
  return registry.get(name)
}

export function listCapabilities() {
  return [...registry.values()]
}

/** False while the capability's release flag is off: it is then refused (pipeline) and not listed to callers. */
export function isCapabilityEnabled(cap: Capability<any>, env: NodeJS.ProcessEnv = process.env) {
  return !cap.feature || featureEnabled(cap.feature, env)
}

/** The capabilities offered to callers (catalogs, MCP, OpenAPI): those whose release flag is on. */
export function listEnabledCapabilities(env: NodeJS.ProcessEnv = process.env) {
  return listCapabilities().filter((c) => isCapabilityEnabled(c, env))
}

/** Protocol-neutral, machine-readable descriptor (consumed by MCP, OpenAPI, docs). */
export function describeCapability(cap: Capability<any>) {
  // "input" view: fields with defaults are optional for callers.
  const schema = z.toJSONSchema(cap.input, { target: "draft-2020-12", io: "input" }) as any
  delete schema.$schema
  return {
    name: cap.name,
    title: cap.title,
    description: cap.description,
    action: cap.action,
    scope: cap.scope,
    min_role: cap.minRole,
    tenant_scoped: cap.tenantScoped,
    vendor_aware: !!cap.vendorAware,
    human_only: !!cap.humanOnly,
    platform_only: !!cap.platformOnly,
    requires_approval: cap.action === "sensitive" || !!cap.humanApproval,
    // Additive: the declared approval class for non-person identities (see ApprovalClass); absent for reads.
    ...(cap.approvalPolicy ? { approval_class: cap.approvalPolicy.class } : {}),
    ...(cap.humanApproval ? { approval_executes_as: "approver" } : {}),
    // Additive: part-gated capabilities. The call by an assistant or integration may become an approval request (always,
    // or only for some inputs); requires_approval stays false for these, so clients that ignore this field are unchanged.
    ...(cap.apiClientApproval ? { assistant_approval: { reason: cap.apiClientApproval.reason } } : {}),
    ...(cap.permission ? { permission: cap.permission } : {}),
    ...(cap.machineAccess ? { machine_access: true } : {}),
    ...(cap.machineAccess && cap.machineMinRole ? { machine_min_role: cap.machineMinRole } : {}),
    domain: cap.name.split(".")[0],
    requires_idempotency_key: cap.action !== "read",
    supports_dry_run: cap.action !== "read",
    // Additive: true only when the capability implements a real, side-effect-free preview (cap.preview). Every write
    // still accepts dry_run (the pipeline then returns a generic would_invoke echo), so supports_dry_run is unchanged.
    dry_run_preview: cap.action !== "read" && typeof cap.preview === "function",
    returns_untrusted_content: !!cap.returnsUntrustedContent,
    input_schema: schema,
  }
}
