import type { ExecArgs } from "@medusajs/framework/types"
import { recoveryReport } from "../lib/foulad/erp/recovery"

/**
 * Read-only classification of failed or waiting accounting events (SELECTs only; no ERP call, no write). One command, run against the
 * database the backend uses (for production, by a person with that access, not from a development session):
 *
 *   npx medusa exec ./src/scripts/accounting-recovery-report.ts [ten_...]   (optional tenant id: one business instead of the platform)
 *
 * Prints ONE JSON document on a line starting with `RECOVERY_REPORT_JSON ` (attach it to the evidence); amounts are exact decimal strings.
 */
export default async function accountingRecoveryReport({ container, args }: ExecArgs) {
  const tenantId = /^ten_[A-Za-z0-9]+$/.test(String(args?.[0] ?? "")) ? String(args![0]) : undefined
  const report = await recoveryReport(container, { tenantId })
  console.log(`RECOVERY_REPORT_JSON ${JSON.stringify(report)}`)
}
