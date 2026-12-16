import type { ExecArgs } from "@medusajs/framework/types"
import qaBusinessFlags from "../migration-scripts/qa-business-flags"

/**
 * Manual re-run of the run-once predeploy script migration-scripts/qa-business-flags.ts, with the same logic and log
 * line. Use it only when the deploy log shows the script caught a failure: it sets the approved QA flags
 * (idempotent).
 *   npx medusa exec ./src/scripts/qa-business-flags-rerun.ts
 */
export default async function qaBusinessFlagsRerun({ container }: ExecArgs) {
  await qaBusinessFlags({ container } as any)
}
