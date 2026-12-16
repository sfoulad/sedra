import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * Run-once (on deploy), CORE-105: copies data.specialist into the new foulad_app_notification.specialist column for
 * inbox rows written before grouped notifications, so filtering by specialist finds them. Only known specialist keys
 * are copied. Severity and requires_action of older rows keep their defaults (info, false). Never fails a deploy.
 */
export default async function notificationSpecialistBackfill({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    const r = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
      `update foulad_app_notification set specialist = data->>'specialist'
        where specialist is null and data->>'specialist' in ('manager', 'sales', 'finance', 'inventory', 'marketing', 'support')`
    )
    log.info(`[sedra] notification specialist backfill: ${r?.rowCount ?? 0} row(s)`)
  } catch (e: any) {
    log.warn(`[sedra] notification specialist backfill skipped: ${e?.message ?? e} (deploy continues)`)
  }
}
