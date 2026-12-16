import type { ExecArgs } from "@medusajs/framework/types"
import noqatArabBackupQaApply from "../migration-scripts/noqat-arab-backup-qa-apply"

/**
 * Manual re-run of the run-once predeploy script migration-scripts/noqat-arab-backup-qa-apply.ts (phase 2, APPLY), with
 * the same logic, exact-plan check and log lines ("[sedra] APPLY noqat/arab-backup"). Use it only when the deploy log
 * shows the script caught a failure. Idempotent: a business already done logs nothing_to_do.
 *   npx medusa exec ./src/scripts/noqat-arab-backup-qa-apply-rerun.ts
 */
export default async function noqatArabBackupQaApplyRerun({ container }: ExecArgs) {
  await noqatArabBackupQaApply({ container } as any)
}
