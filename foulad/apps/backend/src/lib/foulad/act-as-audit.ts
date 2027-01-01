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
export const ACT_AS_DENIED_PERMISSIONS = ["payments.record", "payments.confirm", "payments.refund_record", "payments.reverse", "payments.capture_resolve_propose", "payments.capture_resolve_approve", "orders.returns.receive", "payments.complete_paid_session", "expenses.record", "invoices.issue", "banking.manage", "banking.reconcile", "purchasing.manage", "vat.manage", "finance.documents.download"] as const
const FINANCIAL_CAPABILITY = /^(payments|finance|accounting|subscription)\./
/** Money writes whose names do not start with a financial domain. Everything here is refused while acting. */
export const ACT_AS_FINANCIAL_EXTRA = [
  "orders.refund", "orders.create", "orders.returns.confirm_receipt", // physical receipt of a return restocks and credits the invoice: never while acting
  "orders.customer_requests.decide", // accepts returns and cancellations that lead to refunds
  "bookings.payment.record", "marketplace.vendors.set_commission",
] as const
/**
 * Words that mark a capability as money-related. The registry guard test (act-as.unit.spec.ts) fails for any non-read
 * capability whose name or title matches and that is neither blocked nor listed in ACT_AS_MONEY_WORD_ALLOWED.
 */
export const ACT_AS_MONEY_WORDS = /payment|refund|payout|commission|invoice|expense|bank|billing|subscription|\bvat\b/i

/**
 * Owner decision 2026-12-22: while acting, ALL financial downloads and exports are denied server-side, on every route
 * and capability: expense receipts, invoice and quotation PDFs, payment receipts and attachments, CSV and statement
 * exports, party-level reports, ledger and document exports. Platform support access never grants a merchant's financial
 * documents, and an acting administrator can never trigger the first issuance of a document (the PDF routes ask the ledger
 * to issue it on first download). The permission key `finance.documents.download` (ACT_AS_DENIED_PERMISSIONS) guards the
 * direct routes (act-as-downloads.ts); the two lists below guard the capability channel (the pipeline, reason
 * act_as_financial_download). Aggregate report reads stay available.
 */
export const ACT_AS_DENIED_READ_CAPABILITIES = ["finance.quotations.pdf", "finance.invoices.document_link", "finance.bank.reconciliation_movements", "finance.bank.statement_lines", "finance.installments.outstanding", "accounting.recovery_report", "accounting.held_refunds"] as const
/** finance.erp_report reports an acting administrator may read (aggregates). Every other report, including any added later, is party-level or document-level and is refused. */
export const ACT_AS_ALLOWED_REPORTS = ["vat", "vat_return", "closed_periods", "cash_flow", "trial_balance", "profit_and_loss", "balance_sheet", "fixed_assets", "budget_vs_actual", "cost_center_pl", "product_profitability"] as const
export function actAsBlocksDownload(actor: Actor, tenantId: string, cap: { name: string }, input?: any) {
  if (!isActingIn(actor, tenantId)) return false
  if ((ACT_AS_DENIED_READ_CAPABILITIES as readonly string[]).includes(cap.name)) return true
  return cap.name === "finance.erp_report" && !(ACT_AS_ALLOWED_REPORTS as readonly string[]).includes(String(input?.report))
}

/** Matching capabilities that are deliberately open to an acting administrator, each with the reason. */
export const ACT_AS_MONEY_WORD_ALLOWED: Record<string, string> = {}
export function actAsBlocksCapability(actor: Actor, tenantId: string, cap: { name: string; action: string; permission?: string | null }) {
  if (!isActingIn(actor, tenantId) || cap.action === "read") return false
  return (ACT_AS_DENIED_PERMISSIONS as readonly string[]).includes(cap.permission ?? "") || FINANCIAL_CAPABILITY.test(cap.name) || (ACT_AS_FINANCIAL_EXTRA as readonly string[]).includes(cap.name)
}
