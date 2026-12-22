import { z } from "zod"
import { defineCapability } from "../registry"
import { rebuildUnbuilt } from "../erp/emit"
import { erpSyncStatus, previewRetryFailed, retryFailedErpEvents } from "../erp/outbox"
import { releaseHeldEvents, RELEASE_LIMIT_MAX } from "../erp/release-held"
import { requestProvisioningAgain } from "../erp/provision"
import { erpBusinessOf } from "../erp/business"
import { erpSetupStatus } from "../erp/setup"
import { assertFeature } from "../business-modules"
import { reconciliationMovements } from "../erp/reconciliation-movements"
import { outstandingOf } from "../erp/installments"
import { FINANCE_REPORTS, FINANCE_REPORT_PERIODS, VAT_FAMILY, runFinanceReport } from "../erp/finance-reports"

/**
 * Accounting sync with the ERP ledger (ADR 0021), behind the erp_sync release switch (on by default; SEDRA_DISABLE_ERP_SYNC turns it off, and the capabilities are then unlisted and refused).
 * Merchant scope: the business's own managers and owners (and platform admins, who hold owner in any business).
 * MCP parity: both are MCP tools when the flag is on; retry_failed is sensitive, so every caller (person or AI)
 * gets an approval request that a manager or owner decides in the Sedra app.
 */
// Deterministic ERP event ids (lib/foulad/erp/events.ts): <prefix>_<source id>:<fact or version>, e.g. ord_order_01..:invoiced, ref_..:refunded, prd_..:v2.
const eventId = z.string().min(8).max(96).regex(/^(ord|pay|ret|ref|psp|cb|prd|cus|prof|pur|ppay|bnk)_[A-Za-z0-9_.-]+:(invoiced|captured|cancelled|returned|refunded|deposit|settled|opened|paid|cleared|v[0-9]{1,9})$/)

defineCapability({
  name: "accounting.sync_status",
  title: "Accounting sync status",
  description: "Shows whether the business's sales are reaching its accounting ledger: the ledger provisioning state (none, requested, provisioning, ready, suspended, failed) and step, the financial event outbox counts (pending, sent, applied, dead letter, blocked by a dead letter), the reconciliation counts against the ledger (matched, mismatch, missing) and the last error reason code. Read-only; contains no customer data.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  feature: "erp_sync",
  input: z.object({}).strict(),
  handler: async (ctx) => erpSyncStatus(ctx.container, ctx.tenantId!),
})

defineCapability({
  name: "accounting.setup_status",
  title: "Accounting setup status",
  description: "Where the business's accounting setup stands, in the merchant's words. Accounting is set up automatically in the background for eligible businesses (a Bahrain business trading in BHD whose plan includes accounting); this never needs a request. state: not_eligible (reason not_in_plan, not_bahrain, paused or not_available), waiting_for_details (missing lists each detail the ledger needs, such as the commercial registration number or a branch address with block, road and building, with where to complete it; it is picked up automatically within minutes of saving), setting_up (nothing is needed; reason paused while new setups are paused by the platform), ready (books_start_at is the date the books begin: earlier sales are not imported, and counted as skipped_pre_ledger; reconciliation_required counts refunds or chargebacks of earlier sales paid out after the books began, kept for reconciliation), failed (retry with accounting.retry_failed, which a manager approves) or suspended. Titles and messages are in English and Arabic. Contains no ledger identifiers, hosts or secrets. Read-only.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  feature: "erp_sync",
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const status = await erpSetupStatus(ctx.container, ctx.tenantId!)
    // Additive: readiness (docs/contracts/accounting-setup-readiness.md). A failure to compute it never hides the setup state and never reads as complete (error: readiness_unavailable).
    // Loaded on use: keeps the capability module light for its other callers.
    const readiness = await require("../accounting-setup-readiness").accountingReadiness(ctx.container, ctx.tenantId!, status).catch(() => ({ complete: false, error: "readiness_unavailable", blocking_reasons: [] }))
    return { ...status, readiness }
  },
})

