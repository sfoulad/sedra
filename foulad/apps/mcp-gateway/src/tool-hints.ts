import type { CapabilityDescriptor } from "./foulad-api"

/**
 * idempotentHint (MCP): "calling repeatedly with the same arguments has no additional effect". Every Sedra write also
 * takes an idempotency_key (a retry with the SAME key never repeats the change), but the hint describes the operation,
 * not the key: a "create" or "record" with a fresh key adds another thing, so it is NOT idempotent. Set and replace
 * semantics (set, update, upsert, delete, publish, cancel, state transitions) converge on the same state, so they are.
 * Unknown write names default to false (the conservative claim). Core may override with an explicit `idempotent` flag.
 */
const IDEMPOTENT_VERB = /(^|[._])(set|update|upsert|delete|remove|unpublish|publish|republish|rollback|discard|replace|configure|assign|accept|ready|start|check_in|no_show|mark_delivered|set_status|reschedule|cancel|cancel_request)([._]|$)/
/** Money movement and anything that mints a new record per call is never claimed idempotent, whatever its verb. */
const NEVER_IDEMPOTENT = /^(payments\.|approvals\.revise$|memory\.)/
export const isIdempotent = (c: Pick<CapabilityDescriptor, "name" | "action"> & { idempotent?: boolean }) =>
  c.action === "read" ? true : typeof c.idempotent === "boolean" ? c.idempotent : !NEVER_IDEMPOTENT.test(c.name) && IDEMPOTENT_VERB.test(c.name)

/**
 * dry_run is advertised (schema field and description note) only where Core implements a real preview. Core still honours
 * dry_run on every write (nothing executes), so toInvokeBody keeps forwarding it for a client that sends it anyway.
 * An older Core without dry_run_preview falls back to supports_dry_run, which keeps today's behaviour.
 */
export const advertisesDryRun = (c: Pick<CapabilityDescriptor, "action" | "supports_dry_run" | "dry_run_preview">) =>
  c.action !== "read" && (typeof c.dry_run_preview === "boolean" ? c.dry_run_preview : c.supports_dry_run === true)

/**
 * Defence in depth for the scope classes (Core's scope-policy.ts decides; foulad/docs/capability-scopes.md): a capability
 * whose action is not "read" but whose declared scope is a read-class scope (":read") is marked not usable, so it is never
 * listed or called, even if an older or misconfigured Core says it is usable. Core refuses the call itself as well.
 */
export const refuseReadScopedWrites = <T extends { action: string; scope: string }>(caps: T[]): T[] =>
  caps.map((c) => (c.action !== "read" && typeof c.scope === "string" && c.scope.endsWith(":read") ? { ...c, usable: false } : c))
