import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { POLICY_READ_CAP, RULE_TYPES, activePolicies, evaluatePolicies, policyAdapter, type Violation } from "./business-policy"
import { featureEnabled, featureEnv } from "./feature-flags"
import type { CapabilityContext } from "./registry"

/**
 * Business policy enforcement gate (owner decisions on PR 59: on by default where an applicable active policy exists,
 * fail closed when evaluation cannot complete, authorized emergency disable, audited, idempotent).
 *
 * Scope: only write capabilities that have a policy adapter (business-policy.ts: promotions.create,
 * catalog.prices.bulk_update). Every other capability, and every read, never reaches the policy store.
 *
 * Decision: machine actors (any actor type other than "user") are refused on a "block" violation; people and approved
 * executions only get warnings, so they are never refused by this gate (a human approval is not undone by a transient
 * policy-store error, which would leave the approval permanently failed).
 *
 * Fail closed, scoped to where a policy might apply: each call does a fresh, time-limited read of the business's active
 * policies (never cached, so a newly activated policy is enforced at once). No applicable policy: no behaviour change.
 * If the read fails or times out, the last successful read of this business and capability decides (process memory,
 * STALE_OK_MS): "no applicable policy" lets the call through (logged); "applicable" refuses; never observed refuses. If
 * the read worked but the adapter fails or times out, or an applicable policy is malformed (unknown rule type or
 * invalid params, which would otherwise compare as NaN and allow), the call is refused. A refusal carries
 * reason "policy_check_unavailable" with a `cause`. Refusals are audited by the pipeline (denied row with result_summary.policy_gate).
 *
 * Emergency disable: SEDRA_DISABLE_POLICY_GATE=1 (feature-flags.ts) turns the gate off for the deployment; the business
 * setting `policy_gate_disabled` (platform administrators only, POST /sedra/app/admin/policy-gate, audited, idempotent)
 * turns it off for one business. A change of the global switch seen by a running process is audited once, and a process that
 * starts with the switch set logs a boot line (src/loaders/policy-gate-boot.ts). Re-enabling by environment change is not otherwise
 * audited: the Railway variable history is the evidence of when the switch was changed.
 * Read cap: a business with POLICY_READ_CAP (200) or more active policies is refused for assistants (cause policy_malformed) and warned in the log.
 */
export const GATE_TIMEOUT_MS = 2000
export const STALE_OK_MS = 5 * 60 * 1000

type Unavailable = "store_unavailable" | "store_timeout" | "adapter_error" | "adapter_timeout" | "policy_malformed"
export type GateResult = { block: Violation[] | null; warnings: Violation[]; unavailable?: Unavailable } | null

const lastKnown = new Map<string, { at: number; applicable: boolean }>()
let lastGlobalDisabled: boolean | undefined
/** Test hook: forget what earlier calls observed. */
export function resetPolicyGateState() {
  lastKnown.clear()
  lastGlobalDisabled = undefined
}

class GateTimeout extends Error {}
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: any
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new GateTimeout("timeout")), ms) })])
  } finally {
    clearTimeout(t)
  }
}

/** Boot line: states the deployment-wide switch once per process start, so a process that starts with it set is visible in the logs. */
export function logGateBootState(logger: any, env: NodeJS.ProcessEnv = process.env) {
  const on = featureEnabled("policy_gate", env)
  const line = on ? "[business-policy] policy gate enabled at boot" : `[business-policy] policy gate DISABLED at boot by ${featureEnv("policy_gate")}; no policy is enforced on this process`
  if (on) logger?.info?.(line)
  else logger?.warn?.(line)
}

