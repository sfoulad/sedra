import crypto from "node:crypto"
import { z } from "zod"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { accountingSetupWritesEnabled, setAccountingSetup, validDate, validFiscalYearStart } from "./accounting-setup"
import { captureOpeningBalances, OpeningSetInput, sendOpeningLedger, sendOpeningReceivables } from "./accounting-setup-opening"
import { erpAutoProvisionEnabled, isErpTestBusiness, type ErpActor } from "./erp/outbox"

/**
 * Accounting setup migration workflow for ONE business (docs/contracts/accounting-setup-readiness.md): the financial year and
 * books start, the opening balances and, optionally, the opening receivables to the ledger, from a plan file. Script-only
 * (src/scripts/accounting-setup-migrate.ts): no route, no job, never scheduled.
 *
 * - Dry run first. Without `confirm` nothing is written: the result carries the counts and a `plan_digest`. Applying needs
 *   that digest back as `confirm`, so exactly the plan that was reviewed is the plan that runs (a changed plan has another digest).
 * - Idempotent: every step is (the setup values compare equal, opening lines have deterministic ids, receivable events too), so
 *   a second run reports `existing` and writes nothing.
 * - Real merchants: refused unless the commercial activation gate (SEDRA_ERP_REAL_MERCHANT_ACTIVATION) is open, even for a dry
 *   run. A test business never needs it. The gate itself is only read here, never changed.
 */
export const MigrationPlan = z.object({
  fiscal_year_start: z.string().max(5).optional(),
  books_start_date: z.string().max(10).optional(),
  opening: OpeningSetInput.omit({ send_receivables: true, send_ledger_balances: true }).optional(),
  send_receivables: z.boolean().optional(),
  send_ledger_balances: z.boolean().optional(),
}).strict()
export type MigrationPlanInput = z.infer<typeof MigrationPlan>

export const MIGRATION_REFUSALS = ["activation_gate_closed", "confirm_required", "confirm_mismatch", "invalid_plan"] as const

export const planDigest = (tenantId: string, plan: MigrationPlanInput) =>
  crypto.createHash("sha256").update(JSON.stringify({ tenantId, plan: canon(plan) }), "utf8").digest("hex").slice(0, 32)
function canon(v: any): any {
  if (Array.isArray(v)) return v.map(canon)
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
  return v
}

export async function runAccountingSetupMigration(c: any, input: { tenantId: string; plan: unknown; confirm?: string | null; actor: ErpActor & { id?: string | null } }, env: NodeJS.ProcessEnv = process.env) {
  const parsed = MigrationPlan.safeParse(input.plan)
  if (!parsed.success) throw new FouladError("invalid_input", "The plan is not valid", { reason: "invalid_plan", issues: parsed.error.issues.slice(0, 10).map((i) => `${i.path.join(".")}: ${i.message}`) })
  const plan = parsed.data
  if (plan.fiscal_year_start !== undefined && !validFiscalYearStart(plan.fiscal_year_start)) throw new FouladError("invalid_input", "fiscal_year_start must be MM-DD", { reason: "invalid_plan" })
  if (plan.books_start_date !== undefined && !validDate(plan.books_start_date)) throw new FouladError("invalid_input", "books_start_date must be YYYY-MM-DD", { reason: "invalid_plan" })
  const [tenant] = await c.resolve(TENANT_MODULE).listTenants({ id: input.tenantId }, { take: 1 })
  if (!tenant) throw new FouladError("not_found", "Business not found")
  if (!isErpTestBusiness(tenant) && !erpAutoProvisionEnabled(env)) throw new FouladError("conflict", "The accounting activation gate is closed for real merchants", { reason: "activation_gate_closed" })
  const digest = planDigest(input.tenantId, plan)
  const apply = !!input.confirm
  if (apply && input.confirm !== digest) throw new FouladError("conflict", "The confirmation does not match this plan: run the dry run again", { reason: "confirm_mismatch" })
  // Writes need their own switch even when the plan is confirmed; a dry run reports whether they would be refused.
  const writesEnabled = accountingSetupWritesEnabled(env)
  if (apply && !writesEnabled) throw new FouladError("conflict", "Accounting setup writes are not enabled", { reason: "accounting_setup_writes_disabled" })
  const dry = !apply
  const steps: Record<string, unknown> = {}
  const counts = { settings_changed: 0, lines_created: 0, lines_existing: 0, lines_held: 0, receivables_sent: 0, ledger_balances_sent: 0 }
  const needWrites = <T>(fn: () => Promise<T>) => (writesEnabled ? fn() : Promise.resolve(null))
  if (plan.fiscal_year_start !== undefined || plan.books_start_date !== undefined) {
    const r = await needWrites(() => setAccountingSetup(c, input.tenantId, { ...(plan.fiscal_year_start ? { fiscal_year_start: plan.fiscal_year_start } : {}), ...(plan.books_start_date ? { books_start_date: plan.books_start_date } : {}) }, { dry_run: dry }, env))
    steps.settings = r ?? { skipped: "accounting_setup_writes_disabled" }
    if (r?.changed) counts.settings_changed = 1
  }
  if (plan.opening) {
    const r = await needWrites(() => captureOpeningBalances(c, input.tenantId, { ...plan.opening!, send_receivables: false, send_ledger_balances: false }, input.actor, { dry_run: dry, books_start_date: plan.books_start_date ?? null }, env))
    steps.opening_balances = r ?? { skipped: "accounting_setup_writes_disabled" }
    if (r) {
      counts.lines_created = dry ? r.would_create : r.created
      counts.lines_existing = r.existing
      counts.lines_held = r.held
    }
  }
  if (plan.send_receivables) {
    const r = await sendOpeningReceivables(c, input.tenantId, input.actor, { dry_run: dry }, env)
    steps.send_receivables = r
    counts.receivables_sent = dry ? r.would_send : r.sent
  }
  if (plan.send_ledger_balances) {
    const r = await sendOpeningLedger(c, input.tenantId, input.actor, { dry_run: dry }, env)
    steps.send_ledger_balances = r
    counts.ledger_balances_sent = dry ? r.would_send : r.sent
  }
  return { dry_run: dry, tenant_id: input.tenantId, plan_digest: digest, writes_enabled: writesEnabled, counts, steps, next: dry ? "Review the counts, then run again with the plan_digest as confirm to apply." : "Applied. Running again with the same plan changes nothing." }
}