defineCapability({
  name: "accounting.retry_failed",
  title: "Retry failed accounting events",
  description: "Puts the business's dead-lettered accounting events (all, or the listed event ids) back in the outbox for delivery, and asks for the ledger to be provisioned again when its setup failed. Always needs a manager's or owner's approval in the Sedra app; the ledger never posts an event twice.",
  action: "sensitive",
  // No accounting write scope exists; re-delivering order and payment events is an orders write.
  scope: "orders:write",
  minRole: "manager",
  tenantScoped: true,
  feature: "erp_sync",
  input: z.object({ event_ids: z.array(eventId).max(100).optional() }).strict(),
  preview: async (ctx, input) => ({
    ...(await previewRetryFailed(ctx.container, ctx.tenantId!, input.event_ids)),
    would_request_provisioning: !input.event_ids?.length && (await erpBusinessOf(ctx.container, ctx.tenantId!))?.state === "failed",
  }),
  handler: async (ctx, input) => {
    const r = await retryFailedErpEvents(ctx.container, ctx.tenantId!, input.event_ids, { rebuild: rebuildUnbuilt })
    // A failed ledger setup is requested again only by a call without a list of events (the whole business).
    const provisioning = input.event_ids?.length ? false : await requestProvisioningAgain(ctx.container, ctx.tenantId!)
    return { ...r, provisioning_requested: provisioning }
  },
})

// Hold reasons the ERP side may confirm (erp_no_event_for_movement is listed only so a dry run reports those rows as blocked; they are never released) (lib/foulad/erp: inventory-movement.ts, and the held wires of the amount-aware cancellation, booking and settlement contracts).
const HOLD_REASONS = ["wire_unconfirmed", "erp_not_deployed", "erp_amount_cancel_unconfirmed", "erp_booking_unconfirmed", "erp_no_event_for_movement"] as const
const releaseHeldInput = z.object({
  reasons: z.array(z.enum(HOLD_REASONS)).min(1).max(HOLD_REASONS.length),
  types: z.array(z.string().regex(/^[a-z_]+\.[a-z_]+$/)).max(20).optional(),
  limit: z.number().int().min(1).max(RELEASE_LIMIT_MAX).default(100),
}).strict()

defineCapability({
  name: "accounting.release_held",
  title: "Release held ERP events",
  description: "Platform administrators only. After the ERP has confirmed a wire contract, moves the business's held outbox events of the named hold reasons back to pending so they are delivered (the ledger never posts an event twice). `reasons` is required and has no default. A row is released only when erp_sync is on, its stored event still passes the contract check (otherwise it stays held with the reason recorded) none of its dependencies is still held, and its amount and date are revalidated against the invoice's current outstanding credit and the filed VAT periods (a stored amount that is no longer valid stays held with a clear reason, blocked_revalidation, and the event is never modified). Always needs a person's approval in the Sedra app; the dry run returns counts per reason and changes nothing. Never runs on a schedule.",
  action: "sensitive",
  scope: "platform:write",
  minRole: "owner",
  tenantScoped: true,
  platformOnly: true,
  feature: "erp_sync",
  input: releaseHeldInput,
  preview: async (ctx, input) => releaseHeldEvents(ctx.container, { tenantId: ctx.tenantId!, reasons: input.reasons, types: input.types, limit: input.limit, dryRun: true }),
  handler: async (ctx, input) => releaseHeldEvents(ctx.container, { tenantId: ctx.tenantId!, reasons: input.reasons, types: input.types, limit: input.limit, by: ctx.actor.id }),
})

const reportDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
defineCapability({
  name: "finance.erp_report",
  title: "Accounting report from the ledger",
  description: "Reads one accounting report from the business's ERP ledger (the accounting system of record; Sedra computes nothing itself): vat (output and input VAT and net payable for a period, computed from the ledger), vat_return (the period's sales and purchases by tax class, tax, reconciliation with the vat report and, once the return was recorded with finance.vat.close_period, a lifecycle block: filing status and what was paid or refunded to the tax authority; Sedra does not submit to the authority; needs from/to or a period), closed_periods (accounting periods closed for posting, including VAT periods with their return reference; takes only `to`), bank_reconciliation (book balance, uncleared items and, with statement_balance, the difference), cash_flow, supplier_statement and customer_statement (party_id), receivables, trial_balance, profit_and_loss, balance_sheet and general_ledger (account), plus fixed_assets (asset register: cost, accumulated depreciation, book value, as of the end date), budget_vs_actual and cost_center_pl (use from and to), and payment_plans (instalment schedules of invoices). Choose a period (today, this_month, last_month, this_quarter, last_quarter, this_year, last_year) or from and to as YYYY-MM-DD. Amounts are decimal strings in the ledger currency (never add different currencies). A business without an active ledger gets available=false with reason erp_not_active instead of numbers. Beta. Read-only. Also receivables_ageing (per-customer ageing buckets, ledger balance and unapplied credit as at the end date), payables (per-supplier ageing and open bills), commitments (unpaid purchase invoices plus open purchase orders), customer_payment_behaviour, product_profitability and customer_profitability (revenue, COGS, gross profit, margin and discount given; use from and to). Discount given counts only lines whose list price Core sent; a line without a recorded list price reports no discount, which means not recorded, never that none was applied.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({
    report: z.enum(FINANCE_REPORTS),
    period: z.enum(FINANCE_REPORT_PERIODS).optional(),
    from: reportDate.optional(),
    to: reportDate.optional(),
    account: z.string().trim().min(1).max(140).optional(),
    party_id: z.string().trim().min(1).max(140).optional(),
    statement_balance: z.string().trim().regex(/^-?\d{1,12}(\.\d{1,3})?$/, "Use a decimal such as 1250.500").optional(),
  }).strict(),
  handler: async (ctx, input) => {
    // Plan gate (2026-12-05): a plan that explicitly sets vat_reports or banking to false refuses that report. Unset means
    // included, so a business on a normal plan reaches runFinanceReport and gets the ledger reason when it has no ledger.
    const feature = VAT_FAMILY.has(input.report) ? "vat_reports" : input.report === "bank_reconciliation" ? "banking" : null
    if (feature) await assertFeature(ctx.container, ctx.tenantId!, feature, "This report is not included in this business's plan")
    return runFinanceReport(ctx.container, ctx.tenantId!, input)
  },
})

defineCapability({
  name: "finance.installments.outstanding",
  title: "Outstanding instalments",
  description: "Lists the customer instalments still owed (overdue, upcoming or partly paid), from the instalment schedules the business's ledger holds (the payment_plans report): invoice, order, customer, due date, amount, paid and remaining, with counts and the overdue total. Choose the as-of date with to (YYYY-MM-DD, default today) and filter with status. A business without an active ledger gets available=false with reason erp_not_active. Beta. Read-only.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ to: reportDate.optional(), status: z.enum(["overdue", "upcoming", "partial"]).optional() }).strict(),
  handler: async (ctx, input) => {
    const r: any = await runFinanceReport(ctx.container, ctx.tenantId!, { report: "payment_plans", ...(input.to ? { from: input.to, to: input.to } : { period: "today" }) } as any)
    if (!r.available) return r
    return { available: true, status: "beta", source: "erp", period: r.period, ...outstandingOf(r.data, input.status) }
  },
})

defineCapability({
  name: "finance.bank.reconciliation_movements",
  title: "Bank reconciliation movements",
  description: "Lists each money movement kept for bank reconciliation (reconciliation_required: a refund or chargeback paid out after the books began for an order placed before them, which the ledger cannot post yet), newest first: amount (exact decimal string, BHD 3 decimals), currency, date, direction (in or out), source_id, event_id, reconciliation_status (outstanding: not yet in the ledger) with English and Arabic labels. Also returns totals per currency (in, out, net over every movement, never added across currencies) and the outstanding count. Page with limit (default 50, at most 100) and before (the last item's event_id; next_before is set while has_more is true). Core's own records: no ledger is contacted and nothing is written. Contains no ledger identifiers, hosts or secrets. Needs the banking feature of the plan. Beta. Read-only.",
  action: "read",
  scope: "reports:read",
  minRole: "manager",
  tenantScoped: true,
  feature: "erp_sync",
  input: z.object({ limit: z.number().int().min(1).max(100).optional(), before: z.string().trim().min(8).max(96).optional() }).strict(),
  handler: async (ctx, input) => {
    await assertFeature(ctx.container, ctx.tenantId!, "banking", "This report is not included in this business's plan")
    return { status: "beta", source: "core", ...(await reconciliationMovements(ctx.container, ctx.tenantId!, input)) }
  },
})
