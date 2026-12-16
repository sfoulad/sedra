import type { ExecArgs } from "@medusajs/framework/types"
import { runAndLog } from "../migration-scripts/noqat-arab-backup-qa-revocation"

/**
 * Manual re-run of the run-once predeploy script migration-scripts/noqat-arab-backup-qa-revocation.ts: PLAN ONLY, same
 * logic, bounds and log lines ("[sedra] PLAN noqat/arab-backup"). It never writes; applying needs the separate
 * follow-up apply script (two-phase decision on #93).
 *   npx medusa exec ./src/scripts/noqat-arab-backup-qa-revocation-rerun.ts
 */
export default async function noqatArabBackupQaRevocationRerun({ container }: ExecArgs) {
  await runAndLog(container)
}
