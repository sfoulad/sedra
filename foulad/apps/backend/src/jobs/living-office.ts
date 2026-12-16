import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { materializeDue, servedTenants, sweepConditions } from "../lib/foulad/capabilities/office"
import { storeOf, syncRunApprovals } from "../lib/foulad/native-ai/run-assignment"
import { LEASE_FACTOR, heartbeatTimeoutMs } from "../lib/foulad/office"
import { featureEnabled } from "../lib/foulad/feature-flags"
import { ensureBuildGate, refreshCoreChecks } from "../lib/foulad/native-ai/admin"
import type { BuildGate } from "../lib/foulad/native-ai/control"

/**
 * Living Office lifecycle work owned by Core (deterministic; no AI runs here):
 * 1. Scheduled and recurring assignments that are due become queued occurrences (or are skipped with an alert when
 *    Sedra's AI is not available for the business).
 * 2. Running assignments are checked for stalled (no heartbeat within the timeout), disconnected (executor lost) and
 *    long_running (past the expected duration), recorded once per episode. Nothing is retried automatically.
 * 3. Sedra AI runs whose cost approval was rejected or expired are cancelled (no run, no cost).
 * 4. AI runs left open by a stopped process are closed (abandoned) so they stop holding the budget.
 * Each step is one bounded, indexed query; a tick with nothing due reads little and writes nothing.
 */
export async function runLivingOffice(container: any, env: NodeJS.ProcessEnv = process.env) {
  // Only businesses the Living Office serves (release flag SEDRA_LIVING_OFFICE on and activated for this build):
  // with the flag unset this reads and writes nothing, for every business.
  if (!featureEnabled("living_office", env)) return { skipped: "living_office_disabled" as const }
  // Platform release gate: re-run the business-independent Core checks for the running build every tick (automatic, no
  // human step). A failing build serves nobody (fails closed); the job still closes abandoned AI runs below.
  // A passing record for this SHA is never re-run (no force); only a missing or failed one is (throttled).
  let current: BuildGate | null = null
  try { current = (await storeOf(container).control()).office_build_gate ?? null } catch { /* unknown: evaluated below */ }
  const gate = await ensureBuildGate(container, current, { env })
  // Automatic per-business Core checks (pending or active records), stored on each record; at most hourly each.
  if (gate?.passed) await refreshCoreChecks(container, { env })
  const tenants = await servedTenants(container, env)
  // Runs left reserved or running by a stopped process are closed (charged their reservation, never less) so they
  // no longer hold the budget open; bounded to runs untouched for LEASE_FACTOR heartbeat timeouts.
  const abandoned = await storeOf(container).abandonStale(Date.now(), LEASE_FACTOR * heartbeatTimeoutMs())
  if (!tenants.length) return { ...(gate ? { gate: { passed: gate.passed } } : {}), businesses: 0, runs_abandoned: abandoned.length }
  const due = await materializeDue(container, { tenants })
  const conditions = await sweepConditions(container, { tenants })
  const approvals = await syncRunApprovals(container, { tenants })
  return { ...(gate ? { gate: { passed: gate.passed } } : {}), businesses: tenants.length, ...due, ...conditions, approvals_cancelled: approvals.cancelled, runs_abandoned: abandoned.length }
}

async function livingOffice(container: MedusaContainer, _ctx?: { scheduledFor?: Date }, env: NodeJS.ProcessEnv = process.env) {
  // Medusa calls a job as handler(container, { scheduledFor }); the environment is only a third, test-only argument.
  // Release flag off: no job-health row either (no writes at all on the schedule).
  if (!featureEnabled("living_office", env)) return
  await withHeartbeat(container, "living-office", () => runLivingOffice(container, env))
}

export default scheduledJob(livingOffice)

export const config = { name: "sedra-living-office", schedule: "*/5 * * * *" }
