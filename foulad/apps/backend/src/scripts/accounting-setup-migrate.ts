import fs from "node:fs"
import type { ExecArgs } from "@medusajs/framework/types"
import { runAccountingSetupMigration } from "../lib/foulad/accounting-setup-migration"

/**
 * Explicit, never scheduled: the accounting setup migration of ONE business (financial year, books start, opening balances,
 * opening receivables). Dry run by default; it prints counts and a plan_digest. To apply, pass that digest back.
 *
 *   SETUP_TENANT_ID=ten_... SETUP_PLAN_FILE=/path/plan.json npx medusa exec ./src/scripts/accounting-setup-migrate.ts                       (dry run)
 *   SETUP_TENANT_ID=ten_... SETUP_PLAN_FILE=/path/plan.json SETUP_CONFIRM=<plan_digest> SEDRA_ACCOUNTING_SETUP_WRITES=1 npx medusa exec ./src/scripts/accounting-setup-migrate.ts
 *
 * Refused for a real merchant while SEDRA_ERP_REAL_MERCHANT_ACTIVATION is off. Do not run it against a real merchant without the
 * owner's approval (docs/contracts/accounting-setup-readiness.md).
 */
export default async function accountingSetupMigrate({ container }: ExecArgs) {
  const tenantId = process.env.SETUP_TENANT_ID
  const file = process.env.SETUP_PLAN_FILE
  if (!tenantId || !file) throw new Error("SETUP_TENANT_ID and SETUP_PLAN_FILE are required")
  const r = await runAccountingSetupMigration(container, { tenantId, plan: JSON.parse(fs.readFileSync(file, "utf8")), confirm: process.env.SETUP_CONFIRM || null, actor: { type: "system", id: "accounting-setup-migrate" } as any })
  console.log(JSON.stringify(r))
}
