import type { MedusaContainer } from "@medusajs/framework/types"
import { runAndLog } from "./noqat-arab-backup-qa-revocation"

/**
 * Phase 2 (APPLY) of the owner-approved noqat / arab-backup clean-up (owner decisions 2026-11-30). A NEW run-once
 * script: phase 1 (noqat-arab-backup-qa-revocation.ts, plan only) already ran in production and logged its plan under
 * "[sedra] PLAN noqat/arab-backup". This one applies, logging under "[sedra] APPLY noqat/arab-backup".
 *
 * It applies only when the plan computed now equals EXPECTED_PLAN exactly (the logged plan plus the owner's exception
 * for the noqat credential 74b08dbabff6); otherwise that business changes nothing and the log says why. One transaction
 * per business, one audit row per change, no deletes, never fails a deploy. See noqat-arab-backup-qa-revocation.ts.
 * Re-run by hand (idempotent): `npx medusa exec ./src/scripts/noqat-arab-backup-qa-apply-rerun.ts`.
 */
export default async function noqatArabBackupQaApply({ container }: { container: MedusaContainer }) {
  await runAndLog(container, { apply: true })
}
