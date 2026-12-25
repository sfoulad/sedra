import type { CapabilityDescriptor } from "./foulad-api"

/**
 * idempotentHint (MCP): "calling repeatedly with the same arguments has no additional effect". Every Sedra write also
 * takes an idempotency_key (a retry with the SAME key never repeats the change), but the hint describes the operation,
 * not the key: a "create" or "record" with a fresh key adds another thing, so it is NOT idempotent. Set and replace
 * semantics (set, update, upsert, delete, publish, cancel, state transitions) converge on the same state, so they are.
 * Unknown write names default to false (the conservative claim). Core may override with an explicit `idempotent` flag.
 */
const IDEMPOTENT_VERB = /(^|[._])(set|update|upsert|delete|remove|unpublish|publish|republish|rollback|discard|replace|configure|assign|accept|ready|prepare|start|complete|check_in|no_show|confirm|mark_delivered|set_status|reschedule|cancel|cancel_request|revise|decide)([._]|$)/
export const isIdempotent = (c: Pick<CapabilityDescriptor, "name" | "action"> & { idempotent?: boolean }) =>
  c.action === "read" ? true : typeof c.idempotent === "boolean" ? c.idempotent : IDEMPOTENT_VERB.test(c.name)

/**
 * dry_run is advertised (schema field and description note) only where Core implements a real preview. Core still honours
 * dry_run on every write (nothing executes), so toInvokeBody keeps forwarding it for a client that sends it anyway.
 * An older Core without dry_run_preview falls back to supports_dry_run, which keeps today's behaviour.
 */
export const advertisesDryRun = (c: Pick<CapabilityDescriptor, "action" | "supports_dry_run" | "dry_run_preview">) =>
  c.action !== "read" && (typeof c.dry_run_preview === "boolean" ? c.dry_run_preview : c.supports_dry_run === true)
