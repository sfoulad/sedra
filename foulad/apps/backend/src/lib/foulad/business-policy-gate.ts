import { checkPolicies, type Violation } from "./business-policy"
import type { CapabilityContext } from "./registry"

/**
 * Business policy enforcement gate (PROPOSAL, not in the release queue). The policy library and `memory.policies.*`
 * are already on main (the Living Office change); only this enforcement hook is still proposed.
 *
 * Pipeline hook for capabilities that have a policy adapter (business-policy.ts: promotions.create,
 * catalog.prices.bulk_update). Machine actors (any actor type other than "user") are blocked by "block" violations;
 * people, and approved executions, get warnings. If the check itself fails, machine actors are refused (fail closed)
 * and people are not affected (no warning is returned).
 *
 * Open requirements before it may ship (reviewer's list and Guardian review 2026-12-16): a kill switch and the
 * default state of the gate (owner decision), the gate placed after the idempotency check and replay lookup,
 * fail-closed scoped to tenants that have active policies, pipeline-level regression tests, a latency benchmark and an
 * independent security review.
 */
export async function policyGate(ctx: CapabilityContext, capability: string, input: any, o: { approved?: boolean } = {}):
  Promise<{ block: Violation[] | null; warnings: Violation[]; unavailable?: boolean } | null> {
  const enforce = ctx.actor.type !== "user" && !o.approved
  try {
    const r = await checkPolicies(ctx, capability, input)
    if (!r || !r.violations.length) return null
    const blocking = r.violations.filter((v) => v.enforcement === "block")
    return enforce && blocking.length ? { block: r.violations, warnings: [] } : { block: null, warnings: r.violations }
  } catch (e) {
    ctx.container.resolve("logger")?.warn?.(`[business-policy] check failed for ${capability}: ${(e as Error).message}`)
    return enforce ? { block: [], warnings: [], unavailable: true } : null
  }
}
