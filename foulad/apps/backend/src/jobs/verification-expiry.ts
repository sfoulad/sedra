import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { scheduledJob, withHeartbeat } from "../lib/foulad/jobs"
import { processExpiries } from "../lib/foulad/onboarding/verification"
import { expireRegistrationInvitations } from "../lib/foulad/onboarding/invitations"

/**
 * Daily licence expiry processing at 06:00 Asia/Bahrain (03:00 UTC): advance notices, expiring_soon and expired
 * states, legal grace periods, and registry rechecks where authorized access exists (restores renewed businesses).
 * Also marks registration invitations past their expiry as expired (audited).
 */
async function verificationExpiry(container: MedusaContainer) {
  await withHeartbeat(container, "verification-expiry", async () => {
    // A failure here never stops licence expiry processing, but it is logged.
    await expireRegistrationInvitations(container).catch((e: any) => container.resolve(ContainerRegistrationKeys.LOGGER)?.error?.(`[sedra] registration invitation expiry failed: ${e?.message ?? e}`))
    return processExpiries(container)
  })
}

export default scheduledJob(verificationExpiry)

export const config = { name: "sedra-verification-expiry", schedule: "0 3 * * *" }
