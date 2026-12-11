import type { ExecArgs } from "@medusajs/framework/types"
import { reconcileExpenses } from "../lib/foulad/erp/expense-emit"

/**
 * Explicit, never scheduled: records the ERP ledger gaps of one business's expenses (backfill of expenses made while the emitter
 * was off, failed or unsent enqueues). Dry run by default.
 *
 *   SEDRA_ERP_EXPENSE_EMITTER=1 RECONCILE_TENANT_ID=ten_... npx medusa exec ./src/scripts/reconcile-erp-expenses.ts            (dry run)
 *   SEDRA_ERP_EXPENSE_EMITTER=1 RECONCILE_TENANT_ID=ten_... RECONCILE_APPLY=1 npx medusa exec ./src/scripts/reconcile-erp-expenses.ts
 *
 * Do not run it until the emitter is approved to be enabled (docs/contracts/merchant-expenses.md).
 */
export default async function reconcileErpExpenses({ container }: ExecArgs) {
  const tenantId = process.env.RECONCILE_TENANT_ID
  if (!tenantId) throw new Error("RECONCILE_TENANT_ID is required")
  // RECONCILE_CURSOR resumes a stopped run (the next_cursor of the previous one); a cursor it does not recognise fails the run, it never restarts.
  const r = await reconcileExpenses(container, { tenantId, dryRun: !/^(1|true|yes)$/i.test(process.env.RECONCILE_APPLY ?? ""), ...(process.env.RECONCILE_CURSOR ? { cursor: process.env.RECONCILE_CURSOR } : {}) })
  console.log(JSON.stringify(r))
  // One greppable line for operators to alert on: expenses whose ledger state differs from Core's, and records ERP holds for a person.
  if ("gaps" in r) console.log(`erp_expense_gap_count=${r.gaps} erp_expense_held_count=${r.held} scanned=${r.scanned} dry_run=${r.dry_run}`)
}
