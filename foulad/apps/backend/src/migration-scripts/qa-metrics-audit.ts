import type { MedusaContainer } from "@medusajs/framework/types"
import { qaMetricsAudit } from "../lib/foulad/qa-metrics-audit"

/**
 * DRY RUN (changes nothing; runs once on deploy like every migration script): reports the state of the three
 * permanent QA businesses (flags, non-test members and customers, real orders and payments, live payment accounts,
 * published storefront and domains, creation date), the QA residue on the real businesses noqat and arab-backup
 * (reported as real, never as QA; owner decision 2026-11-30) and the historical QA seller applications that a later,
 * owner-approved step would withdraw. Logs aggregates and 12-character sha256 id hashes only, never emails or names.
 * Catches every error: it can never fail a deploy.
 */
export default async function qaMetricsAuditScript({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    const report = await qaMetricsAudit(container)
    log.info(`[sedra] QA metrics audit (dry run, nothing changed): ${JSON.stringify(report)}`)
  } catch (e: any) {
    log.warn(`[sedra] QA metrics audit skipped: ${e?.message ?? e}`)
  }
}
