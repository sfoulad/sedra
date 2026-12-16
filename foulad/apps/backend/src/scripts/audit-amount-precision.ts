import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AUDIT_COLUMNS, runAmountAudit } from "../lib/foulad/amount-audit"

/**
 * READ-ONLY audit: counts stored money amounts that have more decimals than their currency allows (BHD 3, SAR 2 ...),
 * per table and column.
 *
 * - PLATFORM-WIDE: it reads every business's rows (no tenant filter) and prints counts and example amounts only, no
 *   business, customer or order identifiers. An operator runs it; it is not a merchant or app capability.
 * - It changes nothing: every select runs after `set transaction read only`. No rounding, no rewrite, no delete.
 * - Not audited: Medusa order, cart and payment tables (order_line_item, order_shipping_method, order_transaction,
 *   cart*, payment, capture, refund, price lists); see AUDIT_NOT_COVERED in lib/foulad/amount-audit.ts.
 *
 *   cd foulad/apps/backend && npx medusa exec ./src/scripts/audit-amount-precision.ts
 *
 * Logs one JSON line per column and a summary. A table that does not exist in this database is reported as skipped.
 */
export default async function auditAmountPrecision({ container }: ExecArgs) {
  const logger = container.resolve("logger")
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { results, skipped } = await runAmountAudit(pg, AUDIT_COLUMNS, (r) => logger.info(`[sedra] amount-precision ${JSON.stringify(r)}`))
  const over = results.reduce((s, r) => s + r.over_precision, 0)
  logger.info(`[sedra] amount-precision summary ${JSON.stringify({ columns_checked: results.length, amounts_checked: results.reduce((s, r) => s + r.total, 0), over_precision: over, columns_over: results.filter((r) => r.over_precision).map((r) => `${r.table}.${r.column}`), skipped })}`)
}
