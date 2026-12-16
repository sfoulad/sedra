import type { ExecArgs } from "@medusajs/framework/types"
import auditLogCreatedAtIndex from "../migration-scripts/audit-log-created-at-index"

/** Manual retry of the non-blocking audit-log index build: npx medusa exec ./src/scripts/audit-log-index.ts */
export default async function run({ container }: ExecArgs) {
  await auditLogCreatedAtIndex({ container })
}
