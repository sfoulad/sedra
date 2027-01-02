import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { isProductionRuntime } from "./runtime-env"
import { createMemTracker, resolveMemLogger, withPeakRss, type MemTracker } from "./memory-observation"

/**
 * Test-only switch: SEDRA_DISABLE_SCHEDULED_JOBS=1 makes the Medusa scheduler's calls to a job a no-op, so an
 * integration test server never runs a cron job in the middle of a test. Tests that exercise a job call its handler
 * (or its exported run function) directly, which this never affects. A production runtime (isProductionRuntime)
 * ignores the flag, so it can never switch the real schedule off.
 */
export function scheduledJobsDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.SEDRA_DISABLE_SCHEDULED_JOBS === "1" && !isProductionRuntime(env)
}

type JobHandler = (container: any, ctx?: any, ...rest: any[]) => Promise<any>

/**
 * Wraps a job's default export. Medusa's scheduler always calls handler(container, { scheduledFor }); a direct call
 * (a test, an operator script) passes no scheduling context, so only the scheduler's call is skipped.
 */
export function scheduledJob<T extends JobHandler>(handler: T): T {
  return (async (container: any, ctx?: any, ...rest: any[]) => {
    if (ctx?.scheduledFor && scheduledJobsDisabled()) return
    return handler(container, ctx, ...rest)
  }) as T
}

/** Records start/finish of a background job so operators and agents can monitor it (jobs.status). */
export async function withHeartbeat(container: any, name: string, fn: (mem: MemTracker) => Promise<any>) {
  const gov = container.resolve(AGENT_GOVERNANCE_MODULE)
  let [row] = await gov.listJobRuns({ name }, { take: 1 })
  const started = new Date()
  row = row
    ? await gov.updateJobRuns({ id: row.id, status: "running", last_started_at: started })
    : await gov.createJobRuns({ name, status: "running", last_started_at: started, runs: 0 })
  const mem = createMemTracker(`job:${name}`, { logger: resolveMemLogger(container) })
  mem.sample("start")
  try {
    const details = await fn(mem)
    mem.sample("end")
    await gov.updateJobRuns({ id: row.id, status: "succeeded", last_finished_at: new Date(), runs: (row.runs ?? 0) + 1, details: withPeakRss(details ?? null, mem.peakRssMb()) })
  } catch (e: any) {
    // A job may ask to keep state across a failed run (e.keep, e.g. a comparison baseline); it is stored with the error.
    mem.sample("end")
    const keep = e && typeof e.keep === "object" && e.keep ? e.keep : {}
    await gov.updateJobRuns({ id: row.id, status: "failed", last_finished_at: new Date(), runs: (row.runs ?? 0) + 1, details: { ...keep, error: String(e?.message ?? e) } })
    throw e
  }
}
