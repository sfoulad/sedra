import { z } from "zod"
import { featureEnabled } from "./feature-flags"
import type { Actor, Role, Scope } from "./authz"

export type ActionClass = "read" | "write" | "sensitive"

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
  /** On an approved run of a bound action: the state that matched the reviewed one, so a handler can require it at the write. */
  reviewedContent?: unknown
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
  /**
   * Names under which a caller may send an input key, as { alias: key }. The pipeline renames an alias to the key before
   * validation (any channel), so handlers, stored approvals and replays only ever see the key. The alias is also what the MCP
   * gateway offers instead of the key, for a key whose name the gateway takes for its own request-level argument (reason, ...).
   * The key stays accepted everywhere it is accepted today. Sending both with different values is refused (input_alias_conflict).
   * Published in the descriptor as input_aliases (additive).
   */
  inputAliases?: Record<string, string>
  /**
   * Input keys whose meaning over MCP is carried by the gateway's own request-level argument of the same name (dry_run). The
   * gateway offers its argument and not the key; the call has the same effect (the capability's preview). Published as gateway_inputs.
   */
  gatewayInputs?: string[]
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
   * What the approver reviews that is NOT fixed by the input (a draft revision, a document version, a stored value). The
   * pipeline records its hash with the approval request and refuses the approved run if it differs, so a later edit can
   * never ride on an earlier approval. Return undefined when nothing needs binding for this input. Must not change anything.
   */
  approvalBinding?: (ctx: CapabilityContext, input: z.infer<I>) => Promise<unknown>
  /** Why this capability is not offered to AI assistants / MCP (documented exemption; see mcp-coverage). */
  mcpExempt?: string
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
  /**
   * Binds an approval to what the approver saw: called once when a proposal is stored, it returns the input that is saved
   * with the approval and replayed at execution (for example website.publish records the draft revision and hash).
   * It may refuse the proposal (a stale if_revision). Absent = the input is stored as sent.
   */
  bindProposal?: (ctx: CapabilityContext, input: z.infer<I>) => Promise<z.infer<I>>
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
  // One way to bind an approval per capability: the stored input (bindProposal) or a recorded state hash (approvalBinding).
  if (cap.bindProposal && cap.approvalBinding) throw new Error(`Capability ${cap.name} declares both bindProposal and approvalBinding`)
  registry.set(cap.name, cap)
  return cap
}

export function getCapability(name: string) {
  return registry.get(name)
}

export function listCapabilities() {
  return [...registry.values()]
}

/**
 * Renames the aliases a capability declares (inputAliases) to their input keys in a raw input object. Anything that is not a
 * plain object is returned as is. `conflict` names the alias when the alias and its key both arrive with different values; the
 * input is then returned unchanged so strict validation refuses it.
 */
export function resolveInputAliases(cap: Pick<Capability<any>, "inputAliases">, raw: unknown): { input: unknown; conflict: string | null } {
  const aliases = cap.inputAliases
  if (!aliases || !raw || typeof raw !== "object" || Array.isArray(raw)) return { input: raw, conflict: null }
  const src = raw as Record<string, unknown>
  let out: Record<string, unknown> | null = null
  for (const [alias, key] of Object.entries(aliases)) {
    if (!Object.prototype.hasOwnProperty.call(src, alias)) continue
    if (Object.prototype.hasOwnProperty.call(src, key) && JSON.stringify(src[key]) !== JSON.stringify(src[alias])) return { input: raw, conflict: alias }
    out ??= { ...src }
    if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = src[alias]
    delete out[alias]
  }
  return { input: out ?? raw, conflict: null }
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
    ...(cap.inputAliases ? { input_aliases: cap.inputAliases } : {}),
    ...(cap.gatewayInputs ? { gateway_inputs: cap.gatewayInputs } : {}),
    input_schema: schema,
  }
}
