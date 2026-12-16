import type { ExecArgs } from "@medusajs/framework/types"
import qaSellerApplicationsWithdraw from "../migration-scripts/qa-seller-applications-withdraw"

/**
 * Manual re-run of the run-once predeploy script migration-scripts/qa-seller-applications-withdraw.ts, with the same
 * logic and log line. Use it only when the deploy log shows the script caught a failure: it withdraws the approved
 * historical QA seller applications (idempotent; same cutoff and 38-application bound).
 *   npx medusa exec ./src/scripts/qa-seller-applications-withdraw-rerun.ts
 */
export default async function qaSellerApplicationsWithdrawRerun({ container }: ExecArgs) {
  await qaSellerApplicationsWithdraw({ container } as any)
}
