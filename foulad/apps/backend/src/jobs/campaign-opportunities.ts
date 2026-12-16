import type { MedusaContainer } from "@medusajs/framework/types"
import "../lib/foulad/capabilities"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { featureEnabled } from "../lib/foulad/feature-flags"
import { runOpportunityTick } from "../lib/foulad/campaign-opportunities"

/** The UTC day this process last built opportunities (building is idempotent; this only avoids repeating it). */
let builtDay: string | null = null

/**
 * sedra-campaign-opportunities (every 15 minutes, release flag SEDRA_CAMPAIGNS; unset = off, no reads or writes):
 * 1. once a day, every active business's campaign opportunities are built (one per upcoming occurrence inside its
 *    lead days, with one notification at creation);
 * 2. every run, ended opportunities expire and due day-before reminders (10:00 business time) are sent, exactly once.
 * Deterministic: no AI runs here, and it does not need the Living Office or Business Workspace flags.
 */
export async function runCampaignOpportunities(container: any, env: NodeJS.ProcessEnv = process.env, now = new Date()) {
  if (!featureEnabled("campaigns", env)) return { skipped: "campaigns_disabled" as const }
  const day = now.toISOString().slice(0, 10)
  const build = builtDay !== day
  const out = await runOpportunityTick(container, now, { build })
  if (build && out.errors === 0) builtDay = day
  return out
}

async function campaignOpportunities(container: MedusaContainer, _ctx?: { scheduledFor?: Date }, env: NodeJS.ProcessEnv = process.env) {
  if (!featureEnabled("campaigns", env)) return
  await withHeartbeat(container, "sedra-campaign-opportunities", () => runCampaignOpportunities(container, env))
}

export default scheduledJob(campaignOpportunities)

export const config = { name: "sedra-campaign-opportunities", schedule: "*/15 * * * *" }
