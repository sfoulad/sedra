import type { MedusaContainer } from "@medusajs/framework/types"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { featureEnabled } from "../lib/foulad/feature-flags"
import "../lib/foulad/capabilities"
import { tick } from "../lib/foulad/workforce"

/**
 * Living Workforce engine tick (lib/foulad/workforce/engine.ts), server-side and independent of any device:
 * recovers runs whose worker died, starts due schedules and deadlines, retries runs whose backoff passed. Bounded,
 * indexed work; with nothing due it reads little and writes nothing. Release flag off: no work and no job-health row.
 */
async function livingWorkforce(container: MedusaContainer, _ctx?: { scheduledFor?: Date }, env: NodeJS.ProcessEnv = process.env) {
  if (!featureEnabled("living_workforce", env)) return
  await withHeartbeat(container, "living-workforce", () => tick(container, { env }))
}

export default scheduledJob(livingWorkforce)

export const config = { name: "sedra-living-workforce", schedule: "*/5 * * * *" }
