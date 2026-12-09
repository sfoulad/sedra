import type { Actor } from "./authz"

/** Adds the grant to an audit row written while acting: result_summary.act_as_grant (merged) and channel "act_as". */
export function tagActAs<T extends Record<string, any>>(actor: Actor, row: T): T {
  if (!actor.actingAs) return row
  const rs = row.result_summary
  const merged = rs && typeof rs === "object" && !Array.isArray(rs) ? { ...rs, act_as_grant: actor.actingAs.grantId } : rs == null ? { act_as_grant: actor.actingAs.grantId } : { value: rs, act_as_grant: actor.actingAs.grantId }
  return { ...row, channel: "act_as", result_summary: merged }
}

/** True when this actor is acting in this business (per-user permission overrides are not applied to it). */
export const isActingIn = (actor: Actor, tenantId: string) => actor.actingAs?.tenantId === tenantId

/**
 * Owner decision 2026-12-08: an administrator acting as a business never makes financial writes. Permission keys that
 * are refused while acting (permissions.ts) and write capabilities that are refused (pipeline.ts, 403 forbidden,
 * details.reason act_as_financial_write): payments, refunds, expenses, invoices, banking, purchasing, VAT, accounting,
 * subscription changes and manual orders. Reads, including reports, stay available.
 */
export const ACT_AS_DENIED_PERMISSIONS = ["payments.record", "payments.confirm", "payments.refund_record", "payments.reverse", "expenses.record", "invoices.issue", "banking.manage", "purchasing.manage", "vat.manage"] as const
const FINANCIAL_CAPABILITY = /^(payments|finance|accounting|subscription)\./
const FINANCIAL_ORDER_CAPABILITIES = ["orders.refund", "orders.create"]
export function actAsBlocksCapability(actor: Actor, tenantId: string, cap: { name: string; action: string; permission?: string | null }) {
  if (!isActingIn(actor, tenantId) || cap.action === "read") return false
  return (ACT_AS_DENIED_PERMISSIONS as readonly string[]).includes(cap.permission ?? "") || FINANCIAL_CAPABILITY.test(cap.name) || FINANCIAL_ORDER_CAPABILITIES.includes(cap.name)
}
