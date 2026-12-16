import type { ExecArgs } from "@medusajs/framework/types"
import realBusinessQaExposureReport from "../migration-scripts/real-business-qa-exposure-report"

/**
 * Manual re-run of the run-once predeploy script migration-scripts/real-business-qa-exposure-report.ts, with the same
 * logic and log line. Use it only when the deploy log shows the script caught a failure: it logs the read-only noqat
 * / arab-backup report again.
 *   npx medusa exec ./src/scripts/real-business-qa-exposure-report-rerun.ts
 */
export default async function realBusinessQaExposureReportRerun({ container }: ExecArgs) {
  await realBusinessQaExposureReport({ container } as any)
}
