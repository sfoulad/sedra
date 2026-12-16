import type { MedusaContainer } from "@medusajs/framework/types"
import { describeCart, runTestCartsCleanup, summaryLine } from "../lib/foulad/test-carts-cleanup"

/**
 * Owner-approved clean-up of the six abandoned test carts left on Foulad Store by the 2026-12-02 storefront
 * assessment (owner instruction 2026-12-02). Logic, selection rules and safety bounds: lib/foulad/test-carts-cleanup.ts.
 *
 * STEP 1 (this file, first deploy): APPROVED_IDS is empty, so the script only REPORTS. Per candidate cart it logs the
 * cart id, created_at, line-item count, product handles and the booleans of the real-data proof (never an email, phone,
 * address or name), then one summary line:
 *   foulad-test-carts-cleanup: candidates=N verified=N approved=N applied=N
 *
 * STEP 2 (follow-up commit, after the owner or Sedra-Core has read the report): medusa records a migration script as
 * finished by its FILE NAME, so editing this file would never run again. The follow-up commit must therefore `git mv`
 * this file to `foulad-test-carts-cleanup-2026-12-02-apply.ts` and fill APPROVED_IDS there. A new name runs once on the
 * next deploy; it soft-deletes only carts that are in APPROVED_IDS AND pass every check.
 *
 * Runs once and always returns normally (a failure is logged as a class/code only and never blocks the deploy).
 */
export const APPROVED_IDS: string[] = []

export default async function fouladTestCartsCleanup({ container }: { container: MedusaContainer }) {
  const logger = container.resolve("logger")
  const r = await runTestCartsCleanup(container, { approvedIds: APPROVED_IDS })
  for (const f of r.facts) logger.info(describeCart(f, APPROVED_IDS))
  if (r.refused) logger.warn(`foulad-test-carts-cleanup: NOT applied (${r.refused}${r.error ? `: ${r.error}` : ""}; runs once, will not retry)`)
  if (r.approved_not_applicable) logger.warn(`foulad-test-carts-cleanup: ${r.approved_not_applicable} approved id(s) are not verified candidates and were not touched`)
  logger.info(summaryLine(r))
}
