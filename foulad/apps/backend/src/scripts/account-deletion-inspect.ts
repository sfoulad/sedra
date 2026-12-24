import type { ExecArgs } from "@medusajs/framework/types"
import { inspectAccountDeletions } from "../lib/foulad/account-deletion-inspect"
import { accountDeletionJobEnabled } from "../lib/foulad/complete-account-deletions"

/**
 * READ-ONLY report on account deletions (never run on deploy): npx medusa exec ./src/scripts/account-deletion-inspect.ts
 * One read-only database transaction, no writes, no provider calls. Prints one JSON line: aggregate counts (accounts marked deleted,
 * eligible for the completion job now, unfinished by step, skipped by the sole-owner guard, malformed markers, backed off, exhausted)
 * and opaque user ids only. No email, name, phone or message text. See docs/account-deletion.md "Inspecting production".
 */
export default async function run({ container }: ExecArgs) {
  const report = await inspectAccountDeletions(container, { jobEnabled: accountDeletionJobEnabled() })
  console.log(JSON.stringify({ kind: "account_deletion_report", ...report }))
}
