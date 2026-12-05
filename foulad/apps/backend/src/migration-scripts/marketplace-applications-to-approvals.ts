import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { MARKETPLACE_MODULE } from "../modules/marketplace"
import { fileParticipationApproval } from "../lib/foulad/participation"

/**
 * Files every marketplace application that is still pending as an approval request on its marketplace, so it shows
 * in the Approvals list (new applications are filed when they are made). Idempotent: an application with an open
 * request gets no second one. Changes no application. Never fails a deploy.
 */
export default async function marketplaceApplicationsToApprovals({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    const pending = await (container.resolve(MARKETPLACE_MODULE) as any).listMarketplaceParticipations({ status: "pending" }, { take: 5000 })
    let filed = 0
    for (const p of pending) if (await fileParticipationApproval(container, p)) filed++
    logger.info(`[sedra] marketplace applications in approvals: ${pending.length} pending, ${filed} with an approval request`)
  } catch (e: any) {
    logger.error(`[sedra] marketplace applications to approvals failed: ${e?.message ?? e}`)
  }
}
