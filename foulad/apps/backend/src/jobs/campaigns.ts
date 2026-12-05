import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { featureEnabled } from "../lib/foulad/feature-flags"
import { runCampaignTick } from "../lib/foulad/campaigns"
import { syncCalendar } from "../lib/foulad/calendar"

/** The UTC day the calendar was last synced by this process (the sync is idempotent; this only avoids repeating it). */
let syncedDay: string | null = null

/**
 * sedra-campaigns (every 5 minutes, release flag SEDRA_CAMPAIGNS; unset = off, no reads or writes at all):
 * 1. once a day, the Commerce Calendar dataset and its 18-month occurrences are brought up to date;
 * 2. the campaign tick: approvals that ended without running return their campaign to draft, due campaigns are
 *    re-validated and activated (3 attempts, 5 minutes apart, then failed with a critical notification), and ended
 *    campaigns expire. The storefront checks each window at read time too, so a late or stopped job never shows an
 *    overlay outside its window. Deterministic: no AI runs here.
 */
export async function runCampaigns(container: any, env: NodeJS.ProcessEnv = process.env, now = new Date()) {
  if (!featureEnabled("campaigns", env)) return { skipped: "campaigns_disabled" as const }
  const day = now.toISOString().slice(0, 10)
  const calendar = syncedDay === day ? null : await syncCalendar(container, now)
  if (calendar) syncedDay = day
  return { ...(calendar ? { calendar } : {}), ...(await runCampaignTick(container, now)) }
}

async function campaigns(container: MedusaContainer, _ctx?: { scheduledFor?: Date }, env: NodeJS.ProcessEnv = process.env) {
  // Medusa calls a job as handler(container, { scheduledFor }); the environment is only a third, test-only argument.
  if (!featureEnabled("campaigns", env)) return
  await withHeartbeat(container, "sedra-campaigns", () => runCampaigns(container, env))
}

export default scheduledJob(campaigns)

export const config = { name: "sedra-campaigns", schedule: "*/5 * * * *" }
