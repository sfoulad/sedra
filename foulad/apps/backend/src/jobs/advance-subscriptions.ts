import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { advanceSubscriptions } from "../lib/foulad/subscriptions/service"

/**
 * Daily subscription lifecycle: Tap renewals and their retries, trial ends, grace ends, cancellations and scheduled
 * downgrades at period end, and hosted payments whose webhook was lost. Everything is decided by `advanceSubscriptions(c,
 * now)`, deterministic and safe to run twice. Only entitlements change (through assignPlan); no business data is touched.
 */
export async function runAdvanceSubscriptions(container: MedusaContainer, now = new Date()) {
  return withHeartbeat(container, "advance-subscriptions", () => advanceSubscriptions(container, now))
}

export default scheduledJob(async (container: MedusaContainer) => { await runAdvanceSubscriptions(container) })

export const config = { name: "foulad-advance-subscriptions", schedule: "25 1 * * *" }
