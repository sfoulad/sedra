import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { normalizeNotificationSpecialists } from "../lib/foulad/notification-inbox"

/**
 * Run-once (on deploy). Sedra Apple reported the manager's (Khalid's) unread summary differing from his unread list:
 * the summary grouped by data.specialist when the column was empty, the list filtered by the column. Both now read the
 * column (notification-inbox.ts SPECIALIST_SQL); this makes every stored row agree with it. Only the specialist column
 * changes; read state, archive state and content are untouched. Never fails a deploy.
 */
export default async function notificationSpecialistNormalize({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    const r = await normalizeNotificationSpecialists(container.resolve(ContainerRegistrationKeys.PG_CONNECTION))
    log.info(`[sedra] notification specialist normalise: filled=${r.filled} cleared=${r.cleared}`)
  } catch (e: any) {
    log.warn(`[sedra] notification specialist normalise skipped: ${e?.message ?? e} (deploy continues)`)
  }
}