/** Audits a change of the global kill switch the first time this process sees it (an env change cannot be audited when it is made). */
async function noteGlobalState(container: any, disabled: boolean) {
  const prev = lastGlobalDisabled ?? false
  lastGlobalDisabled = disabled
  if (disabled === prev) return
  try {
    await container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: "system", actor_id: "policy-gate", tenant_id: null, capability: disabled ? "policy.gate.global_disabled" : "policy.gate.global_enabled",
      action_class: "sensitive", status: "success", channel: "system", result_summary: { switch: "SEDRA_DISABLE_POLICY_GATE", disabled }, duration_ms: 0,
    })
  } catch (e) {
    container.resolve("logger")?.error?.(`[business-policy] gate switch audit failed: ${(e as Error).message}`)
  }
}

export async function policyGate(ctx: CapabilityContext, capability: string, input: any, o: { approved?: boolean; tenantSettings?: { policy_gate_disabled?: unknown } | null; timeoutMs?: number } = {}): Promise<GateResult> {
  const adapter = policyAdapter(capability)
  if (!adapter || !ctx.tenantId) return null
  const globalOn = featureEnabled("policy_gate")
  await noteGlobalState(ctx.container, !globalOn)
  if (!globalOn || o.tenantSettings?.policy_gate_disabled === true) return null
  const enforce = ctx.actor.type !== "user" && !o.approved
  const ms = o.timeoutMs ?? GATE_TIMEOUT_MS
  const logger = ctx.container.resolve("logger")
  const key = `${ctx.tenantId}:${capability}`
  const unavailable = (cause: Unavailable, why?: string): GateResult => {
    logger?.warn?.(`[business-policy] check could not complete for ${capability} (${cause}${why ? `: ${why}` : ""}); ${enforce ? "refused" : "not enforced for this caller"}`)
    return enforce ? { block: [], warnings: [], unavailable: cause } : null
  }

  let rows: any[]
  try {
    rows = await withTimeout(activePolicies(ctx.container, ctx.tenantId), ms)
  } catch (e) {
    const seen = lastKnown.get(key)
    if (seen && Date.now() - seen.at <= STALE_OK_MS && !seen.applicable) {
      logger?.warn?.(`[business-policy] store unavailable for ${capability}; allowed: no applicable policy at the last read`)
      return null
    }
    return unavailable(e instanceof GateTimeout ? "store_timeout" : "store_unavailable", (e as Error).message)
  }

  // The read is capped (POLICY_READ_CAP). A full page may hide further policies, which would let the gate fail open, so it is
  // treated like a malformed policy set: assistants are refused with a cause, everyone else is only warned in the log.
  if (rows.length >= POLICY_READ_CAP) {
    logger?.warn?.(`[business-policy] tenant ${ctx.tenantId} has ${rows.length} active policies (read cap ${POLICY_READ_CAP}); the set may be truncated`)
    lastKnown.set(key, { at: Date.now(), applicable: true })
    return unavailable("policy_malformed", `active policies reached the read cap of ${POLICY_READ_CAP}`)
  }
  const applicable = rows.filter((p: any) => (RULE_TYPES as any)[p.rule_type]?.checks.includes(capability))
  lastKnown.set(key, { at: Date.now(), applicable: applicable.length > 0 })
  // A row of a rule type this code does not know cannot be told apart from one that applies: treat it as malformed.
  const malformed = rows.some((p: any) => !(p.rule_type in RULE_TYPES)) || applicable.some((p: any) => !(RULE_TYPES as any)[p.rule_type].params.safeParse(p.params ?? {}).success)
  if (!applicable.length && !malformed) return null
  if (malformed) return unavailable("policy_malformed")

  let violations: Violation[]
  try {
    violations = evaluatePolicies(applicable, await withTimeout(adapter(ctx, input), ms))
  } catch (e) {
    return unavailable(e instanceof GateTimeout ? "adapter_timeout" : "adapter_error", (e as Error).message)
  }
  if (!violations.length) return null
  const blocking = violations.filter((v) => v.enforcement === "block")
  return enforce && blocking.length ? { block: violations, warnings: [] } : { block: null, warnings: violations }
}
