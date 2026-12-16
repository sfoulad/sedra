import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { syncCalendar } from "../lib/foulad/calendar"
import { featureEnabled } from "../lib/foulad/feature-flags"

/**
 * Seeds the Commerce Calendar's reference data (dataset v1: Sedra's events and their 18-month occurrences). Global
 * reference rows only: no business is read or written. Idempotent.
 * Release flag: with SEDRA_CAMPAIGNS unset it writes nothing (a migration script runs once, so it is then marked done);
 * the sedra-campaigns job seeds the calendar on its first tick after the flag is switched on.
 */
export default async function seedCommerceCalendarV1({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  if (!featureEnabled("campaigns")) { logger.info("[sedra] commerce calendar seed skipped (SEDRA_CAMPAIGNS off; the job seeds it when on)"); return }
  try {
    const r = await syncCalendar(container)
    logger.info(`[sedra] commerce calendar v${r.dataset_version}: ${r.events_written} events, ${r.occurrences_created} occurrences created`)
  } catch (e: any) {
    logger.error(`[sedra] commerce calendar seed failed (the job retries when SEDRA_CAMPAIGNS is on): ${e?.message ?? e}`)
  }
}
