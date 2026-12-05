import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { cleanupMisdirectedNotifications, recordMisdirectedNotificationEvidence } from "../lib/foulad/incident-p0-notifications"

/**
 * P0 2026-12-05: preserve the notification-isolation incident evidence in the audit log (counts, types, ids, dates;
 * no content), then run the targeted cleanup the owner approved on 2026-12-05: soft-delete only business-type copies
 * held by a platform administrator who was never a member of that business. Original business records, legitimate
 * recipients' copies, former members' copies and audit evidence are kept. Counts are recorded before and after.
 * Runs once (migration script); the cleanup is idempotent. Never fails a deploy.
 */
export default async function p0NotificationIncidentEvidence({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const counts = (e: any) => { const { recipient_ids, business_ids, ...rest } = e; return rest }
  const sel = (s: any) => { const { ids, ...rest } = s; return rest }
  try {
    const before = await recordMisdirectedNotificationEvidence(container)
    logger.info(`[sedra] p0 notification incident evidence (before cleanup): ${JSON.stringify(counts(before))}`)
    const selected = await cleanupMisdirectedNotifications(container, { apply: false, operator: "deploy:p0-before" })
    logger.info(`[sedra] p0 notification cleanup selection (before): ${JSON.stringify(sel(selected))}`)
    const applied = await cleanupMisdirectedNotifications(container, { apply: true, operator: "owner-approved-2026-12-05" })
    logger.info(`[sedra] p0 notification cleanup applied: ${JSON.stringify(sel(applied))}`)
    const remaining = await cleanupMisdirectedNotifications(container, { apply: false, operator: "deploy:p0-after" })
    logger.info(`[sedra] p0 notification cleanup selection (after): ${JSON.stringify(sel(remaining))}`)
    const after = await recordMisdirectedNotificationEvidence(container)
    logger.info(`[sedra] p0 notification incident evidence (after cleanup): ${JSON.stringify(counts(after))}`)
  } catch (err: any) {
    logger.error(`[sedra] p0 notification incident cleanup failed: ${err?.message ?? err}`)
  }
}
