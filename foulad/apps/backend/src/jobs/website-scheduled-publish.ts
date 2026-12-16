import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { runDueSchedules } from "../lib/foulad/theme-store"

/**
 * Publishes website changes that owners scheduled (Theme Store: switch the theme at a set time). Only the approved
 * snapshot is published; a draft edited since then voids the schedule and the team is told. Every minute.
 */
async function websiteScheduledPublish(container: MedusaContainer) {
  await withHeartbeat(container, "website-scheduled-publish", () => runDueSchedules(container))
}

export default scheduledJob(websiteScheduledPublish)

export const config = { name: "sedra-website-scheduled-publish", schedule: "* * * * *" }
